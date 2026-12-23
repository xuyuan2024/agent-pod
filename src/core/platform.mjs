import {
  realpathSync,
  chmodSync,
  fchmodSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { resolve, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const IS_WIN = process.platform === 'win32';

const WIN_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const RETRYABLE_WIN_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function stripExtendedPathPrefix(p) {
  const s = String(p);
  if (s.startsWith('\\\\?\\UNC\\')) {
    return '\\\\' + s.slice(8);
  }
  if (s.startsWith('\\\\?\\')) {
    return s.slice(4);
  }
  return s;
}

export function canonicalPath(p) {
  if (typeof p !== 'string' || !p) return '';
  const resolved = resolve(p);
  try {
    const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
    return stripExtendedPathPrefix(fn(resolved));
  } catch {
    try {
      return stripExtendedPathPrefix(realpathSync(resolved));
    } catch {
      return stripExtendedPathPrefix(resolved);
    }
  }
}

export function pathCompareKey(p, { platform = process.platform } = {}) {
  const s = stripExtendedPathPrefix(String(p || ''));
  return platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s;
}

export function isSubpathOrEqual(candidate, base, { platform = process.platform } = {}) {
  if (typeof candidate !== 'string' || typeof base !== 'string' || !candidate || !base) {
    return false;
  }
  const win = platform === 'win32';
  const pathMod = win ? win32 : posix;
  const normalizeForCheck = (input) => {
    let s = stripExtendedPathPrefix(input);
    if (win) s = s.replace(/\//g, '\\');
    s = pathMod.normalize(s);
    const root = pathMod.parse(s).root;
    while (s.length > root.length && (s.endsWith(pathMod.sep) || (win && s.endsWith('/')))) {
      s = s.slice(0, -1);
    }
    return win ? s.toLowerCase() : s;
  };

  const normCand = normalizeForCheck(candidate);
  const normBase = normalizeForCheck(base);
  if (normCand === normBase) return true;

  const rel = pathMod.relative(normBase, normCand);
  if (!rel) return true;
  if (rel === '..' || rel.startsWith('..' + pathMod.sep) || pathMod.isAbsolute(rel)) {
    return false;
  }
  return true;
}

export function isWindowsPipePath(p) {
  return typeof p === 'string' && (p.startsWith('\\\\.\\pipe\\') || p.startsWith('\\\\?\\pipe\\'));
}

export function isDirectEntrypoint(importMetaUrl, argv1) {
  if (!importMetaUrl || !argv1) return false;
  try {
    const selfPath = canonicalPath(fileURLToPath(importMetaUrl));
    const entryPath = canonicalPath(resolve(argv1));
    return pathCompareKey(selfPath) === pathCompareKey(entryPath);
  } catch {
    return false;
  }
}

export function chmodSafe(filePath, mode) {
  if (IS_WIN) return;
  try {
    chmodSync(filePath, mode);
  } catch {}
}

export function fchmodSafe(fd, mode) {
  if (IS_WIN) return;
  try {
    fchmodSync(fd, mode);
  } catch {}
}

export function renameSyncWithRetry(src, dst, { maxRetries = 8, baseDelayMs = 15 } = {}) {
  if (!IS_WIN) {
    renameSync(src, dst);
    return;
  }
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_WIN_FS_CODES.has(err?.code) || attempt === maxRetries) {
        throw err;
      }
      const delayMs = Math.min(200, baseDelayMs * (attempt + 1));
      Atomics.wait(SLEEP_ARR, 0, 0, delayMs);
    }
  }
  throw lastErr;
}

export function rmSyncSafe(target, opts = {}) {
  const baseOpts = IS_WIN
    ? { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }
    : { recursive: true, force: true };
  rmSync(target, { ...baseOpts, ...opts });
}

export function isWindowsReservedBasename(name) {
  if (typeof name !== 'string') return false;
  return WIN_RESERVED_BASENAME_RE.test(name.trim());
}
