import { mkdirSync, existsSync, lstatSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, parse } from 'node:path';
import { homedir, tmpdir, userInfo } from 'node:os';
import {
  IS_WIN,
  canonicalPath,
  pathCompareKey,
  isSubpathOrEqual,
  chmodSafe,
  renameSyncWithRetry,
} from './platform.mjs';

export { isSubpathOrEqual };

function assertDirNotSymlink(dirPath) {
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error(`SYMLINK_FORBIDDEN: data path is not a real directory: ${dirPath}`), {
      code: 'SYMLINK_FORBIDDEN',
    });
  }
}

export function resolveDataPaths(overrideDataDir) {
  const rawDataRoot = resolve(
    overrideDataDir || process.env.AGENT_POD_DATA_DIR || join(homedir(), 'PersonalBots')
  );
  mkdirSync(rawDataRoot, { recursive: true });
  assertDirNotSymlink(rawDataRoot);
  const dataRoot = canonicalPath(rawDataRoot);

  const runtimeDir = join(dataRoot, '.runtime');
  const locksDir = join(runtimeDir, 'locks');
  const runsDir = join(runtimeDir, 'runs');
  const logsDir = join(runtimeDir, 'logs');
  const tmpDir = join(runtimeDir, 'tmp');
  const fsTxnDir = join(runtimeDir, 'fs_txn');
  const groupFsTxnDir = join(runtimeDir, 'group_fs_txn');
  const botsDir = join(dataRoot, 'bots');
  const groupsDir = join(dataRoot, 'groups');

  for (const dir of [botsDir, groupsDir]) {
    mkdirSync(dir, { recursive: true });
    assertDirNotSymlink(dir);
  }
  for (const privDir of [runtimeDir, locksDir, runsDir, logsDir, tmpDir, fsTxnDir, groupFsTxnDir]) {
    mkdirSync(privDir, { recursive: true, mode: 0o700 });
    assertDirNotSymlink(privDir);
    chmodSafe(privDir, 0o700);
  }

  let safeDefaultSocketPath;
  if (IS_WIN) {
    let username = process.env.USERNAME || '';
    try { username = userInfo().username || username; } catch {}
    const pipeHash = createHash('sha256')
      .update(`${username.toLowerCase()}\0${pathCompareKey(dataRoot)}`)
      .digest('hex')
      .slice(0, 16);
    safeDefaultSocketPath = `\\\\.\\pipe\\agent-pod-${pipeHash}`;
  } else {
    const defaultSocketPath = join(runtimeDir, 'hub.sock');
    // macOS sockaddr_un.sun_path hard limit is 104 bytes (103 + NUL). Keep ~/.runtime/hub.sock whenever it fits;
    // for deeply nested paths (e.g. automated tests), derive a short deterministic path inside user-private tmpdir().
    safeDefaultSocketPath = Buffer.byteLength(defaultSocketPath, 'utf8') <= 100
      ? defaultSocketPath
      : join(tmpdir(), `ap-${createHash('sha256').update(runtimeDir).digest('hex').slice(0, 12)}.s`);
  }

  return {
    dataRoot,
    runtimeDir,
    locksDir,
    runsDir,
    logsDir,
    tmpDir,
    fsTxnDir,
    groupFsTxnDir,
    botsDir,
    groupsDir,
    dbPath: join(runtimeDir, 'state.sqlite'),
    lockDbPath: join(locksDir, 'hub_singleton.lock.db'),
    socketPath: process.env.AGENT_POD_SOCKET_PATH || safeDefaultSocketPath,
    trustedWorkspacesPath: join(runtimeDir, 'trusted_workspaces.json'),
    // Role-separated 0600 tokens: prevents MCP server from minting tickets or claiming admin privileges!
    adminTokenPath: join(runtimeDir, 'hub.admin.token'),
    hookTokenPath: join(runtimeDir, 'hub.hook.token'),
    mcpTokenPath: join(runtimeDir, 'hub.mcp.token'),
    receiptKeyPath: join(runtimeDir, 'receipt.key'),
    uiCapKeyPath: join(runtimeDir, 'ui_cap.key'),
    hubMetaPath: join(runtimeDir, 'hub.meta.json'),
  };
}

/**
 * Validates that a requested task `cwd` exists and does NOT point inside sensitive
 * credential roots, system directories, or Agent Pod's own private dataRoot.
 */
export function validateSafeWorkspaceCwd(rawCwd, dataPaths) {
  if (!rawCwd || typeof rawCwd !== 'string') {
    throw Object.assign(new Error('INVALID_WORKSPACE_CWD: cwd must be a non-empty string'), {
      code: 'FORBIDDEN_WORKSPACE_CWD',
    });
  }
  let realCwd;
  try {
    realpathSync(resolve(rawCwd));
    realCwd = canonicalPath(resolve(rawCwd));
  } catch {
    throw Object.assign(new Error(`INVALID_WORKSPACE_CWD: directory does not exist: ${rawCwd}`), {
      code: 'FORBIDDEN_WORKSPACE_CWD',
    });
  }

  const homeReal = canonicalPath(homedir());
  const dataReal = canonicalPath(dataPaths.dataRoot);
  const cwdRoot = parse(realCwd).root;

  if (
    realCwd === '/' ||
    (cwdRoot && pathCompareKey(realCwd) === pathCompareKey(cwdRoot)) ||
    pathCompareKey(realCwd) === pathCompareKey(homeReal)
  ) {
    throw Object.assign(new Error(`FORBIDDEN_WORKSPACE_CWD: refusing overly broad root directory "${realCwd}"`), {
      code: 'FORBIDDEN_WORKSPACE_CWD',
    });
  }

  const forbiddenPrefixes = [
    dataReal,
    join(homeReal, '.ssh'),
    join(homeReal, '.gnupg'),
    join(homeReal, '.aws'),
    join(homeReal, '.codex'),
    join(homeReal, '.omp'),
    join(homeReal, '.qoder'),
    join(homeReal, '.qoder-cn'),
    join(homeReal, '.codebuddy'),
    join(homeReal, '.gemini', 'config'),
    join(homeReal, '.gemini', 'antigravity', 'plugin_data'),
    '/etc',
    '/private/etc',
    '/System',
    '/Library',
  ];

  if (IS_WIN) {
    forbiddenPrefixes.push(
      process.env.SystemRoot || 'C:\\Windows',
      process.env.ProgramData || 'C:\\ProgramData',
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    );
    if (process.env.APPDATA) {
      forbiddenPrefixes.push(
        join(process.env.APPDATA, 'Microsoft', 'Protect'),
        join(process.env.APPDATA, 'Microsoft', 'Credentials'),
        join(process.env.APPDATA, 'Microsoft', 'Vault')
      );
    }
    if (process.env.LOCALAPPDATA) {
      forbiddenPrefixes.push(
        join(process.env.LOCALAPPDATA, 'Microsoft', 'Credentials'),
        join(process.env.LOCALAPPDATA, 'Microsoft', 'Vault'),
        join(process.env.LOCALAPPDATA, 'Microsoft', 'Protect')
      );
    }
  }

  for (const prefix of forbiddenPrefixes) {
    if (!prefix) continue;
    let realPrefix = prefix;
    try {
      if (existsSync(prefix)) realPrefix = canonicalPath(prefix);
    } catch {}
    if (isSubpathOrEqual(realCwd, realPrefix)) {
      throw Object.assign(
        new Error(`FORBIDDEN_WORKSPACE_CWD: workspace "${realCwd}" overlaps protected directory "${realPrefix}"`),
        { code: 'FORBIDDEN_WORKSPACE_CWD' }
      );
    }
  }

  return realCwd;
}

/**
 * Loads local-admin-approved additional workspace roots from `0600` trusted_workspaces.json.
 * MCP / LLM roles have ZERO write access to this list.
 */
export function loadAdminTrustedWorkspaces(dataPaths) {
  if (!dataPaths?.trustedWorkspacesPath || !existsSync(dataPaths.trustedWorkspacesPath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(dataPaths.trustedWorkspacesPath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const safe = [];
    for (const entry of parsed) {
      try {
        safe.push(validateSafeWorkspaceCwd(entry, dataPaths));
      } catch {}
    }
    return [...new Set(safe)];
  } catch {
    return [];
  }
}

export function saveAdminTrustedWorkspaces(dataPaths, rawRoots) {
  const safe = [];
  for (const entry of rawRoots || []) {
    safe.push(validateSafeWorkspaceCwd(entry, dataPaths));
  }
  const unique = [];
  const seen = new Set();
  for (const p of safe) {
    const key = pathCompareKey(p);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(p);
    }
  }
  const tmp = `${dataPaths.trustedWorkspacesPath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(unique, null, 2) + '\n', { mode: 0o600 });
  renameSyncWithRetry(tmp, dataPaths.trustedWorkspacesPath);
  chmodSafe(dataPaths.trustedWorkspacesPath, 0o600);
  return unique;
}

/**
 * Enforces BOTH:
 *   1) requestedRealCwd ∩ protectedRoots = ∅  (validateSafeWorkspaceCwd)
 *   2) requestedRealCwd ⊆ trustedWorkspaceRoots (from host PreToolUse + admin whitelist)
 * Fails closed (`UNTRUSTED_WORKSPACE_CWD`) whenever no trusted root authorizes `requestedRealCwd`.
 */
export function validateAuthorizedWorkspaceCwd(rawCwd, dataPaths, trustedWorkspaceRoots = []) {
  const realCwd = validateSafeWorkspaceCwd(rawCwd, dataPaths);
  const safeTrustedRoots = [];
  for (const r of trustedWorkspaceRoots || []) {
    if (typeof r !== 'string' || !r.trim()) continue;
    try {
      safeTrustedRoots.push(validateSafeWorkspaceCwd(r, dataPaths));
    } catch {}
  }
  if (safeTrustedRoots.length === 0 || !safeTrustedRoots.some((root) => isSubpathOrEqual(realCwd, root))) {
    throw Object.assign(
      new Error(
        `UNTRUSTED_WORKSPACE_CWD: "${realCwd}" is outside trusted host/admin workspace roots. Add it via "agent-pod.mjs workspaces add <path>" if intended.`
      ),
      { code: 'UNTRUSTED_WORKSPACE_CWD' }
    );
  }
  return realCwd;
}
