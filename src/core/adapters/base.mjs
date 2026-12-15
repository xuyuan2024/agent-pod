import { execFile } from 'node:child_process';
import { existsSync, accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// Strict minimal environment allowlist (no arbitrary proxy overrides or host/plugin tokens)
const ALLOWED_HOST_ENV_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
];

const ALLOWED_PROVIDER_EXTRA_KEYS = new Set([
  'CODEX_HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
]);

const ALLOWED_PATH_PREPENDS = new Set([
  '/Library/Developer/CommandLineTools/usr/bin',
]);

const STANDARD_BIN_DIRS = [
  '/opt/homebrew/opt/node@22/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.bun', 'bin'),
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

export function buildSafeChildEnv({ runTmpDir, extraEnv = {}, pathPrepend = [], includeProxyEnv = false } = {}) {
  const clean = {};
  for (const key of ALLOWED_HOST_ENV_KEYS) {
    if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
      clean[key] = process.env[key];
    }
  }
  if (includeProxyEnv) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
      for (const name of [key, key.toLowerCase()]) {
        if (process.env[name]) clean[name] = process.env[name];
      }
    }
  }
  clean.HOME = clean.HOME || homedir();
  const dirs = [...STANDARD_BIN_DIRS];
  if (Array.isArray(pathPrepend) && pathPrepend.length > 0) {
    const validated = [];
    for (const d of pathPrepend) {
      const s = String(d || '');
      if (!ALLOWED_PATH_PREPENDS.has(s)) {
        throw new Error(`Refusing unapproved pathPrepend entry "${s}" for external agent`);
      }
      if (!dirs.includes(s)) validated.push(s);
    }
    const usrBinIdx = dirs.indexOf('/usr/bin');
    if (usrBinIdx >= 0) {
      dirs.splice(usrBinIdx, 0, ...validated);
    } else {
      dirs.push(...validated);
    }
  }
  clean.PATH = dirs.join(':');
  clean.TERM = 'dumb';
  clean.NO_COLOR = '1';
  if (runTmpDir) {
    clean.TMPDIR = runTmpDir;
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (!ALLOWED_PROVIDER_EXTRA_KEYS.has(k)) {
      throw new Error(`Refusing unapproved extraEnv variable "${k}" for external agent`);
    }
    const strVal = String(v);
    if (k === 'GIT_CONFIG_GLOBAL' && strVal !== '/dev/null') {
      throw new Error(`Refusing non-null GIT_CONFIG_GLOBAL "${strVal}" for external agent`);
    }
    if (k === 'GIT_CONFIG_NOSYSTEM' && strVal !== '1') {
      throw new Error(`Refusing invalid GIT_CONFIG_NOSYSTEM "${strVal}" for external agent`);
    }
    clean[k] = strVal;
  }
  return clean;
}

export function resolveExecutable(binaryName) {
  for (const dir of STANDARD_BIN_DIRS) {
    const candidate = join(dir, binaryName);
    if (existsSync(candidate)) {
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

// Preserve nonzero exit codes for the Seatbelt checks that expect a denial.
export function execProbe(bin, args, options) {
  return new Promise(resolve => {
    const child = execFile(bin, args, options, (err, stdout, stderr) => {
      const error = err && typeof err.code !== 'number' ? err : null;
      resolve({ stdout, stderr, status: err ? err.code : 0, signal: err?.signal ?? null, error });
    });
    child.stdin?.end();
  });
}
