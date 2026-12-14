import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';

/**
 * PGID-leader startup barrier for external CLI workers (P1-05):
 * 1) Runs as detached PGID leader with `--attempt-id=<attemptId>` in argv so Hub can strictly verify identity.
 * 2) Blocks on control pipe fd 3 BEFORE launching the real provider binary.
 *    If supervisor dies before persisting `meta.json` (worker_pgid + worker_lstart), fd 3 hits EOF and this
 *    gate exits immediately without ever spawning the provider!
 * 3) Once supervisor sends `{ go: true, cmd, args, cwd }\n` on fd 3, spawns the provider in the SAME PGID,
 *    inheriting stdin/stdout/stderr directly, and remains alive as PGID leader until the provider terminates.
 */
const controlStream = createReadStream(null, { fd: 3, encoding: 'utf8' });

let controlBuf = '';
let launched = false;
let child = null;

function abortWithoutLaunch() {
  if (!launched) {
    process.exit(0);
  }
}

process.on('SIGTERM', () => {
  if (child && !child.killed) {
    try { child.kill('SIGTERM'); } catch {}
  } else {
    process.exit(143);
  }
});
process.on('SIGINT', () => {
  if (child && !child.killed) {
    try { child.kill('SIGINT'); } catch {}
  } else {
    process.exit(130);
  }
});

controlStream.on('data', (chunk) => {
  if (launched) return;
  controlBuf += chunk;
  const nl = controlBuf.indexOf('\n');
  if (nl === -1) return;

  const line = controlBuf.slice(0, nl).trim();
  launched = true;
  controlStream.destroy();

  let spec;
  try {
    spec = JSON.parse(line);
  } catch {
    process.exit(126);
  }
  if (!spec || !spec.go || typeof spec.cmd !== 'string' || !Array.isArray(spec.args)) {
    process.exit(0);
  }

  try {
    child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd || process.cwd(),
      env: process.env,
      detached: false,
      stdio: ['inherit', 'inherit', 'inherit'],
    });
  } catch (err) {
    process.stderr.write(`worker_gate spawn error: ${String(err?.message || err)}\n`);
    process.exit(127);
  }

  child.on('error', (err) => {
    process.stderr.write(`worker_gate child error: ${String(err?.message || err)}\n`);
    process.exit(127);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      try { process.kill(process.pid, signal); } catch {}
      process.exit(128);
    }
    process.exit(code ?? 1);
  });
});

controlStream.on('end', abortWithoutLaunch);
controlStream.on('error', abortWithoutLaunch);
