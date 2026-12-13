import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
    tokenPath: join(runtimeDir, 'hub.token'),
    receiptKeyPath: join(runtimeDir, 'receipt.key'),
    ticketKeyPath: join(runtimeDir, 'ticket.key'),
    hubMetaPath: join(runtimeDir, 'hub.meta.json'),
  };
}

export function isHubEnabledOrPresent(paths) {
  return existsSync(paths.socketPath) || existsSync(paths.hubMetaPath);
}
