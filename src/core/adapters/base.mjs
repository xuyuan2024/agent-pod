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
]);

const STANDARD_BIN_DIRS = [
  '/opt/homebrew/opt/node@22/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/Library/Developer/CommandLineTools/usr/bin',
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.bun', 'bin'),
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

export function buildSafeChildEnv({ runTmpDir, extraEnv = {} } = {}) {
  const clean = {};
  for (const key of ALLOWED_HOST_ENV_KEYS) {
    if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
      clean[key] = process.env[key];
    }
  }
  clean.HOME = clean.HOME || homedir();
  clean.PATH = STANDARD_BIN_DIRS.join(':');
  clean.TERM = 'dumb';
  clean.NO_COLOR = '1';
  // Prevent git from failing when $HOME is kernel-denied under macOS Seatbelt
  clean.GIT_CONFIG_GLOBAL = '/dev/null';
  clean.GIT_CONFIG_NOSYSTEM = '1';
  if (runTmpDir) {
    clean.TMPDIR = runTmpDir;
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (!ALLOWED_PROVIDER_EXTRA_KEYS.has(k)) {
      throw new Error(`Refusing unapproved extraEnv variable "${k}" for external agent`);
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
