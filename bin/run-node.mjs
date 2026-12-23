#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIN_MAJOR = 22;
const MIN_MINOR = 13;

async function canImportSqliteInProcess() {
  try {
    await import('node:sqlite');
    return true;
  } catch {
    return false;
  }
}

function collectNodeCandidates() {
  const isWin = process.platform === 'win32';
  const exe = isWin ? 'node.exe' : 'node';
  const candidates = [];

  if (isWin) {
    if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'nodejs', exe));
    if (process.env.NVM_SYMLINK) candidates.push(join(process.env.NVM_SYMLINK, exe));
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', exe));
    candidates.push(join(homedir(), 'scoop', 'shims', exe));
    if (process.env.VOLTA_HOME) candidates.push(join(process.env.VOLTA_HOME, 'bin', exe));
  } else {
    candidates.push(
      '/opt/homebrew/opt/node@22/bin/node',
      '/opt/homebrew/bin/node',
      '/usr/local/opt/node@22/bin/node',
      '/usr/local/bin/node',
      join(homedir(), '.local', 'bin', 'node')
    );
  }

  for (const dir of String(process.env.PATH || '').split(delimiter)) {
    if (dir) candidates.push(join(dir, exe));
  }

  const seen = new Set();
  const currentKey = isWin ? process.execPath.toLowerCase() : process.execPath;
  seen.add(currentKey);

  const unique = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = isWin ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        unique.push(candidate);
      }
    } catch {}
  }
  return unique;
}

function buildCleanNodeEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (typeof env.NODE_OPTIONS === 'string' && env.NODE_OPTIONS.includes('sidecar_sdk')) {
    delete env.NODE_OPTIONS;
  }
  return env;
}

function findSupportedNode() {
  const probeEnv = buildCleanNodeEnv();
  const probeScript = 'import("node:sqlite").then(()=>process.stdout.write(process.versions.electron?"":"OK")).catch(()=>process.exit(1))';
  for (const candidate of collectNodeCandidates()) {
    const res = spawnSync(candidate, ['--no-warnings', '-e', probeScript], {
      encoding: 'utf8',
      env: probeEnv,
      timeout: 3000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout.trim() === 'OK') {
      return candidate;
    }
  }
  return null;
}

const [targetArg, ...restArgs] = process.argv.slice(2);
if (!targetArg) {
  console.error('Usage: node bin/run-node.mjs <script.mjs> [...args]');
  process.exit(2);
}

const resolvedTarget = resolve(targetArg);
const isElectronHost = Boolean(process.versions.electron || process.env.ELECTRON_RUN_AS_NODE);

if (!isElectronHost && await canImportSqliteInProcess()) {
  process.argv = [process.execPath, resolvedTarget, ...restArgs];
  await import(pathToFileURL(resolvedTarget).href);
} else {
  const nodeBin = findSupportedNode();
  if (!nodeBin && await canImportSqliteInProcess()) {
    // Fallback when no standalone Node with unflagged node:sqlite is installed,
    // but the bundled Electron Node runtime can import node:sqlite cleanly.
    process.argv = [process.execPath, resolvedTarget, ...restArgs];
    await import(pathToFileURL(resolvedTarget).href);
  } else if (!nodeBin) {
    console.error(
      `agent-pod: Node.js >= ${MIN_MAJOR}.${MIN_MINOR}.0 (with unflagged built-in node:sqlite) not found (running ${process.versions.node}).`
    );
    process.exit(1);
  } else {
    const child = spawn(nodeBin, ['--no-warnings', resolvedTarget, ...restArgs], {
      env: buildCleanNodeEnv(),
      stdio: 'inherit',
      windowsHide: true,
    });

    const forward = (sig) => {
      try { child.kill(sig); } catch {}
    };
    process.on('SIGINT', () => forward('SIGINT'));
    process.on('SIGTERM', () => forward('SIGTERM'));
    if (process.platform === 'win32') {
      process.on('SIGBREAK', () => forward('SIGBREAK'));
    }

    child.on('error', (err) => {
      console.error(`agent-pod: failed to launch ${nodeBin}: ${err.message}`);
      process.exit(1);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        try { process.kill(process.pid, signal); } catch { process.exit(1); }
        return;
      }
      process.exit(code ?? 1);
    });
  }
}
