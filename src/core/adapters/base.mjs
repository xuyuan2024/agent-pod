import { execFile } from 'node:child_process';
import { existsSync, accessSync, constants, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, win32 as win32Path } from 'node:path';
import { homedir, release as osRelease } from 'node:os';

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

const ALLOWED_WIN32_HOST_ENV_KEYS = [
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PATHEXT',
  'USERNAME',
  'HOMEDRIVE',
  'HOMEPATH',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'SystemDrive',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
];

const ALLOWED_PROVIDER_EXTRA_KEYS = new Set([
  'CODEX_HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
]);

const ALLOWED_DARWIN_PATH_PREPENDS = new Set([
  '/Library/Developer/CommandLineTools/usr/bin',
]);

const WIN32_EXEC_EXTS = ['.exe', '.cmd', '.bat', '.com'];

function getEnvValue(env, key, isWin) {
  if (!env || typeof env !== 'object') return undefined;
  const direct = env[key];
  if (typeof direct === 'string' && direct.length > 0) return direct;
  if (!isWin) return undefined;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.length > 0) {
      return v;
    }
  }
  return undefined;
}

export function isWindowsBuildAtLeast(minBuild, releaseStr = osRelease()) {
  const [major = 0, minor = 0, build = 0] = String(releaseStr || '')
    .split('.')
    .map(part => Number.parseInt(part, 10) || 0);
  return major > 10 || (major === 10 && (minor > 0 || build >= minBuild));
}

export function getStandardBinDirs({
  platform = process.platform,
  env = process.env,
  homedirFn = homedir,
} = {}) {
  const home = homedirFn();
  if (platform !== 'win32') {
    return [
      '/opt/homebrew/opt/node@22/bin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(home, '.local', 'bin'),
      join(home, '.bun', 'bin'),
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ];
  }
  const pjoin = process.platform === 'win32' ? join : win32Path.join;
  const userProfile = getEnvValue(env, 'USERPROFILE', true) || home;
  const appData = getEnvValue(env, 'APPDATA', true) || pjoin(userProfile, 'AppData', 'Roaming');
  const localAppData = getEnvValue(env, 'LOCALAPPDATA', true) || pjoin(userProfile, 'AppData', 'Local');
  const programData = getEnvValue(env, 'ProgramData', true) || 'C:\\ProgramData';
  const programFiles = getEnvValue(env, 'ProgramFiles', true) || 'C:\\Program Files';
  const programFiles86 = getEnvValue(env, 'ProgramFiles(x86)', true) || 'C:\\Program Files (x86)';
  const systemRoot = getEnvValue(env, 'SystemRoot', true) || getEnvValue(env, 'WINDIR', true) || 'C:\\Windows';
  const nvmSymlink = getEnvValue(env, 'NVM_SYMLINK', true);
  const voltaHome = getEnvValue(env, 'VOLTA_HOME', true) || pjoin(localAppData, 'Volta');
  const pnpmHome = getEnvValue(env, 'PNPM_HOME', true);

  const rawDirs = [
    pjoin(appData, 'npm'),
    ...(pnpmHome ? [pnpmHome] : []),
    pjoin(localAppData, 'pnpm'),
    pjoin(localAppData, 'agy', 'bin'),
    pjoin(localAppData, 'omp'),
    pjoin(userProfile, '.local', 'bin'),
    pjoin(userProfile, '.bun', 'bin'),
    pjoin(userProfile, '.cargo', 'bin'),
    pjoin(userProfile, 'scoop', 'shims'),
    pjoin(voltaHome, 'bin'),
    ...(nvmSymlink ? [nvmSymlink] : []),
    pjoin(localAppData, 'Programs', 'nodejs'),
    pjoin(programData, 'chocolatey', 'bin'),
    pjoin(programFiles, 'nodejs'),
    pjoin(programFiles, 'Git', 'cmd'),
    pjoin(programFiles86, 'Git', 'cmd'),
    pjoin(systemRoot, 'System32'),
    systemRoot,
    pjoin(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
  ];
  const seen = new Set();
  const deduped = [];
  for (const d of rawDirs) {
    const key = d.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(d);
    }
  }
  return deduped;
}

function getAllowedPathPrepends(platform, env) {
  if (platform === 'darwin') return ALLOWED_DARWIN_PATH_PREPENDS;
  if (platform === 'win32') {
    const pjoin = process.platform === 'win32' ? join : win32Path.join;
    const pf = getEnvValue(env, 'ProgramFiles', true) || 'C:\\Program Files';
    const pf86 = getEnvValue(env, 'ProgramFiles(x86)', true) || 'C:\\Program Files (x86)';
    return new Set([
      pjoin(pf, 'Git', 'cmd').toLowerCase(),
      pjoin(pf86, 'Git', 'cmd').toLowerCase(),
    ]);
  }
  return new Set();
}

export function buildSafeChildEnv({
  runTmpDir,
  extraEnv = {},
  pathPrepend = [],
  includeProxyEnv = false,
  platform = process.platform,
  env = process.env,
  homedirFn = homedir,
} = {}) {
  const isWin = platform === 'win32';
  const clean = {};
  const allowedKeys = isWin
    ? [...ALLOWED_HOST_ENV_KEYS, ...ALLOWED_WIN32_HOST_ENV_KEYS]
    : ALLOWED_HOST_ENV_KEYS;
  for (const key of allowedKeys) {
    const val = getEnvValue(env, key, isWin);
    if (typeof val === 'string' && val.length > 0) {
      clean[key] = val;
    }
  }
  if (isWin && !clean.SystemRoot && clean.WINDIR) {
    clean.SystemRoot = clean.WINDIR;
  }
  if (includeProxyEnv) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
      if (isWin) {
        const val = getEnvValue(env, key, true);
        if (val) clean[key] = val;
      } else {
        for (const name of [key, key.toLowerCase()]) {
          if (env[name]) clean[name] = env[name];
        }
      }
    }
  }
  if (isWin) {
    const home = clean.USERPROFILE || clean.HOME || homedirFn();
    clean.USERPROFILE = home;
    clean.HOME = clean.HOME || home;
    clean.PATHEXT = clean.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  } else {
    clean.HOME = clean.HOME || homedirFn();
  }

  const dirs = getStandardBinDirs({ platform, env, homedirFn });
  if (Array.isArray(pathPrepend) && pathPrepend.length > 0) {
    const allowedPrepends = getAllowedPathPrepends(platform, env);
    const validated = [];
    for (const d of pathPrepend) {
      const s = String(d || '');
      const checkKey = isWin ? s.toLowerCase() : s;
      if (!allowedPrepends.has(checkKey)) {
        throw new Error(`Refusing unapproved pathPrepend entry "${s}" for external agent`);
      }
      const alreadyPresent = isWin
        ? dirs.some(existing => existing.toLowerCase() === checkKey)
        : dirs.includes(s);
      if (!alreadyPresent) validated.push(s);
    }
    if (validated.length > 0) {
      const anchorIdx = isWin
        ? dirs.findIndex(d => d.toLowerCase().endsWith('\\system32'))
        : dirs.indexOf('/usr/bin');
      if (anchorIdx >= 0) {
        dirs.splice(anchorIdx, 0, ...validated);
      } else {
        dirs.push(...validated);
      }
    }
  }
  clean.PATH = dirs.join(isWin ? ';' : ':');
  clean.TERM = 'dumb';
  clean.NO_COLOR = '1';
  if (runTmpDir) {
    clean.TMPDIR = runTmpDir;
    if (isWin) {
      clean.TEMP = runTmpDir;
      clean.TMP = runTmpDir;
    }
  }
  const expectedNullGitConfig = isWin ? 'NUL' : '/dev/null';
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (!ALLOWED_PROVIDER_EXTRA_KEYS.has(k)) {
      throw new Error(`Refusing unapproved extraEnv variable "${k}" for external agent`);
    }
    const strVal = String(v);
    if (k === 'GIT_CONFIG_GLOBAL' && strVal !== expectedNullGitConfig) {
      throw new Error(`Refusing non-null GIT_CONFIG_GLOBAL "${strVal}" for external agent`);
    }
    if (k === 'GIT_CONFIG_NOSYSTEM' && strVal !== '1') {
      throw new Error(`Refusing invalid GIT_CONFIG_NOSYSTEM "${strVal}" for external agent`);
    }
    clean[k] = strVal;
  }
  return clean;
}

function isFileSafe(candidate, existsSyncFn = existsSync, statSyncFn = statSync) {
  if (!existsSyncFn(candidate)) return false;
  try {
    return statSyncFn(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveExecutable(binaryName, {
  platform = process.platform,
  env = process.env,
  pathDirs = null,
  homedirFn = homedir,
} = {}) {
  const isWin = platform === 'win32';
  const dirs = Array.isArray(pathDirs) ? pathDirs : getStandardBinDirs({ platform, env, homedirFn });
  if (isWin) {
    const lowerName = String(binaryName || '').toLowerCase();
    const hasWinExt = WIN32_EXEC_EXTS.some(ext => lowerName.endsWith(ext));
    const names = hasWinExt ? [binaryName] : WIN32_EXEC_EXTS.map(ext => `${binaryName}${ext}`);
    for (const dir of dirs) {
      for (const name of names) {
        const candidate = join(dir, name);
        if (isFileSafe(candidate)) {
          return candidate;
        }
      }
    }
    return null;
  }
  for (const dir of dirs) {
    const candidate = join(dir, binaryName);
    if (isFileSafe(candidate)) {
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

function normalizeShimRelative(rawPath, shimDir) {
  const cleaned = rawPath.trim().replace(/^"(.*)"$/, '$1');
  if (!cleaned) return null;
  const dp0Match = cleaned.match(/^%(?:~dp0|dp0%)[\\/]*(.*)$/i);
  if (dp0Match) {
    const rel = process.platform === 'win32'
      ? dp0Match[1]
      : dp0Match[1].replace(/\\/g, '/');
    return resolve(shimDir, rel);
  }
  return process.platform === 'win32' ? cleaned : cleaned.replace(/\\/g, '/');
}

function splitSimpleArgs(raw) {
  if (!raw || !raw.trim()) return [];
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    out.push(m[1] ?? m[2]);
  }
  return out;
}

function findOpencodeNativeExe(scriptPath, arch, existsSyncFn, statSyncFn) {
  const normalized = scriptPath.replace(/\\/g, '/');
  const pkgMatch = normalized.match(/^(.*\/node_modules\/)(?:opencode-ai|@opencode\/cli)\//i);
  if (!pkgMatch) return null;
  const pkgName = arch === 'arm64' ? 'opencode-windows-arm64' : 'opencode-windows-x64';
  const candidates = [
    join(pkgMatch[1], pkgName, 'bin', 'opencode.exe'),
    join(pkgMatch[1], 'opencode-ai', 'node_modules', pkgName, 'bin', 'opencode.exe'),
    join(pkgMatch[1], '@opencode', 'cli', 'node_modules', pkgName, 'bin', 'opencode.exe'),
  ];
  for (const exe of candidates) {
    if (isFileSafe(exe, existsSyncFn, statSyncFn)) return exe;
  }
  return null;
}

export function resolveNodeRuntime({
  platform = process.platform,
  nodeExecPath = null,
  isElectron = Boolean(process.versions?.electron),
  env = process.env,
  pathDirs = null,
  homedirFn = homedir,
  resolveExecutableFn = resolveExecutable,
} = {}) {
  if (nodeExecPath) return nodeExecPath;
  if (isElectron) {
    const nodeName = platform === 'win32' ? 'node.exe' : 'node';
    const standalone = resolveExecutableFn(nodeName, { platform, env, pathDirs, homedirFn });
    if (standalone && (platform !== 'win32' || /\.exe$/i.test(standalone))) {
      return standalone;
    }
  }
  return process.execPath;
}

export function resolveSpawnCommand(binaryPath, args = [], {
  platform = process.platform,
  nodeExecPath = null,
  isElectron = Boolean(process.versions?.electron),
  env = process.env,
  pathDirs = null,
  homedirFn = homedir,
  resolveExecutableFn = resolveExecutable,
  arch = process.arch,
  existsSyncFn = existsSync,
  readFileSyncFn = readFileSync,
  statSyncFn = statSync,
} = {}) {
  const argList = Array.isArray(args) ? [...args] : [];
  if (platform !== 'win32' || typeof binaryPath !== 'string' || !/\.(?:cmd|bat)$/i.test(binaryPath)) {
    return { cmd: binaryPath, args: argList };
  }

  let content;
  try {
    content = readFileSyncFn(binaryPath, 'utf8');
  } catch (err) {
    throw Object.assign(
      new Error(`UNSUPPORTED_CMD_SHIM: unable to read Windows batch shim "${binaryPath}": ${err?.message || err}`),
      { code: 'UNSUPPORTED_CMD_SHIM' }
    );
  }

  const shimDir = dirname(binaryPath);
  const lines = content.split(/\r?\n/);
  const candidateLines = lines.filter(line => line.includes('%*'));
  const searchLines = candidateLines.length > 0 ? candidateLines : lines;

  // 1) Standard npm/yarn/pnpm Node.js .cmd shims: "%_prog%" [nodeFlags...] "%dp0%\node_modules\...\cli.js" %*
  const nodeShimRe = /(?:^|[&\s|@])(?:"%_prog%"|"%~dp0[\\/]?node\.exe"|"%dp0%[\\/]?node\.exe"|\bnode(?:\.exe)?)\s+((?:--?[A-Za-z0-9_=-]+\s+)*)(?:"([^"\r\n]+)"|([^\s"\r\n]+))\s+%\*/i;
  for (const line of searchLines) {
    const m = line.match(nodeShimRe);
    if (!m) continue;
    const nodeFlags = splitSimpleArgs(m[1]);
    const rawTarget = m[2] ?? m[3];
    const target = normalizeShimRelative(rawTarget, shimDir);
    if (target && isFileSafe(target, existsSyncFn, statSyncFn)) {
      const nativeOpencode = findOpencodeNativeExe(target, arch, existsSyncFn, statSyncFn);
      if (nativeOpencode) {
        return { cmd: nativeOpencode, args: argList };
      }
      const localNode = join(shimDir, 'node.exe');
      const nodeBin = isFileSafe(localNode, existsSyncFn, statSyncFn)
        ? localNode
        : resolveNodeRuntime({ platform, nodeExecPath, isElectron, env, pathDirs, homedirFn, resolveExecutableFn });
      return { cmd: nodeBin, args: [...nodeFlags, target, ...argList] };
    }
  }

  // 2) Direct .exe wrapper shims: "%dp0%\...\tool.exe" [extraFlags...] %*
  const exeShimRe = /(?:^|[&\s|@])(?:"([^"\r\n]+\.exe)"|([^\s"\r\n]+\.exe))(?:\s+([^%\r\n]*?))?\s+%\*/i;
  for (const line of searchLines) {
    const m = line.match(exeShimRe);
    if (!m) continue;
    const rawExe = m[1] ?? m[2];
    const extraFlags = splitSimpleArgs(m[3]);
    const exePath = normalizeShimRelative(rawExe, shimDir);
    if (exePath && isFileSafe(exePath, existsSyncFn, statSyncFn)) {
      return { cmd: exePath, args: [...extraFlags, ...argList] };
    }
  }

  throw Object.assign(
    new Error(`UNSUPPORTED_CMD_SHIM: cannot safely unwrap Windows batch shim "${binaryPath}" without shell execution`),
    { code: 'UNSUPPORTED_CMD_SHIM' }
  );
}

// Preserve nonzero exit codes for the Seatbelt checks that expect a denial.
export function execProbe(bin, args, options = {}) {
  return new Promise(resolvePromise => {
    let resolved;
    try {
      resolved = resolveSpawnCommand(bin, args);
    } catch (error) {
      resolvePromise({ stdout: '', stderr: String(error?.message || error), status: null, signal: null, error });
      return;
    }
    const child = execFile(resolved.cmd, resolved.args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      const error = err && typeof err.code !== 'number' ? err : null;
      resolvePromise({ stdout, stderr, status: err ? err.code : 0, signal: err?.signal ?? null, error });
    });
    child.stdin?.end();
  });
}
