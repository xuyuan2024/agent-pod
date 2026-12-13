import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync, renameSync, mkdirSync, chmodSync } from 'node:fs';
import readline from 'node:readline';
import { buildSafeChildEnv } from './adapters/base.mjs';
import { sha256Hex, signSupervisorReceipt } from './crypto.mjs';

function isPgidAlive(pgid) {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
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

// Read launch configuration from stdin pipe (keeps HMAC secret out of argv / ps!)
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
const safeEnv = buildSafeChildEnv({ runTmpDir, extraEnv });

let timedOut = false;
let cancelled = false;
let workerPgid = null;
let stdoutLineCount = 0;
let stderrTail = '';
let stdoutDigestBuf = '';

const child = spawn(cmd, args, {
  cwd,
  env: safeEnv,
  detached: true, // Assigns a dedicated PGID = child.pid so tree-kill never kills this supervisor before writing receipt!
  stdio: ['pipe', 'pipe', 'pipe'],
});

workerPgid = child.pid;

writeJsonAtomic(metaPath, {
  task_id: taskId,
  run_id: runId,
  attempt_id: attemptId,
  provider,
  supervisor_pid: process.pid,
  worker_pgid: workerPgid,
  started_at: Date.now(),
});

const handleAbortSignal = async () => {
  if (cancelled) return;
  cancelled = true;
  await terminateProcessGroup(workerPgid, 1200);
};

process.on('SIGTERM', handleAbortSignal);
process.on('SIGINT', handleAbortSignal);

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
rl.on('line', (line) => {
  stdoutLineCount += 1;
  if (stdoutDigestBuf.length < 2 * 1024 * 1024) {
    stdoutDigestBuf += line + '\n';
  }
  try {
    appendFileSync(
      eventsPath,
      JSON.stringify({ ts: Date.now(), seq: stdoutLineCount, raw: line }) + '\n',
      { mode: 0o600 }
    );
  } catch {}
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
// Ensure no residual grandchildren remain in workerPgid after main child exits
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
  exit_code: exitResult.code,
  signal: exitResult.signal,
  spawn_error: exitResult.spawnError,
  timed_out: timedOut,
  cancelled,
  stdout_lines: stdoutLineCount,
  output_sha256: sha256Hex(stdoutDigestBuf),
  stderr_tail: stderrTail.slice(-4096),
  finished_at: Date.now(),
};

const signedReceipt = signSupervisorReceipt(receiptHmacKey, unsignedReceipt);
writeJsonAtomic(receiptPath, signedReceipt);
process.exit(0);
