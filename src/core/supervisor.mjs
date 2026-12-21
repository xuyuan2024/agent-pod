import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync, renameSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { buildSafeChildEnv } from './adapters/base.mjs';
import { signSupervisorReceipt } from './crypto.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_GATE_SCRIPT = join(__dirname, 'worker_gate.mjs');

const MAX_EVENTS_FILE_BYTES = 8 * 1024 * 1024; // Hard 8 MiB events.jsonl cap
const MAX_SINGLE_EVENT_LINE_BYTES = 512 * 1024; // Hard 512 KiB single-line cap

function isPgidAlive(pgid) {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function getProcessLstart(pid) {
  if (!pid || pid <= 0) return null;
  try {
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

async function terminateProcessGroup(pgid, graceMs = 1500) {
  if (!pgid || pgid <= 0) return;
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPgidAlive(pgid)) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {}
}

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj) + '\n', { mode: 0o600 });
  renameSync(tmp, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
}

let cancelled = false;
let timedOut = false;
let eventsOverflow = false;
let workerPgid = null;

// Register signal handlers BEFORE reading stdin or spawning worker gate!
const handleAbortSignal = async () => {
  if (cancelled) return;
  cancelled = true;
  if (workerPgid) {
    await terminateProcessGroup(workerPgid, 1200);
  }
};
process.on('SIGTERM', handleAbortSignal);
process.on('SIGINT', handleAbortSignal);

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const spec = JSON.parse(Buffer.concat(chunks).toString('utf8'));

const {
  taskId,
  runId,
  attemptId,
  provider,
  cmd,
  args,
  cwd,
  stdinPrompt,
  extraEnv,
  pathPrepend,
  includeProxyEnv = false,
  runTmpDir,
  metaPath,
  eventsPath,
  receiptPath,
  receiptHmacKey,
  timeoutMs = 600000,
} = spec;

mkdirSync(runTmpDir, { recursive: true, mode: 0o700 });
writeFileSync(eventsPath, '', { mode: 0o600 });

const supervisorLstart = getProcessLstart(process.pid);
const startedAt = Date.now();

// Write pre-spawn metaPath FIRST so Hub has verified supervisor_pid & supervisor_lstart even before gate spawn!
writeJsonAtomic(metaPath, {
  task_id: taskId,
  run_id: runId,
  attempt_id: attemptId,
  provider,
  phase: 'pre_spawn',
  supervisor_pid: process.pid,
  supervisor_lstart: supervisorLstart,
  worker_pgid: null,
  worker_lstart: null,
  run_tmp_dir: runTmpDir || null,
  started_at: startedAt,
});

const safeEnv = buildSafeChildEnv({ runTmpDir, extraEnv, pathPrepend, includeProxyEnv });
const eventsHasher = createHash('sha256');
let eventsBytes = 0;
let eventsWriteError = null;
let stdoutLineCount = 0;
let stderrTail = '';

let gate;
try {
  // Spawn detached PGID-leader startup barrier (fd 3 = control gate):
  // Real provider binary CANNOT start until supervisor persists worker_pgid + worker_lstart to meta.json
  // and explicitly writes the GO command on fd 3!
  gate = spawn(
    process.execPath,
    ['--no-warnings', WORKER_GATE_SCRIPT, `--attempt-id=${attemptId}`],
    {
      cwd,
      env: safeEnv,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    }
  );
} catch (spawnErr) {
  const errReceipt = signSupervisorReceipt(receiptHmacKey, {
    task_id: taskId,
    run_id: runId,
    attempt_id: attemptId,
    provider,
    supervisor_pid: process.pid,
    worker_pgid: null,
    worker_lstart: null,
    exit_code: -1,
    signal: null,
    spawn_error: String(spawnErr?.message || spawnErr),
    timed_out: false,
    timeout_ms: timeoutMs,
    cancelled,
    events_overflow: false,
    stdout_lines: 0,
    events_bytes: 0,
    events_sha256: eventsHasher.digest('hex'),
    events_write_error: null,
    stderr_tail: '',
    finished_at: Date.now(),
  });
  writeJsonAtomic(receiptPath, errReceipt);
  process.exit(0);
}

workerPgid = gate.pid || null;
const workerLstart = workerPgid ? getProcessLstart(workerPgid) : null;

// Persist complete worker_pgid + worker_lstart atomically BEFORE releasing the startup barrier!
writeJsonAtomic(metaPath, {
  task_id: taskId,
  run_id: runId,
  attempt_id: attemptId,
  provider,
  phase: 'running',
  supervisor_pid: process.pid,
  supervisor_lstart: supervisorLstart,
  worker_pgid: workerPgid,
  worker_lstart: workerLstart,
  run_tmp_dir: runTmpDir || null,
  started_at: startedAt,
});

const controlPipe = gate.stdio[3];
controlPipe.on('error', () => {});

// Optional deterministic test hook: abort before releasing gate to prove provider NEVER starts!
const abortBeforeGate = process.env.AGENT_POD_TEST_ABORT_BEFORE_GATE === '1';

if (cancelled || abortBeforeGate || !workerPgid || !workerLstart) {
  // Close control pipe WITHOUT sending GO -> worker_gate exits cleanly without ever spawning provider!
  controlPipe.end();
  gate.stdin.end();
  if (abortBeforeGate) {
    process.exit(99);
  }
} else {
  controlPipe.end(JSON.stringify({ go: true, cmd, args, cwd }) + '\n');
  if (typeof stdinPrompt === 'string' && stdinPrompt.length > 0) {
    gate.stdin.on('error', () => {});
    gate.stdin.write(stdinPrompt);
  }
  gate.stdin.end();
}

const timeoutTimer = setTimeout(async () => {
  timedOut = true;
  await terminateProcessGroup(workerPgid, 1200);
}, timeoutMs);

const stdoutDecoder = new StringDecoder('utf8');
let stdoutLineBuf = '';
let stdoutClosed = false;

function handleEventLine(rawLine) {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (eventsOverflow) return;
  if (Buffer.byteLength(line, 'utf8') > MAX_SINGLE_EVENT_LINE_BYTES) {
    eventsOverflow = true;
    eventsWriteError = `Single event line exceeded ${MAX_SINGLE_EVENT_LINE_BYTES} bytes`;
    void terminateProcessGroup(workerPgid, 400);
    return;
  }
  stdoutLineCount += 1;
  const serialized = JSON.stringify({ ts: Date.now(), seq: stdoutLineCount, raw: line }) + '\n';
  const lineBytes = Buffer.byteLength(serialized, 'utf8');
  if (eventsBytes + lineBytes > MAX_EVENTS_FILE_BYTES) {
    eventsOverflow = true;
    eventsWriteError = `Events stream exceeded ${MAX_EVENTS_FILE_BYTES} bytes hard cap`;
    void terminateProcessGroup(workerPgid, 400);
    return;
  }
  try {
    appendFileSync(eventsPath, serialized, { mode: 0o600 });
    eventsHasher.update(serialized, 'utf8');
    eventsBytes += lineBytes;
  } catch (err) {
    eventsWriteError = String(err?.message || err).slice(0, 300);
  }
}

const stdoutEndPromise = new Promise((resolve) => {
  gate.stdout.on('data', (chunk) => {
    if (eventsOverflow) return;
    stdoutLineBuf += stdoutDecoder.write(chunk);
    let nlIdx;
    while ((nlIdx = stdoutLineBuf.indexOf('\n')) !== -1) {
      const line = stdoutLineBuf.slice(0, nlIdx);
      stdoutLineBuf = stdoutLineBuf.slice(nlIdx + 1);
      handleEventLine(line);
      if (eventsOverflow) {
        stdoutLineBuf = '';
        return;
      }
    }
    if (Buffer.byteLength(stdoutLineBuf, 'utf8') > MAX_SINGLE_EVENT_LINE_BYTES) {
      eventsOverflow = true;
      eventsWriteError = `Single event line exceeded ${MAX_SINGLE_EVENT_LINE_BYTES} bytes`;
      stdoutLineBuf = '';
      void terminateProcessGroup(workerPgid, 400);
    }
  });
  gate.stdout.once('end', () => {
    if (!eventsOverflow) {
      stdoutLineBuf += stdoutDecoder.end();
      if (stdoutLineBuf.length > 0) {
        handleEventLine(stdoutLineBuf);
        stdoutLineBuf = '';
      }
    }
    stdoutClosed = true;
    resolve();
  });
  gate.stdout.once('error', () => {
    stdoutClosed = true;
    resolve();
  });
});

gate.stderr.on('data', (chunk) => {
  stderrTail = (stderrTail + chunk.toString('utf8')).slice(-32768);
});

const exitResult = await new Promise((resolve) => {
  gate.on('error', (err) => {
    resolve({ code: -1, signal: null, spawnError: String(err?.message || err) });
  });
  gate.on('close', (code, signal) => {
    resolve({ code: code ?? -1, signal: signal || null, spawnError: null });
  });
});

clearTimeout(timeoutTimer);
if (!stdoutClosed) {
  await stdoutEndPromise;
}

if (isPgidAlive(workerPgid)) {
  await terminateProcessGroup(workerPgid, 500);
}

const unsignedReceipt = {
  task_id: taskId,
  run_id: runId,
  attempt_id: attemptId,
  provider,
  supervisor_pid: process.pid,
  worker_pgid: workerPgid,
  worker_lstart: workerLstart,
  exit_code: exitResult.code,
  signal: exitResult.signal,
  spawn_error: exitResult.spawnError,
  timed_out: timedOut,
  timeout_ms: timeoutMs,
  cancelled,
  events_overflow: eventsOverflow,
  stdout_lines: stdoutLineCount,
  events_bytes: eventsBytes,
  events_sha256: eventsHasher.digest('hex'),
  events_write_error: eventsWriteError,
  stderr_tail: stderrTail.slice(-4096),
  finished_at: Date.now(),
};

const signedReceipt = signSupervisorReceipt(receiptHmacKey, unsignedReceipt);
writeJsonAtomic(receiptPath, signedReceipt);
process.exit(0);
