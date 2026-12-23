import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { buildSafeChildEnv } from './adapters/base.mjs';
import { signSupervisorReceipt } from './crypto.mjs';
import { IS_WIN, chmodSafe, renameSyncWithRetry } from './platform.mjs';
import { isPgidAlive, getProcessStartId, terminateProcessTree, getCancelPipePath } from './proc.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_GATE_SCRIPT = join(__dirname, 'worker_gate.mjs');

const MAX_EVENTS_FILE_BYTES = 8 * 1024 * 1024; // Hard 8 MiB events.jsonl cap
const MAX_SINGLE_EVENT_LINE_BYTES = 512 * 1024; // Hard 512 KiB single-line cap

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj) + '\n', { mode: 0o600 });
  renameSyncWithRetry(tmp, filePath);
  chmodSafe(filePath, 0o600);
}

let cancelled = false;
let timedOut = false;
let eventsOverflow = false;
let cleanupFailed = false;
let cleanupError = null;
let workerPgid = null;
let cancelServer = null;
const pendingCleanups = [];

function runTrackedTerminate(pgid, graceMs) {
  if (!pgid || pgid <= 0) return Promise.resolve({ ok: true });
  const p = terminateProcessTree(pgid, graceMs)
    .then((res) => {
      if (res && !res.ok) {
        cleanupFailed = true;
        cleanupError = cleanupError || res.error || 'Process tree cleanup failed';
      }
      return res;
    })
    .catch((err) => {
      const msg = String(err?.message || err);
      cleanupFailed = true;
      cleanupError = cleanupError || msg;
      return { ok: false, error: msg };
    });
  pendingCleanups.push(p);
  return p;
}

function closeCancelServer() {
  if (!cancelServer) return;
  try { cancelServer.close(); } catch {}
  cancelServer = null;
}

// Register signal handlers BEFORE reading stdin or spawning worker gate!
const handleAbortSignal = async () => {
  if (cancelled) return;
  cancelled = true;
  if (workerPgid) {
    await runTrackedTerminate(workerPgid, 1200);
  }
};
process.on('SIGTERM', handleAbortSignal);
process.on('SIGINT', handleAbortSignal);
process.on('SIGBREAK', handleAbortSignal);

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

if (IS_WIN && attemptId) {
  cancelServer = net.createServer((conn) => {
    conn.destroy();
    void handleAbortSignal();
  });
  cancelServer.on('error', () => {});
  try {
    cancelServer.listen(getCancelPipePath(attemptId));
    cancelServer.unref();
  } catch {
    cancelServer = null;
  }
}

const supervisorLstart = getProcessStartId(process.pid);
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
  // Spawn detached PGID-leader startup barrier (Node native IPC channel):
  // Real provider binary CANNOT start until supervisor persists worker_pgid + worker_lstart to meta.json
  // and explicitly sends the GO command over IPC!
  const gateEnv = (process.versions.electron || process.env.ELECTRON_RUN_AS_NODE)
    ? { ...safeEnv, ELECTRON_RUN_AS_NODE: '1' }
    : safeEnv;
  gate = spawn(
    process.execPath,
    ['--no-warnings', WORKER_GATE_SCRIPT, `--attempt-id=${attemptId}`],
    {
      cwd,
      env: gateEnv,
      detached: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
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
    cleanup_failed: false,
    cleanup_error: null,
    stdout_lines: 0,
    events_bytes: 0,
    events_sha256: eventsHasher.digest('hex'),
    events_write_error: null,
    stderr_tail: '',
    finished_at: Date.now(),
  });
  writeJsonAtomic(receiptPath, errReceipt);
  closeCancelServer();
  process.exit(0);
}

workerPgid = gate.pid || null;
const workerLstart = workerPgid ? getProcessStartId(workerPgid) : null;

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

// Optional deterministic test hook: abort before releasing gate to prove provider NEVER starts!
const abortBeforeGate = process.env.AGENT_POD_TEST_ABORT_BEFORE_GATE === '1';

if (cancelled || abortBeforeGate || !workerPgid || !workerLstart) {
  // Disconnect IPC WITHOUT sending GO -> worker_gate exits cleanly without ever spawning provider!
  if (gate.connected) {
    try { gate.disconnect(); } catch {}
  }
  gate.stdin.end();
  if (abortBeforeGate) {
    closeCancelServer();
    process.exit(99);
  }
} else {
  try {
    gate.send({ go: true, cmd, args, cwd }, () => {});
  } catch {}
  if (typeof stdinPrompt === 'string' && stdinPrompt.length > 0) {
    gate.stdin.on('error', () => {});
    gate.stdin.write(stdinPrompt);
  }
  gate.stdin.end();
}

const timeoutTimer = setTimeout(async () => {
  timedOut = true;
  await runTrackedTerminate(workerPgid, 1200);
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
    void runTrackedTerminate(workerPgid, 400);
    return;
  }
  stdoutLineCount += 1;
  const serialized = JSON.stringify({ ts: Date.now(), seq: stdoutLineCount, raw: line }) + '\n';
  const lineBytes = Buffer.byteLength(serialized, 'utf8');
  if (eventsBytes + lineBytes > MAX_EVENTS_FILE_BYTES) {
    eventsOverflow = true;
    eventsWriteError = `Events stream exceeded ${MAX_EVENTS_FILE_BYTES} bytes hard cap`;
    void runTrackedTerminate(workerPgid, 400);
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
      void runTrackedTerminate(workerPgid, 400);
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
  let done = false;
  const finish = (res) => {
    if (done) return;
    done = true;
    resolve(res);
  };
  gate.on('error', (err) => {
    finish({ code: -1, signal: null, spawnError: String(err?.message || err) });
  });
  gate.on('exit', (code, signal) => {
    finish({ code: code ?? -1, signal: signal || null, spawnError: null });
  });
});

clearTimeout(timeoutTimer);
if (!stdoutClosed) {
  let drainTimer;
  await Promise.race([
    stdoutEndPromise,
    new Promise((resolve) => {
      drainTimer = setTimeout(resolve, 1500);
    }),
  ]);
  clearTimeout(drainTimer);
  if (!stdoutClosed) {
    try { gate.stdout.destroy(); } catch {}
    try { gate.stderr.destroy(); } catch {}
  }
}

if (isPgidAlive(workerPgid) || !stdoutClosed) {
  await runTrackedTerminate(workerPgid, 500);
  if (IS_WIN && !stdoutClosed) {
    cleanupFailed = true;
    cleanupError = cleanupError || 'Inherited stdout pipe remained open after worker exit (surviving descendant suspected)';
  }
}

if (pendingCleanups.length > 0) {
  await Promise.allSettled(pendingCleanups);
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
  cleanup_failed: cleanupFailed,
  cleanup_error: cleanupError,
  stdout_lines: stdoutLineCount,
  events_bytes: eventsBytes,
  events_sha256: eventsHasher.digest('hex'),
  events_write_error: eventsWriteError,
  stderr_tail: stderrTail.slice(-4096),
  finished_at: Date.now(),
};

const signedReceipt = signSupervisorReceipt(receiptHmacKey, unsignedReceipt);
writeJsonAtomic(receiptPath, signedReceipt);
closeCancelServer();
process.exit(0);
