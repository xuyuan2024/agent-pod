import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync, renameSync, mkdirSync, chmodSync } from 'node:fs';
import readline from 'node:readline';
import { buildSafeChildEnv } from './adapters/base.mjs';
import { signSupervisorReceipt } from './crypto.mjs';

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
let workerPgid = null;

// Register signal handlers BEFORE spawning child so there is zero uncaught signal window!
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
  runTmpDir,
  metaPath,
  eventsPath,
  receiptPath,
  receiptHmacKey,
  timeoutMs = 240000,
} = spec;

mkdirSync(runTmpDir, { recursive: true, mode: 0o700 });
// Pre-create empty 0600 events file so SHA-256 of empty stream is deterministic even on 0 lines
writeFileSync(eventsPath, '', { mode: 0o600 });

const safeEnv = buildSafeChildEnv({ runTmpDir, extraEnv });
const eventsHasher = createHash('sha256');
let eventsBytes = 0;
let eventsWriteError = null;
let stdoutLineCount = 0;
let stderrTail = '';

let child;
try {
  child = spawn(cmd, args, {
    cwd,
    env: safeEnv,
    detached: true, // Dedicated worker PGID = child.pid
    stdio: ['pipe', 'pipe', 'pipe'],
  });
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
    cancelled,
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

workerPgid = child.pid;
const workerLstart = getProcessLstart(workerPgid);

writeJsonAtomic(metaPath, {
  task_id: taskId,
  run_id: runId,
  attempt_id: attemptId,
  provider,
  supervisor_pid: process.pid,
  supervisor_lstart: getProcessLstart(process.pid),
  worker_pgid: workerPgid,
  worker_lstart: workerLstart,
  started_at: Date.now(),
});

// If SIGTERM arrived right while reading stdin before workerPgid was set, terminate immediately
if (cancelled && workerPgid) {
  await terminateProcessGroup(workerPgid, 500);
}

const timeoutTimer = setTimeout(async () => {
  timedOut = true;
  await terminateProcessGroup(workerPgid, 1200);
}, timeoutMs);

if (typeof stdinPrompt === 'string' && stdinPrompt.length > 0) {
  child.stdin.on('error', () => {});
  child.stdin.write(stdinPrompt);
}
child.stdin.end();

const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
let rlClosed = false;
rl.once('close', () => {
  rlClosed = true;
});
rl.on('line', (line) => {
  stdoutLineCount += 1;
  const serialized = JSON.stringify({ ts: Date.now(), seq: stdoutLineCount, raw: line }) + '\n';
  try {
    appendFileSync(eventsPath, serialized, { mode: 0o600 });
    eventsHasher.update(serialized, 'utf8');
    eventsBytes += Buffer.byteLength(serialized, 'utf8');
  } catch (err) {
    eventsWriteError = String(err?.message || err).slice(0, 300);
  }
});

child.stderr.on('data', (chunk) => {
  stderrTail = (stderrTail + chunk.toString('utf8')).slice(-32768);
});

const exitResult = await new Promise((resolve) => {
  child.on('error', (err) => {
    resolve({ code: -1, signal: null, spawnError: String(err?.message || err) });
  });
  child.on('close', (code, signal) => {
    resolve({ code: code ?? -1, signal: signal || null, spawnError: null });
  });
});

clearTimeout(timeoutTimer);
// Wait for readline stream to emit 'close' so every buffered line is flushed to eventsPath before digest!
if (!rlClosed) {
  await new Promise((resolve) => rl.once('close', resolve));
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
  cancelled,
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
