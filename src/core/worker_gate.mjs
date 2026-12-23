import { spawn } from 'node:child_process';
import { pathCompareKey } from './platform.mjs';

/**
 * PGID-leader startup barrier for external CLI workers (P1-05):
 * 1) Runs as detached PGID leader with `--attempt-id=<attemptId>` in argv so Hub can strictly verify identity.
 * 2) Blocks on Node native IPC channel BEFORE launching the real provider binary.
 *    If supervisor dies before persisting `meta.json` (worker_pgid + worker_lstart), the IPC channel disconnects
 *    and this gate exits immediately without ever spawning the provider!
 * 3) Once supervisor sends `{ go: true, cmd, args, cwd }` over IPC, disconnects IPC, strips Node IPC env vars,
 *    spawns the provider inheriting stdin/stdout/stderr directly, and remains alive until the provider terminates.
 */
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
process.on('SIGBREAK', () => {
  if (child && !child.killed) {
    try { child.kill(); } catch {}
  } else {
    process.exit(143);
  }
});

process.on('message', (spec) => {
  if (launched) return;
  launched = true;
  if (process.connected) {
    try { process.disconnect(); } catch {}
  }

  if (!spec || typeof spec !== 'object' || !spec.go || typeof spec.cmd !== 'string' || !Array.isArray(spec.args)) {
    process.exit(0);
  }

  const childEnv = { ...process.env };
  delete childEnv.NODE_CHANNEL_FD;
  delete childEnv.NODE_CHANNEL_SERIALIZATION_MODE;
  if (pathCompareKey(spec.cmd) !== pathCompareKey(process.execPath)) {
    delete childEnv.ELECTRON_RUN_AS_NODE;
  }

  try {
    child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd || process.cwd(),
      env: childEnv,
      detached: false,
      windowsHide: true,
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

process.on('disconnect', abortWithoutLaunch);
if (!process.connected) {
  abortWithoutLaunch();
}
