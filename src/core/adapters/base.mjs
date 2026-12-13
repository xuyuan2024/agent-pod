import { existsSync, accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const ALLOWED_ENV_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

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

/**
 * Builds a minimal, sanitized environment for external CLI child processes.
 * Strips all ANTIGRAVITY_*, PLUGIN_*, AGENT_POD_* secrets and tokens.
 */
export function buildSafeChildEnv({ runTmpDir, extraEnv = {} } = {}) {
  const clean = {};
  for (const key of ALLOWED_ENV_KEYS) {
    if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
      clean[key] = process.env[key];
    }
  }
  clean.HOME = clean.HOME || homedir();
  clean.PATH = STANDARD_BIN_DIRS.join(':');
  clean.TERM = 'dumb';
  clean.NO_COLOR = '1';
  if (runTmpDir) {
    clean.TMPDIR = runTmpDir;
  }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (k.startsWith('ANTIGRAVITY_') || k.startsWith('AGENT_POD_')) {
      throw new Error(`Refusing to leak protected env var ${k} to external agent`);
    }
    clean[k] = String(v);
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
