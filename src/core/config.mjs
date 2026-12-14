import { mkdirSync, chmodSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

export function resolveDataPaths(overrideDataDir) {
  const dataRoot = resolve(
    overrideDataDir || process.env.AGENT_POD_DATA_DIR || join(homedir(), 'PersonalBots')
  );
  const runtimeDir = join(dataRoot, '.runtime');
  const locksDir = join(runtimeDir, 'locks');
  const runsDir = join(runtimeDir, 'runs');
  const logsDir = join(runtimeDir, 'logs');
  const tmpDir = join(runtimeDir, 'tmp');
  const botsDir = join(dataRoot, 'bots');
  const groupsDir = join(dataRoot, 'groups');

  for (const dir of [dataRoot, botsDir, groupsDir]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const privDir of [runtimeDir, locksDir, runsDir, logsDir, tmpDir]) {
    mkdirSync(privDir, { recursive: true, mode: 0o700 });
    try { chmodSync(privDir, 0o700); } catch {}
  }

  return {
    dataRoot,
    runtimeDir,
    locksDir,
    runsDir,
    logsDir,
    tmpDir,
    botsDir,
    groupsDir,
    dbPath: join(runtimeDir, 'state.sqlite'),
    lockDbPath: join(locksDir, 'hub_singleton.lock.db'),
    socketPath: process.env.AGENT_POD_SOCKET_PATH || join(runtimeDir, 'hub.sock'),
    // Role-separated 0600 tokens: prevents MCP server from minting tickets or claiming admin privileges!
    adminTokenPath: join(runtimeDir, 'hub.admin.token'),
    hookTokenPath: join(runtimeDir, 'hub.hook.token'),
    mcpTokenPath: join(runtimeDir, 'hub.mcp.token'),
    receiptKeyPath: join(runtimeDir, 'receipt.key'),
    uiCapKeyPath: join(runtimeDir, 'ui_cap.key'),
    hubMetaPath: join(runtimeDir, 'hub.meta.json'),
  };
}

function isSubpathOrEqual(candidateReal, baseReal) {
  return candidateReal === baseReal || candidateReal.startsWith(baseReal + sep);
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
    realCwd = realpathSync(resolve(rawCwd));
  } catch {
    throw Object.assign(new Error(`INVALID_WORKSPACE_CWD: directory does not exist: ${rawCwd}`), {
      code: 'FORBIDDEN_WORKSPACE_CWD',
    });
  }

  const homeReal = realpathSync(homedir());
  const dataReal = realpathSync(dataPaths.dataRoot);

  if (realCwd === '/' || realCwd === homeReal) {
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

  for (const prefix of forbiddenPrefixes) {
    let realPrefix = prefix;
    try {
      if (existsSync(prefix)) realPrefix = realpathSync(prefix);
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
