import net from 'node:net';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, win32 as win32Path } from 'node:path';
import { IS_WIN } from './platform.mjs';

function getWinSystemRoot(env = process.env) {
  return env?.SystemRoot || env?.SYSTEMROOT || env?.WINDIR || env?.windir || 'C:\\Windows';
}

export function getWinPowerShellPath({
  platform = process.platform,
  env = process.env,
  existsSyncFn = existsSync,
} = {}) {
  const pjoin = platform === 'win32' && process.platform !== 'win32' ? win32Path.join : join;
  const candidate = pjoin(getWinSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSyncFn(candidate) ? candidate : 'powershell.exe';
}

export function getWinTaskkillPath({
  platform = process.platform,
  env = process.env,
  existsSyncFn = existsSync,
} = {}) {
  const pjoin = platform === 'win32' && process.platform !== 'win32' ? win32Path.join : join;
  const candidate = pjoin(getWinSystemRoot(env), 'System32', 'taskkill.exe');
  return existsSyncFn(candidate) ? candidate : 'taskkill';
}

export function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isPgidAlive(pgid) {
  if (!pgid || pgid <= 0) return false;
  if (IS_WIN) {
    return isPidAlive(pgid);
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function getPosixPsField(pid, field) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', `${field}=`], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

function getWin32ProcessInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const psScript = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue`,
    'if ($p) {',
    '  $d = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { "" }',
    '  $c = if ($p.CommandLine) { $p.CommandLine } else { "" }',
    '  "$d`t$c"',
    '}',
  ].join('; ');
  const psBin = getWinPowerShellPath();
  try {
    const out = execFileSync(
      psBin,
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    ).trim();
    if (out) {
      const tab = out.indexOf('\t');
      const startId = (tab === -1 ? out : out.slice(0, tab)).trim() || null;
      const commandLine = tab === -1 ? null : (out.slice(tab + 1).trim() || null);
      if (startId || commandLine) {
        return { startId, commandLine };
      }
    }
  } catch {}

  // Fast fallback via Get-Process StartTime if CIM/WMI is unavailable
  try {
    const out = execFileSync(
      psBin,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p -and $p.StartTime) { $p.StartTime.ToUniversalTime().ToString("o") }`,
      ],
      {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    ).trim();
    if (out) return { startId: out, commandLine: null };
  } catch {}
  return null;
}

export function getProcessInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (IS_WIN) {
    return getWin32ProcessInfo(pid);
  }
  const startId = getPosixPsField(pid, 'lstart');
  const commandLine = getPosixPsField(pid, 'command');
  if (!startId && !commandLine) return null;
  return { startId, commandLine };
}

export function getProcessStartId(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (IS_WIN) {
    return getWin32ProcessInfo(pid)?.startId ?? null;
  }
  return getPosixPsField(pid, 'lstart');
}

export function getProcessCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (IS_WIN) {
    return getWin32ProcessInfo(pid)?.commandLine ?? null;
  }
  return getPosixPsField(pid, 'command');
}

export function terminatePid(pid, signal = 'SIGTERM') {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, signal);
  } catch {}
}

export async function terminateProcessTree(pidOrPgid, graceMs = 1500) {
  if (!Number.isInteger(pidOrPgid) || pidOrPgid <= 0) return { ok: true };
  if (IS_WIN) {
    const taskkillBin = getWinTaskkillPath();
    const taskkillRes = await new Promise((resolve) => {
      execFile(
        taskkillBin,
        ['/PID', String(pidOrPgid), '/T', '/F'],
        { timeout: Math.max(3000, graceMs), windowsHide: true },
        (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })
      );
    });
    if (!taskkillRes.err) {
      return { ok: true };
    }
    const stderrLower = taskkillRes.stderr.toLowerCase();
    const alreadyGone =
      !isPidAlive(pidOrPgid) &&
      (taskkillRes.err.code === 128 || stderrLower.includes('not found') || stderrLower.includes('no running instance'));
    if (alreadyGone) {
      return { ok: true };
    }
    if (isPidAlive(pidOrPgid)) {
      terminatePid(pidOrPgid, 'SIGKILL');
    }
    const reason = (taskkillRes.stderr.trim() || String(taskkillRes.err.message || taskkillRes.err)).slice(0, 300);
    return { ok: false, error: `taskkill failed (descendant cleanup unverified): ${reason}` };
  }

  try {
    process.kill(-pidOrPgid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPgidAlive(pidOrPgid)) return { ok: true };
    await new Promise((r) => setTimeout(r, 80));
  }
  try {
    process.kill(-pidOrPgid, 'SIGKILL');
  } catch {}
  await new Promise((r) => setTimeout(r, 50));
  const alive = isPgidAlive(pidOrPgid);
  return alive ? { ok: false, error: `PGID ${pidOrPgid} remained alive after SIGKILL` } : { ok: true };
}

export function getCancelPipePath(attemptId) {
  return `\\\\.\\pipe\\agent-pod-cancel-${attemptId}`;
}

export function signalWinCancelPipe(attemptId, timeoutMs = 1000) {
  if (!IS_WIN || !attemptId) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const conn = net.createConnection(getCancelPipePath(attemptId));
    const timer = setTimeout(() => {
      conn.destroy();
      finish(false);
    }, timeoutMs);
    conn.once('connect', () => {
      conn.end('CANCEL\n', () => finish(true));
    });
    conn.once('error', () => finish(false));
  });
}
