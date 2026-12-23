import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { ScheduleManager, sendConversationMessage } from './scheduler.mjs';
import { StringDecoder } from 'node:string_decoder';
import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync,
  openSync, fstatSync, readSync, closeSync, realpathSync, mkdtempSync, readdirSync,
} from 'node:fs';
import { lstat as lstatAsync, open as openAsync, readlink as readlinkAsync } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  IS_WIN,
  canonicalPath,
  pathCompareKey,
  isWindowsPipePath,
  chmodSafe,
  rmSyncSafe,
} from './platform.mjs';
import {
  isPidAlive,
  isPgidAlive,
  getProcessInfo,
  terminatePid,
  terminateProcessTree,
  signalWinCancelPipe,
} from './proc.mjs';
import { truncateUtf8ByBytes } from './utf8.mjs';
import { resolveExecutable } from './adapters/base.mjs';

export { truncateUtf8ByBytes };

import {
  resolveDataPaths,
  validateSafeWorkspaceCwd,
  validateAuthorizedWorkspaceCwd,
  loadAdminTrustedWorkspaces,
  saveAdminTrustedWorkspaces,
  isSubpathOrEqual,
} from './config.mjs';
import { ExclusiveHubLock } from './lock.mjs';
import { openStateDb } from './db.mjs';
import {
  loadOrCreateSecret,
  verifySecretConstantTime,
  canonicalJson,
  sha256Hex,
  computeTicketArgsHash,
  verifySupervisorReceipt,
  mintUiReadToken,
  verifyUiReadToken,
} from './crypto.mjs';
import { AntigravityAdapter } from './adapters/antigravity.mjs';
import { CodexAdapter } from './adapters/codex.mjs';
import { ReadonlyCliAdapter } from './adapters/stream_json.mjs';
import { OmpAdapter } from './adapters/omp.mjs';
import { QoderAdapter } from './adapters/qoder.mjs';
import { CodeBuddyAdapter } from './adapters/codebuddy.mjs';
import { OpenCodeAdapter } from './adapters/opencode.mjs';
import { MockAdapter } from './adapters/mock.mjs';
import { BotManager, MAX_BOT_ASK_HOPS, MAX_BOT_ASKS_PER_ROOT } from './bots.mjs';
import {
  GroupManager,
  MAX_GROUP_MEMBERS,
  MAX_DEBATE_ROUNDS,
  MAX_AUTO_TURNS_CEILING,
  MAX_GROUP_TOTAL_RUNS,
} from './groups.mjs';
import {
  normalizeBotSlug,
  buildBotSystemPreamble,
  buildCrossBotAskPreamble,
  extractMentions,
  buildGroupSharedContextBlock,
  combineBotAndGroupPreamble,
} from './memory.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_SCRIPT = join(__dirname, 'supervisor.mjs');

const DEFAULT_GIT_BIN = (() => {
  if (IS_WIN) {
    const resolved = resolveExecutable('git');
    if (resolved) return resolved;
    const progGit = join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe');
    if (existsSync(progGit)) return progGit;
    return 'git.exe';
  }
  return existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
    ? '/Library/Developer/CommandLineTools/usr/bin/git'
    : '/usr/bin/git';
})();

const MAX_SOCKET_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_EVENTS_READ_BYTES = 9 * 1024 * 1024; // Hard 9 MiB read ceiling (above supervisor 8 MiB cap)
const MAX_CURSOR_REMAINDER_BYTES = 512 * 1024;
const MAX_CURSOR_ERRORS = 20;
const MAX_MEMBERS_PER_TASK = 6;
const MAX_CONCURRENT_ACTIVE_RUNS = 8;
const SNAPSHOT_PREVIEW_BYTE_BUDGET = 128 * 1024;
const THREAD_PAGE_BYTE_BUDGET = 128 * 1024;

export const MIN_TASK_TIMEOUT_MS = 5_000;
export const DEFAULT_TASK_TIMEOUT_MS = 600_000;
export const MAX_TASK_TIMEOUT_MS = 1_800_000;
export const DEFAULT_BOT_ASK_TIMEOUT_MS = 180_000;
export const MAX_BOT_ASK_TIMEOUT_MS = 600_000;

export function normalizeTaskTimeoutMs(raw, fallback = DEFAULT_TASK_TIMEOUT_MS, max = MAX_TASK_TIMEOUT_MS) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(MIN_TASK_TIMEOUT_MS, Math.floor(n))) : fallback;
}

const TERMINAL_TASK_STATES = new Set(['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED']);
const TERMINAL_RUN_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED']);

const SCHEDULE_RPCS = new Map([
  ['check_list', 'listChecks'],
  ['schedule_list', 'listSchedules'],
  ['schedule_get', 'getSchedule'],
  ['schedule_create', 'createSchedule'],
  ['schedule_update', 'updateSchedule'],
  ['schedule_pause', 'pauseSchedule'],
  ['schedule_resume', 'resumeSchedule'],
  ['schedule_delete', 'deleteSchedule'],
  ['schedule_run_now', 'runScheduleNow'],
  ['schedule_runs', 'listScheduleRuns'],
]);

const VALID_TICKET_ACTIONS = new Set([
  ...SCHEDULE_RPCS.keys(),
  'submit_task',
  'followup_task',
  'queue_followup_task',
  'cancel_task',
  'create_thread',
  'read_task',
  'list_threads',
  'read_thread',
  'workbench_overview',
  // Phase 2 Bot, Memory, Pinned Items, Inbox, and Cross-Bot Q&A
  'bot_list',
  'bot_get',
  'bot_create',
  'bot_update',
  'bot_memory_append',
  'bot_memory_forget',
  'bot_memory_revisions',
  'bot_memory_undo',
  'item_list',
  'item_add',
  'item_update',
  'item_delete',
  'inbox_list',
  'inbox_mark_read',
  'bot_ask',
  'bot_ask_audit_list',
  // Phase 3 Bot Group collaboration & continuous group chat
  'group_list',
  'group_get',
  'group_create',
  'group_update',
  'group_add_member',
  'group_remove_member',
  'group_memory_append',
  'group_memory_forget',
  'group_memory_revisions',
  'group_memory_undo',
  'group_send',
]);

const MUTATING_TICKET_ACTIONS = new Set([
  'schedule_create',
  'schedule_update',
  'schedule_pause',
  'schedule_resume',
  'schedule_delete',
  'schedule_run_now',
  'submit_task',
  'followup_task',
  'queue_followup_task',
  'cancel_task',
  'create_thread',
  'bot_create',
  'bot_update',
  'bot_memory_append',
  'bot_memory_forget',
  'bot_memory_undo',
  'item_add',
  'item_update',
  'item_delete',
  'inbox_mark_read',
  'bot_ask',
  'group_create',
  'group_update',
  'group_add_member',
  'group_remove_member',
  'group_memory_append',
  'group_memory_forget',
  'group_memory_undo',
  'group_send',
]);

/**
 * Fail-closed supervisor identity verification:
 * Requires exact `--attempt-id=<attemptId>` in command line AND matching start ID whenever expectedLstart is recorded.
 */
function isVerifiedSupervisorProcess(pid, attemptId, expectedLstart = null) {
  if (!pid || pid <= 1 || pid === process.pid || !attemptId) return false;
  if (!isPidAlive(pid)) return false;
  const info = getProcessInfo(pid);
  const cmdline = info?.commandLine || null;
  if (!cmdline || !cmdline.includes('supervisor.mjs') || !cmdline.includes(`--attempt-id=${attemptId}`)) {
    return false;
  }
  const actualLstart = info?.startId || null;
  if (!actualLstart) return false;
  if (expectedLstart && actualLstart !== expectedLstart) return false;
  return true;
}

/**
 * Strict fail-closed worker process-group identity verification (P1-05):
 * Uses the `worker_gate.mjs` PGID leader carrying `--attempt-id=<attemptId>` and `worker_lstart`.
 * Returns:
 *   - 'DEAD': PGID has no living processes
 *   - 'VERIFIED_ALIVE': PGID leader is alive with exact worker_lstart AND `--attempt-id=<attemptId>`
 *   - 'UNVERIFIED_ALIVE': PGID has living processes whose continuity with this Attempt cannot be proven
 *                         (missing lstart, dead leader, or recycled PID/PGID) -> NEVER blindly signal!
 */
function verifyWorkerPgidIdentity(pgid, attemptId, expectedWorkerLstart = null) {
  if (!pgid || pgid <= 1 || pgid === process.pid) {
    return { state: 'DEAD', reason: null };
  }
  if (!isPgidAlive(pgid)) {
    return { state: 'DEAD', reason: null };
  }
  if (!expectedWorkerLstart || !attemptId) {
    return {
      state: 'UNVERIFIED_ALIVE',
      reason: 'Missing expected worker_lstart or attempt_id; refusing to signal unverified PGID',
    };
  }
  if (!isPidAlive(pgid)) {
    return {
      state: 'UNVERIFIED_ALIVE',
      reason: `PGID ${pgid} leader exited while group still exists; continuity with attempt ${attemptId} cannot be proven`,
    };
  }
  const info = getProcessInfo(pgid);
  const actualLstart = info?.startId || null;
  const cmdline = info?.commandLine || null;
  if (
    !actualLstart ||
    actualLstart !== expectedWorkerLstart ||
    !cmdline ||
    !cmdline.includes('worker_gate.mjs') ||
    !cmdline.includes(`--attempt-id=${attemptId}`)
  ) {
    return {
      state: 'UNVERIFIED_ALIVE',
      reason: `PGID ${pgid} leader identity mismatch (lstart/cmdline does not match attempt ${attemptId})`,
    };
  }
  return { state: 'VERIFIED_ALIVE', reason: null };
}

async function fenceWorkerProcesses({
  supervisorPid,
  supervisorLstart = null,
  workerPgid,
  workerLstart = null,
  attemptId = null,
}) {
  const canKillSup = isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart);
  const pgCheck = verifyWorkerPgidIdentity(workerPgid, attemptId, workerLstart);
  const canKillPgid = pgCheck.state === 'VERIFIED_ALIVE';

  let treeKillFailure = null;

  if (IS_WIN) {
    if (canKillSup && attemptId) {
      await signalWinCancelPipe(attemptId, 800);
    }
    if (canKillPgid || canKillSup) {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const pgNow = canKillPgid ? verifyWorkerPgidIdentity(workerPgid, attemptId, workerLstart) : { state: 'DEAD' };
        const supAlive = canKillSup ? isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart) : false;
        if (pgNow.state === 'DEAD' && !supAlive) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (canKillPgid && verifyWorkerPgidIdentity(workerPgid, attemptId, workerLstart).state === 'VERIFIED_ALIVE') {
        const killRes = await terminateProcessTree(workerPgid, 500);
        if (!killRes?.ok) {
          treeKillFailure = killRes?.error || 'Win32 terminateProcessTree failed';
        }
      }
      if (canKillSup && isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart)) {
        terminatePid(supervisorPid, 'SIGKILL');
      }
      await new Promise((r) => setTimeout(r, 60));
    }
  } else {
    if (canKillPgid) {
      try { process.kill(-workerPgid, 'SIGTERM'); } catch {}
    }
    if (canKillSup) {
      try { process.kill(supervisorPid, 'SIGTERM'); } catch {}
    }

    if (canKillPgid || canKillSup) {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const pgNow = canKillPgid ? verifyWorkerPgidIdentity(workerPgid, attemptId, workerLstart) : { state: 'DEAD' };
        const supAlive = canKillSup ? isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart) : false;
        if (pgNow.state === 'DEAD' && !supAlive) break;
        await new Promise((r) => setTimeout(r, 75));
      }

      if (canKillPgid && verifyWorkerPgidIdentity(workerPgid, attemptId, workerLstart).state === 'VERIFIED_ALIVE') {
        try { process.kill(-workerPgid, 'SIGKILL'); } catch {}
      }
      if (canKillSup && isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart)) {
        try { process.kill(supervisorPid, 'SIGKILL'); } catch {}
      }
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  const finalPg = verifyWorkerPgidIdentity(workerPgid, attemptId, workerLstart);
  const finalSupAlive = isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart);
  if (treeKillFailure) {
    return {
      fenced: false,
      unverifiedAlive: true,
      reason: `[UNVERIFIED_DESCENDANT_CLEANUP] ${treeKillFailure}`,
    };
  }
  if (finalPg.state === 'UNVERIFIED_ALIVE') {
    return { fenced: false, unverifiedAlive: true, reason: finalPg.reason };
  }
  if (finalPg.state === 'VERIFIED_ALIVE' || finalSupAlive) {
    return {
      fenced: false,
      unverifiedAlive: true,
      reason: 'Worker or supervisor remained alive after SIGKILL fencing attempt',
    };
  }
  return { fenced: true, unverifiedAlive: false, reason: null };
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    });
  });
}

export async function wakeConversation({ conversation_id, message }) {
  if (conversation_id.startsWith('-')) throw new Error('Invalid conversation ID');
  const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: csrf } = process.env;
  if (address && csrf) {
    const response = await fetch(`http://${address}/product.v1.ConversationService/GetConversation`, {
      method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': csrf },
      body: JSON.stringify({ conversationId: conversation_id }),
    });
    if (!response.ok) throw new Error(`GetConversation failed (${response.status})`);
    const data = await response.json();
    const conv = data.conversation ?? data;
    if (conv?.annotations?.archived === true) return { skipped: true };
    if (conv?.state?.runState === 'RUN_STATE_RUNNING') return { deferred: true };
  }
  await sendConversationMessage({ conversation_id, message });
}

function parsePorcelainZStatus(rawStdout) {
  const tokens = String(rawStdout || '').split('\0');
  const parsed = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const code = rec.slice(0, 2);
    const path = rec.slice(3);
    let origPath = null;
    // In `git status --porcelain=v1 -z`, ONLY rename ('R') or copy ('C') carries a second NUL-delimited origPath!
    if (code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') {
      origPath = tokens[i + 1] ?? null;
      i += 1;
    }
    parsed.push({ code, path, origPath });
  }
  return parsed;
}

async function computeAsyncFileSignature(fullPath) {
  try {
    const st = await lstatAsync(fullPath, { bigint: true });
    if (st.isSymbolicLink()) {
      const target = await readlinkAsync(fullPath);
      return { sig: `symlink:${target}`, unreadable: false, sampled: false };
    }
    if (!st.isFile()) {
      return { sig: st.isDirectory() ? 'dir' : 'other', unreadable: false, sampled: false };
    }
    const sizeNum = Number(st.size);
    const fh = await openAsync(fullPath, 'r');
    try {
      const hasher = createHash('sha256');
      if (sizeNum <= 256 * 1024) {
        const buf = Buffer.allocUnsafe(sizeNum);
        let offset = 0;
        while (offset < sizeNum) {
          const { bytesRead } = await fh.read(buf, offset, sizeNum - offset, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        hasher.update(buf.subarray(0, offset));
        return { sig: `file:${sizeNum}:${hasher.digest('hex')}`, unreadable: false, sampled: false };
      }
      const head = Buffer.allocUnsafe(4096);
      const tail = Buffer.allocUnsafe(4096);
      const r1 = await fh.read(head, 0, 4096, 0);
      const r2 = await fh.read(tail, 0, 4096, Math.max(0, sizeNum - 4096));
      hasher.update(head.subarray(0, r1.bytesRead));
      hasher.update(tail.subarray(0, r2.bytesRead));
      return { sig: `large:${sizeNum}:${st.mtimeNs}:${hasher.digest('hex')}`, unreadable: false, sampled: true };
    } finally {
      await fh.close().catch(() => {});
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { sig: 'missing', unreadable: false, sampled: false };
    }
    return { sig: `unreadable:${err?.code || 'ERR'}`, unreadable: true, sampled: false };
  }
}

async function buildAsyncPorcelainEntries(parsedList, repoRoot, maxEntries = 500) {
  const total = parsedList.length;
  const truncated = total > maxEntries;
  const slice = truncated ? parsedList.slice(0, maxEntries) : parsedList;
  const entries = {};
  let unreadableCount = 0;
  let sampledCount = 0;
  const batchSize = 16;
  for (let i = 0; i < slice.length; i += batchSize) {
    const batch = slice.slice(i, i + batchSize);
    const sigObjs = await Promise.all(batch.map((item) => computeAsyncFileSignature(join(repoRoot, item.path))));
    for (let j = 0; j < batch.length; j += 1) {
      const s = sigObjs[j];
      if (s.unreadable) unreadableCount += 1;
      if (s.sampled) sampledCount += 1;
      entries[batch[j].path] = {
        code: batch[j].code,
        origPath: batch[j].origPath,
        sig: s.sig,
        unreadable: s.unreadable,
        sampled: s.sampled,
      };
    }
  }
  return { entries, total, truncated, unreadableCount, sampledCount };
}

export class AgentPodHub {
  constructor({
    dataDir,
    enableTestMock = process.env.AGENT_POD_ENABLE_TEST_MOCK === '1',
    rwTmpRoot = null,
    gitCaptureOptions = null,
    clock,
    schedulerTickMs,
    minScheduleIntervalMs,
    conversationDeliveryAdapter,
    adapterOverrides = {},
    taskWakeupAdapter,
    fenceWorkerProcessesAdapter = fenceWorkerProcesses,
    wakeupPollMs = 2000,
  } = {}) {
    this.paths = resolveDataPaths(dataDir);
    this.lock = new ExclusiveHubLock(this.paths.lockDbPath);
    this.fenceWorkerProcesses = fenceWorkerProcessesAdapter || fenceWorkerProcesses;
    this.db = null;
    this.server = null;

    this.adminToken = null;
    this.hookToken = null;
    this.mcpToken = null;
    this.receiptKey = null;
    this.uiCapKey = null;

    this.adapters = new Map();
    for (const adapter of [
      new AntigravityAdapter(adapterOverrides.antigravity),
      new CodexAdapter({ dataRoot: this.paths.dataRoot }),
      new QoderAdapter(adapterOverrides.qoder),
      new CodeBuddyAdapter(adapterOverrides.codebuddy),
      new OmpAdapter(adapterOverrides.omp),
      new OpenCodeAdapter(adapterOverrides.opencode),
    ]) this.adapters.set(adapter.id, adapter);
    if (enableTestMock) {
      this.adapters.set('mock', new MockAdapter({ idOverride: 'mock', allowWorkspaceWrite: false }));
      this.adapters.set('mock2', new MockAdapter({ idOverride: 'mock2', allowWorkspaceWrite: false }));
      this.adapters.set('mock_fail', new MockAdapter({ failByDefault: true, idOverride: 'mock_fail', allowWorkspaceWrite: false }));
      this.adapters.set('mock_rw', new MockAdapter({ idOverride: 'mock_rw', allowWorkspaceWrite: true }));
    }

    this.builtinBots = new Map([
      [
        '@codex',
        {
          slug: '@codex',
          name: 'Codex Advisor',
          provider: 'codex',
          write_policy_max: 'workspace_write',
          soul: 'You are an independent, rigorous Principal Engineer advisor and code/architecture reviewer. Verify facts directly in read-only files and state concrete findings concisely.',
          soul_rw: 'You are an expert Principal Software Engineer executing a controlled workspace_write coding task inside the authorized workspace. Implement clean, well-tested code and run requested verification commands concisely.',
        },
      ],
    ]);
    for (const adapter of this.adapters.values()) {
      if (!(adapter instanceof ReadonlyCliAdapter)) continue;
      const slug = `@${adapter.id}`;
      this.builtinBots.set(slug, {
        slug, name: adapter.displayName, provider: adapter.id, write_policy_max: 'readonly',
        soul: 'Review the workspace independently and report concrete findings with file references.',
      });
    }
    if (enableTestMock) {
      this.builtinBots.set('@mock', {
        slug: '@mock',
        name: 'Mock Advisor',
        provider: 'mock',
        write_policy_max: 'readonly',
        soul: 'Deterministic mock advisor.',
      });
      this.builtinBots.set('@mock2', {
        slug: '@mock2',
        name: 'Mock Advisor 2',
        provider: 'mock2',
        write_policy_max: 'readonly',
        soul: 'Deterministic second mock advisor.',
      });
      this.builtinBots.set('@mock_fail', {
        slug: '@mock_fail',
        name: 'Mock Failing Advisor',
        provider: 'mock_fail',
        write_policy_max: 'readonly',
        soul: 'Deterministic failing mock advisor for PARTIAL aggregation tests.',
      });
      this.builtinBots.set('@mock_rw', {
        slug: '@mock_rw',
        name: 'Mock Writable Coder',
        provider: 'mock_rw',
        write_policy_max: 'workspace_write',
        soul: 'Deterministic mock readonly advisor.',
        soul_rw: 'Deterministic mock workspace_write coder.',
      });
    }

    this.taskWaiters = new Map(); // task_id -> Set<() => void>
    this.activeSupervisors = new Map(); // run_id -> { child, attemptId, lockKey, turnKey, workspaceWriteLockKey, runTmpDir }
    this.activeProviderSessions = new Map(); // `${provider}:${uuid}` -> runId (ownership-tagged!)
    this.activeThreadBotTurns = new Map(); // `${threadId}::${memberKey}` -> runId (ownership-tagged!)
    this.activeWorkspaceWriteLocks = new Map(); // realCwd -> runId (ownership-tagged, prevents overlapping workspace_write!)
    this.quarantinedRunTmpDirs = new Set(); // canonical runTmpDir paths pinned by active workspace quarantines
    this.pendingRunReservations = new Map(); // run_id -> { attemptId, lockKey, turnKey, workspaceWriteLockKey } before spawn
    this.runFinalizerChains = new Map(); // run_id -> Promise serialization chain preventing launch/cancel/close races (P1-R01)
    this.quarantineLocks = new Map(); // quarantine_id -> Promise serialization chain preventing concurrent clear races
    this.gitCaptureOptions = gitCaptureOptions || {};
    const osTmpCandidate = canonicalPath(tmpdir());
    let safeTmpParent = osTmpCandidate;
    if (!IS_WIN) {
      const realHomeForTmp = canonicalPath(homedir());
      if (isSubpathOrEqual(osTmpCandidate, realHomeForTmp)) {
        safeTmpParent = canonicalPath('/tmp');
      }
    }
    this.rwTmpRoot = rwTmpRoot || join(
      safeTmpParent,
      `agent-pod-rw-${createHash('sha256').update(this.paths.dataRoot).digest('hex').slice(0, 10)}`
    );
    this.eventCursors = new Map(); // run_id -> incremental byte cursor
    this.pendingFailedRuns = new Map(); // run_id -> retryable failure spec if DB encountered transient error
    this.progressPoller = null;
    this.taskWakeupAdapter = taskWakeupAdapter ?? (enableTestMock ? null : wakeConversation);
    this.wakeupPollMs = wakeupPollMs;
    this.activeWakeupDrains = new Set();
    this.pendingWakeups = new Set();
    this.activeCompletionTasks = new Set();
    this.botManager = new BotManager(this);
    this.groupManager = new GroupManager(this);
    this.scheduleManager = new ScheduleManager(this, {
      clock, schedulerTickMs, minIntervalMs: minScheduleIntervalMs, conversationDeliveryAdapter,
      resolveAuthorizedCwd: (cwd, ctx) => this.#resolveAuthorizedCwd(cwd, ctx),
    });
  }

  async start() {
    const lockRes = this.lock.tryAcquire();
    if (!lockRes.acquired) {
      const err = new Error(`Hub singleton lock denied: ${lockRes.reason}`);
      err.code = 'HUB_ALREADY_RUNNING';
      throw err;
    }

    const legacyTokenPath = join(this.paths.runtimeDir, 'hub.token');
    if (existsSync(legacyTokenPath)) {
      try { unlinkSync(legacyTokenPath); } catch {}
    }

    this.adminToken = loadOrCreateSecret(this.paths.adminTokenPath, 32);
    this.hookToken = loadOrCreateSecret(this.paths.hookTokenPath, 32);
    this.mcpToken = loadOrCreateSecret(this.paths.mcpTokenPath, 32);
    this.receiptKey = loadOrCreateSecret(this.paths.receiptKeyPath, 32);
    this.uiCapKey = loadOrCreateSecret(this.paths.uiCapKeyPath, 32);

    try {
      this.completionStop = new AbortController();
      this.db = openStateDb(this.paths.dbPath);
      await Promise.allSettled([...this.adapters.values()].map(a => a.refreshCapabilities?.()));

      await this.recoverInFlightTasks();

      const isPipe = isWindowsPipePath(this.paths.socketPath);
      if (!isPipe && existsSync(this.paths.socketPath)) {
        try { unlinkSync(this.paths.socketPath); } catch {}
      }

      this.server = net.createServer((conn) => this.#handleSocketConnection(conn));
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.paths.socketPath, () => {
          if (!isPipe) chmodSafe(this.paths.socketPath, 0o600);
          resolve();
        });
      });
      this.#recoverInteractiveCompletions();
      this.scheduleManager.start();
    } catch (bootErr) {
      await this.stop().catch(() => {});
      throw bootErr;
    }

    writeFileSync(
      this.paths.hubMetaPath,
      JSON.stringify({
        pid: process.pid,
        boot_id: this.lock.bootId,
        socket_path: this.paths.socketPath,
        started_at: Date.now(),
      }) + '\n',
      { mode: 0o600 }
    );

    this.progressPoller = setInterval(() => {
      try { this.#syncActiveRunEvents(); } catch {}
      try { this.#flushPendingFailedRuns(); } catch {}
    }, 350);
    this.progressPoller.unref?.();

    return {
      pid: process.pid,
      bootId: this.lock.bootId,
      socketPath: this.paths.socketPath,
    };
  }

  async stop() {
    this.completionStop?.abort();
    if (this.progressPoller) {
      clearInterval(this.progressPoller);
      this.progressPoller = null;
    }
    if (this.server) {
      await new Promise((r) => this.server.close(() => r()));
      this.server = null;
    }
    await this.scheduleManager.stop();
    while (this.pendingWakeups.size) await Promise.allSettled([...this.pendingWakeups]);
    if (!isWindowsPipePath(this.paths.socketPath) && existsSync(this.paths.socketPath)) {
      try { unlinkSync(this.paths.socketPath); } catch {}
    }
    if (existsSync(this.paths.hubMetaPath)) {
      try { unlinkSync(this.paths.hubMetaPath); } catch {}
    }
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = null;
    }
    this.lock.release();
  }

  #readRunMeta(metaPath, expectedAttemptId) {
    if (!metaPath || !existsSync(metaPath)) return null;
    try {
      const m = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (expectedAttemptId && m.attempt_id !== expectedAttemptId) return null;
      return m;
    } catch {
      return null;
    }
  }

  /**
   * Single-read artifact verification & parsing:
   * Reads `eventsPath` into memory ONCE (bounded by MAX_EVENTS_READ_BYTES), computes SHA-256 over
   * that exact buffer, compares against HMAC-verified receipt, and extracts events from that exact buffer.
   * Eliminates any TOCTOU gap between digest check and result extraction!
   */
  #verifyAndParseRunArtifacts({ providerId, receiptPath, eventsPath, taskId, runId, attemptId }) {
    const emptyParsed = {
      providerSessionId: null,
      lastMessage: null,
      stage: null,
      toolCalls: 0,
      sawTurnCompleted: false,
      sawTurnFailed: false,
      errors: [],
    };

    // Bounded single read of eventsPath
    let eventsBuf = null;
    let eventsReadError = null;
    if (eventsPath && existsSync(eventsPath)) {
      let fd = null;
      try {
        fd = openSync(eventsPath, 'r');
        const st = fstatSync(fd);
        if (st.size > MAX_EVENTS_READ_BYTES) {
          eventsReadError = `Events file size ${st.size} exceeds ${MAX_EVENTS_READ_BYTES} bytes ceiling`;
        } else {
          eventsBuf = Buffer.allocUnsafe(st.size);
          let off = 0;
          while (off < st.size) {
            const n = readSync(fd, eventsBuf, off, st.size - off, off);
            if (n <= 0) break;
            off += n;
          }
          eventsBuf = eventsBuf.subarray(0, off);
        }
      } catch (err) {
        eventsReadError = String(err?.message || err);
      } finally {
        if (fd !== null) {
          try { closeSync(fd); } catch {}
        }
      }
    }

    const parsed = { ...emptyParsed, errors: [] };
    const adapter = this.adapters.get(providerId);
    if (adapter && eventsBuf && eventsBuf.length > 0) {
      const content = eventsBuf.toString('utf8');
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const ev = adapter.parseEventLine(row.raw);
        if (!ev) continue;
        if (ev.providerSessionId) parsed.providerSessionId = ev.providerSessionId;
        if (ev.stage) parsed.stage = ev.stage;
        if (ev.isToolCall) parsed.toolCalls += 1;
        if (typeof ev.agentMessage === 'string') parsed.lastMessage = ev.agentMessage;
        if (typeof ev.agentMessageAppend === 'string') parsed.lastMessage = (parsed.lastMessage ?? '') + ev.agentMessageAppend;
        if (ev.turnCompleted) parsed.sawTurnCompleted = true;
        if (ev.turnFailed) parsed.sawTurnFailed = true;
        if (ev.errorText && parsed.errors.length < MAX_CURSOR_ERRORS) {
          parsed.errors.push(String(ev.errorText).slice(0, 400));
        }
      }
    }

    if (!receiptPath || !existsSync(receiptPath)) {
      return { validReceipt: null, integrityOk: false, actualSha: null, integrityError: 'Missing receipt', parsed };
    }

    let candidate;
    try {
      candidate = JSON.parse(readFileSync(receiptPath, 'utf8'));
    } catch {
      return { validReceipt: null, integrityOk: false, actualSha: null, integrityError: 'Malformed receipt JSON', parsed };
    }

    if (
      !verifySupervisorReceipt(this.receiptKey, candidate) ||
      candidate.task_id !== taskId ||
      candidate.run_id !== runId ||
      candidate.attempt_id !== attemptId
    ) {
      return {
        validReceipt: null,
        integrityOk: false,
        actualSha: null,
        integrityError: 'Invalid receipt HMAC or identity mismatch',
        parsed,
      };
    }

    if (candidate.events_overflow) {
      return {
        validReceipt: candidate,
        integrityOk: false,
        actualSha: null,
        integrityError: candidate.events_write_error || 'Events stream overflowed 8 MiB hard cap',
        parsed,
      };
    }

    if (candidate.events_write_error) {
      return {
        validReceipt: candidate,
        integrityOk: false,
        actualSha: null,
        integrityError: `Supervisor reported events write failure: ${candidate.events_write_error}`,
        parsed,
      };
    }

    if (eventsReadError || !eventsBuf || typeof candidate.events_sha256 !== 'string') {
      return {
        validReceipt: candidate,
        integrityOk: false,
        actualSha: null,
        integrityError: eventsReadError || 'Events file or signed events_sha256 missing',
        parsed,
      };
    }

    const actualSha = createHash('sha256').update(eventsBuf).digest('hex');
    const actualBytes = eventsBuf.length;
    if (
      actualSha !== candidate.events_sha256 ||
      (typeof candidate.events_bytes === 'number' && actualBytes !== candidate.events_bytes)
    ) {
      return {
        validReceipt: candidate,
        integrityOk: false,
        actualSha,
        integrityError: `Events SHA-256/byte mismatch (expected ${candidate.events_sha256}/${candidate.events_bytes}, got ${actualSha}/${actualBytes})`,
        parsed,
      };
    }

    return { validReceipt: candidate, integrityOk: true, actualSha, integrityError: null, parsed };
  }

  async recoverInFlightTasks() {
    // F-03: Reconcile any uncommitted or partially-applied Bot & Group FS transactions FIRST!
    this.botManager.reconcilePendingFsTransactions();
    this.groupManager.reconcilePendingFsTransactions();

    // P1-02: Freeze unfinished multi-round Group orchestrations BEFORE recovering individual residual task_runs,
    // so a restarted Hub NEVER falsely settles an unfinished lead/debate/conversation task as SUCCEEDED or PARTIAL!
    const pendingOrchs = this.db
      .prepare("SELECT task_id, orchestration_kind, current_round, max_rounds, state_json FROM group_orchestration_state WHERE phase = 'running'")
      .all();
    const orchRecoverNow = Date.now();
    for (const orch of pendingOrchs) {
      let stateObj = {};
      try { stateObj = JSON.parse(orch.state_json || '{}'); } catch {}
      const incompleteStage =
        (orch.orchestration_kind === 'lead' && stateObj.stage !== 'lead_synthesis') ||
        (orch.orchestration_kind === 'debate' && Number(orch.current_round) < Number(orch.max_rounds));
      const hasInFlightRun = Boolean(
        this.db
          .prepare("SELECT 1 FROM task_runs WHERE task_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING') LIMIT 1")
          .get(orch.task_id)
      );
      if (incompleteStage || hasInFlightRun || orch.orchestration_kind === 'conversation') {
        stateObj.stop_reason = 'HUB_RESTART_RECOVERY';
        this.db
          .prepare("UPDATE group_orchestration_state SET phase = 'interrupted', state_json = ?, updated_at = ? WHERE task_id = ? AND phase = 'running'")
          .run(JSON.stringify(stateObj), orchRecoverNow, orch.task_id);
      }
    }

    // Phase 3.2.1/3.2.2 (P0-01 & P0-R01): Reconcile persisted ACTIVE workspace quarantines FIRST across Hub restarts!
    // Never release a quarantined workspace or delete its run_tmp_dir unless process identity is KNOWN AND verified DEAD!
    const persistedQuarantines = this.db
      .prepare("SELECT * FROM workspace_quarantines WHERE status = 'ACTIVE'")
      .all();
    const quarantinedRunIds = new Set();
    for (const q of persistedQuarantines) {
      const hasProcessIdentity = Boolean((q.supervisor_pid && q.supervisor_pid > 1) || (q.worker_pgid && q.worker_pgid > 1));
      let qFence = hasProcessIdentity
        ? await this.fenceWorkerProcesses({
            supervisorPid: q.supervisor_pid || null,
            supervisorLstart: q.supervisor_lstart || null,
            workerPgid: q.worker_pgid || null,
            workerLstart: q.worker_lstart || null,
            attemptId: q.attempt_id,
          })
        : {
            fenced: false,
            unverifiedAlive: true,
            reason: 'Missing persisted supervisor_pid and worker_pgid; process state is UNKNOWN (manual admin verification required)',
          };
      this.#persistUnverifiedCleanupReasonIfNeeded(q, qFence);
      if (!qFence.unverifiedAlive && this.#hasPersistedUnverifiedCleanup(q)) {
        qFence = {
          fenced: false,
          unverifiedAlive: true,
          reason: q.reason || '[UNVERIFIED_DESCENDANT_CLEANUP] Unverified descendant process tree cleanup (manual admin force-clear required)',
        };
      }
      if (qFence.unverifiedAlive) {
        quarantinedRunIds.add(q.run_id);
        const qCwd = canonicalPath(q.cwd) || q.cwd;
        this.activeWorkspaceWriteLocks.set(pathCompareKey(qCwd), q.run_id);
        if (q.run_tmp_dir) {
          this.quarantinedRunTmpDirs.add(pathCompareKey(canonicalPath(q.run_tmp_dir) || q.run_tmp_dir));
        }
      } else {
        const relNow = Date.now();
        this.db
          .prepare("UPDATE workspace_quarantines SET status = 'RELEASED', released_at = ?, release_reason = 'verified_dead_on_recovery' WHERE quarantine_id = ?")
          .run(relNow, q.quarantine_id);
        if (q.run_tmp_dir) {
          this.quarantinedRunTmpDirs.delete(pathCompareKey(canonicalPath(q.run_tmp_dir) || q.run_tmp_dir));
          try { rmSyncSafe(q.run_tmp_dir); } catch {}
        }
      }
    }

    const residuals = this.db
      .prepare("SELECT * FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
      .all();

    for (const run of residuals) {
      this.db
        .prepare("UPDATE task_runs SET status = 'RECOVERING', stage = 'recovering', updated_at = ? WHERE run_id = ? AND attempt_id = ?")
        .run(Date.now(), run.run_id, run.attempt_id);

      const meta = this.#readRunMeta(run.meta_path, run.attempt_id);
      const supPid = run.supervisor_pid || meta?.supervisor_pid || null;
      const supLstart = meta?.supervisor_lstart || null;
      const pgid = run.worker_pgid || meta?.worker_pgid || null;
      const workerLstart = meta?.worker_lstart || null;
      let runTmpDir = meta?.run_tmp_dir || null;
      if (!runTmpDir && existsSync(this.rwTmpRoot)) {
        try {
          const matchEntry = readdirSync(this.rwTmpRoot).find((e) => e.startsWith(`${run.run_id}_`));
          if (matchEntry) runTmpDir = realpathSync(join(this.rwTmpRoot, matchEntry));
        } catch {}
      }

      const parentTaskRow = this.db
        .prepare('SELECT thread_id, write_policy, cwd, workspace_baseline_json FROM tasks WHERE task_id = ?')
        .get(run.task_id);
      let parsedBaseline = null;
      if (parentTaskRow?.workspace_baseline_json) {
        try { parsedBaseline = JSON.parse(parentTaskRow.workspace_baseline_json); } catch {}
      }

      const verified = this.#verifyAndParseRunArtifacts({
        providerId: run.provider,
        receiptPath: run.receipt_path,
        eventsPath: run.events_path,
        taskId: run.task_id,
        runId: run.run_id,
        attemptId: run.attempt_id,
      });

      const verifiedSupAlive = isVerifiedSupervisorProcess(supPid, run.attempt_id, supLstart);
      const pgBefore = verifyWorkerPgidIdentity(pgid, run.attempt_id, workerLstart);
      const wasStillRunningAtBoot = verifiedSupAlive || pgBefore.state !== 'DEAD';

      // Phase 3.2.3 (P0-R01): Unify UNKNOWN != DEAD across BOTH persisted quarantines AND first-time residual RW run recovery!
      // A residual workspace_write run that lacks both supervisor_pid and worker_pgid AND has no verified clean receipt
      // cannot be proven never-started or dead (except pure QUEUED with no temp dir/meta) -> fail closed into ACTIVE quarantine!
      const hasProcessIdentity = Boolean((supPid && supPid > 1) || (pgid && pgid > 1));
      const supervisorCleanupFailed = Boolean(verified.validReceipt?.cleanup_failed);
      const cleanSignedExit = Boolean(verified.validReceipt && verified.integrityOk && !supervisorCleanupFailed);
      const residualRwUnknownIdentity = Boolean(
        parentTaskRow?.write_policy === 'workspace_write' &&
        !hasProcessIdentity &&
        !cleanSignedExit &&
        (run.status !== 'QUEUED' || Boolean(meta) || Boolean(runTmpDir))
      );

      let fenceRes = residualRwUnknownIdentity
        ? {
            fenced: false,
            unverifiedAlive: true,
            reason: 'Residual workspace_write run lacks persisted supervisor_pid/worker_pgid and signed receipt; process state is UNKNOWN',
          }
        : await this.fenceWorkerProcesses({
            supervisorPid: supPid,
            supervisorLstart: supLstart,
            workerPgid: pgid,
            workerLstart,
            attemptId: run.attempt_id,
          });
      if (supervisorCleanupFailed && !fenceRes.unverifiedAlive) {
        fenceRes = {
          fenced: false,
          unverifiedAlive: true,
          reason: `[UNVERIFIED_DESCENDANT_CLEANUP] ${verified.validReceipt.cleanup_error || 'Supervisor reported unverified descendant process tree cleanup'}`,
        };
      }

      if (fenceRes.unverifiedAlive) {
        quarantinedRunIds.add(run.run_id);
        if (parentTaskRow) {
          const qNow = Date.now();
          this.db.exec('BEGIN IMMEDIATE;');
          try {
            this.db
              .prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE thread_id = ? AND member_key = ? AND status = 'ACTIVE'")
              .run(qNow, parentTaskRow.thread_id, this.#memberKeyForRun(run));
            if (parentTaskRow.write_policy === 'workspace_write' && parentTaskRow.cwd) {
              this.#recordWorkspaceQuarantineInTx({
                cwd: parentTaskRow.cwd,
                taskId: run.task_id,
                runId: run.run_id,
                attemptId: run.attempt_id,
                supervisorPid: supPid,
                supervisorLstart: supLstart,
                workerPgid: pgid,
                workerLstart,
                runTmpDir,
                reason: fenceRes.reason || 'Unverified live worker on Hub startup recovery',
                now: qNow,
              });
            }
            this.db.exec('COMMIT;');
          } catch (qErr) {
            try { this.db.exec('ROLLBACK;'); } catch {}
            throw qErr;
          }
        }
      }

      const recoveredWorkspaceChanges = (
        !fenceRes.unverifiedAlive &&
        parentTaskRow?.write_policy === 'workspace_write' &&
        parentTaskRow.cwd
      )
        ? await this.#captureGitWorkspaceChangesAsync(parentTaskRow.cwd, parsedBaseline)
        : null;

      this.#commitRunTerminalAndParent({
        taskId: run.task_id,
        runId: run.run_id,
        attemptId: run.attempt_id,
        verified: wasStillRunningAtBoot || fenceRes.unverifiedAlive
          ? { ...verified, validReceipt: null, integrityOk: false }
          : verified,
        supervisorPid: supPid,
        workerPgid: pgid,
        forcedInterruptReason: fenceRes.unverifiedAlive
          ? `Fencing incomplete (${fenceRes.reason}); active provider session invalidated.`
          : wasStillRunningAtBoot
            ? 'Hub restarted while worker was still active; orphan worker fenced.'
            : null,
        isRecovery: true,
        workspaceChanges: recoveredWorkspaceChanges,
      });
    }

    const stuckParentTasks = this.db
      .prepare("SELECT task_id FROM tasks WHERE status IN ('QUEUED', 'RUNNING', 'RECOVERING')")
      .all();
    for (const t of stuckParentTasks) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const res = this.#recomputeParentTaskStatusInTx(t.task_id, Date.now());
        this.db.exec('COMMIT;');
        this.#notifyWaitersIfTerminal(t.task_id, res);
      } catch (err) {
        try { this.db.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    }

    // P1-03: Reconcile any orphaned RUNNING bot_ask_audit rows whose child task is missing or already terminal
    const orphanAudits = this.db
      .prepare(`
        SELECT a.ask_id, a.child_task_id, t.status AS child_status
        FROM bot_ask_audit a
        LEFT JOIN tasks t ON t.task_id = a.child_task_id
        WHERE a.status = 'RUNNING'
      `)
      .all();
    const reconcileNow = Date.now();
    for (const a of orphanAudits) {
      if (!a.child_task_id || !a.child_status || TERMINAL_TASK_STATES.has(a.child_status)) {
        const mapped = a.child_status === 'SUCCEEDED'
          ? 'SUCCEEDED'
          : a.child_status === 'CANCELLED'
            ? 'CANCELLED'
            : a.child_status === 'FAILED' || a.child_status === 'PARTIAL'
              ? 'FAILED'
              : 'INTERRUPTED';
        this.db
          .prepare("UPDATE bot_ask_audit SET status = ?, finished_at = COALESCE(finished_at, ?) WHERE ask_id = ? AND status = 'RUNNING'")
          .run(mapped, reconcileNow, a.ask_id);
      }
    }

    // Clean up any leftover per-run workspace_write temporary directories from prior crashed runs (except quarantined orphans)
    if (existsSync(this.rwTmpRoot)) {
      try {
        for (const entry of readdirSync(this.rwTmpRoot)) {
          const fullEntryPath = join(this.rwTmpRoot, entry);
          const canonEntryPath = canonicalPath(fullEntryPath) || fullEntryPath;
          let keepQuarantined =
            this.quarantinedRunTmpDirs.has(pathCompareKey(fullEntryPath)) ||
            this.quarantinedRunTmpDirs.has(pathCompareKey(canonEntryPath));
          if (!keepQuarantined) {
            for (const qId of quarantinedRunIds) {
              if (entry.startsWith(`${qId}_`)) {
                keepQuarantined = true;
                break;
              }
            }
          }
          if (!keepQuarantined) {
            try { rmSyncSafe(fullEntryPath); } catch {}
          }
        }
      } catch {}
    }
    await this.scheduleManager.reconcileOnStartup();
  }

  #recordWorkspaceQuarantineInTx({
    cwd,
    taskId,
    runId,
    attemptId,
    supervisorPid = null,
    supervisorLstart = null,
    workerPgid = null,
    workerLstart = null,
    runTmpDir = null,
    reason = 'Unverified live workspace_write worker',
    now = Date.now(),
  }) {
    const canonCwd = canonicalPath(cwd) || cwd;
    const canonTmp = runTmpDir ? (canonicalPath(runTmpDir) || runTmpDir) : null;
    const quarantineId = `quar_${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(`
        INSERT INTO workspace_quarantines
          (quarantine_id, cwd, task_id, run_id, attempt_id, supervisor_pid, supervisor_lstart, worker_pgid, worker_lstart, run_tmp_dir, reason, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)
        ON CONFLICT(run_id) DO UPDATE SET
          cwd = excluded.cwd,
          supervisor_pid = COALESCE(excluded.supervisor_pid, workspace_quarantines.supervisor_pid),
          supervisor_lstart = COALESCE(excluded.supervisor_lstart, workspace_quarantines.supervisor_lstart),
          worker_pgid = COALESCE(excluded.worker_pgid, workspace_quarantines.worker_pgid),
          worker_lstart = COALESCE(excluded.worker_lstart, workspace_quarantines.worker_lstart),
          run_tmp_dir = COALESCE(excluded.run_tmp_dir, workspace_quarantines.run_tmp_dir),
          reason = excluded.reason,
          status = 'ACTIVE',
          released_at = NULL,
          release_reason = NULL
      `)
      .run(
        quarantineId,
        canonCwd,
        taskId,
        runId,
        attemptId,
        supervisorPid || null,
        supervisorLstart || null,
        workerPgid || null,
        workerLstart || null,
        canonTmp,
        String(reason || 'Unverified live worker').slice(0, 400),
        now
      );
    this.activeWorkspaceWriteLocks.set(pathCompareKey(canonCwd), runId);
    if (canonTmp) this.quarantinedRunTmpDirs.add(pathCompareKey(canonTmp));
  }

  #persistUnverifiedCleanupReasonIfNeeded(q, fenceRes) {
    const newReason = String(fenceRes?.reason || '');
    if (
      fenceRes?.unverifiedAlive &&
      newReason.startsWith('[UNVERIFIED_DESCENDANT_CLEANUP]') &&
      !String(q?.reason || '').startsWith('[UNVERIFIED_DESCENDANT_CLEANUP]')
    ) {
      const persisted = newReason.slice(0, 400);
      this.db
        .prepare("UPDATE workspace_quarantines SET reason = ? WHERE quarantine_id = ? AND status = 'ACTIVE'")
        .run(persisted, q.quarantine_id);
      q.reason = persisted;
    }
  }

  #hasPersistedUnverifiedCleanup(q) {
    if (!q) return false;
    if (String(q.reason || '').startsWith('[UNVERIFIED_DESCENDANT_CLEANUP]')) {
      return true;
    }
    if (!this.db || !q.run_id || !q.attempt_id) return false;
    try {
      const runRow = this.db
        .prepare('SELECT receipt_path, events_path, task_id, provider FROM task_runs WHERE run_id = ? AND attempt_id = ?')
        .get(q.run_id, q.attempt_id);
      if (!runRow?.receipt_path) return false;
      const verified = this.#verifyAndParseRunArtifacts({
        providerId: runRow.provider,
        receiptPath: runRow.receipt_path,
        eventsPath: runRow.events_path,
        taskId: runRow.task_id,
        runId: q.run_id,
        attemptId: q.attempt_id,
      });
      return Boolean(verified.validReceipt?.cleanup_failed);
    } catch {
      return false;
    }
  }

  listWorkspaceQuarantines({ status = null } = {}) {
    const rows = status
      ? this.db
          .prepare('SELECT * FROM workspace_quarantines WHERE status = ? ORDER BY created_at DESC LIMIT 50')
          .all(status)
      : this.db
          .prepare("SELECT * FROM workspace_quarantines ORDER BY CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END, created_at DESC LIMIT 50")
          .all();
    return { quarantines: rows };
  }

  async clearWorkspaceQuarantine({ quarantine_id = null, cwd = null, force = false } = {}) {
    let targets = [];
    if (quarantine_id) {
      const row = this.db.prepare("SELECT * FROM workspace_quarantines WHERE quarantine_id = ? AND status = 'ACTIVE'").get(quarantine_id);
      if (!row) {
        throw Object.assign(new Error(`Active workspace quarantine not found: ${quarantine_id}`), { code: 'QUARANTINE_NOT_FOUND' });
      }
      targets = [row];
    } else if (cwd) {
      let canon = cwd;
      try { canon = realpathSync(cwd); } catch {}
      targets = this.db
        .prepare("SELECT * FROM workspace_quarantines WHERE status = 'ACTIVE'")
        .all()
        .filter((q) => {
          let qReal = q.cwd;
          try { qReal = realpathSync(q.cwd); } catch {}
          return isSubpathOrEqual(canon, qReal) || isSubpathOrEqual(qReal, canon);
        });
    } else {
      throw Object.assign(new Error('clearWorkspaceQuarantine requires quarantine_id or cwd'), { code: 'INVALID_PARAMS' });
    }

    const released = [];
    for (const q of targets) {
      await this.#withQuarantineLock(q.quarantine_id, async () => {
        const freshQ = this.db.prepare('SELECT * FROM workspace_quarantines WHERE quarantine_id = ?').get(q.quarantine_id);
        if (!freshQ || freshQ.status !== 'ACTIVE') return;

        const hasProcessIdentity = Boolean((freshQ.supervisor_pid && freshQ.supervisor_pid > 1) || (freshQ.worker_pgid && freshQ.worker_pgid > 1));
        let fenceRes = hasProcessIdentity
          ? await this.fenceWorkerProcesses({
              supervisorPid: freshQ.supervisor_pid || null,
              supervisorLstart: freshQ.supervisor_lstart || null,
              workerPgid: freshQ.worker_pgid || null,
              workerLstart: freshQ.worker_lstart || null,
              attemptId: freshQ.attempt_id,
            })
          : {
              fenced: false,
              unverifiedAlive: true,
              reason: 'Missing persisted supervisor_pid and worker_pgid; process state is UNKNOWN',
            };
        this.#persistUnverifiedCleanupReasonIfNeeded(freshQ, fenceRes);
        if (!fenceRes.unverifiedAlive && this.#hasPersistedUnverifiedCleanup(freshQ)) {
          fenceRes = {
            fenced: false,
            unverifiedAlive: true,
            reason: freshQ.reason || '[UNVERIFIED_DESCENDANT_CLEANUP] Unverified descendant process tree cleanup (manual admin force-clear required)',
          };
        }
        if (fenceRes.unverifiedAlive && !force) {
          throw Object.assign(
            new Error(`WORKSPACE_QUARANTINE_STILL_ACTIVE: worker for ${freshQ.run_id} could not be verified dead (${fenceRes.reason}); pass force=true only after manual OS process verification`),
            { code: 'WORKSPACE_QUARANTINE_STILL_ACTIVE' }
          );
        }
        const now = Date.now();
        const releaseReason = fenceRes.unverifiedAlive ? 'admin_force_clear' : 'admin_verified_dead_clear';
        const upd = this.db
          .prepare("UPDATE workspace_quarantines SET status = 'RELEASED', released_at = ?, release_reason = ? WHERE quarantine_id = ? AND status = 'ACTIVE'")
          .run(now, releaseReason, freshQ.quarantine_id);
        if (upd.changes !== 1) return;
        const lockKeyCwd = pathCompareKey(canonicalPath(freshQ.cwd) || freshQ.cwd);
        if (this.activeWorkspaceWriteLocks.get(lockKeyCwd) === freshQ.run_id) {
          this.activeWorkspaceWriteLocks.delete(lockKeyCwd);
        }
        if (freshQ.run_tmp_dir) {
          this.quarantinedRunTmpDirs.delete(pathCompareKey(canonicalPath(freshQ.run_tmp_dir) || freshQ.run_tmp_dir));
          if (!fenceRes.unverifiedAlive) {
            try { rmSyncSafe(freshQ.run_tmp_dir); } catch {}
          }
        }
        released.push({ quarantine_id: freshQ.quarantine_id, run_id: freshQ.run_id, release_reason: releaseReason });
      });
    }
    return { released };
  }

  async #withQuarantineLock(quarantineId, fn) {
    const prev = this.quarantineLocks.get(quarantineId) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    this.quarantineLocks.set(quarantineId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.quarantineLocks.get(quarantineId) === tail) {
        this.quarantineLocks.delete(quarantineId);
      }
    }
  }

  async #withRunFinalizerLock(runId, fn) {
    const prev = this.runFinalizerChains.get(runId) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    this.runFinalizerChains.set(runId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.runFinalizerChains.get(runId) === tail) {
        this.runFinalizerChains.delete(runId);
      }
    }
  }

  /**
   * Phase 3.2.2 (P1-03, P1-04 & P1-R02): Fully async, bounded, unambiguous read-only git workspace snapshot.
   * - Uses `git status --porcelain=v1 -z -uall` (NUL-delimited: zero quoting or `' -> '` ambiguity).
   * - Uses async content-digest signatures (`fs/promises` + SHA-256, zero `lstatSync`) catching same-size edits.
   * - Explicitly reports baseline/current/attribution truncation (`attribution_complete`, `changed_paths_truncated`, etc.).
   */
  async #captureGitWorkspaceChangesAsync(cwd, baseline = null, { baselineOnly = false } = {}) {
    const opts = this.gitCaptureOptions || {};
    const gitBin = opts.gitBin || DEFAULT_GIT_BIN;
    const totalBudgetMs = Math.max(50, Number(opts.totalBudgetMs) || 3000);
    if (typeof opts.onCapturePhase === 'function') {
      await opts.onCapturePhase({ phase: baselineOnly ? 'baseline' : 'post_run', cwd });
    }
    const statusMaxBuffer = Math.max(256, Number(opts.statusMaxBuffer) || 256 * 1024);
    const diffMaxBuffer = Math.max(256, Number(opts.diffMaxBuffer) || 256 * 1024);
    const statusDisplayByteCap = Math.max(64, Number(opts.statusDisplayByteCap) || 3072);
    const diffDisplayByteCap = Math.max(64, Number(opts.diffDisplayByteCap) || 3072);
    const maxTrackedEntries = Math.max(1, Number(opts.maxTrackedEntries) || 500);
    const maxChangedPaths = Math.max(1, Number(opts.maxChangedPaths) || 100);
    const deadline = Date.now() + totalBudgetMs;

    const gitEnv = IS_WIN
      ? {
          PATH: [
            join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd'),
            join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
            process.env.SystemRoot || 'C:\\Windows',
            process.env.PATH || process.env.Path || '',
          ].filter(Boolean).join(';'),
          SystemRoot: process.env.SystemRoot || 'C:\\Windows',
          SystemDrive: process.env.SystemDrive || 'C:',
          TEMP: process.env.TEMP || tmpdir(),
          TMP: process.env.TMP || tmpdir(),
          GIT_CONFIG_GLOBAL: 'NUL',
          GIT_CONFIG_NOSYSTEM: '1',
          LANG: 'en_US.UTF-8',
        }
      : {
          PATH: '/opt/homebrew/bin:/usr/local/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          LANG: 'en_US.UTF-8',
        };

    const dirtyBeforeVal = baseline && typeof baseline.dirty_before_run === 'boolean'
      ? baseline.dirty_before_run
      : null;
    const baselineStatus = baseline?.capture_status || null;
    const baselineAvailable = Boolean(baseline && baseline.capture_status === 'ok' && baseline.entries && typeof baseline.entries === 'object');
    const baselineTruncated = Boolean(baseline?.entries_truncated);
    const baselineTotalEntries = typeof baseline?.total_entries === 'number' ? baseline.total_entries : null;
    const baselineUnreadable = Number(baseline?.unreadable_entries_count || 0);
    const baselineSampled = Number(baseline?.sampled_large_entries_count || 0);

    const makeResult = (overrides) => ({
      capture_status: 'error',
      capture_error: null,
      is_git_repo: null,
      dirty_before_run: dirtyBeforeVal,
      baseline_status: baselineStatus,
      baseline_available: baselineAvailable,
      baseline_entries_truncated: baselineTruncated,
      baseline_total_entries: baselineTotalEntries,
      current_entries_truncated: false,
      current_total_entries: 0,
      unreadable_entries_count: 0,
      sampled_large_entries_count: 0,
      status_short: '',
      status_short_truncated: false,
      diff_stat: '',
      diff_stat_truncated: false,
      changed_paths_since_baseline: [],
      changed_paths_total: 0,
      changed_paths_truncated: false,
      attribution_complete: false,
      captured_at: Date.now(),
      note: 'Read-only snapshot at capture time; independent reviewers should inspect workspace directly.',
      ...overrides,
    });

    const classifyGitErr = (err) => {
      if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return { capture_status: 'overflow', capture_error: 'Git output exceeded capture buffer limit' };
      }
      if (err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT') {
        return { capture_status: 'timeout', capture_error: `Git capture exceeded ${totalBudgetMs}ms budget` };
      }
      const stderrStr = String(err?.stderr || err?.message || '').trim();
      if (/not a git repository/i.test(stderrStr)) {
        return { capture_status: 'not_git', capture_error: null, is_git_repo: false };
      }
      return { capture_status: 'error', capture_error: stderrStr.slice(0, 240) || 'Git command failed' };
    };

    const runGit = async (args, maxBuffer) => {
      const rem = deadline - Date.now();
      if (rem <= 15) {
        const timeoutErr = new Error('Git capture deadline exceeded');
        timeoutErr.code = 'ETIMEDOUT';
        throw timeoutErr;
      }
      return await execFileAsync(gitBin, ['--no-optional-locks', ...args], {
        cwd,
        env: gitEnv,
        encoding: 'utf8',
        timeout: rem,
        maxBuffer,
        windowsHide: true,
      });
    };

    try {
      // Phase 3.2.3 (P1-R02): Resolve repository toplevel root so subdirectory workspaces resolve porcelain paths accurately!
      const topRes = await runGit(['rev-parse', '--show-toplevel'], 16 * 1024);
      const repoRoot = topRes.stdout.trim();
      if (!repoRoot) {
        return baselineOnly
          ? {
              capture_status: 'not_git',
              is_git_repo: false,
              dirty_before_run: null,
              entries: {},
              total_entries: 0,
              entries_truncated: false,
              unreadable_entries_count: 0,
              sampled_large_entries_count: 0,
              captured_at: Date.now(),
            }
          : makeResult({ capture_status: 'not_git', is_git_repo: false });
      }

      const statusRes = await runGit(['status', '--porcelain=v1', '-z', '-uall'], statusMaxBuffer);
      const parsedStatus = parsePorcelainZStatus(statusRes.stdout);
      const {
        entries,
        total: currentTotal,
        truncated: currentTruncated,
        unreadableCount: currentUnreadable,
        sampledCount: currentSampled,
      } = await buildAsyncPorcelainEntries(parsedStatus, repoRoot, maxTrackedEntries);

      if (baselineOnly) {
        return {
          capture_status: 'ok',
          is_git_repo: true,
          dirty_before_run: currentTotal > 0,
          entries,
          total_entries: currentTotal,
          entries_truncated: currentTruncated,
          unreadable_entries_count: currentUnreadable,
          sampled_large_entries_count: currentSampled,
          captured_at: Date.now(),
        };
      }

      const renderedStatusLines = parsedStatus.map((e) =>
        `${e.code} ${e.origPath ? `${e.origPath} -> ${e.path}` : e.path}`
      );
      const rawStatus = renderedStatusLines.join('\n');

      const diffRes = await runGit(['diff', '--stat'], diffMaxBuffer);
      const rawDiff = diffRes.stdout.trimEnd();
      const cappedStatus = truncateUtf8ByBytes(rawStatus, statusDisplayByteCap);
      const cappedDiff = truncateUtf8ByBytes(rawDiff, diffDisplayByteCap);

      const changedPaths = [];
      if (baselineAvailable) {
        const allKeys = new Set([...Object.keys(baseline.entries), ...Object.keys(entries)]);
        for (const p of [...allKeys].sort()) {
          const prev = baseline.entries[p];
          const curr = entries[p];
          if (
            !prev ||
            !curr ||
            prev.unreadable ||
            curr.unreadable ||
            prev.code !== curr.code ||
            prev.sig !== curr.sig ||
            (prev.origPath || null) !== (curr.origPath || null)
          ) {
            changedPaths.push(p);
          }
        }
      }
      const changedTotal = changedPaths.length;
      const changedTruncated = changedTotal > maxChangedPaths;
      const totalUnreadable = baselineUnreadable + currentUnreadable;
      const totalSampled = baselineSampled + currentSampled;
      const attributionComplete = Boolean(
        baselineAvailable &&
        !baselineTruncated &&
        !currentTruncated &&
        !changedTruncated &&
        totalUnreadable === 0 &&
        totalSampled === 0
      );

      return makeResult({
        capture_status: 'ok',
        capture_error: null,
        is_git_repo: true,
        current_entries_truncated: currentTruncated,
        current_total_entries: currentTotal,
        unreadable_entries_count: totalUnreadable,
        sampled_large_entries_count: totalSampled,
        status_short: cappedStatus.text,
        status_short_truncated: cappedStatus.truncated,
        diff_stat: cappedDiff.text,
        diff_stat_truncated: cappedDiff.truncated,
        changed_paths_since_baseline: changedTruncated ? changedPaths.slice(0, maxChangedPaths) : changedPaths,
        changed_paths_total: changedTotal,
        changed_paths_truncated: changedTruncated,
        attribution_complete: attributionComplete,
      });
    } catch (err) {
      const classified = classifyGitErr(err);
      if (baselineOnly) {
        return {
          capture_status: classified.capture_status,
          capture_error: classified.capture_error || null,
          is_git_repo: classified.is_git_repo ?? null,
          dirty_before_run: null,
          entries: {},
          total_entries: 0,
          entries_truncated: false,
          unreadable_entries_count: 0,
          sampled_large_entries_count: 0,
          captured_at: Date.now(),
        };
      }
      return makeResult(classified);
    }
  }

  #memberKeyForRun(runRow) {
    return runRow?.bot_id || String(runRow?.bot_slug || '').toLowerCase();
  }

  #readEventsIncremental(runId, attemptId, providerId, eventsPath) {
    const adapter = this.adapters.get(providerId);
    let cursor = this.eventCursors.get(runId);
    if (!cursor || cursor.attemptId !== attemptId) {
      cursor = {
        attemptId,
        byteOffset: 0,
        remainder: '',
        decoder: new StringDecoder('utf8'),
        providerSessionId: null,
        lastMessage: null,
        stage: null,
        toolCalls: 0,
        errors: [],
      };
      this.eventCursors.set(runId, cursor);
    }
    if (!adapter || !eventsPath || !existsSync(eventsPath)) return cursor;

    let fd = null;
    try {
      fd = openSync(eventsPath, 'r');
      const st = fstatSync(fd);
      if (st.size > cursor.byteOffset) {
        const toRead = Math.min(st.size - cursor.byteOffset, 512 * 1024);
        const buf = Buffer.allocUnsafe(toRead);
        const n = readSync(fd, buf, 0, toRead, cursor.byteOffset);
        if (n > 0) {
          cursor.byteOffset += n;
          const text = cursor.remainder + cursor.decoder.write(buf.subarray(0, n));
          const lines = text.split('\n');
          const rem = lines.pop() ?? '';
          cursor.remainder = Buffer.byteLength(rem, 'utf8') > MAX_CURSOR_REMAINDER_BYTES
            ? truncateUtf8ByBytes(rem, MAX_CURSOR_REMAINDER_BYTES).text
            : rem;
          for (const line of lines) {
            if (!line.trim()) continue;
            let row;
            try { row = JSON.parse(line); } catch { continue; }
            const ev = adapter.parseEventLine(row.raw);
            if (!ev) continue;
            if (ev.providerSessionId) cursor.providerSessionId = ev.providerSessionId;
            if (ev.stage) cursor.stage = ev.stage;
            if (ev.isToolCall) cursor.toolCalls += 1;
            if (typeof ev.agentMessage === 'string') cursor.lastMessage = ev.agentMessage;
            if (typeof ev.agentMessageAppend === 'string') cursor.lastMessage = (cursor.lastMessage ?? '') + ev.agentMessageAppend;
            if (ev.errorText && cursor.errors.length < MAX_CURSOR_ERRORS) {
              cursor.errors.push(String(ev.errorText).slice(0, 400));
            }
          }
        }
      }
    } catch {
      // Ignore transient open races while supervisor initializes file
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
    return cursor;
  }

  #syncActiveRunEvents() {
    if (!this.db) return;
    for (const [runId, active] of this.activeSupervisors.entries()) {
      const row = this.db
        .prepare('SELECT provider, events_path, meta_path, worker_pgid FROM task_runs WHERE run_id = ? AND attempt_id = ?')
        .get(runId, active.attemptId);
      if (!row) continue;

      let pgid = row.worker_pgid;
      if (!pgid) {
        const m = this.#readRunMeta(row.meta_path, active.attemptId);
        if (m?.worker_pgid) pgid = m.worker_pgid;
      }

      const parsed = this.#readEventsIncremental(runId, active.attemptId, row.provider, row.events_path);
      this.db
        .prepare(`
          UPDATE task_runs
          SET worker_pgid = COALESCE(?, worker_pgid),
              provider_session_id = COALESCE(?, provider_session_id),
              stage = COALESCE(?, stage),
              tool_call_count = ?,
              result_text = COALESCE(?, result_text),
              updated_at = ?
          WHERE run_id = ? AND attempt_id = ? AND status = 'RUNNING'
        `)
        .run(
          pgid || null,
          parsed.providerSessionId || null,
          parsed.stage || null,
          parsed.toolCalls,
          parsed.lastMessage || null,
          Date.now(),
          runId,
          active.attemptId
        );
    }
  }

  #flushPendingFailedRuns() {
    if (!this.db || this.pendingFailedRuns.size === 0) return;
    for (const [runId, spec] of [...this.pendingFailedRuns.entries()]) {
      try {
        this.#applyStartupFailureInDb(spec);
        this.pendingFailedRuns.delete(runId);
      } catch {}
    }
  }

  #commitRunTerminalAndParent({
    taskId,
    runId,
    attemptId,
    verified,
    supervisorPid = null,
    workerPgid = null,
    forcedInterruptReason = null,
    isRecovery = false,
    workspaceChanges = null,
  }) {
    if (!this.db) return null;
    const runMetaRow = this.db
      .prepare(`
        SELECT tr.run_id, tr.attempt_id, tr.bot_id, tr.bot_session_generation, tr.delivered_msg_rowid, tr.bot_slug, tr.provider, tr.is_ephemeral, tr.resumed_from_session_id,
               t.thread_id, t.mode, t.group_id
        FROM task_runs tr
        JOIN tasks t ON t.task_id = tr.task_id
        WHERE tr.run_id = ? AND tr.attempt_id = ?
      `)
      .get(runId, attemptId);
    if (!runMetaRow) return null;

    const now = Date.now();
    const { validReceipt, integrityOk, actualSha, integrityError, parsed } = verified;

    let finalStatus;
    let errMsg = null;
    let trustedSessionId = null;
    let finalResultText = typeof parsed.lastMessage === 'string' ? parsed.lastMessage : null;

    if (forcedInterruptReason || !validReceipt) {
      finalStatus = 'INTERRUPTED';
      errMsg = forcedInterruptReason || 'Missing or invalid HMAC supervisor receipt on exit.';
    } else if (validReceipt.cancelled) {
      finalStatus = 'CANCELLED';
      errMsg = 'Cancelled by user or controller';
    } else if (validReceipt.timed_out) {
      finalStatus = 'FAILED';
      const limitSec = Number(validReceipt.timeout_ms) > 0 ? Math.round(Number(validReceipt.timeout_ms) / 1000) : null;
      errMsg = limitSec ? `Execution timed out (limit ${limitSec}s)` : 'Execution timed out';
    } else if (validReceipt.events_overflow) {
      finalStatus = 'FAILED';
      errMsg = validReceipt.events_write_error || 'Events output exceeded 8 MiB hard cap';
    } else if (validReceipt.spawn_error || validReceipt.exit_code !== 0) {
      finalStatus = 'FAILED';
      const detail = validReceipt.spawn_error || validReceipt.stderr_tail || (parsed.errors || []).join('; ') || '';
      errMsg = `Provider exited with code ${validReceipt.exit_code}: ${String(detail).slice(0, 400)}`;
    } else if (!integrityOk) {
      finalStatus = 'INTERRUPTED';
      errMsg = `Untrusted completion rejected: ${integrityError || 'events digest mismatch'}`;
    } else if (parsed.sawTurnFailed || !parsed.sawTurnCompleted) {
      finalStatus = 'FAILED';
      const detail = parsed.sawTurnFailed && (parsed.errors || []).join('; ');
      errMsg = detail || 'Provider exited 0 without a valid turn.completed event';
    } else if (!finalResultText || !finalResultText.trim()) {
      finalStatus = 'FAILED';
      errMsg = 'Provider completed turn with empty final response';
    } else if (!runMetaRow.is_ephemeral && !parsed.providerSessionId) {
      finalStatus = 'FAILED';
      errMsg = 'Stateful run completed without a valid provider_session_id UUID';
    } else if (
      runMetaRow.resumed_from_session_id &&
      parsed.providerSessionId !== runMetaRow.resumed_from_session_id
    ) {
      finalStatus = 'FAILED';
      errMsg = `Session resume UUID mismatch: expected ${runMetaRow.resumed_from_session_id}, got ${parsed.providerSessionId}`;
    } else {
      finalStatus = 'SUCCEEDED';
      trustedSessionId = parsed.providerSessionId || null;
    }

    let parentStatus = null;
    let nextWaveSpecs = [];
    const nextWaveReservedTurns = [];
    const nextWaveReservedLocks = [];
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      // Never COALESCE unverified incremental values into a SUCCEEDED run!
      const persistedSessionId = finalStatus === 'SUCCEEDED'
        ? trustedSessionId
        : (runMetaRow.resumed_from_session_id || null);

      const runUpd = this.db
        .prepare(`
          UPDATE task_runs
          SET status = ?, stage = ?,
              supervisor_pid = COALESCE(?, supervisor_pid),
              worker_pgid = COALESCE(?, worker_pgid),
              provider_session_id = ?,
              events_sha256 = ?,
              result_text = ?,
              error_message = ?,
              tool_call_count = ?,
              updated_at = ?,
              finished_at = ?
          WHERE run_id = ? AND attempt_id = ? AND status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED')
        `)
        .run(
          finalStatus,
          finalStatus.toLowerCase(),
          supervisorPid || validReceipt?.supervisor_pid || null,
          workerPgid || validReceipt?.worker_pgid || null,
          persistedSessionId,
          actualSha || null,
          finalResultText,
          errMsg,
          parsed.toolCalls || 0,
          now,
          validReceipt?.finished_at || now,
          runId,
          attemptId
        );

      // P1-03: Bind Provider Session & insert trusted Thread message IMMEDIATELY when THIS member finishes
      // (before releasing this member's turn mutex!), preventing multi-member stateful session splits!
      // Phase 3: ONLY stateful modes ('single' and 'conversation') bind reusable ACTIVE provider sessions;
      // structured panel/debate/lead runs ('independent', 'lead', 'debate') remain clean & isolated!
      if (runUpd.changes === 1 && finalStatus === 'SUCCEEDED') {
        let boundActiveSessionId = null;
        if (trustedSessionId && ['single', 'conversation'].includes(runMetaRow.mode) && !runMetaRow.is_ephemeral) {
          // F-02: Coordinate in-flight run completion against Bot's current session_generation!
          let targetSessionStatus = 'ACTIVE';
          if (runMetaRow.bot_id) {
            const botNow = this.db
              .prepare('SELECT status, session_generation FROM bots WHERE bot_id = ?')
              .get(runMetaRow.bot_id);
            if (
              !botNow ||
              botNow.status !== 'ACTIVE' ||
              runMetaRow.bot_session_generation === null ||
              runMetaRow.bot_session_generation === undefined ||
              Number(botNow.session_generation) !== Number(runMetaRow.bot_session_generation)
            ) {
              targetSessionStatus = 'INVALIDATED';
            }
          }
          if (targetSessionStatus === 'ACTIVE' && runMetaRow.group_id) {
            const grpNow = this.db.prepare('SELECT status, rules_generation FROM groups WHERE group_id = ?').get(runMetaRow.group_id);
            const stillMember = runMetaRow.bot_id
              ? this.db.prepare('SELECT membership_id FROM group_members WHERE group_id = ? AND bot_id = ?').get(runMetaRow.group_id, runMetaRow.bot_id)
              : { membership_id: null };
            let expectedRulesGen = null;
            let expectedMembershipId = null;
            const orchMeta = this.db.prepare('SELECT state_json FROM group_orchestration_state WHERE task_id = ?').get(taskId);
            if (orchMeta?.state_json) {
              try {
                const parsedOrchMeta = JSON.parse(orchMeta.state_json);
                expectedRulesGen = parsedOrchMeta?.group_rules_generation ?? null;
                expectedMembershipId = parsedOrchMeta?.run_membership_id?.[runId] ?? null;
              } catch {}
            }
            if (
              !grpNow ||
              grpNow.status !== 'ACTIVE' ||
              !stillMember ||
              (expectedRulesGen !== null && Number(grpNow.rules_generation) !== Number(expectedRulesGen)) ||
              (runMetaRow.bot_id && (!expectedMembershipId || !stillMember.membership_id || String(stillMember.membership_id) !== String(expectedMembershipId)))
            ) {
              targetSessionStatus = 'INVALIDATED';
            }
          }
          const bindResult = this.#bindProviderSession({
            threadId: runMetaRow.thread_id,
            botId: runMetaRow.bot_id || null,
            memberKey: this.#memberKeyForRun(runMetaRow),
            botSlug: runMetaRow.bot_slug,
            provider: runMetaRow.provider,
            providerSessionId: trustedSessionId,
            targetStatus: targetSessionStatus,
            now,
          });
          if (bindResult?.status === 'ACTIVE') {
            boundActiveSessionId = trustedSessionId;
          }
        }
        if (finalResultText) {
          const parsedMentions = extractMentions(finalResultText);
          this.db
            .prepare(`
              INSERT OR IGNORE INTO thread_messages
                (message_id, thread_id, task_id, run_id, role, author_slug, content, mentions_json, is_trusted_result, created_at)
              VALUES (?, ?, ?, ?, 'bot', ?, ?, ?, 1, ?)
            `)
            .run(
              `msg_${runId}`,
              runMetaRow.thread_id,
              taskId,
              runId,
              runMetaRow.bot_slug,
              finalResultText,
              JSON.stringify(parsedMentions.mentions),
              now
            );
        }
        // P1-06 / P1-06-R: Advance per-member delivered watermark cursor ONLY when this run bound an ACTIVE
        // provider session (NEVER let an INVALIDATED run pollute a new session's cursor!), bound to BOTH
        // `provider_session_id` AND `session_generation`, and ONLY up to `delivered_msg_rowid`!
        if (
          runMetaRow.mode === 'conversation' &&
          boundActiveSessionId &&
          runMetaRow.delivered_msg_rowid !== null &&
          runMetaRow.delivered_msg_rowid !== undefined
        ) {
          const memberKey = this.#memberKeyForRun(runMetaRow);
          const curGen = Number(runMetaRow.bot_session_generation || 0);
          const existingCur = this.db
            .prepare('SELECT provider_session_id, session_generation, last_delivered_msg_rowid FROM thread_member_cursors WHERE thread_id = ? AND member_key = ?')
            .get(runMetaRow.thread_id, memberKey);
          const sameActiveSession = Boolean(
            existingCur &&
            existingCur.provider_session_id === boundActiveSessionId &&
            Number(existingCur.session_generation) === curGen
          );
          const nextWatermark = sameActiveSession
            ? Math.max(Number(existingCur.last_delivered_msg_rowid || 0), Number(runMetaRow.delivered_msg_rowid))
            : Number(runMetaRow.delivered_msg_rowid);
          this.db
            .prepare(`
              INSERT INTO thread_member_cursors (thread_id, member_key, provider_session_id, session_generation, last_delivered_msg_rowid, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(thread_id, member_key) DO UPDATE SET
                provider_session_id = excluded.provider_session_id,
                session_generation = excluded.session_generation,
                last_delivered_msg_rowid = excluded.last_delivered_msg_rowid,
                updated_at = excluded.updated_at
            `)
            .run(runMetaRow.thread_id, memberKey, boundActiveSessionId, curGen, nextWatermark, now);
        }
        this.db.prepare('UPDATE threads SET updated_at = ? WHERE thread_id = ?').run(now, runMetaRow.thread_id);
      }

      if (!isRecovery) {
        const adv = this.#advanceGroupOrchestrationInTx({
          taskId,
          finishingRunId: runId,
          now,
          reservedTurnsOut: nextWaveReservedTurns,
          reservedLocksOut: nextWaveReservedLocks,
        });
        nextWaveSpecs = adv.launchSpecs;
      }

      if (runUpd.changes === 1 && workspaceChanges) {
        this.db
          .prepare('UPDATE tasks SET workspace_changes_json = ?, updated_at = ? WHERE task_id = ?')
          .run(JSON.stringify(workspaceChanges), now, taskId);
      }

      parentStatus = this.#recomputeParentTaskStatusInTx(taskId, now);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      for (const t of nextWaveReservedTurns) {
        if (this.activeThreadBotTurns.get(t.key) === t.runId) this.activeThreadBotTurns.delete(t.key);
      }
      for (const l of nextWaveReservedLocks) {
        if (this.activeProviderSessions.get(l.key) === l.runId) this.activeProviderSessions.delete(l.key);
      }
      throw err;
    }

    for (const spec of nextWaveSpecs) {
      this.#launchSupervisorForRun(spec);
    }

    this.#notifyWaitersIfTerminal(taskId, parentStatus);
    return parentStatus;
  }

  /**
   * P1-06 / P1-06-R: Per-member delivered watermark incremental digest:
   * - Binds `thread_member_cursors` to BOTH `provider_session_id` AND `session_generation`!
   *   When `resumeSessionId` is null (brand-new session after RULES.md update, member remove/re-add, or first turn),
   *   rebuilds from `startAfterRowId = 0` and includes this Bot's own prior replies so zero history is lost.
   * - Packs newest unread messages verbatim under `maxBytes` + guarantees `mustIncludeMessageId`.
   * - When unread messages exceed the 25-row or `maxBytes` verbatim window, reserves a dedicated compact
   *   `[OMITTED EARLIER UNREAD MESSAGES SUMMARY]` index listing omitted message IDs, authors, and previews
   *   (plus exact count & oldest ID if >100 rows) so older unread messages are NEVER silently skipped!
   */
  #buildIncrementalThreadDigest({
    threadId,
    memberKey,
    botId = null,
    sessionGeneration = 0,
    resumeSessionId = null,
    mustIncludeMessageId = null,
    maxBytes = 16384,
  }) {
    const cursorRow = this.db
      .prepare('SELECT provider_session_id, session_generation, last_delivered_msg_rowid FROM thread_member_cursors WHERE thread_id = ? AND member_key = ?')
      .get(threadId, memberKey);
    const canReuseCursor = Boolean(
      resumeSessionId &&
      cursorRow &&
      cursorRow.provider_session_id &&
      cursorRow.provider_session_id === resumeSessionId &&
      Number(cursorRow.session_generation) === Number(sessionGeneration || 0)
    );
    const startAfterRowId = canReuseCursor ? Number(cursorRow.last_delivered_msg_rowid || 0) : 0;
    const skipOwnBotReplies = Boolean(canReuseCursor && startAfterRowId > 0 && botId);

    const totalEligibleRow = skipOwnBotReplies
      ? this.db
        .prepare(`
          SELECT COUNT(*) AS cnt
          FROM thread_messages tm
          LEFT JOIN task_runs tr ON tr.run_id = tm.run_id
          WHERE tm.thread_id = ? AND tm.is_trusted_result = 1 AND tm.rowid > ?
            AND NOT (tm.role = 'bot' AND tr.bot_id = ?)
        `)
        .get(threadId, startAfterRowId, botId)
      : this.db
        .prepare(`
          SELECT COUNT(*) AS cnt
          FROM thread_messages tm
          WHERE tm.thread_id = ? AND tm.is_trusted_result = 1 AND tm.rowid > ?
        `)
        .get(threadId, startAfterRowId);
    const totalEligibleCount = Number(totalEligibleRow?.cnt || 0);

    const rawRecent = skipOwnBotReplies
      ? this.db
        .prepare(`
          SELECT tm.rowid AS rid, tm.message_id, tm.role, tm.author_slug, tm.content, tm.reply_to_message_id, tm.created_at,
                 tr.bot_id AS run_bot_id
          FROM thread_messages tm
          LEFT JOIN task_runs tr ON tr.run_id = tm.run_id
          WHERE tm.thread_id = ? AND tm.is_trusted_result = 1 AND tm.rowid > ?
            AND NOT (tm.role = 'bot' AND tr.bot_id = ?)
          ORDER BY tm.rowid DESC
          LIMIT 100
        `)
        .all(threadId, startAfterRowId, botId)
      : this.db
        .prepare(`
          SELECT tm.rowid AS rid, tm.message_id, tm.role, tm.author_slug, tm.content, tm.reply_to_message_id, tm.created_at,
                 tr.bot_id AS run_bot_id
          FROM thread_messages tm
          LEFT JOIN task_runs tr ON tr.run_id = tm.run_id
          WHERE tm.thread_id = ? AND tm.is_trusted_result = 1 AND tm.rowid > ?
          ORDER BY tm.rowid DESC
          LIMIT 100
        `)
        .all(threadId, startAfterRowId);

    const candidates = [...rawRecent];
    const beyondFetchCount = Math.max(0, totalEligibleCount - rawRecent.length);

    // Guarantee mustIncludeMessageId is present even if older than the 100-row slice
    if (mustIncludeMessageId && !candidates.some((m) => m.message_id === mustIncludeMessageId)) {
      const triggerRow = this.db
        .prepare(`
          SELECT tm.rowid AS rid, tm.message_id, tm.role, tm.author_slug, tm.content, tm.reply_to_message_id, tm.created_at,
                 tr.bot_id AS run_bot_id
          FROM thread_messages tm
          LEFT JOIN task_runs tr ON tr.run_id = tm.run_id
          WHERE tm.thread_id = ? AND tm.message_id = ? AND tm.is_trusted_result = 1
        `)
        .get(threadId, mustIncludeMessageId);
      if (triggerRow) candidates.unshift(triggerRow);
    }

    if (candidates.length === 0) {
      return { text: '', maxDeliveredRowId: startAfterRowId, omittedCount: 0, omittedMessageIds: [], truncatedCount: 0, truncatedMessageIds: [] };
    }

    const formatVerbatimEntry = (m) => {
      const replyTag = m.reply_to_message_id ? ` reply_to=${m.reply_to_message_id}` : '';
      const rawContent = String(m.content || '');
      const origBytes = Buffer.byteLength(rawContent, 'utf8');
      const { text: capped, truncated } = truncateUtf8ByBytes(rawContent, 3072);
      const shownBytes = Buffer.byteLength(capped, 'utf8');
      const truncMarker = truncated
        ? `\n...[TRUNCATED: message_id=${m.message_id} showed ${shownBytes}/${origBytes} bytes; inspect full message via pod_thread(action="get", thread_id="${threadId}")]`
        : '';
      return {
        entry: `[${m.role}/${m.author_slug} id=${m.message_id}${replyTag}]:\n${capped}${truncMarker}`,
        truncated,
        origBytes,
        shownBytes,
      };
    };

    const packVerbatim = (budgetBytes, maxVerbatimRows = 25) => {
      const header = `[RECENT SHARED GROUP THREAD MESSAGES (${threadId})]`;
      let used = Buffer.byteLength(header, 'utf8');
      const selected = [];
      const seen = new Set();

      if (mustIncludeMessageId) {
        const idx = candidates.findIndex((m) => m.message_id === mustIncludeMessageId);
        if (idx !== -1) {
          const m = candidates[idx];
          const fmt = formatVerbatimEntry(m);
          selected.push({
            rid: Number(m.rid),
            messageId: m.message_id,
            role: m.role,
            authorSlug: m.author_slug,
            entry: fmt.entry,
            truncated: fmt.truncated,
            origBytes: fmt.origBytes,
            shownBytes: fmt.shownBytes,
          });
          seen.add(m.message_id);
          used += Buffer.byteLength(fmt.entry, 'utf8') + 2;
        }
      }

      for (const m of candidates) {
        if (seen.has(m.message_id)) continue;
        if (selected.length >= maxVerbatimRows) break;
        const fmt = formatVerbatimEntry(m);
        const entryBytes = Buffer.byteLength(fmt.entry, 'utf8') + 2;
        if (selected.length > 0 && used + entryBytes > budgetBytes) break;
        selected.push({
          rid: Number(m.rid),
          messageId: m.message_id,
          role: m.role,
          authorSlug: m.author_slug,
          entry: fmt.entry,
          truncated: fmt.truncated,
          origBytes: fmt.origBytes,
          shownBytes: fmt.shownBytes,
        });
        seen.add(m.message_id);
        used += entryBytes;
      }
      return { header, selected, seen };
    };

    const buildOmittedSummary = (omittedList, summaryBudget) => {
      const totalOm = omittedList.length + beyondFetchCount;
      if (totalOm === 0) return '';
      const omittedChrono = [...omittedList].sort((a, b) => Number(a.rid) - Number(b.rid));
      const summaryHeader = `[OMITTED EARLIER UNREAD MESSAGES SUMMARY: omitted_count=${totalOm}; older unread messages exceeded the verbatim digest window — compact index below; inspect full text via pod_thread(action="get", thread_id="${threadId}")]`;
      const summaryLines = [summaryHeader];
      let summaryUsed = Buffer.byteLength(summaryHeader, 'utf8');
      let unindexedOlder = beyondFetchCount;

      for (let idx = 0; idx < omittedChrono.length; idx += 1) {
        const om = omittedChrono[idx];
        const preview = String(om.content || '').replace(/\s+/g, ' ').trim();
        const shortPreview = truncateUtf8ByBytes(preview, 120).text;
        const line = `- [${om.role}/${om.author_slug} id=${om.message_id}]: ${shortPreview}`;
        const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
        if (summaryUsed + lineBytes + 140 > summaryBudget) {
          unindexedOlder += (omittedChrono.length - idx);
          break;
        }
        summaryLines.push(line);
        summaryUsed += lineBytes;
      }

      if (unindexedOlder > 0) {
        const oldestRow = skipOwnBotReplies
          ? this.db
            .prepare(`
              SELECT tm.message_id
              FROM thread_messages tm
              LEFT JOIN task_runs tr ON tr.run_id = tm.run_id
              WHERE tm.thread_id = ? AND tm.is_trusted_result = 1 AND tm.rowid > ?
                AND NOT (tm.role = 'bot' AND tr.bot_id = ?)
              ORDER BY tm.rowid ASC
              LIMIT 1
            `)
            .get(threadId, startAfterRowId, botId)
          : this.db
            .prepare(`
              SELECT tm.message_id
              FROM thread_messages tm
              WHERE tm.thread_id = ? AND tm.is_trusted_result = 1 AND tm.rowid > ?
              ORDER BY tm.rowid ASC
              LIMIT 1
            `)
            .get(threadId, startAfterRowId);
        const oldestTag = oldestRow?.message_id ? ` oldest_unread_id=${oldestRow.message_id}` : '';
        summaryLines.push(`... (+${unindexedOlder} additional omitted unread message(s);${oldestTag} inspect via pod_thread)`);
      }
      return summaryLines.join('\n');
    };

    const buildTruncatedNotice = (items, noticeBudget) => {
      if (!items || items.length === 0) return '';
      const noticeHeader = `[TRUNCATED UNREAD MESSAGES NOTICE: truncated_count=${items.length}; per-message 3072-byte cap applied — inspect full text via pod_thread(action="get", thread_id="${threadId}")]`;
      const noticeLines = [noticeHeader];
      let usedBytes = Buffer.byteLength(noticeHeader, 'utf8');
      for (let idx = 0; idx < items.length; idx += 1) {
        const item = items[idx];
        const line = `- [${item.role}/${item.authorSlug} id=${item.messageId}]: showed ${item.shownBytes}/${item.origBytes} bytes`;
        const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
        if (usedBytes + lineBytes + 80 > noticeBudget) {
          noticeLines.push(`... (+${items.length - idx} additional truncated message(s))`);
          break;
        }
        noticeLines.push(line);
        usedBytes += lineBytes;
      }
      return noticeLines.join('\n');
    };

    const summaryBudget = Math.min(3072, Math.max(512, Math.floor(maxBytes * 0.25)));
    const noticeBudget = Math.min(1536, Math.max(384, Math.floor(maxBytes * 0.15)));

    // Pass 1: Try full verbatim fit under maxBytes (zero overhead on normal turns!)
    let packed = packVerbatim(maxBytes, 25);
    let omittedCandidates = candidates.filter((m) => !packed.seen.has(m.message_id));
    let totalOmitted = omittedCandidates.length + beyondFetchCount;
    let omittedSummaryBlock = buildOmittedSummary(omittedCandidates, summaryBudget);

    // Pass 2: If overflow detected on Pass 1, tighten verbatim budget to reserve summary space cleanly
    if (totalOmitted > 0) {
      const verbatimBudget = Math.max(1024, maxBytes - summaryBudget);
      packed = packVerbatim(verbatimBudget, 25);
      omittedCandidates = candidates.filter((m) => !packed.seen.has(m.message_id));
      totalOmitted = omittedCandidates.length + beyondFetchCount;
      omittedSummaryBlock = buildOmittedSummary(omittedCandidates, summaryBudget);
    }

    // Sort selected verbatim messages chronologically (oldest -> newest) for natural reading order
    packed.selected.sort((a, b) => a.rid - b.rid);

    // P1-06-R-B: Explicit traceable notice for truncated messages + STRICT total digest byte budget <= maxBytes!
    let truncatedItems = packed.selected.filter((item) => item.truncated);
    let truncatedNoticeBlock = buildTruncatedNotice(truncatedItems, noticeBudget);

    const assembleText = () => {
      const parts = [packed.header];
      if (omittedSummaryBlock) parts.push(omittedSummaryBlock);
      if (truncatedNoticeBlock) parts.push(truncatedNoticeBlock);
      parts.push(...packed.selected.map((item) => item.entry));
      return parts.join('\n\n');
    };

    let finalText = assembleText();
    // Strictly enforce Buffer.byteLength(finalText, 'utf8') <= maxBytes by demoting oldest non-trigger
    // verbatim entries into omittedSummaryBlock until the full assembled digest (including notices!) fits!
    while (Buffer.byteLength(finalText, 'utf8') > maxBytes && packed.selected.length > 1) {
      const evictIdx = packed.selected.findIndex((item) => item.messageId !== mustIncludeMessageId);
      if (evictIdx === -1) break;
      const [evicted] = packed.selected.splice(evictIdx, 1);
      packed.seen.delete(evicted.messageId);
      omittedCandidates = candidates.filter((m) => !packed.seen.has(m.message_id));
      totalOmitted = omittedCandidates.length + beyondFetchCount;
      omittedSummaryBlock = buildOmittedSummary(omittedCandidates, summaryBudget);
      truncatedItems = packed.selected.filter((item) => item.truncated);
      truncatedNoticeBlock = buildTruncatedNotice(truncatedItems, noticeBudget);
      finalText = assembleText();
    }
    if (Buffer.byteLength(finalText, 'utf8') > maxBytes) {
      finalText = truncateUtf8ByBytes(finalText, maxBytes).text;
    }

    const maxDeliveredRowId = packed.selected.reduce((mx, item) => Math.max(mx, item.rid), startAfterRowId);
    return {
      text: finalText,
      maxDeliveredRowId,
      omittedCount: totalOmitted,
      omittedMessageIds: omittedCandidates.map((m) => m.message_id),
      truncatedCount: truncatedItems.length,
      truncatedMessageIds: truncatedItems.map((item) => item.messageId),
    };
  }

  #advanceGroupOrchestrationInTx({ taskId, finishingRunId, now, reservedTurnsOut, reservedLocksOut }) {
    const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!task || TERMINAL_TASK_STATES.has(task.status)) {
      return { launchSpecs: [] };
    }
    const orch = this.db
      .prepare("SELECT * FROM group_orchestration_state WHERE task_id = ? AND phase = 'running'")
      .get(taskId);
    if (!orch) {
      return { launchSpecs: [] };
    }

    const allRuns = this.db
      .prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY round_num ASC, run_id ASC')
      .all(taskId);
    if (allRuns.some((r) => !TERMINAL_RUN_STATES.has(r.status))) {
      return { launchSpecs: [] };
    }

    let state = {};
    try { state = JSON.parse(orch.state_json || '{}'); } catch {}

    const settleOrch = (phase, stopReason) => {
      state.stop_reason = stopReason;
      this.db
        .prepare('UPDATE group_orchestration_state SET phase = ?, state_json = ?, updated_at = ? WHERE task_id = ?')
        .run(phase, JSON.stringify(state), now, taskId);
      return { launchSpecs: [] };
    };

    const currentRound = Number(orch.current_round || 1);
    const currentRoundRuns = allRuns.filter((r) => Number(r.round_num) === currentRound);
    const succeededInRound = currentRoundRuns.filter((r) => r.status === 'SUCCEEDED');
    const allCancelledInRound = currentRoundRuns.length > 0 && currentRoundRuns.every((r) => r.status === 'CANCELLED');

    if (allCancelledInRound) {
      return settleOrch('cancelled', 'CANCELLED');
    }

    if (orch.orchestration_kind === 'independent') {
      return settleOrch('settled', 'COMPLETED');
    }

    const groupRow = this.db.prepare('SELECT * FROM groups WHERE group_id = ?').get(orch.group_id);
    if (!groupRow || groupRow.status !== 'ACTIVE') {
      return settleOrch('settled', 'GROUP_ARCHIVED');
    }
    const groupMembers = this.groupManager.listGroupMemberRows(groupRow.group_id);
    const storedCtx = {
      callerRole: state.caller_role || (task.caller_conversation_id ? 'mcp_server' : 'local_admin'),
      conversationId: state.caller_conversation_id ?? task.caller_conversation_id ?? null,
      origin: state.origin || task.origin || 'group_turn',
    };
    const timeoutMs = normalizeTaskTimeoutMs(state.timeout_ms);
    const writePolicy = state.write_policy || 'readonly';

    // Helper: build verified round contributions text
    const renderRoundContributions = (roundNum, runs) => {
      const chunks = runs.map((r) => {
        const body = r.status === 'SUCCEEDED'
          ? truncateUtf8ByBytes(String(r.result_text || ''), 12 * 1024).text
          : `[Status: ${r.status}${r.error_message ? ` — ${r.error_message}` : ''}]`;
        return `<member_contribution round="${roundNum}" slug="${r.bot_slug}" status="${r.status}">\n${body}\n</member_contribution>`;
      });
      return chunks.join('\n\n');
    };

    // 1. LEAD MODE: Round 1 specialists -> Round 2 lead synthesis
    if (orch.orchestration_kind === 'lead') {
      if (state.stage === 'lead_synthesis') {
        return settleOrch('settled', 'LEAD_SYNTHESIS_COMPLETED');
      }
      if (succeededInRound.length === 0) {
        return settleOrch('settled', 'ALL_SPECIALISTS_FAILED');
      }
      const leadMember = groupMembers.find((m) => m.bot_id === state.lead_bot_id && m.bot_status === 'ACTIVE');
      if (!leadMember) {
        return settleOrch('settled', 'LEAD_BOT_UNAVAILABLE');
      }
      if (Number(orch.runs_launched) + 1 > Number(orch.total_runs_budget)) {
        return settleOrch('settled', 'RUN_BUDGET_REACHED');
      }
      const activeCount = this.db
        .prepare("SELECT COUNT(*) as c FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
        .get()?.c || 0;
      if (activeCount + 1 > MAX_CONCURRENT_ACTIVE_RUNS) {
        return settleOrch('settled', 'CONCURRENCY_LIMIT_REACHED');
      }

      let leadBot;
      try {
        leadBot = this.#resolveMemberBotForExecution(leadMember.bot_id, storedCtx, null);
      } catch {
        return settleOrch('settled', 'LEAD_BOT_ACCESS_DENIED');
      }
      const adapter = this.adapters.get(leadBot.provider);
      if (!adapter || !adapter.getCapabilities()?.available) {
        return settleOrch('settled', 'PROVIDER_UNAVAILABLE');
      }
      const groupCtxBlock = buildGroupSharedContextBlock({
        group: groupRow,
        members: groupMembers,
        dataPaths: this.paths,
        mode: 'lead',
        memberRole: 'lead',
      });
      leadBot = { ...leadBot, soul: combineBotAndGroupPreamble(leadBot.soul, groupCtxBlock) };

      const synthesisPrompt = [
        `[GROUP LEAD SYNTHESIS — ROUND 2]`,
        `You are the Lead (${leadBot.slug}) of Group ${groupRow.slug}. Synthesize the specialist contributions below into a decisive, well-structured final answer for the user's request.`,
        `[ORIGINAL REQUEST]\n${state.base_prompt || task.prompt}`,
        `[ROUND 1 SPECIALIST CONTRIBUTIONS]\n${renderRoundContributions(1, currentRoundRuns)}`,
      ].join('\n\n');

      const nextRound = currentRound + 1;
      const runId = `run_${randomUUID().slice(0, 12)}`;
      const attemptId = `att_${randomUUID().slice(0, 12)}`;
      const runDir = join(this.paths.runsDir, runId);
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      const metaPath = join(runDir, `${attemptId}.meta.json`);
      const eventsPath = join(runDir, `${attemptId}.events.jsonl`);
      const receiptPath = join(runDir, `${attemptId}.receipt.json`);

      this.db
        .prepare(`
          INSERT INTO task_runs
            (run_id, task_id, round_num, bot_id, bot_session_generation, bot_slug, provider, attempt_id, is_ephemeral, status, stage, resumed_from_session_id, provider_session_id, meta_path, events_path, receipt_path, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'SPAWNING', 'spawning', NULL, NULL, ?, ?, ?, ?)
        `)
        .run(runId, taskId, nextRound, leadBot.bot_id, leadBot.session_generation, leadBot.slug, leadBot.provider, attemptId, metaPath, eventsPath, receiptPath, now);

      state.stage = 'lead_synthesis';
      this.db
        .prepare('UPDATE group_orchestration_state SET current_round = ?, runs_launched = ?, state_json = ?, updated_at = ? WHERE task_id = ?')
        .run(nextRound, Number(orch.runs_launched) + 1, JSON.stringify(state), now, taskId);

      return {
        launchSpecs: [{
          taskId,
          threadId: task.thread_id,
          prompt: synthesisPrompt,
          cwd: task.cwd,
          writePolicy,
          ephemeral: true,
          timeoutMs,
          rec: {
            runId, attemptId, runDir, metaPath, eventsPath, receiptPath,
            bot: leadBot, adapter, resumeSessionId: null, turnKey: null, lockKey: null,
          },
        }],
      };
    }

    // 2. DEBATE MODE: Round k -> Round k+1 cross-critique up to max_rounds
    if (orch.orchestration_kind === 'debate') {
      if (currentRound >= Number(orch.max_rounds)) {
        return settleOrch('settled', 'MAX_ROUNDS_COMPLETED');
      }
      if (succeededInRound.length === 0) {
        return settleOrch('settled', 'PREVIOUS_ROUND_FAILED');
      }
      const nextRound = currentRound + 1;
      const targetIds = Array.isArray(state.member_bot_ids) ? state.member_bot_ids : [];
      const activeMembers = targetIds
        .map((id) => groupMembers.find((m) => m.bot_id === id && m.bot_status === 'ACTIVE'))
        .filter(Boolean);
      if (activeMembers.length === 0) {
        return settleOrch('settled', 'NO_ACTIVE_MEMBERS');
      }
      if (Number(orch.runs_launched) + activeMembers.length > Number(orch.total_runs_budget)) {
        return settleOrch('settled', 'RUN_BUDGET_REACHED');
      }
      const activeCount = this.db
        .prepare("SELECT COUNT(*) as c FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
        .get()?.c || 0;
      if (activeCount + activeMembers.length > MAX_CONCURRENT_ACTIVE_RUNS) {
        return settleOrch('settled', 'CONCURRENCY_LIMIT_REACHED');
      }

      const priorTranscript = renderRoundContributions(currentRound, currentRoundRuns);
      const launchSpecs = [];
      for (const m of activeMembers) {
        let memberBot;
        try {
          memberBot = this.#resolveMemberBotForExecution(m.bot_id, storedCtx, null);
        } catch {
          continue;
        }
        const adapter = this.adapters.get(memberBot.provider);
        if (!adapter || !adapter.getCapabilities()?.available) continue;
        const groupCtxBlock = buildGroupSharedContextBlock({
          group: groupRow,
          members: groupMembers,
          dataPaths: this.paths,
          mode: 'debate',
          memberRole: m.role,
        });
        memberBot = { ...memberBot, soul: combineBotAndGroupPreamble(memberBot.soul, groupCtxBlock) };

        const debatePrompt = [
          `[GROUP STRUCTURED DEBATE — ROUND ${nextRound} OF ${orch.max_rounds}]`,
          `Review all Round ${currentRound} positions below. Critically evaluate peer arguments, challenge weak assumptions, acknowledge valid points, and refine your own conclusion.`,
          `[ORIGINAL QUESTION]\n${state.base_prompt || task.prompt}`,
          `[ROUND ${currentRound} POSITIONS]\n${priorTranscript}`,
        ].join('\n\n');

        const runId = `run_${randomUUID().slice(0, 12)}`;
        const attemptId = `att_${randomUUID().slice(0, 12)}`;
        const runDir = join(this.paths.runsDir, runId);
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        const metaPath = join(runDir, `${attemptId}.meta.json`);
        const eventsPath = join(runDir, `${attemptId}.events.jsonl`);
        const receiptPath = join(runDir, `${attemptId}.receipt.json`);

        this.db
          .prepare(`
            INSERT INTO task_runs
              (run_id, task_id, round_num, bot_id, bot_session_generation, bot_slug, provider, attempt_id, is_ephemeral, status, stage, resumed_from_session_id, provider_session_id, meta_path, events_path, receipt_path, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'SPAWNING', 'spawning', NULL, NULL, ?, ?, ?, ?)
          `)
          .run(runId, taskId, nextRound, memberBot.bot_id, memberBot.session_generation, memberBot.slug, memberBot.provider, attemptId, metaPath, eventsPath, receiptPath, now);

        launchSpecs.push({
          taskId,
          threadId: task.thread_id,
          prompt: debatePrompt,
          cwd: task.cwd,
          writePolicy,
          ephemeral: true,
          timeoutMs,
          rec: {
            runId, attemptId, runDir, metaPath, eventsPath, receiptPath,
            bot: memberBot, adapter, resumeSessionId: null, turnKey: null, lockKey: null,
          },
        });
      }

      if (launchSpecs.length === 0) {
        return settleOrch('settled', 'NO_ELIGIBLE_DEBATE_MEMBERS');
      }
      this.db
        .prepare('UPDATE group_orchestration_state SET current_round = ?, runs_launched = ?, state_json = ?, updated_at = ? WHERE task_id = ?')
        .run(nextRound, Number(orch.runs_launched) + launchSpecs.length, JSON.stringify(state), now, taskId);
      return { launchSpecs };
    }

    // 3. CONVERSATION MODE (`pod_send`): Bot-to-Bot `@mention` auto-relay with strict circuit breakers!
    if (orch.orchestration_kind === 'conversation') {
      if (succeededInRound.length === 0) {
        return settleOrch('settled', 'COMPLETED');
      }
      // Collect explicit peer `@slug` mentions from this round's verified Bot responses:
      // - Bots CANNOT trigger `@all` broadcast storms
      // - Bots CANNOT self-trigger
      // - Bots CANNOT auto-wake `passive` observers (only explicit user mentions wake passive members!)
      const memberByLowerSlug = new Map(
        groupMembers
          .filter((m) => m.bot_status === 'ACTIVE')
          .map((m) => [m.slug.toLowerCase(), m])
      );
      const relayQueue = [];
      const seenTargetBotIds = new Set();
      let sawIgnoredAll = false;
      let sawIgnoredPassive = false;

      for (const r of succeededInRound) {
        const extracted = extractMentions(r.result_text || '');
        if (extracted.hasAll) sawIgnoredAll = true;
        for (const mSlug of extracted.mentions) {
          const target = memberByLowerSlug.get(mSlug);
          if (!target) continue;
          if (target.bot_id === r.bot_id) continue; // Never self-mention loop
          if (target.response_policy === 'passive') {
            sawIgnoredPassive = true;
            continue;
          }
          if (seenTargetBotIds.has(target.bot_id)) continue;
          seenTargetBotIds.add(target.bot_id);
          relayQueue.push({ target, triggeredBySlug: r.bot_slug, triggeredByRunId: r.run_id });
        }
      }

      if (sawIgnoredAll) state.ignored_bot_all_mention = true;
      if (sawIgnoredPassive) state.ignored_bot_passive_mention = true;

      if (relayQueue.length === 0) {
        return settleOrch('settled', 'NO_FURTHER_MENTIONS');
      }

      const remainingAuto = Math.max(0, Number(orch.max_auto_turns) - Number(orch.auto_turns_used));
      const remainingBudget = Math.max(0, Number(orch.total_runs_budget) - Number(orch.runs_launched));
      const allowedCount = Math.min(remainingAuto, remainingBudget);
      if (allowedCount <= 0) {
        return settleOrch('settled', remainingAuto <= 0 ? 'MAX_AUTO_TURNS_REACHED' : 'RUN_BUDGET_REACHED');
      }

      const activeCount = this.db
        .prepare("SELECT COUNT(*) as c FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
        .get()?.c || 0;
      const concurrencyRoom = Math.max(0, MAX_CONCURRENT_ACTIVE_RUNS - activeCount);
      const batch = relayQueue.slice(0, Math.min(allowedCount, concurrencyRoom));
      if (batch.length === 0) {
        return settleOrch('settled', 'CONCURRENCY_LIMIT_REACHED');
      }
      if (batch.length < relayQueue.length) {
        state.relay_truncated_by_cap = true;
      }

      const nextRound = currentRound + 1;
      const launchSpecs = [];
      const txTurnKeys = new Set();
      const txLockKeys = new Set();

      for (const item of batch) {
        const m = item.target;
        let memberBot;
        try {
          memberBot = this.#resolveMemberBotForExecution(m.bot_id, storedCtx, null);
        } catch {
          continue;
        }
        const adapter = this.adapters.get(memberBot.provider);
        if (!adapter || !adapter.getCapabilities()?.available) continue;

        const turnKey = `${task.thread_id}::${memberBot.member_key}`;
        const existingTurnHolder = this.activeThreadBotTurns.get(turnKey);
        if ((existingTurnHolder && existingTurnHolder !== finishingRunId) || txTurnKeys.has(turnKey)) {
          continue;
        }
        const activeTurnInDb = this.db
          .prepare(`
            SELECT 1 FROM task_runs tr
            JOIN tasks t ON t.task_id = tr.task_id
            WHERE t.thread_id = ? AND COALESCE(tr.bot_id, LOWER(tr.bot_slug)) = ? AND t.mode IN ('single', 'conversation')
              AND tr.status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')
            LIMIT 1
          `)
          .get(task.thread_id, memberBot.member_key);
        if (activeTurnInDb) continue;

        let resumeSessionId = null;
        let lockKey = null;
        const activeBinding = this.db
          .prepare("SELECT provider_session_id FROM provider_sessions WHERE thread_id = ? AND member_key = ? AND status = 'ACTIVE'")
          .get(task.thread_id, memberBot.member_key);
        if (activeBinding) {
          resumeSessionId = activeBinding.provider_session_id;
          lockKey = `${memberBot.provider}:${resumeSessionId}`;
          const existingLockHolder = this.activeProviderSessions.get(lockKey);
          if ((existingLockHolder && existingLockHolder !== finishingRunId) || txLockKeys.has(lockKey)) {
            continue;
          }
          const dbBusy = this.db
            .prepare("SELECT 1 FROM task_runs WHERE provider = ? AND provider_session_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
            .get(memberBot.provider, resumeSessionId);
          if (dbBusy) continue;
        }

        const groupCtxBlock = buildGroupSharedContextBlock({
          group: groupRow,
          members: groupMembers,
          dataPaths: this.paths,
          mode: 'conversation',
          memberRole: m.role,
        });
        memberBot = { ...memberBot, soul: combineBotAndGroupPreamble(memberBot.soul, groupCtxBlock) };

        const digest = this.#buildIncrementalThreadDigest({
          threadId: task.thread_id,
          memberKey: memberBot.member_key,
          botId: memberBot.bot_id,
          sessionGeneration: memberBot.session_generation,
          resumeSessionId,
          mustIncludeMessageId: `msg_${item.triggeredByRunId}`,
        });
        const resumeGroupRefresh = resumeSessionId
          ? `[UPDATED GROUP CONTEXT SNAPSHOT]\n${groupCtxBlock}`
          : '';
        const relayPrompt = [
          resumeGroupRefresh,
          digest.text,
          `[GROUP CHAT AUTO-RELAY (auto_turn ${Number(orch.auto_turns_used) + launchSpecs.length + 1}/${orch.max_auto_turns})]`,
          `Teammate ${item.triggeredBySlug} explicitly mentioned you (${memberBot.slug}) in Group ${groupRow.slug}. Respond concisely to their point.`,
        ].filter(Boolean).join('\n\n');

        const runId = `run_${randomUUID().slice(0, 12)}`;
        const attemptId = `att_${randomUUID().slice(0, 12)}`;
        const runDir = join(this.paths.runsDir, runId);
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        const metaPath = join(runDir, `${attemptId}.meta.json`);
        const eventsPath = join(runDir, `${attemptId}.events.jsonl`);
        const receiptPath = join(runDir, `${attemptId}.receipt.json`);

        this.db
          .prepare(`
            INSERT INTO task_runs
              (run_id, task_id, round_num, bot_id, bot_session_generation, delivered_msg_rowid, bot_slug, provider, attempt_id, is_ephemeral, status, stage, resumed_from_session_id, provider_session_id, meta_path, events_path, receipt_path, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'SPAWNING', 'spawning', ?, ?, ?, ?, ?, ?)
          `)
          .run(
            runId, taskId, nextRound, memberBot.bot_id, memberBot.session_generation, digest.maxDeliveredRowId,
            memberBot.slug, memberBot.provider, attemptId,
            resumeSessionId, resumeSessionId, metaPath, eventsPath, receiptPath, now
          );

        txTurnKeys.add(turnKey);
        this.activeThreadBotTurns.set(turnKey, runId);
        reservedTurnsOut.push({ key: turnKey, runId });
        if (lockKey) {
          txLockKeys.add(lockKey);
          this.activeProviderSessions.set(lockKey, runId);
          reservedLocksOut.push({ key: lockKey, runId });
        }
        state.run_membership_id = { ...(state.run_membership_id || {}), [runId]: String(m.membership_id || '') };

        launchSpecs.push({
          taskId,
          threadId: task.thread_id,
          prompt: relayPrompt,
          cwd: task.cwd,
          writePolicy,
          ephemeral: false,
          timeoutMs,
          rec: {
            runId, attemptId, runDir, metaPath, eventsPath, receiptPath,
            bot: memberBot, adapter, resumeSessionId, turnKey, lockKey,
          },
        });
      }

      if (launchSpecs.length === 0) {
        return settleOrch('settled', 'RELAY_TARGETS_BUSY_OR_UNAVAILABLE');
      }

      this.db
        .prepare(`
          UPDATE group_orchestration_state
          SET current_round = ?, auto_turns_used = ?, runs_launched = ?, state_json = ?, updated_at = ?
          WHERE task_id = ?
        `)
        .run(
          nextRound,
          Number(orch.auto_turns_used) + launchSpecs.length,
          Number(orch.runs_launched) + launchSpecs.length,
          JSON.stringify(state),
          now,
          taskId
        );
      return { launchSpecs };
    }

    return settleOrch('settled', 'COMPLETED');
  }

  #recomputeParentTaskStatusInTx(taskId, now = Date.now()) {
    const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!task) return null;

    if (TERMINAL_TASK_STATES.has(task.status)) {
      return task.status;
    }

    const runs = this.db.prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY round_num, run_id').all(taskId);
    const anyActive = runs.some((r) => !TERMINAL_RUN_STATES.has(r.status));

    if (anyActive) {
      if (task.status !== 'RUNNING') {
        this.db
          .prepare("UPDATE tasks SET status = 'RUNNING', updated_at = ? WHERE task_id = ? AND status IN ('QUEUED', 'RECOVERING')")
          .run(now, taskId);
      }
      return 'RUNNING';
    }

    const counts = { SUCCEEDED: 0, FAILED: 0, CANCELLED: 0, INTERRUPTED: 0 };
    for (const r of runs) counts[r.status] = (counts[r.status] || 0) + 1;

    const orchRow = this.db
      .prepare('SELECT orchestration_kind, current_round, max_rounds, phase, state_json FROM group_orchestration_state WHERE task_id = ?')
      .get(taskId);
    let orchState = {};
    if (orchRow?.state_json) {
      try { orchState = JSON.parse(orchRow.state_json); } catch {}
    }
    const stopReason = orchState.stop_reason || null;

    // P1-03: Explicit mode-specific required completion gate — NEVER report SUCCEEDED if required lead synthesis
    //        or planned debate rounds did NOT complete (e.g. archived group, removed lead, concurrency/budget limit)!
    let requiredStagesComplete = true;
    let incompleteReason = null;
    if (orchRow) {
      if (orchRow.orchestration_kind === 'lead') {
        const leadRun = runs.find(
          (r) => Number(r.round_num) === Number(orchRow.current_round) && r.bot_id === orchState.lead_bot_id
        );
        requiredStagesComplete =
          orchState.stage === 'lead_synthesis' &&
          stopReason === 'LEAD_SYNTHESIS_COMPLETED' &&
          Boolean(leadRun && leadRun.status === 'SUCCEEDED');
        if (!requiredStagesComplete) {
          incompleteReason = `Lead synthesis did not complete (${stopReason || orchRow.phase})`;
        }
      } else if (orchRow.orchestration_kind === 'debate') {
        requiredStagesComplete =
          Number(orchRow.current_round) === Number(orchRow.max_rounds) &&
          stopReason === 'MAX_ROUNDS_COMPLETED';
        if (!requiredStagesComplete) {
          incompleteReason = `Debate ended early at round ${orchRow.current_round}/${orchRow.max_rounds} (${stopReason || orchRow.phase})`;
        }
      } else if (orchRow.orchestration_kind === 'conversation') {
        const cleanConversationStops = new Set(['NO_FURTHER_MENTIONS', 'MAX_AUTO_TURNS_REACHED', 'COMPLETED']);
        requiredStagesComplete = !stopReason || cleanConversationStops.has(stopReason);
        if (!requiredStagesComplete) {
          incompleteReason = `Group conversation auto-relay halted abnormally (${stopReason})`;
        }
      }
    }

    let nextStatus;
    let taskErrorMessage = task.error_message || null;
    if (orchRow?.phase === 'interrupted') {
      nextStatus = 'INTERRUPTED';
      taskErrorMessage = taskErrorMessage || `Multi-round orchestration interrupted (${stopReason || 'HUB_RESTART_RECOVERY'})`;
    } else if (orchRow?.phase === 'cancelled' || (counts.CANCELLED === runs.length && runs.length > 0)) {
      nextStatus = 'CANCELLED';
      taskErrorMessage = 'Cancelled by user or controller';
    } else if (counts.SUCCEEDED === runs.length && runs.length > 0 && requiredStagesComplete) {
      nextStatus = 'SUCCEEDED';
      taskErrorMessage = null;
    } else if (counts.SUCCEEDED > 0) {
      nextStatus = 'PARTIAL';
      if (incompleteReason) taskErrorMessage = incompleteReason;
    } else if (counts.INTERRUPTED > 0) {
      nextStatus = 'INTERRUPTED';
      if (incompleteReason) taskErrorMessage = incompleteReason;
    } else {
      nextStatus = 'FAILED';
      if (incompleteReason) taskErrorMessage = incompleteReason;
    }

    if (orchRow && orchRow.phase === 'running') {
      const nextOrchPhase = nextStatus === 'CANCELLED'
        ? 'cancelled'
        : nextStatus === 'INTERRUPTED'
          ? 'interrupted'
          : 'settled';
      this.db
        .prepare('UPDATE group_orchestration_state SET phase = ?, updated_at = ? WHERE task_id = ?')
        .run(nextOrchPhase, now, taskId);
    }

    const upd = this.db
      .prepare(`
        UPDATE tasks
        SET status = ?, error_message = ?, updated_at = ?, finished_at = ?
        WHERE task_id = ? AND status NOT IN ('SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED')
      `)
      .run(nextStatus, taskErrorMessage, now, now, taskId);

    if (upd.changes === 1) {
      this.db
        .prepare(`
          INSERT OR IGNORE INTO delivery_outbox
            (delivery_id, task_id, target_conversation_id, channel, origin, status, payload_json, created_at, updated_at)
          VALUES (?, ?, ?, 'inbox_only', ?, 'SENT', ?, ?, ?)
        `)
        .run(
          `dlv_${task.task_id}`,
          task.task_id,
          task.caller_conversation_id || null,
          task.origin,
          JSON.stringify({ event: 'TASK_SETTLED', task_id: task.task_id, status: nextStatus }),
          now,
          now
        );

      // P2-08: Prefer the highest-round representative run (e.g. Round 2 Lead synthesis or final debate round) for bot_inbox!
      const representativeRun = [...runs].reverse().find((r) => r.status === 'SUCCEEDED') || runs[runs.length - 1] || runs[0];
      const primaryBot = representativeRun?.bot_slug || '@codex';
      const firstPreview = (representativeRun?.result_text || taskErrorMessage || representativeRun?.error_message || nextStatus)
        .replace(/\s+/g, ' ')
        .slice(0, 220);
      const severity = nextStatus === 'SUCCEEDED' ? 'info' : 'action_required';
      const routine = ['user_request', 'local_admin'].includes(task.origin) &&
        ['SUCCEEDED', 'CANCELLED'].includes(nextStatus);
      this.db
        .prepare(`
          INSERT OR IGNORE INTO bot_inbox
            (inbox_id, bot_slug, owner_conversation_id, task_id, thread_id, severity, unread, title, summary, detail_markdown, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)
        `)
        .run(
          `ibx_${task.task_id}`,
          primaryBot,
          task.caller_conversation_id || null,
          task.task_id,
          task.thread_id,
          severity,
          routine ? 0 : 1,
          `[${nextStatus}] ${task.prompt.replace(/\s+/g, ' ').slice(0, 72)}`,
          firstPreview,
          now
        );

      // Sync any cross-bot Q&A audit row bound to this child task atomically in the same transaction!
      const auditFinal = nextStatus === 'SUCCEEDED'
        ? 'SUCCEEDED'
        : nextStatus === 'CANCELLED'
          ? 'CANCELLED'
          : nextStatus === 'INTERRUPTED'
            ? 'INTERRUPTED'
            : 'FAILED';
      this.db
        .prepare("UPDATE bot_ask_audit SET status = ?, finished_at = ? WHERE child_task_id = ? AND status = 'RUNNING'")
        .run(auditFinal, now, task.task_id);
    }

    return nextStatus;
  }

  #armTaskWakeupIfRunning(snapshot, params, ctx) {
    const notify = params.notify_on_complete === undefined
      ? ctx.callerRole === 'mcp_server' && ctx.origin === 'user_request'
      : Boolean(params.notify_on_complete);
    if (notify && ctx.conversationId && snapshot.task_id && snapshot.dispatched !== false &&
        !TERMINAL_TASK_STATES.has(snapshot.db_status ?? snapshot.status)) {
      const row = this.db.prepare(`
        UPDATE tasks SET notify_on_complete = 1 WHERE task_id = ? AND caller_conversation_id = ?
          AND status <> 'CANCELLED' AND error_message IS NOT 'Cancelled by user or controller' RETURNING status
      `).get(snapshot.task_id, ctx.conversationId);
      if (row && TERMINAL_TASK_STATES.has(row.status)) this.#trackCompletion(snapshot.task_id, row.status);
    }
    return snapshot;
  }

  #taskTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #recoverInteractiveCompletions() {
    const tasks = this.db.prepare(`
      SELECT task_id, status FROM tasks WHERE status IN ('SUCCEEDED','PARTIAL','FAILED','INTERRUPTED')
        AND (notify_on_complete = 1 OR queued_followup_json IS NOT NULL)
    `).all();
    for (const row of tasks) this.#trackCompletion(row.task_id, row.status);
    const pending = this.db.prepare(`
      SELECT DISTINCT target_conversation_id FROM delivery_outbox
      WHERE origin = 'user_request' AND channel = 'conversation_notify'
        AND status IN ('PENDING','FAILED') AND attempt_count < 3
    `).all();
    for (const row of pending) this.#startWakeupDrain(row.target_conversation_id);
  }

  #trackCompletion(taskId, status) {
    if (!this.server?.listening || this.completionStop.signal.aborted || this.activeCompletionTasks.has(taskId)) return;
    this.activeCompletionTasks.add(taskId);
    const pending = this.#onInteractiveTaskSettled(taskId, status)
      .catch(error => console.error('Task completion hook failed', taskId, error))
      .finally(() => {
        this.activeCompletionTasks.delete(taskId);
        this.pendingWakeups.delete(pending);
      });
    this.pendingWakeups.add(pending);
  }

  async #onInteractiveTaskSettled(taskId, status) {
    const task = this.db.prepare(`
      SELECT caller_conversation_id, queued_followup_json, notify_on_complete FROM tasks WHERE task_id = ?
    `).get(taskId);
    if (!task || !(task.notify_on_complete || task.queued_followup_json)) return;
    const clear = () => this.db.prepare('UPDATE tasks SET queued_followup_json = NULL, notify_on_complete = 0 WHERE task_id = ?').run(taskId);
    if (status === 'CANCELLED') return clear();
    const { signal } = this.completionStop;
    let failure = '';
    if (task.queued_followup_json) {
      // Let the supervisor release its thread and provider locks first.
      await new Promise(resolve => setImmediate(resolve));
      for (const backoff of [0, 1000, 2000]) {
        if (backoff) await delay(backoff, null, { signal }).catch(() => {});
        if (signal.aborted || !this.server?.listening) return;
        try {
          const q = JSON.parse(task.queued_followup_json);
          const next = await this.followupTask({
            task_id: taskId, prompt: q.prompts.join('\n\n'), write_policy: q.write_policy, timeout_ms: q.timeout_ms,
            wait_seconds: 0, notify_on_complete: true, idempotency_key: 'queued:' + taskId,
          }, {
            callerRole: q.caller_role, conversationId: q.conversation_id, trustedWorkspaceRoots: q.trusted_workspace_roots,
            origin: q.caller_role === 'mcp_server' ? 'user_request' : 'local_admin',
          });
          if (next.dispatched === false) {
            failure = '\n追加群消息已记录，但未命中成员触发条件（未派发）。';
            break;
          }
          if (next.status === 'FAILED') throw new Error(next.error_message || 'Follow-up failed');
          if (!TERMINAL_TASK_STATES.has(next.status) || next.status === 'CANCELLED') return clear();
          // A queued turn can finish inline without a waiting caller.
          this.#taskTransaction(() => {
            clear();
            this.db.prepare('UPDATE tasks SET notify_on_complete = 1 WHERE task_id = ?').run(next.task_id);
          });
          return this.#trackCompletion(next.task_id, next.status);
        } catch (error) {
          if (error.code === 'CONCURRENCY_LIMIT_EXCEEDED' && backoff < 2000) continue;
          failure = `\n追加任务启动失败：${error.message.slice(0, 400)}`;
          break;
        }
      }
    }
    this.#taskTransaction(() => {
      clear();
      if (task.notify_on_complete && task.caller_conversation_id && this.taskWakeupAdapter) {
        // Explicit admin wakeups share the interactive outbox. The task keeps its original origin.
        this.db.prepare(`
          UPDATE delivery_outbox SET channel = 'conversation_notify', status = 'PENDING',
            origin = CASE WHEN origin = 'local_admin' THEN 'user_request' ELSE origin END,
            payload_json = json_set(payload_json, '$.failure', ?), updated_at = ? WHERE delivery_id = ?
        `).run(failure, Date.now(), 'dlv_' + taskId);
      }
    });
    if (task.notify_on_complete) this.#startWakeupDrain(task.caller_conversation_id);
  }

  #withFallbackContext(task, prompt) {
    if (prompt.startsWith('[Context from previous turn]')) return prompt;
    const session = this.db.prepare("SELECT 1 FROM provider_sessions WHERE thread_id = ? AND status = 'ACTIVE' LIMIT 1")
      .get(task.thread_id);
    if (session) return prompt;
    return `[Context from previous turn]\nOriginal request: ${task.prompt}\n` +
      `Previous result: ${this.#taskPreview(task.task_id) || task.status}\n\n[User follow-up]\n${prompt}`;
  }

  #taskPreview(taskId) {
    const runs = this.db.prepare(`
      SELECT bot_slug, status, substr(coalesce(result_text, error_message), 1, 1200) AS preview FROM task_runs
      WHERE task_id = ? ORDER BY (status = 'SUCCEEDED') DESC, round_num DESC, rowid DESC
    `).all(taskId);
    if (runs.length <= 1) return runs[0]?.preview;
    const perRun = Math.floor(1200 / runs.length) - 1;
    return runs.map(r => `${r.bot_slug}: ${r.preview || r.status}`.slice(0, perRun)).join('\n').slice(0, 1200);
  }

  #startWakeupDrain(conversationId) {
    if (!conversationId || !this.taskWakeupAdapter || this.activeWakeupDrains.has(conversationId)) return;
    this.activeWakeupDrains.add(conversationId);
    const pending = this.#drainWakeups(conversationId)
      .catch(error => console.error('Interactive wakeup failed', conversationId, error))
      .finally(() => this.pendingWakeups.delete(pending));
    this.pendingWakeups.add(pending);
  }

  #wakeupPayload(conversation_id, rows) {
    const { task_id, status, mode, failure } = rows[0];
    if (rows.length === 1) {
      const message = `[Agent Pod 任务完成] task_id=${task_id} status=${status} mode=${mode}${failure}\n` +
        `结果摘要（如需全文请调用 pod_task(action="result", task_id="${task_id}")）：\n${this.#taskPreview(task_id) || status}`;
      return { conversation_id, task_id, mode, status, message };
    }
    const task_ids = rows.map(r => r.task_id);
    const summaries = rows.map(r =>
      `[${r.status}] ${r.task_id} ${(this.#taskPreview(r.task_id) || '').slice(0, 240)}${r.failure}`);
    const message = `[Agent Pod 批量任务完成] 共 ${rows.length} 个任务已完成：\n${summaries.join('\n')}\n` +
      '如需全文请调用 pod_task(action="result", task_id="对应任务ID")';
    return { conversation_id, task_id, task_ids, mode: 'batch', status: 'BATCH', message };
  }

  async #drainWakeups(conversationId) {
    const { signal } = this.completionStop;
    let deferredUntil = 0;
    try {
      // Let startup recovery enqueue all completed tasks before selecting the first batch.
      await Promise.resolve();
      const ready = this.db.prepare(`
        SELECT d.delivery_id, d.task_id, d.attempt_count, t.mode, t.status,
          coalesce(json_extract(d.payload_json, '$.failure'), '') AS failure
        FROM delivery_outbox d JOIN tasks t ON t.task_id = d.task_id
        WHERE d.target_conversation_id = ? AND d.origin = 'user_request' AND d.channel = 'conversation_notify'
          AND d.status IN ('PENDING','FAILED') AND d.attempt_count < 3 AND t.status <> 'CANCELLED'
        ORDER BY d.created_at, d.rowid
      `);
      while (!signal.aborted && this.server?.listening) {
        const rows = ready.all(conversationId);
        if (!rows.length) return;
        let sent, error = null;
        try {
          sent = await this.taskWakeupAdapter(this.#wakeupPayload(conversationId, rows));
          if (sent === false || sent?.ok === false) error = sent?.error || 'Wakeup failed';
        } catch (err) { error = err.message || 'Wakeup failed'; }
        if (sent?.deferred) {
          deferredUntil ||= Date.now() + 15 * 60_000;
          const remaining = deferredUntil - Date.now();
          if (remaining <= 0) return; // Leave queued for restart or the next completion.
          await delay(Math.min(this.wakeupPollMs, remaining), null, { signal });
          continue;
        }
        deferredUntil = 0;
        // Update only the selected rows. More tasks may have arrived during delivery.
        this.db.prepare(`
          UPDATE delivery_outbox SET channel = ?, status = ?, last_error = ?,
            attempt_count = attempt_count + ?, updated_at = ?
          WHERE delivery_id IN (SELECT value FROM json_each(?))
        `).run(sent?.skipped ? 'inbox_only' : 'conversation_notify', error ? 'FAILED' : 'SENT',
          error, sent?.skipped ? 0 : 1, Date.now(), JSON.stringify(rows.map(r => r.delivery_id)));
        if (error && rows.some(r => r.attempt_count < 2)) {
          await delay(rows.some(r => r.attempt_count === 1) ? 5000 : 2000, null, { signal });
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.activeWakeupDrains.delete(conversationId);
    }
  }

  #notifyWaitersIfTerminal(taskId, status) {
    if (status && TERMINAL_TASK_STATES.has(status)) {
      this.scheduleManager.onTaskSettled(taskId, status, { triggerDelivery: Boolean(this.server?.listening) }).catch(error => {
        console.error('Scheduler settlement failed for task', taskId, error);
      });
      this.#trackCompletion(taskId, status);
      const waiters = this.taskWaiters.get(taskId);
      if (waiters) {
        this.taskWaiters.delete(taskId);
        for (const fn of waiters) fn();
      }
    }
  }

  #bindProviderSession({ threadId, botId = null, memberKey, botSlug, provider, providerSessionId, targetStatus = 'ACTIVE', now }) {
    const resolvedKey = memberKey || botId || String(botSlug || '').toLowerCase();
    const existingByUuid = this.db
      .prepare('SELECT * FROM provider_sessions WHERE provider = ? AND provider_session_id = ?')
      .get(provider, providerSessionId);

    if (existingByUuid) {
      if (existingByUuid.thread_id !== threadId || existingByUuid.member_key !== resolvedKey) {
        throw new Error(
          `SECURITY_VIOLATION: provider_session_id ${providerSessionId} already owned by (${existingByUuid.thread_id}, ${existingByUuid.member_key})`
        );
      }
      if (targetStatus === 'INVALIDATED') {
        this.db
          .prepare("UPDATE provider_sessions SET bot_slug = ?, status = 'INVALIDATED', updated_at = ? WHERE binding_id = ?")
          .run(botSlug, now, existingByUuid.binding_id);
        return { status: 'INVALIDATED' };
      }
      // P1-06-R-A: Never treat an already-INVALIDATED or ROTATED session as ACTIVE!
      if (existingByUuid.status !== 'ACTIVE') {
        this.db
          .prepare('UPDATE provider_sessions SET bot_slug = ?, updated_at = ? WHERE binding_id = ?')
          .run(botSlug, now, existingByUuid.binding_id);
        return { status: existingByUuid.status };
      }
      this.db
        .prepare('UPDATE provider_sessions SET bot_slug = ?, turn_count = turn_count + 1, updated_at = ? WHERE binding_id = ?')
        .run(botSlug, now, existingByUuid.binding_id);
      return { status: 'ACTIVE' };
    }

    if (targetStatus === 'ACTIVE') {
      this.db
        .prepare("UPDATE provider_sessions SET status = 'ROTATED', updated_at = ? WHERE thread_id = ? AND member_key = ? AND status = 'ACTIVE'")
        .run(now, threadId, resolvedKey);
    }

    this.db
      .prepare(`
        INSERT INTO provider_sessions
          (binding_id, thread_id, bot_id, member_key, bot_slug, provider, provider_session_id, storage_mode, status, turn_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'native', ?, 1, ?, ?)
      `)
      .run(`ps_${randomUUID().slice(0, 12)}`, threadId, botId, resolvedKey, botSlug, provider, providerSessionId, targetStatus, now, now);
    return { status: targetStatus };
  }

  // --- Ticket & Role Authorization ---

  mintHookTicket({
    conversation_id,
    tool_call_id,
    expected_action,
    target_resource_id = null,
    args_sha256,
    trusted_workspace_roots = [],
  }) {
    if (!conversation_id || typeof conversation_id !== 'string') {
      throw Object.assign(new Error('mintHookTicket requires non-empty conversation_id'), { code: 'INVALID_HOOK_REQUEST' });
    }
    if (!tool_call_id || typeof tool_call_id !== 'string') {
      throw Object.assign(new Error('mintHookTicket requires non-empty host tool_call_id'), { code: 'INVALID_HOOK_REQUEST' });
    }
    if (!VALID_TICKET_ACTIONS.has(expected_action)) {
      throw Object.assign(new Error(`Unsupported expected_action: ${expected_action}`), { code: 'INVALID_HOOK_REQUEST' });
    }
    if (!args_sha256 || typeof args_sha256 !== 'string' || args_sha256.length !== 64) {
      throw Object.assign(new Error('mintHookTicket requires 64-char hex args_sha256'), { code: 'INVALID_HOOK_REQUEST' });
    }

    const sanitizedRoots = Array.isArray(trusted_workspace_roots)
      ? trusted_workspace_roots
          .filter((r) => typeof r === 'string' && r.trim().length > 0)
          .slice(0, 32)
      : [];

    const now = Date.now();
    this.db.prepare('DELETE FROM hook_tickets WHERE expires_at < ?').run(now - 3600_000);

    const isMutatingAction = MUTATING_TICKET_ACTIONS.has(expected_action);
    if (isMutatingAction && this.#isSystemDeliveryActive(conversation_id, now)) {
      return {
        allow: false,
        reason: `Blocked re-entrant dispatch from system_delivery turn in conversation ${conversation_id}`,
      };
    }

    const ticketId = `tkt_${randomUUID()}`;
    const ttlMs = Number(process.env.AGENT_POD_TICKET_TTL_MS) > 0
      ? Number(process.env.AGENT_POD_TICKET_TTL_MS)
      : 60000;

    this.db
      .prepare(`
        INSERT INTO hook_tickets
          (ticket_id, conversation_id, tool_call_id, expected_action, target_resource_id, args_sha256, trusted_workspace_roots_json, origin, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'user_request', ?, ?)
      `)
      .run(
        ticketId,
        conversation_id,
        tool_call_id,
        expected_action,
        target_resource_id ? String(target_resource_id) : null,
        args_sha256,
        JSON.stringify(sanitizedRoots),
        now + ttlMs,
        now
      );

    return { allow: true, ticket_id: ticketId, conversation_id };
  }

  #isSystemDeliveryActive(conversationId, now = Date.now()) {
    if (!conversationId || !this.db) return false;
    this.db.prepare('DELETE FROM system_delivery_windows WHERE expires_at <= ?').run(now);
    const row = this.db
      .prepare('SELECT 1 FROM system_delivery_windows WHERE conversation_id = ? AND expires_at > ?')
      .get(String(conversationId), now);
    return Boolean(row);
  }

  markSystemDeliveryWindow({ conversation_id, duration_ms = 30000 }) {
    if (!conversation_id || typeof conversation_id !== 'string') {
      throw Object.assign(new Error('conversation_id required'), { code: 'INVALID_PARAMS' });
    }
    const now = Date.now();
    const dur = Math.min(Math.max(1000, Number(duration_ms) || 30000), 3600_000);
    const expiresAt = now + dur;
    this.db
      .prepare('INSERT OR REPLACE INTO system_delivery_windows (conversation_id, expires_at, updated_at) VALUES (?, ?, ?)')
      .run(conversation_id.trim(), expiresAt, now);
    return { ok: true, conversation_id: conversation_id.trim(), expires_at: expiresAt };
  }

  #consumeHookTicket({ ticketId, toolCallId, expectedAction, targetResourceId = null, rawParams }) {
    if (!ticketId || typeof ticketId !== 'string') {
      throw Object.assign(
        new Error('MISSING_HOOK_TICKET: MCP request rejected (missing trusted PreToolUse ticket; fail-closed)'),
        { code: 'MISSING_HOOK_TICKET' }
      );
    }

    const now = Date.now();
    const row = this.db.prepare('SELECT * FROM hook_tickets WHERE ticket_id = ?').get(ticketId);
    if (!row) {
      throw Object.assign(new Error('INVALID_HOOK_TICKET'), { code: 'INVALID_HOOK_TICKET' });
    }
    if (row.consumed_at !== null) {
      throw Object.assign(new Error('REPLAYED_HOOK_TICKET'), { code: 'REPLAYED_HOOK_TICKET' });
    }
    if (row.expires_at < now) {
      throw Object.assign(new Error('EXPIRED_HOOK_TICKET'), { code: 'EXPIRED_HOOK_TICKET' });
    }
    if (!toolCallId || row.tool_call_id !== String(toolCallId)) {
      throw Object.assign(new Error('TICKET_TOOL_CALL_ID_MISMATCH'), { code: 'TICKET_TOOL_CALL_ID_MISMATCH' });
    }
    if (row.expected_action !== expectedAction) {
      throw Object.assign(
        new Error(`TICKET_ACTION_MISMATCH: ticket issued for "${row.expected_action}", attempted "${expectedAction}"`),
        { code: 'TICKET_ACTION_MISMATCH' }
      );
    }
    const expectedTarget = targetResourceId ? String(targetResourceId) : null;
    if (expectedTarget !== null && row.target_resource_id !== expectedTarget) {
      throw Object.assign(
        new Error(`TICKET_RESOURCE_MISMATCH: ticket bound to "${row.target_resource_id}", attempted "${expectedTarget}"`),
        { code: 'TICKET_RESOURCE_MISMATCH' }
      );
    }
    const actualArgsHash = computeTicketArgsHash(rawParams);
    if (row.args_sha256 !== actualArgsHash) {
      throw Object.assign(
        new Error('TICKET_ARGS_MISMATCH: tool arguments modified after PreToolUse authorization'),
        { code: 'TICKET_ARGS_MISMATCH' }
      );
    }

    const isMutatingAction = MUTATING_TICKET_ACTIONS.has(expectedAction);
    if (isMutatingAction && this.#isSystemDeliveryActive(row.conversation_id, now)) {
      throw Object.assign(new Error('FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY'), {
        code: 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY',
      });
    }

    const upd = this.db
      .prepare('UPDATE hook_tickets SET consumed_at = ? WHERE ticket_id = ? AND consumed_at IS NULL')
      .run(now, ticketId);
    if (upd.changes !== 1) {
      throw Object.assign(new Error('REPLAYED_HOOK_TICKET'), { code: 'REPLAYED_HOOK_TICKET' });
    }

    let trustedWorkspaceRoots = [];
    try {
      const parsedRoots = JSON.parse(row.trusted_workspace_roots_json || '[]');
      if (Array.isArray(parsedRoots)) trustedWorkspaceRoots = parsedRoots;
    } catch {}

    return {
      callerRole: 'mcp_server',
      origin: row.origin,
      conversationId: row.conversation_id,
      trustedWorkspaceRoots,
      authenticatedByHook: true,
    };
  }

  #buildAuthorizedContext(callerRole, expectedAction, targetResourceId, params) {
    const isMutating = MUTATING_TICKET_ACTIONS.has(expectedAction);

    if (callerRole === 'local_admin') {
      if (isMutating && params.origin === 'system_delivery') {
        throw Object.assign(new Error('FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY'), {
          code: 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY',
        });
      }
      if (isMutating && params.caller_conversation_id) {
        if (this.#isSystemDeliveryActive(params.caller_conversation_id, Date.now())) {
          throw Object.assign(new Error('FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY'), {
            code: 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY',
          });
        }
      }
      return {
        callerRole: 'local_admin',
        origin: params.origin || 'local_admin',
        conversationId: params.caller_conversation_id || null,
        authenticatedByHook: false,
      };
    }

    if (callerRole === 'mcp_server') {
      // Unconditional ticket requirement for ALL mcp_server LLM operations (no env bypass!)
      return this.#consumeHookTicket({
        ticketId: params._pod_ticket,
        toolCallId: params._pod_tool_call_id,
        expectedAction,
        targetResourceId,
        rawParams: params,
      });
    }

    throw Object.assign(new Error(`Role "${callerRole}" is not permitted to invoke "${expectedAction}"`), {
      code: 'FORBIDDEN_ROLE',
    });
  }

  /**
   * Fail-closed resource ownership check:
   * For `mcp_server`, BOTH `ctx.conversationId` and `resourceOwnerConversationId` MUST be non-empty
   * and strictly equal. Legacy/admin unowned (`NULL`) resources are DENIED by default!
   */
  #assertConversationOwnership(resourceOwnerConversationId, ctx, resourceLabel) {
    if (ctx.callerRole === 'local_admin') return;
    if (
      !ctx.conversationId ||
      !resourceOwnerConversationId ||
      resourceOwnerConversationId !== ctx.conversationId
    ) {
      throw Object.assign(
        new Error(`RESOURCE_OWNERSHIP_DENIED: ${resourceLabel} is unowned or belongs to a different conversation`),
        { code: 'RESOURCE_OWNERSHIP_DENIED' }
      );
    }
  }

  #buildUiReadContext(uiReadToken, requiredTaskId = null) {
    const verified = verifyUiReadToken(this.uiCapKey, uiReadToken);
    if (!verified) {
      throw Object.assign(new Error('INVALID_UI_READ_TOKEN: expired or unauthorized MCP App read capability'), {
        code: 'INVALID_UI_READ_TOKEN',
      });
    }
    if (requiredTaskId && verified.scopeTaskId !== '*' && verified.scopeTaskId !== requiredTaskId) {
      throw Object.assign(new Error('UI_READ_SCOPE_MISMATCH: UI read token is scoped to a different task'), {
        code: 'INVALID_UI_READ_TOKEN',
      });
    }
    if (!requiredTaskId && verified.scopeTaskId !== '*') {
      throw Object.assign(new Error('UI_READ_SCOPE_MISMATCH: task-scoped token cannot read workbench overview'), {
        code: 'INVALID_UI_READ_TOKEN',
      });
    }
    return {
      callerRole: 'mcp_server',
      origin: 'ui_read',
      conversationId: verified.conversationId,
      authenticatedByHook: false,
    };
  }

  /**
   * Defense-in-depth mixed-ownership guard (P0-01 / P1-08):
   * Rejects MCP read or stateful continuation on any Thread that has ANY task owned by NULL or another conversation.
   */
  #assertThreadNotMixedOwnership(threadId, ctx) {
    if (ctx.callerRole === 'local_admin') return;
    if (!ctx.conversationId) {
      throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED: missing caller conversation'), {
        code: 'RESOURCE_OWNERSHIP_DENIED',
      });
    }
    const mixedTask = this.db
      .prepare(`
        SELECT 1 FROM tasks
        WHERE thread_id = ?
          AND (NULLIF(TRIM(caller_conversation_id), '') IS NULL OR TRIM(caller_conversation_id) != ?)
        LIMIT 1
      `)
      .get(threadId, ctx.conversationId);
    if (mixedTask) {
      throw Object.assign(
        new Error(`RESOURCE_OWNERSHIP_DENIED: Thread ${threadId} contains tasks from NULL or another conversation`),
        { code: 'RESOURCE_OWNERSHIP_DENIED' }
      );
    }
  }

  /**
   * Resolves & authorizes workspace cwd (P1-01):
   * - `local_admin` enforces `validateSafeWorkspaceCwd` (never protected roots).
   * - `mcp_server` enforces BOTH `requestedRealCwd ⊆ (hostWorkspacePaths ∪ adminTrustedWorkspaces)`
   *   AND `requestedRealCwd ∩ protectedRoots = ∅`!
   */
  #resolveAuthorizedCwd(rawCwd, ctx) {
    if (ctx.callerRole === 'local_admin') {
      return validateSafeWorkspaceCwd(rawCwd || process.cwd(), this.paths);
    }
    const adminTrusted = loadAdminTrustedWorkspaces(this.paths);
    const allTrusted = [...(ctx.trustedWorkspaceRoots || []), ...adminTrusted];
    const requested = rawCwd || ctx.trustedWorkspaceRoots?.[0] || '';
    return validateAuthorizedWorkspaceCwd(requested, this.paths, allTrusted);
  }

  listTrustedWorkspaces() {
    return { trusted_workspaces: loadAdminTrustedWorkspaces(this.paths) };
  }

  addTrustedWorkspace({ path: targetPath }) {
    const existing = loadAdminTrustedWorkspaces(this.paths);
    const updated = saveAdminTrustedWorkspaces(this.paths, [...existing, targetPath]);
    return { trusted_workspaces: updated };
  }

  removeTrustedWorkspace({ path: targetPath }) {
    const realTarget = validateSafeWorkspaceCwd(targetPath, this.paths);
    const targetKey = pathCompareKey(realTarget);
    const existing = loadAdminTrustedWorkspaces(this.paths);
    const updated = saveAdminTrustedWorkspaces(
      this.paths,
      existing.filter((p) => pathCompareKey(p) !== targetKey)
    );
    return { trusted_workspaces: updated };
  }

  // --- Public Domain Operations ---

  listAgents() {
    const list = [];
    for (const adapter of this.adapters.values()) {
      list.push(adapter.getCapabilities());
    }
    return { agents: list };
  }

  createOrGetThread(
    {
      thread_id,
      title,
      owner_type = 'adhoc',
      owner_slug = '@codex',
      bot_id = null,
      bot_slug = null,
      group_id = null,
      group_slug = null,
      default_cwd = null,
    },
    ctx = { callerRole: 'local_admin', conversationId: null }
  ) {
    const now = Date.now();
    if (thread_id) {
      const existing = this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(thread_id);
      if (!existing) {
        throw Object.assign(new Error(`Thread not found: ${thread_id}`), { code: 'THREAD_NOT_FOUND' });
      }
      if (ctx.callerRole === 'local_admin') {
        if (existing.owner_conversation_id && ctx.conversationId !== existing.owner_conversation_id) {
          throw Object.assign(
            new Error(
              `THREAD_OWNERSHIP_MIX_DENIED: refusing to mix unowned/foreign admin task into conversation-owned Thread ${thread_id}`
            ),
            { code: 'THREAD_OWNERSHIP_MIX_DENIED' }
          );
        }
      } else {
        this.#assertConversationOwnership(existing.owner_conversation_id, ctx, `Thread ${thread_id}`);
        this.#assertThreadNotMixedOwnership(thread_id, ctx);
      }
      return existing;
    }

    let resolvedOwnerType = owner_type;
    let resolvedOwnerSlug = owner_slug;
    let resolvedBotId = bot_id || null;
    let resolvedGroupId = group_id || null;

    if (group_id || group_slug) {
      const groupRow = this.groupManager.resolveGroupRow(group_id || group_slug);
      this.groupManager.assertGroupReadAccess(groupRow, ctx);
      if (groupRow.status !== 'ACTIVE') {
        throw Object.assign(new Error(`GROUP_ARCHIVED: Group ${groupRow.slug} is archived`), { code: 'GROUP_ARCHIVED' });
      }
      resolvedOwnerType = 'group';
      resolvedOwnerSlug = groupRow.slug;
      resolvedGroupId = groupRow.group_id;
      resolvedBotId = null;
    } else if (bot_id || bot_slug) {
      // P2-01: Unify bot_id and bot_slug resolution so pod_thread(create, bot_id=...) properly binds owner_type='bot'!
      const botRow = this.botManager.resolveBotRow(bot_id || bot_slug);
      this.botManager.assertBotReadAccess(botRow, ctx);
      if (botRow.status !== 'ACTIVE') {
        throw Object.assign(new Error(`BOT_ARCHIVED: Bot ${botRow.slug} is archived`), { code: 'BOT_ARCHIVED' });
      }
      resolvedOwnerType = 'bot';
      resolvedOwnerSlug = botRow.slug;
      resolvedBotId = botRow.bot_id;
      resolvedGroupId = null;
    }

    const safeDefaultCwd = default_cwd ? this.#resolveAuthorizedCwd(default_cwd, ctx) : null;
    const newId = `thr_${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(`
        INSERT INTO threads
          (thread_id, title, owner_type, owner_slug, bot_id, group_id, owner_conversation_id, default_cwd, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
      `)
      .run(
        newId,
        String(title || (resolvedGroupId ? `Group Chat (${resolvedOwnerSlug})` : 'Consultation Thread')).slice(0, 160),
        resolvedOwnerType,
        resolvedOwnerSlug,
        resolvedBotId,
        resolvedGroupId,
        ctx.conversationId || null,
        safeDefaultCwd,
        now,
        now
      );
    return this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(newId);
  }

  listThreads({ limit = 20 } = {}, ctx = { callerRole: 'local_admin', conversationId: null }) {
    const cap = Math.min(Math.max(1, Number(limit) || 20), 100);
    if (ctx.callerRole !== 'local_admin') {
      if (!ctx.conversationId) {
        throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED'), { code: 'RESOURCE_OWNERSHIP_DENIED' });
      }
      const rows = this.db
        .prepare('SELECT * FROM threads WHERE owner_conversation_id = ? ORDER BY updated_at DESC LIMIT ?')
        .all(ctx.conversationId, cap);
      return { threads: rows };
    }
    const rows = this.db
      .prepare('SELECT * FROM threads ORDER BY updated_at DESC LIMIT ?')
      .all(cap);
    return { threads: rows };
  }

  getThreadDetail(
    { thread_id, limit = 30, offset = 0, include_untrusted = false },
    ctx = { callerRole: 'local_admin', conversationId: null }
  ) {
    const thread = this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(thread_id);
    if (!thread) {
      throw Object.assign(new Error(`Thread not found: ${thread_id}`), { code: 'THREAD_NOT_FOUND' });
    }
    this.#assertConversationOwnership(thread.owner_conversation_id, ctx, `Thread ${thread_id}`);
    this.#assertThreadNotMixedOwnership(thread_id, ctx);

    const startOffset = Math.max(0, Number(offset) || 0);
    const maxCount = Math.min(Math.max(1, Number(limit) || 30), 50);
    const rawMessages = include_untrusted
      ? this.db
          .prepare('SELECT * FROM thread_messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?')
          .all(thread_id, maxCount + 1, startOffset)
      : this.db
          .prepare('SELECT * FROM thread_messages WHERE thread_id = ? AND is_trusted_result = 1 ORDER BY created_at ASC LIMIT ? OFFSET ?')
          .all(thread_id, maxCount + 1, startOffset);

    const messages = [];
    let usedBytes = 0;
    let hitLimit = false;
    for (let i = 0; i < rawMessages.length; i++) {
      if (i >= maxCount) {
        hitLimit = true;
        break;
      }
      const m = rawMessages[i];
      const msgBytes = Buffer.byteLength(m.content || '', 'utf8');
      if (messages.length > 0 && usedBytes + msgBytes > THREAD_PAGE_BYTE_BUDGET) {
        hitLimit = true;
        break;
      }
      const capped = truncateUtf8ByBytes(m.content || '', THREAD_PAGE_BYTE_BUDGET);
      messages.push({
        ...m,
        content: capped.text,
        content_truncated: capped.truncated,
      });
      usedBytes += Buffer.byteLength(capped.text, 'utf8');
    }

    const sessions = this.db
      .prepare('SELECT binding_id, bot_id, member_key, bot_slug, provider, provider_session_id, status, turn_count, updated_at FROM provider_sessions WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 20')
      .all(thread_id);

    return {
      thread,
      messages,
      next_offset: hitLimit ? startOffset + messages.length : null,
      provider_sessions: sessions,
    };
  }

  async readTaskOrRunPage(params, ctx) {
    const taskId = params.task_id;
    if (!taskId || typeof taskId !== 'string') {
      throw Object.assign(new Error('read_task requires task_id'), { code: 'INVALID_PARAMS' });
    }
    const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!task) {
      throw Object.assign(new Error(`Task not found: ${taskId}`), { code: 'TASK_NOT_FOUND' });
    }
    this.#assertConversationOwnership(task.caller_conversation_id, ctx, `Task ${taskId}`);

    if (params.action === 'result' && params.run_id) {
      return this.getRunOutputPage(
        { run_id: params.run_id, expected_task_id: taskId, offset: params.offset || 0, limit: 24000 },
        ctx
      );
    }

    if (params.wait_seconds && Number(params.wait_seconds) > 0) {
      await this.waitForTask(taskId, Math.min(Number(params.wait_seconds), 90) * 1000);
    }

    const previewChars = params.action === 'result' ? 16000 : (params.preview_chars || 3000);
    const snap = this.getTaskSnapshot({ task_id: taskId, preview_chars: previewChars }, ctx, {
      includeUiReadToken: ctx.authenticatedByHook,
    });
    return snap;
  }

  async queueFollowupTask({ task_id, prompt, write_policy = 'readonly', timeout_ms }, ctx) {
    if (typeof task_id !== 'string' || !task_id || typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('Task ID and prompt required'), { code: 'INVALID_PARAMS' });
    }
    if (!['readonly', 'workspace_write'].includes(write_policy)) {
      throw Object.assign(new Error('Invalid follow-up write policy'), { code: 'FORBIDDEN_WRITE_POLICY' });
    }
    const queued = this.#taskTransaction(() => {
      const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(task_id);
      if (!task) throw Object.assign(new Error('Task not found'), { code: 'TASK_NOT_FOUND' });
      this.#assertConversationOwnership(task.caller_conversation_id, ctx, `Task ${task_id}`);
      this.#assertThreadNotMixedOwnership(task.thread_id, ctx);
      if (task.status === 'CANCELLED' || task.error_message === 'Cancelled by user or controller') {
        throw Object.assign(new Error('Task cancelled'), { code: 'TASK_CANCELLED' });
      }
      if (TERMINAL_TASK_STATES.has(task.status)) return null;
      const data = JSON.parse(task.queued_followup_json || 'null') ?? {
        prompts: [], write_policy, caller_role: ctx.callerRole, conversation_id: ctx.conversationId ?? null,
        trusted_workspace_roots: ctx.trustedWorkspaceRoots || [],
      };
      if (data.prompts.length && data.write_policy !== write_policy) {
        throw Object.assign(new Error('Cannot mix readonly and workspace_write in the same queued follow-up'), {
          code: 'CONFLICTING_WRITE_POLICY',
        });
      }
      if (task.group_id && write_policy !== 'readonly') {
        throw Object.assign(new Error('Group follow-ups must be readonly'), { code: 'FORBIDDEN_WRITE_POLICY' });
      }
      data.prompts.push(prompt.trim());
      if (timeout_ms !== undefined && timeout_ms !== null) {
        data.timeout_ms = Math.max(data.timeout_ms ?? 0, normalizeTaskTimeoutMs(timeout_ms));
      }
      this.db.prepare(`
        UPDATE tasks SET queued_followup_json = ?, notify_on_complete = max(notify_on_complete, ?) WHERE task_id = ?
      `).run(JSON.stringify(data), Number(Boolean(ctx.conversationId)), task_id);
      return { queued: true, task_id, queued_count: data.prompts.length, write_policy: data.write_policy, status: task.status };
    });
    if (queued) return queued;
    const task = await this.followupTask({ task_id, prompt, write_policy, timeout_ms, wait_seconds: 0, notify_on_complete: true }, ctx);
    return { queued: false, dispatched_immediately: true, task };
  }

  async followupTask(params, ctx) {
    const parentTaskId = params.task_id;
    if (!parentTaskId || typeof parentTaskId !== 'string') {
      throw Object.assign(new Error('followupTask requires task_id'), { code: 'INVALID_PARAMS' });
    }
    const prompt = String(params.prompt || '').trim();
    if (!prompt) {
      throw Object.assign(new Error('followupTask requires non-empty prompt'), { code: 'INVALID_PARAMS' });
    }

    const parentTask = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentTaskId);
    if (!parentTask) {
      throw Object.assign(new Error(`Task not found: ${parentTaskId}`), { code: 'TASK_NOT_FOUND' });
    }
    this.#assertConversationOwnership(parentTask.caller_conversation_id, ctx, `Task ${parentTaskId}`);
    this.#assertThreadNotMixedOwnership(parentTask.thread_id, ctx);

    const requestedWritePolicy = params.write_policy || 'readonly';
    if (parentTask.group_id) {
      if (requestedWritePolicy !== 'readonly') {
        throw Object.assign(new Error('Group follow-ups must be readonly'), { code: 'FORBIDDEN_WRITE_POLICY' });
      }
      return this.sendGroupMessage({
        group_id: parentTask.group_id, thread_id: parentTask.thread_id, message: prompt, cwd: parentTask.cwd,
        timeout_ms: params.timeout_ms,
        wait_seconds: params.wait_seconds, notify_on_complete: params.notify_on_complete, idempotency_key: params.idempotency_key,
      }, ctx);
    }
    const parentRuns = this.db
      .prepare('SELECT bot_id, bot_slug FROM task_runs WHERE task_id = ? ORDER BY round_num, run_id')
      .all(parentTaskId);
    const members = [...new Set(parentRuns.map((r) => r.bot_id || r.bot_slug))];

    return await this.submitTask(
      {
        notify_on_complete: params.notify_on_complete,
        prompt: this.#withFallbackContext(parentTask, prompt),
        timeout_ms: params.timeout_ms,
        thread_id: parentTask.thread_id,
        mode: 'single',
        members: members.length > 0 ? members : ['@codex'],
        cwd: parentTask.cwd,
        write_policy: requestedWritePolicy,
        wait_seconds: params.wait_seconds ?? 45,
        idempotency_key: params.idempotency_key,
      },
      ctx,
      { idempotencyPrompt: prompt }
    );
  }

  #resolveMemberBotForExecution(rawRef, ctx, crossBotContext = null) {
    const raw = String(rawRef || '').trim();
    if (!raw) {
      throw Object.assign(new Error('Empty bot/advisor identifier'), { code: 'UNKNOWN_BOT' });
    }

    let row = null;
    if (raw.startsWith('bot_')) {
      row = this.db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(raw);
      if (!row) {
        throw Object.assign(new Error(`Unknown bot_id "${raw}"`), { code: 'UNKNOWN_BOT' });
      }
    } else {
      let normalized;
      try {
        normalized = normalizeBotSlug(raw);
      } catch {
        throw Object.assign(new Error(`Unknown bot/advisor "${raw}"`), { code: 'UNKNOWN_BOT' });
      }
      const builtin = this.builtinBots.get(normalized);
      if (builtin) {
        return {
          bot_id: null,
          session_generation: null,
          member_key: builtin.slug,
          slug: builtin.slug,
          name: builtin.name,
          provider: builtin.provider,
          write_policy_max: builtin.write_policy_max || 'readonly',
          is_owner_or_admin: true,
          soul: builtin.soul,
          soul_rw: builtin.soul_rw || null,
        };
      }
      row = this.db.prepare('SELECT * FROM bots WHERE slug = ?').get(normalized);
      if (!row) {
        throw Object.assign(new Error(`Unknown bot/advisor "${raw}"`), { code: 'UNKNOWN_BOT' });
      }
    }

    if (row.status !== 'ACTIVE') {
      throw Object.assign(new Error(`BOT_ARCHIVED: Bot "${row.slug}" is archived and cannot execute tasks`), {
        code: 'BOT_ARCHIVED',
      });
    }
    this.botManager.assertBotReadAccess(row, ctx);

    // P0-01 & P2-01: Cross-Bot asks AND non-owner personal_global turns NEVER receive private SOUL.md/MEMORY.md/USER.md!
    const usePrivateContext = !crossBotContext && this.botManager.isBotOwnerOrAdmin(row, ctx);
    const preamble = usePrivateContext
      ? buildBotSystemPreamble({ bot: row, dataPaths: this.paths })
      : buildCrossBotAskPreamble({ bot: row, crossBotContext });

    return {
      bot_id: row.bot_id,
      session_generation: Number(row.session_generation || 1),
      member_key: row.bot_id,
      slug: row.slug,
      name: row.display_name,
      provider: row.provider,
      write_policy_max: row.write_policy_max || 'readonly',
      is_owner_or_admin: this.botManager.isBotOwnerOrAdmin(row, ctx),
      soul: preamble,
      soul_rw: null,
    };
  }

  /**
   * P0-01 + P1-02 + P1-03: Structurally isolated, single-transaction Cross-Bot Q&A:
   * - Runs idempotency, true ancestor-chain cycle detection (by immutable bot_id), parent requester anti-spoof,
   *   allow_cross_bot_ask (both requester & target), hop-depth, root-budget check, child task/run creation,
   *   AND RUNNING `bot_ask_audit` insert inside ONE atomic `BEGIN IMMEDIATE` transaction BEFORE spawning Supervisor!
   * - Uses `buildCrossBotAskPreamble` so target Bot's private SOUL.md / MEMORY.md / USER.md are PHYSICALLY WITHHELD!
   */
  async botAsk(params, ctx) {
    if (ctx.origin === 'system_delivery') {
      throw Object.assign(new Error('FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY'), {
        code: 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY',
      });
    }
    const question = String(params.question || '').trim();
    if (!question) {
      throw Object.assign(new Error('botAsk requires non-empty question'), { code: 'INVALID_PARAMS' });
    }

    const cwd = this.#resolveAuthorizedCwd(params.cwd, ctx);
    const targetBot = this.botManager.resolveBotRow(params.target_bot_id || params.target_slug);
    if (targetBot.status !== 'ACTIVE') {
      throw Object.assign(new Error(`BOT_ARCHIVED: target Bot ${targetBot.slug} is archived`), {
        code: 'BOT_ARCHIVED',
      });
    }
    this.botManager.assertBotReadAccess(targetBot, ctx);

    const adapter = this.adapters.get(targetBot.provider);
    const caps = adapter?.getCapabilities();
    if (!adapter || !caps?.available) {
      throw Object.assign(
        new Error(`PROVIDER_UNAVAILABLE: provider "${targetBot.provider}" is missing or failed its availability check`),
        { code: 'PROVIDER_UNAVAILABLE' }
      );
    }

    let requesterSlug = '@coordinator';
    let requesterBotId = null;
    let requesterKey = '@coordinator';
    let requesterBotRow = null;

    if (params.requester_slug && String(params.requester_slug).trim().toLowerCase() !== '@coordinator') {
      const reqRaw = String(params.requester_slug).trim();
      if (reqRaw.startsWith('bot_')) {
        requesterBotRow = this.db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(reqRaw);
        if (!requesterBotRow) {
          throw Object.assign(new Error(`Unknown requester bot: ${reqRaw}`), { code: 'UNKNOWN_BOT' });
        }
        this.botManager.assertBotReadAccess(requesterBotRow, ctx);
        requesterSlug = requesterBotRow.slug;
        requesterBotId = requesterBotRow.bot_id;
        requesterKey = requesterBotRow.bot_id;
      } else {
        const reqNorm = normalizeBotSlug(reqRaw);
        requesterSlug = reqNorm;
        const reqRow = this.db.prepare('SELECT * FROM bots WHERE slug = ?').get(reqNorm);
        if (reqRow) {
          this.botManager.assertBotReadAccess(reqRow, ctx);
          requesterBotRow = reqRow;
          requesterBotId = reqRow.bot_id;
          requesterKey = reqRow.bot_id;
        } else if (this.builtinBots.has(reqNorm)) {
          requesterKey = reqNorm;
        } else {
          throw Object.assign(new Error(`Unknown requester bot: ${reqNorm}`), { code: 'UNKNOWN_BOT' });
        }
      }
    }

    const boundedTimeout = normalizeTaskTimeoutMs(params.timeout_ms, DEFAULT_BOT_ASK_TIMEOUT_MS, MAX_BOT_ASK_TIMEOUT_MS);
    const boundedWait = Math.min(Math.max(0, Number(params.wait_seconds ?? 45)), 90);
    const rawParentTaskId = params.parent_task_id ? String(params.parent_task_id).trim() : null;

    // P1-03: Idempotency hash binds FULL lineage (requesterKey, target_bot_id, parent_task_id, question, cwd, timeout)
    const requestHash = sha256Hex(
      canonicalJson({
        kind: 'bot_ask',
        requester_key: requesterKey,
        target_bot_id: targetBot.bot_id,
        parent_task_id: rawParentTaskId,
        question,
        cwd,
        timeout_ms: boundedTimeout,
      })
    );
    const idemKey = params.idempotency_key ? `botask:${String(params.idempotency_key)}` : null;
    const idemScope = idemKey ? (ctx.conversationId || ctx.origin) : null;

    const askId = `ask_${randomUUID().slice(0, 12)}`;
    const taskId = `tsk_${randomUUID().slice(0, 12)}`;
    const now = Date.now();

    let deduplicatedTaskId = null;
    let deduplicatedAskId = null;
    let deduplicatedMeta = null;
    let launchSpec = null;
    let effectiveRoot = taskId;
    let effectiveParentTaskId = null;
    let hopDepth = 1;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      // 1. Atomic idempotency check inside write lock
      if (idemKey) {
        const existing = this.db
          .prepare('SELECT * FROM tasks WHERE idempotency_scope = ? AND idempotency_key = ?')
          .get(idemScope, idemKey);
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw Object.assign(
              new Error(`IDEMPOTENCY_CONFLICT: key "${params.idempotency_key}" already used with a different request payload`),
              { code: 'IDEMPOTENCY_CONFLICT' }
            );
          }
          const existingAudit = this.db
            .prepare('SELECT * FROM bot_ask_audit WHERE child_task_id = ?')
            .get(existing.task_id);
          deduplicatedTaskId = existing.task_id;
          deduplicatedAskId = existingAudit?.ask_id || askId;
          deduplicatedMeta = {
            root_task_id: existingAudit?.root_task_id || existing.root_task_id || existing.task_id,
            hop_depth: existingAudit?.hop_depth ?? existing.hop_depth ?? 1,
          };
          this.db.exec('COMMIT;');
        }
      }

      if (!deduplicatedTaskId) {
        // 2. Authoritative ancestor-chain lineage walk (ONLY along parent_task_id chain — allows valid sibling branches!)
        const visitedKeys = new Set([requesterKey]);
        const callChainLabels = [requesterSlug];
        const walkedTasks = new Set();

        const recordDenialInTx = (code, reason) => {
          this.db
            .prepare(`
              INSERT INTO bot_ask_audit
                (ask_id, requester_bot_id, requester_slug, target_bot_id, target_slug, caller_conversation_id, origin, root_task_id, parent_task_id, hop_depth, max_hops, call_chain_json, question_summary, status, denial_reason, created_at, finished_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DENIED', ?, ?, ?)
            `)
            .run(
              askId,
              requesterBotId,
              requesterSlug,
              targetBot.bot_id,
              targetBot.slug,
              ctx.conversationId,
              ctx.origin,
              effectiveRoot === taskId ? null : effectiveRoot,
              effectiveParentTaskId,
              hopDepth,
              MAX_BOT_ASK_HOPS,
              JSON.stringify([...callChainLabels, targetBot.slug]),
              question.slice(0, 200),
              `${code}: ${reason}`,
              now,
              now
            );
          this.db.exec('COMMIT;');
          throw Object.assign(new Error(`${code}: ${reason}`), { code, _alreadyCommitted: true });
        };

        if (rawParentTaskId) {
          let curId = rawParentTaskId;
          let step = 0;
          while (curId && step < 32 && !walkedTasks.has(curId)) {
            walkedTasks.add(curId);
            const curTask = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(curId);
            if (!curTask) {
              if (step === 0) {
                throw Object.assign(new Error(`Parent task not found: ${rawParentTaskId}`), { code: 'TASK_NOT_FOUND' });
              }
              break;
            }
            const curRuns = this.db
              .prepare('SELECT bot_id, bot_slug FROM task_runs WHERE task_id = ?')
              .all(curTask.task_id);

            if (step === 0) {
              this.#assertConversationOwnership(curTask.caller_conversation_id, ctx, `Parent Task ${curTask.task_id}`);
              effectiveParentTaskId = curTask.task_id;
              effectiveRoot = curTask.root_task_id || curTask.task_id;
              hopDepth = Number(curTask.hop_depth || 0) + 1;

              // P1-02 Anti-spoofing: if requester is a Bot (not @coordinator), it MUST be an executing member of parentTask!
              if (requesterKey !== '@coordinator' && curRuns.length > 0) {
                const parentMemberKeys = new Set(curRuns.map((r) => this.#memberKeyForRun(r)));
                if (!parentMemberKeys.has(requesterKey)) {
                  recordDenialInTx(
                    'BOT_ASK_REQUESTER_MISMATCH',
                    `Requester ${requesterSlug} (${requesterKey}) was not an executing member of parent task ${curTask.task_id}`
                  );
                }
              }
            }

            for (const r of curRuns) {
              const mk = this.#memberKeyForRun(r);
              if (!visitedKeys.has(mk)) {
                visitedKeys.add(mk);
                callChainLabels.push(r.bot_slug);
              }
            }

            const parentAskRow = this.db
              .prepare('SELECT requester_bot_id, requester_slug FROM bot_ask_audit WHERE child_task_id = ?')
              .get(curTask.task_id);
            if (parentAskRow) {
              const reqAncKey = parentAskRow.requester_bot_id || String(parentAskRow.requester_slug || '').toLowerCase();
              if (reqAncKey && !visitedKeys.has(reqAncKey)) {
                visitedKeys.add(reqAncKey);
                callChainLabels.push(parentAskRow.requester_slug);
              }
            }

            curId = curTask.parent_task_id || null;
            step += 1;
          }
        }

        // 3. Policy, cycle, hop-limit, and root-budget checks inside the SAME write lock!
        if (requesterBotRow && !requesterBotRow.allow_cross_bot_ask) {
          recordDenialInTx('BOT_ASK_FORBIDDEN', `Requester Bot ${requesterBotRow.slug} has allow_cross_bot_ask disabled`);
        }
        if (!targetBot.allow_cross_bot_ask) {
          recordDenialInTx('BOT_ASK_FORBIDDEN', `Target Bot ${targetBot.slug} has allow_cross_bot_ask disabled`);
        }
        if (requesterKey === targetBot.bot_id || visitedKeys.has(targetBot.bot_id)) {
          recordDenialInTx(
            'BOT_ASK_CYCLE_DETECTED',
            `Cycle detected invoking ${targetBot.slug} (${targetBot.bot_id}) along ancestor chain [${callChainLabels.join(' -> ')}]`
          );
        }
        if (hopDepth > MAX_BOT_ASK_HOPS) {
          recordDenialInTx(
            'BOT_ASK_HOP_LIMIT_EXCEEDED',
            `Cross-bot ask hop depth ${hopDepth} exceeds max ${MAX_BOT_ASK_HOPS}`
          );
        }
        if (effectiveRoot !== taskId) {
          const priorCountRow = this.db
            .prepare("SELECT COUNT(*) as c FROM bot_ask_audit WHERE root_task_id = ? AND status != 'DENIED'")
            .get(effectiveRoot);
          if ((priorCountRow?.c || 0) >= MAX_BOT_ASKS_PER_ROOT) {
            recordDenialInTx(
              'BOT_ASK_BUDGET_EXCEEDED',
              `Root task ${effectiveRoot} reached max ${MAX_BOT_ASKS_PER_ROOT} cross-bot asks`
            );
          }
        }

        const activeCountRow = this.db
          .prepare("SELECT COUNT(*) as count FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
          .get();
        if ((activeCountRow?.count || 0) + 1 > MAX_CONCURRENT_ACTIVE_RUNS) {
          throw Object.assign(
            new Error(`CONCURRENCY_LIMIT_EXCEEDED: active runs limit (${MAX_CONCURRENT_ACTIVE_RUNS}) reached`),
            { code: 'CONCURRENCY_LIMIT_EXCEEDED' }
          );
        }

        // 4. Atomically insert child Thread + Task + Run + RUNNING bot_ask_audit BEFORE spawning Supervisor!
        const thread = this.createOrGetThread(
          {
            title: `[Cross-Bot Ask] ${requesterSlug} -> ${targetBot.slug}`,
            owner_type: 'bot',
            owner_slug: targetBot.slug,
            bot_id: targetBot.bot_id,
            default_cwd: cwd,
          },
          ctx
        );

        this.db
          .prepare(`
            INSERT INTO tasks
              (task_id, thread_id, mode, origin, caller_conversation_id, parent_task_id, root_task_id, hop_depth, bot_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, status, created_at, updated_at)
            VALUES (?, ?, 'independent', 'bot_internal', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'readonly', 'RUNNING', ?, ?)
          `)
          .run(
            taskId,
            thread.thread_id,
            ctx.conversationId,
            effectiveParentTaskId,
            effectiveRoot,
            hopDepth,
            targetBot.bot_id,
            idemScope,
            idemKey,
            requestHash,
            question,
            cwd,
            now,
            now
          );

        this.db
          .prepare(`
            INSERT INTO thread_messages (message_id, thread_id, task_id, role, author_slug, content, is_trusted_result, created_at)
            VALUES (?, ?, ?, 'user', ?, ?, 1, ?)
          `)
          .run(`msg_u_${taskId}`, thread.thread_id, taskId, requesterSlug, question, now);

        const runId = `run_${randomUUID().slice(0, 12)}`;
        const attemptId = `att_${randomUUID().slice(0, 12)}`;
        const runDir = join(this.paths.runsDir, runId);
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        const metaPath = join(runDir, `${attemptId}.meta.json`);
        const eventsPath = join(runDir, `${attemptId}.events.jsonl`);
        const receiptPath = join(runDir, `${attemptId}.receipt.json`);

        this.db
          .prepare(`
            INSERT INTO task_runs
              (run_id, task_id, round_num, bot_id, bot_slug, provider, attempt_id, is_ephemeral, status, stage, resumed_from_session_id, provider_session_id, meta_path, events_path, receipt_path, updated_at)
            VALUES (?, ?, 1, ?, ?, ?, ?, 1, 'SPAWNING', 'spawning', NULL, NULL, ?, ?, ?, ?)
          `)
          .run(
            runId,
            taskId,
            targetBot.bot_id,
            targetBot.slug,
            targetBot.provider,
            attemptId,
            metaPath,
            eventsPath,
            receiptPath,
            now
          );

        const finalCallChain = [...callChainLabels, targetBot.slug];
        this.db
          .prepare(`
            INSERT INTO bot_ask_audit
              (ask_id, requester_bot_id, requester_slug, target_bot_id, target_slug, caller_conversation_id, origin, root_task_id, parent_task_id, child_task_id, hop_depth, max_hops, call_chain_json, question_summary, status, created_at, finished_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, NULL)
          `)
          .run(
            askId,
            requesterBotId,
            requesterSlug,
            targetBot.bot_id,
            targetBot.slug,
            ctx.conversationId,
            ctx.origin,
            effectiveRoot,
            effectiveParentTaskId,
            taskId,
            hopDepth,
            MAX_BOT_ASK_HOPS,
            JSON.stringify(finalCallChain),
            question.slice(0, 200),
            now
          );

        const crossBotPreamble = buildCrossBotAskPreamble({
          bot: targetBot,
          crossBotContext: {
            requesterSlug,
            hopDepth,
            maxHops: MAX_BOT_ASK_HOPS,
          },
        });

        launchSpec = {
          taskId,
          threadId: thread.thread_id,
          prompt: question,
          cwd,
          writePolicy: 'readonly',
          ephemeral: true,
          timeoutMs: boundedTimeout,
          rec: {
            runId,
            attemptId,
            runDir,
            metaPath,
            eventsPath,
            receiptPath,
            bot: {
              bot_id: targetBot.bot_id,
              member_key: targetBot.bot_id,
              slug: targetBot.slug,
              name: targetBot.display_name,
              provider: targetBot.provider,
              write_policy_max: 'readonly',
              soul: crossBotPreamble,
            },
            adapter,
            resumeSessionId: null,
            turnKey: null,
            lockKey: null,
          },
        };

        this.db.exec('COMMIT;');
      }
    } catch (err) {
      if (!err?._alreadyCommitted) {
        try { this.db.exec('ROLLBACK;'); } catch {}
      }
      throw err;
    }

    if (deduplicatedTaskId) {
      if (boundedWait > 0) {
        await this.waitForTask(deduplicatedTaskId, boundedWait * 1000);
      }
      const snap = this.getTaskSnapshot({ task_id: deduplicatedTaskId }, ctx, { includeUiReadToken: false });
      const run = snap.runs?.[0] || {};
      return {
        ask_id: deduplicatedAskId,
        deduplicated: true,
        task_id: snap.task_id,
        root_task_id: deduplicatedMeta.root_task_id,
        requester_slug: requesterSlug,
        target_slug: targetBot.slug,
        hop_depth: deduplicatedMeta.hop_depth,
        max_hops: MAX_BOT_ASK_HOPS,
        status: snap.status,
        answer: snap.status === 'SUCCEEDED' ? (run.result_preview || '') : null,
        has_more: Boolean(run.has_more),
        run_id: run.run_id || null,
        error_message: run.error_message || null,
      };
    }

    this.#launchSupervisorForRun(launchSpec);
    if (boundedWait > 0) {
      await this.waitForTask(taskId, boundedWait * 1000);
    }

    const snap = this.getTaskSnapshot({ task_id: taskId }, ctx, { includeUiReadToken: false });
    const run = snap.runs?.[0] || {};
    return {
      ask_id: askId,
      deduplicated: false,
      task_id: snap.task_id,
      root_task_id: effectiveRoot,
      requester_slug: requesterSlug,
      target_slug: targetBot.slug,
      hop_depth: hopDepth,
      max_hops: MAX_BOT_ASK_HOPS,
      status: snap.status,
      answer: snap.status === 'SUCCEEDED' ? (run.result_preview || '') : null,
      has_more: Boolean(run.has_more),
      run_id: run.run_id || null,
      error_message: run.error_message || null,
    };
  }

  listBotAskAudit({ limit = 20 } = {}, ctx) {
    const cap = Math.min(Math.max(1, Number(limit) || 20), 50);
    const rows = ctx.callerRole === 'local_admin'
      ? this.db.prepare('SELECT * FROM bot_ask_audit ORDER BY created_at DESC LIMIT ?').all(cap)
      : this.db
          .prepare('SELECT * FROM bot_ask_audit WHERE caller_conversation_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(ctx.conversationId, cap);
    return { audits: rows };
  }

  async submitTask(params, ctx, { idempotencyPrompt } = {}) {
    // Direct admin submissions can omit the origin normally supplied by RPC dispatch.
    if (ctx.callerRole === 'local_admin' && ctx.origin === undefined && params.origin === 'scheduled_job') {
      ctx = { ...ctx, origin: 'scheduled_job' };
    }
    if (ctx.origin === 'scheduled_job') {
      if (params.write_policy !== undefined && params.write_policy !== 'readonly') {
        throw Object.assign(new Error('Scheduled jobs must execute strictly readonly'), { code: 'FORBIDDEN_WRITE_POLICY' });
      }
      if (params.thread_id) {
        throw Object.assign(new Error('Scheduled jobs must run in an isolated ephemeral thread (thread_id forbidden)'), { code: 'INVALID_PARAMS' });
      }
      if (params.ephemeral === false) {
        throw Object.assign(new Error('Scheduled jobs must run with ephemeral isolation'), { code: 'INVALID_PARAMS' });
      }
      params = { ...params, write_policy: 'readonly', ephemeral: true };
    }
    const snapshot = params.group_id || params.group_slug
      ? await this.#submitGroupStructuredTask(params, ctx)
      : await this.#executeTaskSubmission(params, ctx, { idempotencyPrompt });
    return this.#armTaskWakeupIfRunning(snapshot, params, ctx);
  }

  /**
   * Phase 3: Structured Group Task Orchestration (`independent`, `lead`, `debate`).
   * - Round 1 ALWAYS uses clean isolated Provider Sessions (`is_ephemeral = 1`) so members never copy prior shared group answers.
   * - Each member receives ONLY its own owner-gated Bot preamble + shared Group `RULES.md` & `MEMORY.md` (never peer private files!).
   * - Multi-round progression (`lead` Round 2 synthesis, `debate` Rounds 2..N cross-critique) runs atomically inside `#commitRunTerminalAndParent`.
   */
  async #submitGroupStructuredTask(params, ctx) {
    if (!['user_request', 'scheduled_job', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" is not authorized to submit Group tasks`), {
        code: ctx.origin === 'system_delivery' ? 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY' : 'UNAUTHORIZED_ORIGIN',
      });
    }
    const prompt = String(params.prompt || '').trim();
    if (!prompt) {
      throw Object.assign(new Error('submitTask requires a non-empty prompt'), { code: 'INVALID_PARAMS' });
    }
    const writePolicy = params.write_policy || 'readonly';
    if (writePolicy !== 'readonly') {
      throw Object.assign(new Error('Phase 3 enforces write_policy="readonly" across external Group tasks'), {
        code: 'FORBIDDEN_WRITE_POLICY',
      });
    }

    const groupRow = this.groupManager.resolveGroupRow(params.group_id || params.group_slug);
    if (groupRow.status !== 'ACTIVE') {
      throw Object.assign(new Error(`GROUP_ARCHIVED: Group ${groupRow.slug} is archived`), { code: 'GROUP_ARCHIVED' });
    }
    this.groupManager.assertGroupReadAccess(groupRow, ctx);

    const mode = params.mode || groupRow.default_mode || 'independent';
    if (mode === 'conversation') {
      throw Object.assign(new Error('INVALID_PARAMS: Use pod_send for continuous group chat ("conversation") mode'), {
        code: 'INVALID_PARAMS',
      });
    }
    if (!['independent', 'lead', 'debate'].includes(mode)) {
      throw Object.assign(new Error(`Invalid Group structured mode: "${mode}" (expected independent, lead, or debate)`), {
        code: 'INVALID_PARAMS',
      });
    }

    const cwd = this.#resolveAuthorizedCwd(params.cwd, ctx);
    const timeoutMs = normalizeTaskTimeoutMs(params.timeout_ms);
    const allMembers = this.groupManager.listGroupMemberRows(groupRow.group_id);

    let selectedMembers;
    if (Array.isArray(params.members) && params.members.length > 0) {
      selectedMembers = [];
      const seen = new Set();
      for (const rawRef of params.members) {
        const refStr = String(rawRef || '').trim();
        const found = refStr.startsWith('bot_')
          ? allMembers.find((m) => m.bot_id === refStr)
          : allMembers.find((m) => m.slug.toLowerCase() === (refStr.startsWith('@') ? refStr : `@${refStr}`).toLowerCase());
        if (!found) {
          throw Object.assign(
            new Error(`GROUP_MEMBER_NOT_FOUND: "${refStr}" is not a member of Group ${groupRow.slug}`),
            { code: 'GROUP_MEMBER_NOT_FOUND' }
          );
        }
        if (found.bot_status !== 'ACTIVE') {
          throw Object.assign(new Error(`BOT_ARCHIVED: Group member ${found.slug} is archived`), { code: 'BOT_ARCHIVED' });
        }
        if (seen.has(found.bot_id)) {
          throw Object.assign(new Error(`DUPLICATE_TASK_MEMBERS: duplicate member ${found.slug}`), {
            code: 'DUPLICATE_TASK_MEMBERS',
          });
        }
        seen.add(found.bot_id);
        selectedMembers.push(found);
      }
    } else {
      // P2-04: Only members with response_policy === 'default' auto-join structured panels ('mention' & 'passive' require explicit selection/mention!)
      selectedMembers = allMembers.filter((m) => m.bot_status === 'ACTIVE' && m.response_policy === 'default');
    }

    if (selectedMembers.length === 0) {
      throw Object.assign(
        new Error(`GROUP_NO_ACTIVE_MEMBERS: Group ${groupRow.slug} has no eligible active members`),
        { code: 'GROUP_NO_ACTIVE_MEMBERS' }
      );
    }
    if (selectedMembers.length > MAX_GROUP_MEMBERS) {
      throw Object.assign(new Error(`TOO_MANY_MEMBERS: max ${MAX_GROUP_MEMBERS} members per Group task`), {
        code: 'TOO_MANY_MEMBERS',
      });
    }

    let round1Members = selectedMembers;
    let maxRounds = 1;
    let leadMember = null;
    let orchStage = 'round_1';
    let plannedRunsTotal = selectedMembers.length;

    if (mode === 'lead') {
      leadMember = groupRow.lead_bot_id
        ? allMembers.find((m) => m.bot_id === groupRow.lead_bot_id && m.bot_status === 'ACTIVE')
        : null;
      if (!leadMember) {
        throw Object.assign(
          new Error(`GROUP_LEAD_REQUIRED: Group ${groupRow.slug} requires an ACTIVE lead_bot for mode="lead"`),
          { code: 'GROUP_LEAD_REQUIRED' }
        );
      }
      const specialists = selectedMembers.filter((m) => m.bot_id !== leadMember.bot_id);
      if (specialists.length === 0) {
        round1Members = [leadMember];
        maxRounds = 1;
        orchStage = 'lead_synthesis';
        plannedRunsTotal = 1;
      } else {
        round1Members = specialists;
        maxRounds = 2;
        orchStage = 'specialists';
        plannedRunsTotal = specialists.length + 1;
      }
    } else if (mode === 'debate') {
      if (selectedMembers.length < 2) {
        throw Object.assign(
          new Error(`GROUP_MIN_MEMBERS_REQUIRED: mode="debate" requires at least 2 active Group members (got ${selectedMembers.length})`),
          { code: 'GROUP_MIN_MEMBERS_REQUIRED' }
        );
      }
      const rawRounds = params.max_rounds !== undefined ? Number(params.max_rounds) : Number(groupRow.max_rounds || 2);
      maxRounds = Math.min(Math.max(2, Math.floor(rawRounds)), MAX_DEBATE_ROUNDS);
      plannedRunsTotal = selectedMembers.length * maxRounds;
      if (plannedRunsTotal > MAX_GROUP_TOTAL_RUNS) {
        throw Object.assign(
          new Error(`GROUP_BUDGET_EXCEEDED: debate plan (${selectedMembers.length} members x ${maxRounds} rounds = ${plannedRunsTotal}) exceeds hard cap ${MAX_GROUP_TOTAL_RUNS}`),
          { code: 'GROUP_BUDGET_EXCEEDED' }
        );
      }
    }

    // Resolve all participating Bots (including lead if lead mode) BEFORE DB lock to validate access & providers!
    const botsToCheck = mode === 'lead' && leadMember && !round1Members.some((m) => m.bot_id === leadMember.bot_id)
      ? [...round1Members, leadMember]
      : round1Members;
    const resolvedByBotId = new Map();
    for (const m of botsToCheck) {
      const bot = this.#resolveMemberBotForExecution(m.bot_id, ctx, null);
      const adapter = this.adapters.get(bot.provider);
      if (!adapter || !adapter.getCapabilities()?.available) {
        throw Object.assign(
          new Error(`PROVIDER_UNAVAILABLE: provider "${bot.provider}" is unavailable for ${bot.slug}`),
          { code: 'PROVIDER_UNAVAILABLE' }
        );
      }
      const groupCtxBlock = buildGroupSharedContextBlock({
        group: groupRow,
        members: allMembers,
        dataPaths: this.paths,
        mode,
        memberRole: m.role,
      });
      resolvedByBotId.set(m.bot_id, {
        member: m,
        bot: { ...bot, soul: combineBotAndGroupPreamble(bot.soul, groupCtxBlock) },
        adapter,
      });
    }

    const requestHash = sha256Hex(
      canonicalJson({
        kind: 'group_submit',
        group_id: groupRow.group_id,
        mode,
        members: selectedMembers.map((m) => m.bot_id),
        max_rounds: maxRounds,
        prompt,
        cwd,
        thread_id: params.thread_id || null,
        write_policy: writePolicy,
        timeout_ms: timeoutMs,
      })
    );
    const idemKey = params.idempotency_key ? String(params.idempotency_key) : null;
    const idemScope = idemKey ? (ctx.conversationId || ctx.origin) : null;

    if (idemKey) {
      const existing = this.db
        .prepare('SELECT * FROM tasks WHERE idempotency_scope = ? AND idempotency_key = ?')
        .get(idemScope, idemKey);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw Object.assign(
            new Error(`IDEMPOTENCY_CONFLICT: key "${idemKey}" already used with a different request payload`),
            { code: 'IDEMPOTENCY_CONFLICT' }
          );
        }
        return {
          deduplicated: true,
          ...this.getTaskSnapshot({ task_id: existing.task_id }, ctx, {
            includeUiReadToken: ctx.authenticatedByHook,
          }),
        };
      }
    }

    const now = Date.now();
    const taskId = `tsk_${randomUUID().slice(0, 12)}`;
    const launchSpecs = [];
    let thread;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const activeCountRow = this.db
        .prepare("SELECT COUNT(*) as count FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
        .get();
      if ((activeCountRow?.count || 0) + round1Members.length > MAX_CONCURRENT_ACTIVE_RUNS) {
        throw Object.assign(
          new Error(`CONCURRENCY_LIMIT_EXCEEDED: active runs limit (${MAX_CONCURRENT_ACTIVE_RUNS}) reached`),
          { code: 'CONCURRENCY_LIMIT_EXCEEDED' }
        );
      }

      if (params.thread_id) {
        thread = this.createOrGetThread({ thread_id: params.thread_id }, ctx);
        if (thread.group_id !== groupRow.group_id) {
          throw Object.assign(
            new Error(`THREAD_GROUP_MISMATCH: Thread ${thread.thread_id} does not belong to Group ${groupRow.slug}`),
            { code: 'THREAD_GROUP_MISMATCH' }
          );
        }
      } else {
        thread = this.createOrGetThread(
          {
            title: params.title || `[${groupRow.slug} ${mode}] ${prompt.slice(0, 64)}`,
            group_id: groupRow.group_id,
            default_cwd: cwd,
          },
          ctx
        );
      }

      // Re-verify Bot ACTIVE status and session_generation inside BEGIN IMMEDIATE
      for (const m of round1Members) {
        const entry = resolvedByBotId.get(m.bot_id);
        const freshBot = this.db
          .prepare('SELECT status, session_generation FROM bots WHERE bot_id = ?')
          .get(entry.bot.bot_id);
        if (!freshBot || freshBot.status !== 'ACTIVE') {
          throw Object.assign(new Error(`BOT_ARCHIVED: Bot "${entry.bot.slug}" is no longer ACTIVE`), {
            code: 'BOT_ARCHIVED',
          });
        }
        if (Number(freshBot.session_generation) !== Number(entry.bot.session_generation)) {
          throw Object.assign(
            new Error(`BOT_CONFIG_CHANGED: Bot "${entry.bot.slug}" configuration changed concurrently; retry submission`),
            { code: 'BOT_CONFIG_CHANGED' }
          );
        }
      }

      this.db
        .prepare(`
          INSERT INTO tasks
            (task_id, thread_id, mode, origin, caller_conversation_id, parent_task_id, root_task_id, hop_depth, bot_id, group_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, NULL, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?)
        `)
        .run(
          taskId,
          thread.thread_id,
          mode,
          ctx.origin,
          ctx.conversationId,
          taskId,
          groupRow.group_id,
          idemScope,
          idemKey,
          requestHash,
          prompt,
          cwd,
          writePolicy,
          now,
          now
        );

      this.db
        .prepare(`
          INSERT INTO thread_messages (message_id, thread_id, task_id, role, author_slug, content, is_trusted_result, created_at)
          VALUES (?, ?, ?, 'user', 'owner', ?, 1, ?)
        `)
        .run(`msg_u_${taskId}`, thread.thread_id, taskId, prompt, now);

      const round1Prompt = mode === 'debate'
        ? `[GROUP STRUCTURED DEBATE — ROUND 1 OF ${maxRounds} (INDEPENDENT OPENING POSITION)]\nProvide your independent position on the question below without assuming peer consensus.\n\n${prompt}`
        : mode === 'lead' && orchStage === 'specialists'
          ? `[GROUP LEAD WORKFLOW — ROUND 1 SPECIALIST INPUT]\nProvide your domain-specific analysis for the Group Lead (${leadMember.slug}) to synthesize.\n\n${prompt}`
          : `[GROUP INDEPENDENT CONSULTATION — ROUND 1 (ISOLATED)]\nProvide your independent analysis on the question below.\n\n${prompt}`;

      for (const m of round1Members) {
        const entry = resolvedByBotId.get(m.bot_id);
        const runId = `run_${randomUUID().slice(0, 12)}`;
        const attemptId = `att_${randomUUID().slice(0, 12)}`;
        const runDir = join(this.paths.runsDir, runId);
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        const metaPath = join(runDir, `${attemptId}.meta.json`);
        const eventsPath = join(runDir, `${attemptId}.events.jsonl`);
        const receiptPath = join(runDir, `${attemptId}.receipt.json`);

        this.db
          .prepare(`
            INSERT INTO task_runs
              (run_id, task_id, round_num, bot_id, bot_session_generation, bot_slug, provider, attempt_id, is_ephemeral, status, stage, resumed_from_session_id, provider_session_id, meta_path, events_path, receipt_path, updated_at)
            VALUES (?, ?, 1, ?, ?, ?, ?, ?, 1, 'SPAWNING', 'spawning', NULL, NULL, ?, ?, ?, ?)
          `)
          .run(
            runId,
            taskId,
            entry.bot.bot_id,
            entry.bot.session_generation,
            entry.bot.slug,
            entry.bot.provider,
            attemptId,
            metaPath,
            eventsPath,
            receiptPath,
            now
          );

        launchSpecs.push({
          taskId,
          threadId: thread.thread_id,
          prompt: round1Prompt,
          cwd,
          writePolicy,
          ephemeral: true,
          timeoutMs,
          rec: {
            runId, attemptId, runDir, metaPath, eventsPath, receiptPath,
            bot: entry.bot, adapter: entry.adapter, resumeSessionId: null, turnKey: null, lockKey: null,
          },
        });
      }

      const orchStateObj = {
        stage: orchStage,
        lead_bot_id: leadMember?.bot_id || null,
        member_bot_ids: selectedMembers.map((m) => m.bot_id),
        base_prompt: prompt,
        timeout_ms: timeoutMs,
        write_policy: writePolicy,
        cwd,
        caller_role: ctx.callerRole,
        caller_conversation_id: ctx.conversationId || null,
        origin: ctx.origin,
      };
      this.db
        .prepare(`
          INSERT INTO group_orchestration_state
            (task_id, group_id, orchestration_kind, current_round, max_rounds, max_auto_turns, auto_turns_used, total_runs_budget, runs_launched, phase, state_json, updated_at)
          VALUES (?, ?, ?, 1, ?, 0, 0, ?, ?, 'running', ?, ?)
        `)
        .run(
          taskId,
          groupRow.group_id,
          mode,
          maxRounds,
          MAX_GROUP_TOTAL_RUNS,
          round1Members.length,
          JSON.stringify(orchStateObj),
          now
        );

      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      if (idemKey && String(err?.message || '').includes('UNIQUE')) {
        const existing = this.db
          .prepare('SELECT task_id, request_hash FROM tasks WHERE idempotency_scope = ? AND idempotency_key = ?')
          .get(idemScope, idemKey);
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw Object.assign(
              new Error(`IDEMPOTENCY_CONFLICT: key "${idemKey}" already used with a different request payload`),
              { code: 'IDEMPOTENCY_CONFLICT' }
            );
          }
          return {
            deduplicated: true,
            ...this.getTaskSnapshot({ task_id: existing.task_id }, ctx, {
              includeUiReadToken: ctx.authenticatedByHook,
            }),
          };
        }
      }
      throw err;
    }

    for (const spec of launchSpecs) {
      this.#launchSupervisorForRun(spec);
    }

    const waitSec = Math.min(Math.max(0, Number(params.wait_seconds ?? 45)), 90);
    if (waitSec > 0) {
      await this.waitForTask(taskId, waitSec * 1000);
    }

    return {
      deduplicated: false,
      ...this.getTaskSnapshot({ task_id: taskId }, ctx, {
        includeUiReadToken: ctx.authenticatedByHook,
      }),
    };
  }

  /**
   * Phase 3: Continuous Group / Thread Chat (`pod_send`) with Mention/Lead/Broadcast/Passive routing
   * and bounded Bot-to-Bot `@mention` auto-relay (`max_auto_turns` hard circuit breaker).
   */
  async sendGroupMessage(params, ctx) {
    return this.#armTaskWakeupIfRunning(await this.#sendGroupMessage(params, ctx), params, ctx);
  }

  async #sendGroupMessage(params, ctx) {
    if (ctx.origin === 'system_delivery') {
      throw Object.assign(new Error('FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY'), {
        code: 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY',
      });
    }
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot invoke pod_send`), {
        code: 'UNAUTHORIZED_ORIGIN',
      });
    }
    if (params.write_policy && params.write_policy !== 'readonly') {
      throw Object.assign(new Error('FORBIDDEN_WRITE_POLICY: pod_send continuous chat enforces write_policy="readonly"'), {
        code: 'FORBIDDEN_WRITE_POLICY',
      });
    }

    const message = String(params.message || '').trim();
    if (!message) {
      throw Object.assign(new Error('pod_send requires a non-empty message'), { code: 'INVALID_PARAMS' });
    }

    let existingThread = null;
    if (params.thread_id) {
      existingThread = this.createOrGetThread({ thread_id: params.thread_id }, ctx);
    }

    const replyToMessageId = params.reply_to_message_id ? String(params.reply_to_message_id).trim() : null;
    let replyTargetRow = null;
    if (replyToMessageId) {
      if (!existingThread) {
        throw Object.assign(new Error('reply_to_message_id requires thread_id'), { code: 'INVALID_PARAMS' });
      }
      replyTargetRow = this.db
        .prepare('SELECT message_id, author_slug, content FROM thread_messages WHERE message_id = ? AND thread_id = ?')
        .get(replyToMessageId, existingThread.thread_id);
      if (!replyTargetRow) {
        throw Object.assign(
          new Error(`MESSAGE_NOT_FOUND: message ${replyToMessageId} not found in thread ${existingThread.thread_id}`),
          { code: 'MESSAGE_NOT_FOUND' }
        );
      }
    }

    let groupRow = null;
    if (params.group_id || params.group_slug) {
      groupRow = this.groupManager.resolveGroupRow(params.group_id || params.group_slug);
      if (existingThread && existingThread.group_id !== groupRow.group_id) {
        throw Object.assign(
          new Error(`THREAD_GROUP_MISMATCH: Thread ${existingThread.thread_id} does not belong to Group ${groupRow.slug}`),
          { code: 'THREAD_GROUP_MISMATCH' }
        );
      }
    } else if (existingThread?.group_id) {
      groupRow = this.groupManager.resolveGroupRow(existingThread.group_id);
    } else if (existingThread?.owner_type === 'bot' && existingThread.bot_id) {
      // P2-02: Single-Bot continuous chat shortcut via `pod_send(thread_id=...)` with validated reply_to_message_id!
      const replySnippet = replyTargetRow
        ? `[IN REPLY TO ${replyTargetRow.message_id} BY ${replyTargetRow.author_slug}]\n${truncateUtf8ByBytes(replyTargetRow.content || '', 1500).text}`
        : '';
      const effectivePrompt = replySnippet ? `${replySnippet}\n\n${message}` : message;
      return await this.#executeTaskSubmission(
        {
          prompt: effectivePrompt,
          thread_id: existingThread.thread_id,
          mode: 'single',
          members: [existingThread.bot_id],
          cwd: params.cwd || existingThread.default_cwd,
          write_policy: 'readonly',
          idempotency_key: params.idempotency_key,
          wait_seconds: params.wait_seconds ?? 45,
          timeout_ms: params.timeout_ms,
        },
        ctx,
        { replyToMessageId, storedUserMessageContent: message }
      );
    } else {
      throw Object.assign(
        new Error('pod_send requires group_id/group_slug or a Group/Bot thread_id'),
        { code: 'INVALID_PARAMS' }
      );
    }

    this.groupManager.assertGroupReadAccess(groupRow, ctx);

    const routingOverride = params.routing_override ? String(params.routing_override) : null;
    if (routingOverride && !['mention', 'lead', 'broadcast', 'passive'].includes(routingOverride)) {
      throw Object.assign(new Error(`Invalid routing_override: ${routingOverride}`), { code: 'INVALID_PARAMS' });
    }
    const rawMaxAutoTurns = params.max_auto_turns !== undefined
      ? Math.min(Math.max(0, Math.floor(Number(params.max_auto_turns))), MAX_AUTO_TURNS_CEILING)
      : null;
    const rawCwdInput = params.cwd !== undefined && params.cwd !== null && String(params.cwd).trim() !== ''
      ? resolve(String(params.cwd))
      : null;

    // P2-03: Compute requestHash strictly from raw caller inputs (NO mutable Group config defaults,
    // NO derived thread default_cwd, NO target-count-dependent cwd, and look up idempotency_key BEFORE dynamic resolution!)
    const requestHash = sha256Hex(
      canonicalJson({
        kind: 'group_send',
        group_id: groupRow.group_id,
        thread_id: existingThread?.thread_id || null,
        message,
        reply_to_message_id: replyToMessageId,
        routing_override: routingOverride,
        max_auto_turns: rawMaxAutoTurns,
        cwd_input: rawCwdInput,
      })
    );
    const idemKey = params.idempotency_key ? `podsend:${String(params.idempotency_key)}` : null;
    const idemScope = idemKey ? (ctx.conversationId || ctx.origin) : null;

    if (idemKey) {
      const existing = this.db
        .prepare('SELECT * FROM tasks WHERE idempotency_scope = ? AND idempotency_key = ?')
        .get(idemScope, idemKey);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw Object.assign(
            new Error(`IDEMPOTENCY_CONFLICT: key "${params.idempotency_key}" already used with a different message payload`),
            { code: 'IDEMPOTENCY_CONFLICT' }
          );
        }
        const snap = this.getTaskSnapshot({ task_id: existing.task_id }, ctx, {
          includeUiReadToken: ctx.authenticatedByHook,
        });
        const msgRow = this.db
          .prepare("SELECT message_id FROM thread_messages WHERE task_id = ? AND role = 'user' LIMIT 1")
          .get(existing.task_id);
        let storedRouting = (snap.runs?.length || 0) === 0
          ? `${routingOverride || groupRow.routing_policy || 'mention'}_no_dispatch`
          : 'conversation';
        let storedUnmatched = [];
        const orchRow = this.db
          .prepare('SELECT state_json FROM group_orchestration_state WHERE task_id = ?')
          .get(existing.task_id);
        if (orchRow?.state_json) {
          try {
            const parsedOrch = JSON.parse(orchRow.state_json);
            if (parsedOrch.routing_applied) storedRouting = parsedOrch.routing_applied;
            if (Array.isArray(parsedOrch.unmatched_mentions)) storedUnmatched = parsedOrch.unmatched_mentions;
          } catch {}
        }
        return {
          deduplicated: true,
          dispatched: (snap.runs?.length || 0) > 0,
          message_id: msgRow?.message_id || null,
          routing_applied: storedRouting,
          unmatched_mentions: storedUnmatched,
          ...snap,
          status: (snap.runs?.length || 0) === 0 ? 'RECORDED_NO_DISPATCH' : snap.status,
        };
      }
    }

    if (groupRow.status !== 'ACTIVE') {
      throw Object.assign(new Error(`GROUP_ARCHIVED: Group ${groupRow.slug} is archived`), { code: 'GROUP_ARCHIVED' });
    }

    const effectivePolicy = routingOverride || groupRow.routing_policy || 'mention';
    const effectiveMaxAutoTurns = rawMaxAutoTurns !== null
      ? rawMaxAutoTurns
      : Number(groupRow.max_auto_turns ?? 3);
    const timeoutMs = normalizeTaskTimeoutMs(params.timeout_ms);

    const allMembers = this.groupManager.listGroupMemberRows(groupRow.group_id);
    const memberByLowerSlug = new Map(allMembers.map((m) => [m.slug.toLowerCase(), m]));
    const parsedMentions = extractMentions(message);

    const matchedTargets = [];
    const seenTargetIds = new Set();
    const unmatchedMentions = [];
    let routingApplied = effectivePolicy;

    // P2-04: @all AND explicit @mentions compose (NOT mutually exclusive else-if!) so "@all @on_call"
    // dispatches BOTH response_policy='default' members AND explicitly mentioned 'mention'/'passive' members!
    if (parsedMentions.hasAll) {
      routingApplied = 'explicit_all';
      for (const m of allMembers) {
        // Both 'passive' and 'mention' members opt out of @all broadcasts unless explicitly mentioned below!
        if (m.bot_status === 'ACTIVE' && m.response_policy === 'default' && !seenTargetIds.has(m.bot_id)) {
          seenTargetIds.add(m.bot_id);
          matchedTargets.push(m);
        }
      }
    }
    if (parsedMentions.mentions.length > 0) {
      let addedExplicit = false;
      for (const mSlug of parsedMentions.mentions) {
        const found = memberByLowerSlug.get(mSlug);
        if (!found) {
          unmatchedMentions.push(mSlug);
          continue;
        }
        if (found.bot_status !== 'ACTIVE') {
          throw Object.assign(
            new Error(`BOT_ARCHIVED: explicitly mentioned Group member ${found.slug} is archived`),
            { code: 'BOT_ARCHIVED' }
          );
        }
        if (!seenTargetIds.has(found.bot_id)) {
          seenTargetIds.add(found.bot_id);
          matchedTargets.push(found);
          addedExplicit = true;
        }
      }
      if (addedExplicit) {
        routingApplied = parsedMentions.hasAll ? 'explicit_all_and_mention' : 'explicit_mention';
      } else if (!parsedMentions.hasAll && matchedTargets.length > 0) {
        routingApplied = 'explicit_mention';
      }
    }

    if (matchedTargets.length === 0 && !parsedMentions.hasAll) {
      if (effectivePolicy === 'lead') {
        const leadRow = groupRow.lead_bot_id
          ? allMembers.find((m) => m.bot_id === groupRow.lead_bot_id && m.bot_status === 'ACTIVE')
          : null;
        if (!leadRow) {
          throw Object.assign(
            new Error(`GROUP_LEAD_REQUIRED: Group ${groupRow.slug} routing_policy="lead" requires an ACTIVE lead_bot`),
            { code: 'GROUP_LEAD_REQUIRED' }
          );
        }
        matchedTargets.push(leadRow);
        routingApplied = 'lead';
      } else if (effectivePolicy === 'broadcast') {
        for (const m of allMembers) {
          // P2-04: Only response_policy === 'default' joins broadcast ('mention' and 'passive' wait for explicit mention!)
          if (m.bot_status === 'ACTIVE' && m.response_policy === 'default') {
            matchedTargets.push(m);
          }
        }
        routingApplied = 'broadcast';
      } else {
        routingApplied = `${effectivePolicy}_no_dispatch`;
      }
    }

    let cwd = '';
    if (matchedTargets.length > 0 || params.cwd || existingThread?.default_cwd) {
      cwd = this.#resolveAuthorizedCwd(params.cwd || existingThread?.default_cwd, ctx);
    }

    const resolvedTargets = [];
    for (const m of matchedTargets) {
      const bot = this.#resolveMemberBotForExecution(m.bot_id, ctx, null);
      const adapter = this.adapters.get(bot.provider);
      if (!adapter || !adapter.getCapabilities()?.available) {
        throw Object.assign(
          new Error(`PROVIDER_UNAVAILABLE: provider "${bot.provider}" is unavailable for ${bot.slug}`),
          { code: 'PROVIDER_UNAVAILABLE' }
        );
      }
      const groupCtxBlock = buildGroupSharedContextBlock({
        group: groupRow,
        members: allMembers,
        dataPaths: this.paths,
        mode: 'conversation',
        memberRole: m.role,
      });
      resolvedTargets.push({
        member: m,
        bot: { ...bot, soul: combineBotAndGroupPreamble(bot.soul, groupCtxBlock) },
        groupCtxBlock,
        adapter,
      });
    }

    const now = Date.now();
    const taskId = `tsk_${randomUUID().slice(0, 12)}`;
    const userMessageId = `msg_u_${taskId}`;
    const launchSpecs = [];
    const newlyReservedTurnKeys = [];
    const newlyReservedLockKeys = [];
    let thread = existingThread;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      if (!thread) {
        thread = this.createOrGetThread(
          {
            title: params.title || `[${groupRow.slug}] ${message.slice(0, 64)}`,
            group_id: groupRow.group_id,
            default_cwd: cwd || null,
          },
          ctx
        );
      }

      if (resolvedTargets.length === 0) {
        this.db
          .prepare(`
            INSERT INTO tasks
              (task_id, thread_id, mode, origin, caller_conversation_id, parent_task_id, root_task_id, hop_depth, bot_id, group_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, status, created_at, updated_at, finished_at)
            VALUES (?, ?, 'conversation', ?, ?, NULL, ?, 0, NULL, ?, ?, ?, ?, ?, ?, 'readonly', 'SUCCEEDED', ?, ?, ?)
          `)
          .run(
            taskId, thread.thread_id, ctx.origin, ctx.conversationId, taskId,
            groupRow.group_id, idemScope, idemKey, requestHash, message, cwd, now, now, now
          );
        this.db
          .prepare(`
            INSERT INTO thread_messages
              (message_id, thread_id, task_id, role, author_slug, content, reply_to_message_id, mentions_json, is_trusted_result, created_at)
            VALUES (?, ?, ?, 'user', 'owner', ?, ?, ?, 1, ?)
          `)
          .run(userMessageId, thread.thread_id, taskId, message, replyToMessageId, JSON.stringify(parsedMentions.mentions), now);
        // P2-03: Persist original routing_applied & unmatched_mentions for deterministic idempotent replay!
        this.db
          .prepare(`
            INSERT INTO group_orchestration_state
              (task_id, group_id, orchestration_kind, current_round, max_rounds, max_auto_turns, auto_turns_used, total_runs_budget, runs_launched, phase, state_json, updated_at)
            VALUES (?, ?, 'conversation', 1, 1, 0, 0, 0, 0, 'settled', ?, ?)
          `)
          .run(
            taskId,
            groupRow.group_id,
            JSON.stringify({
              routing_applied: routingApplied,
              unmatched_mentions: unmatchedMentions,
              no_dispatch: true,
              stop_reason: 'RECORDED_NO_DISPATCH',
            }),
            now
          );
        this.db.prepare('UPDATE threads SET updated_at = ? WHERE thread_id = ?').run(now, thread.thread_id);
        this.db.exec('COMMIT;');

        return {
          deduplicated: false,
          dispatched: false,
          status: 'RECORDED_NO_DISPATCH',
          task_id: taskId,
          thread_id: thread.thread_id,
          group_id: groupRow.group_id,
          message_id: userMessageId,
          routing_applied: routingApplied,
          unmatched_mentions: unmatchedMentions,
          runs: [],
        };
      }

      const activeCountRow = this.db
        .prepare("SELECT COUNT(*) as count FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
        .get();
      if ((activeCountRow?.count || 0) + resolvedTargets.length > MAX_CONCURRENT_ACTIVE_RUNS) {
        throw Object.assign(
          new Error(`CONCURRENCY_LIMIT_EXCEEDED: active runs limit (${MAX_CONCURRENT_ACTIVE_RUNS}) reached`),
          { code: 'CONCURRENCY_LIMIT_EXCEEDED' }
        );
      }

      const preparedRuns = [];
      const txTurnKeys = new Set();
      const txLockKeys = new Set();

      for (const entry of resolvedTargets) {
        const freshBot = this.db
          .prepare('SELECT status, session_generation FROM bots WHERE bot_id = ?')
          .get(entry.bot.bot_id);
        if (!freshBot || freshBot.status !== 'ACTIVE') {
          throw Object.assign(new Error(`BOT_ARCHIVED: Bot "${entry.bot.slug}" is no longer ACTIVE`), {
            code: 'BOT_ARCHIVED',
          });
        }
        if (Number(freshBot.session_generation) !== Number(entry.bot.session_generation)) {
          throw Object.assign(
            new Error(`BOT_CONFIG_CHANGED: Bot "${entry.bot.slug}" configuration changed concurrently; retry send`),
            { code: 'BOT_CONFIG_CHANGED' }
          );
        }

        const turnKey = `${thread.thread_id}::${entry.bot.member_key}`;
        const activeTurnInDb = this.db
          .prepare(`
            SELECT 1 FROM task_runs tr
            JOIN tasks t ON t.task_id = tr.task_id
            WHERE t.thread_id = ? AND COALESCE(tr.bot_id, LOWER(tr.bot_slug)) = ? AND t.mode IN ('single', 'conversation')
              AND tr.status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')
            LIMIT 1
          `)
          .get(thread.thread_id, entry.bot.member_key);
        if (this.activeThreadBotTurns.has(turnKey) || txTurnKeys.has(turnKey) || activeTurnInDb) {
          throw Object.assign(
            new Error(`PROVIDER_SESSION_BUSY: (${thread.thread_id}, ${entry.bot.slug}) already has an in-flight stateful turn`),
            { code: 'PROVIDER_SESSION_BUSY' }
          );
        }

        let resumeSessionId = null;
        let lockKey = null;
        const activeBinding = this.db
          .prepare("SELECT provider_session_id FROM provider_sessions WHERE thread_id = ? AND member_key = ? AND status = 'ACTIVE'")
          .get(thread.thread_id, entry.bot.member_key);
        if (activeBinding) {
          resumeSessionId = activeBinding.provider_session_id;
          lockKey = `${entry.bot.provider}:${resumeSessionId}`;
          const dbBusy = this.db
            .prepare("SELECT 1 FROM task_runs WHERE provider = ? AND provider_session_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
            .get(entry.bot.provider, resumeSessionId);
          if (this.activeProviderSessions.has(lockKey) || txLockKeys.has(lockKey) || dbBusy) {
            throw Object.assign(
              new Error(`PROVIDER_SESSION_BUSY: session ${resumeSessionId} for ${entry.bot.slug} already has an active turn`),
              { code: 'PROVIDER_SESSION_BUSY' }
            );
          }
        }
        txTurnKeys.add(turnKey);
        if (lockKey) txLockKeys.add(lockKey);
        preparedRuns.push({
          ...entry,
          turnKey,
          lockKey,
          resumeSessionId,
          lockedSessionGeneration: Number(freshBot.session_generation),
        });
      }

      this.db
        .prepare(`
          INSERT INTO tasks
            (task_id, thread_id, mode, origin, caller_conversation_id, parent_task_id, root_task_id, hop_depth, bot_id, group_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, status, created_at, updated_at)
          VALUES (?, ?, 'conversation', ?, ?, NULL, ?, 0, NULL, ?, ?, ?, ?, ?, ?, 'readonly', 'RUNNING', ?, ?)
        `)
        .run(
          taskId, thread.thread_id, ctx.origin, ctx.conversationId, taskId,
          groupRow.group_id, idemScope, idemKey, requestHash, message, cwd, now, now
        );

      this.db
        .prepare(`
          INSERT INTO thread_messages
            (message_id, thread_id, task_id, role, author_slug, content, reply_to_message_id, mentions_json, is_trusted_result, created_at)
          VALUES (?, ?, ?, 'user', 'owner', ?, ?, ?, 1, ?)
        `)
        .run(userMessageId, thread.thread_id, taskId, message, replyToMessageId, JSON.stringify(parsedMentions.mentions), now);

      const replySnippet = replyTargetRow
        ? `[IN REPLY TO ${replyTargetRow.message_id} BY ${replyTargetRow.author_slug}]\n${truncateUtf8ByBytes(replyTargetRow.content || '', 1500).text}`
        : '';

      const freshGroup = this.db.prepare('SELECT status, rules_generation FROM groups WHERE group_id = ?').get(groupRow.group_id);
      if (!freshGroup || freshGroup.status !== 'ACTIVE') {
        throw Object.assign(new Error(`GROUP_ARCHIVED: Group ${groupRow.slug} is no longer ACTIVE`), { code: 'GROUP_ARCHIVED' });
      }

      const runMembershipId = {};
      for (const item of preparedRuns) {
        const freshMember = this.db
          .prepare('SELECT membership_id FROM group_members WHERE group_id = ? AND bot_id = ?')
          .get(groupRow.group_id, item.bot.bot_id);
        if (!freshMember) {
          throw Object.assign(
            new Error(`GROUP_MEMBER_NOT_FOUND: ${item.bot.slug} is no longer a member of ${groupRow.slug}`),
            { code: 'GROUP_MEMBER_NOT_FOUND' }
          );
        }
        const digest = this.#buildIncrementalThreadDigest({
          threadId: thread.thread_id,
          memberKey: item.bot.member_key,
          botId: item.bot.bot_id,
          sessionGeneration: item.lockedSessionGeneration,
          resumeSessionId: item.resumeSessionId,
          mustIncludeMessageId: userMessageId,
        });
        // P2-06: On resumed stateful sessions, refresh Group RULES.md/MEMORY.md snapshot so new Group decisions stay visible!
        const resumeGroupRefresh = item.resumeSessionId && item.groupCtxBlock
          ? `[UPDATED GROUP CONTEXT SNAPSHOT]\n${item.groupCtxBlock}`
          : '';
        const turnPrompt = [
          resumeGroupRefresh,
          digest.text,
          replySnippet,
          `[GROUP CHAT MESSAGE IN ${groupRow.slug} | routing=${routingApplied}]`,
          message,
        ].filter(Boolean).join('\n\n');

        const runId = `run_${randomUUID().slice(0, 12)}`;
        const attemptId = `att_${randomUUID().slice(0, 12)}`;
        runMembershipId[runId] = String(freshMember.membership_id || '');
        const runDir = join(this.paths.runsDir, runId);
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        const metaPath = join(runDir, `${attemptId}.meta.json`);
        const eventsPath = join(runDir, `${attemptId}.events.jsonl`);
        const receiptPath = join(runDir, `${attemptId}.receipt.json`);

        this.db
          .prepare(`
            INSERT INTO task_runs
              (run_id, task_id, round_num, bot_id, bot_session_generation, delivered_msg_rowid, bot_slug, provider, attempt_id, is_ephemeral, status, stage, resumed_from_session_id, provider_session_id, meta_path, events_path, receipt_path, updated_at)
            VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 0, 'SPAWNING', 'spawning', ?, ?, ?, ?, ?, ?)
          `)
          .run(
            runId, taskId, item.bot.bot_id, item.lockedSessionGeneration, digest.maxDeliveredRowId, item.bot.slug, item.bot.provider,
            attemptId, item.resumeSessionId, item.resumeSessionId, metaPath, eventsPath, receiptPath, now
          );

        this.activeThreadBotTurns.set(item.turnKey, runId);
        newlyReservedTurnKeys.push({ key: item.turnKey, runId });
        if (item.lockKey) {
          this.activeProviderSessions.set(item.lockKey, runId);
          newlyReservedLockKeys.push({ key: item.lockKey, runId });
        }

        launchSpecs.push({
          taskId,
          threadId: thread.thread_id,
          prompt: turnPrompt,
          cwd,
          writePolicy: 'readonly',
          ephemeral: false,
          timeoutMs,
          rec: {
            runId, attemptId, runDir, metaPath, eventsPath, receiptPath,
            bot: item.bot, adapter: item.adapter,
            resumeSessionId: item.resumeSessionId, turnKey: item.turnKey, lockKey: item.lockKey,
          },
        });
      }

      const orchStateObj = {
        routing_applied: routingApplied,
        unmatched_mentions: unmatchedMentions,
        original_message: message,
        group_rules_generation: Number(freshGroup.rules_generation || 1),
        run_membership_id: runMembershipId,
        timeout_ms: timeoutMs,
        write_policy: 'readonly',
        cwd,
        caller_role: ctx.callerRole,
        caller_conversation_id: ctx.conversationId || null,
        origin: ctx.origin,
      };
      this.db
        .prepare(`
          INSERT INTO group_orchestration_state
            (task_id, group_id, orchestration_kind, current_round, max_rounds, max_auto_turns, auto_turns_used, total_runs_budget, runs_launched, phase, state_json, updated_at)
          VALUES (?, ?, 'conversation', 1, ?, ?, 0, ?, ?, 'running', ?, ?)
        `)
        .run(
          taskId,
          groupRow.group_id,
          effectiveMaxAutoTurns + 1,
          effectiveMaxAutoTurns,
          MAX_GROUP_TOTAL_RUNS,
          preparedRuns.length,
          JSON.stringify(orchStateObj),
          now
        );

      this.db.prepare('UPDATE threads SET updated_at = ? WHERE thread_id = ?').run(now, thread.thread_id);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      for (const tk of newlyReservedTurnKeys) {
        if (this.activeThreadBotTurns.get(tk.key) === tk.runId) this.activeThreadBotTurns.delete(tk.key);
      }
      for (const lk of newlyReservedLockKeys) {
        if (this.activeProviderSessions.get(lk.key) === lk.runId) this.activeProviderSessions.delete(lk.key);
      }
      if (idemKey && String(err?.message || '').includes('UNIQUE')) {
        const existing = this.db
          .prepare('SELECT task_id, request_hash FROM tasks WHERE idempotency_scope = ? AND idempotency_key = ?')
          .get(idemScope, idemKey);
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw Object.assign(
              new Error(`IDEMPOTENCY_CONFLICT: key "${params.idempotency_key}" already used with a different message payload`),
              { code: 'IDEMPOTENCY_CONFLICT' }
            );
          }
          const snap = this.getTaskSnapshot({ task_id: existing.task_id }, ctx, {
            includeUiReadToken: ctx.authenticatedByHook,
          });
          const msgRow = this.db
            .prepare("SELECT message_id FROM thread_messages WHERE task_id = ? AND role = 'user' LIMIT 1")
            .get(existing.task_id);
          let storedRouting = routingApplied;
          let storedUnmatched = unmatchedMentions;
          const orchRow = this.db
            .prepare('SELECT state_json FROM group_orchestration_state WHERE task_id = ?')
            .get(existing.task_id);
          if (orchRow?.state_json) {
            try {
              const parsedOrch = JSON.parse(orchRow.state_json);
              if (parsedOrch.routing_applied) storedRouting = parsedOrch.routing_applied;
              if (Array.isArray(parsedOrch.unmatched_mentions)) storedUnmatched = parsedOrch.unmatched_mentions;
            } catch {}
          }
          return {
            deduplicated: true,
            dispatched: (snap.runs?.length || 0) > 0,
            message_id: msgRow?.message_id || null,
            routing_applied: storedRouting,
            unmatched_mentions: storedUnmatched,
            ...snap,
            status: (snap.runs?.length || 0) === 0 ? 'RECORDED_NO_DISPATCH' : snap.status,
          };
        }
      }
      throw err;
    }

    for (const spec of launchSpecs) {
      this.#launchSupervisorForRun(spec);
    }

    const waitSec = Math.min(Math.max(0, Number(params.wait_seconds ?? 45)), 90);
    if (waitSec > 0) {
      await this.waitForTask(taskId, waitSec * 1000);
    }

    return {
      deduplicated: false,
      dispatched: true,
      message_id: userMessageId,
      routing_applied: routingApplied,
      unmatched_mentions: unmatchedMentions,
      ...this.getTaskSnapshot({ task_id: taskId }, ctx, {
        includeUiReadToken: ctx.authenticatedByHook,
      }),
    };
  }

  async #executeTaskSubmission(params, ctx, internalMeta = {}) {
    if (!['user_request', 'scheduled_job', 'bot_internal', 'group_turn', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" is not authorized to dispatch agent tasks`), {
        code: 'UNAUTHORIZED_ORIGIN',
      });
    }

    const prompt = String(params.prompt || '').trim();
    if (!prompt) {
      throw Object.assign(new Error('submitTask requires a non-empty prompt'), { code: 'INVALID_PARAMS' });
    }

    const mode = params.mode || 'independent';
    if (!['single', 'independent'].includes(mode)) {
      throw Object.assign(new Error(`Phase 1 supports mode="single" or "independent" (got "${mode}")`), {
        code: 'INVALID_PARAMS',
      });
    }

    const rawMembers = Array.isArray(params.members) && params.members.length > 0
      ? params.members.map((m) => String(m))
      : ['@codex'];
    if (rawMembers.length > MAX_MEMBERS_PER_TASK) {
      throw Object.assign(
        new Error(`TOO_MANY_MEMBERS: maximum ${MAX_MEMBERS_PER_TASK} advisors per task (got ${rawMembers.length})`),
        { code: 'TOO_MANY_MEMBERS' }
      );
    }

    const cwd = this.#resolveAuthorizedCwd(params.cwd, ctx);
    const writePolicy = params.write_policy || 'readonly';
    if (!['readonly', 'workspace_write'].includes(writePolicy)) {
      throw Object.assign(
        new Error(`FORBIDDEN_WRITE_POLICY: unsupported write_policy "${writePolicy}" (allowed: readonly, workspace_write)`),
        { code: 'FORBIDDEN_WRITE_POLICY' }
      );
    }
    if (writePolicy === 'workspace_write') {
      if (ctx.callerRole !== 'local_admin' && ctx.origin !== 'user_request') {
        throw Object.assign(
          new Error(`FORBIDDEN_WRITE_POLICY: origin "${ctx.origin}" cannot request write_policy="workspace_write"`),
          { code: 'FORBIDDEN_WRITE_POLICY' }
        );
      }
      if (rawMembers.length !== 1) {
        throw Object.assign(
          new Error('FORBIDDEN_WRITE_POLICY: write_policy="workspace_write" requires exactly 1 target advisor/bot (no concurrent multi-agent workspace edits)'),
          { code: 'FORBIDDEN_WRITE_POLICY' }
        );
      }
    }

    const ephemeral = Boolean(params.ephemeral) || (mode === 'independent' && !params.keep_session && !params.thread_id);
    const timeoutMs = normalizeTaskTimeoutMs(params.timeout_ms);

    // P1-07: Resolve & canonicalize ALL members to immutable member_key FIRST before duplicate & idempotency checks!
    const memberBots = [];
    const seenMemberKeys = new Set();
    for (const ref of rawMembers) {
      const bot = this.#resolveMemberBotForExecution(ref, ctx, internalMeta.crossBotContext || null);
      if (seenMemberKeys.has(bot.member_key)) {
        throw Object.assign(
          new Error(`DUPLICATE_TASK_MEMBERS: duplicate advisor/bot target "${bot.slug}" (${bot.member_key}) in members array`),
          { code: 'DUPLICATE_TASK_MEMBERS' }
        );
      }
      seenMemberKeys.add(bot.member_key);
      const adapter = this.adapters.get(bot.provider);
      if (writePolicy === 'workspace_write' && adapter instanceof ReadonlyCliAdapter) {
        throw Object.assign(new Error(`Provider "${bot.provider}" only supports readonly`), { code: 'FORBIDDEN_WRITE_POLICY' });
      }
      const caps = adapter?.getCapabilities();
      if (!adapter || !caps?.available) {
        throw Object.assign(
          new Error(`PROVIDER_UNAVAILABLE: provider "${bot.provider}" is missing or failed its availability check`),
          { code: 'PROVIDER_UNAVAILABLE' }
        );
      }
      if (writePolicy === 'workspace_write') {
        if (!Array.isArray(caps.supported_write_policies) || !caps.supported_write_policies.includes('workspace_write')) {
          throw Object.assign(
            new Error(`WRITE_POLICY_UNSUPPORTED: provider "${bot.provider}" does not support verified workspace_write`),
            { code: 'WRITE_POLICY_UNSUPPORTED' }
          );
        }
        if (bot.write_policy_max !== 'workspace_write') {
          throw Object.assign(
            new Error(`FORBIDDEN_WRITE_POLICY: target "${bot.slug}" write_policy_max is "${bot.write_policy_max}", refusing workspace_write`),
            { code: 'FORBIDDEN_WRITE_POLICY' }
          );
        }
        if (bot.bot_id && !bot.is_owner_or_admin) {
          throw Object.assign(
            new Error(`FORBIDDEN_WRITE_POLICY: only the Bot owner or local_admin may invoke "${bot.slug}" with workspace_write`),
            { code: 'FORBIDDEN_WRITE_POLICY' }
          );
        }
      }
      memberBots.push({ bot, adapter });
    }

    const canonicalMemberKeys = memberBots.map(({ bot }) => bot.member_key);
    const canonicalSlugs = memberBots.map(({ bot }) => bot.slug);

    const requestHash = sha256Hex(
      canonicalJson({
        mode,
        members: canonicalMemberKeys,
        prompt: internalMeta.idempotencyPrompt ?? prompt,
        cwd,
        thread_id: params.thread_id || null,
        write_policy: writePolicy,
        ephemeral,
        timeout_ms: timeoutMs,
      })
    );

    const idemKey = params.idempotency_key ? String(params.idempotency_key) : null;
    const idemScope = idemKey ? (ctx.conversationId || ctx.origin) : null;

    if (idemKey) {
      const existing = this.db
        .prepare('SELECT * FROM tasks WHERE idempotency_scope = ? AND idempotency_key = ?')
        .get(idemScope, idemKey);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw Object.assign(
            new Error(`IDEMPOTENCY_CONFLICT: key "${idemKey}" already used with a different request payload`),
            { code: 'IDEMPOTENCY_CONFLICT' }
          );
        }
        return {
          deduplicated: true,
          ...this.getTaskSnapshot({ task_id: existing.task_id }, ctx, {
            includeUiReadToken: ctx.authenticatedByHook,
          }),
        };
      }
    }

    const now = Date.now();
    const taskId = `tsk_${randomUUID().slice(0, 12)}`;
    const primaryBotId = memberBots.length === 1 ? (memberBots[0].bot.bot_id || null) : null;
    const effectiveTaskOrigin = internalMeta.taskOriginOverride || ctx.origin;
    const parentTaskId = internalMeta.parentTaskId || null;
    const rootTaskId = internalMeta.rootTaskId || taskId;
    const hopDepth = Number(internalMeta.hopDepth || 0);
    const runRecords = [];
    const newlyReservedTurnKeys = [];
    const newlyReservedLockKeys = [];
    const newlyReservedWriteLockKeys = [];
    let thread;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const activeCountRow = this.db
        .prepare("SELECT COUNT(*) as count FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
        .get();
      if ((activeCountRow?.count || 0) + memberBots.length > MAX_CONCURRENT_ACTIVE_RUNS) {
        throw Object.assign(
          new Error(`CONCURRENCY_LIMIT_EXCEEDED: active runs limit (${MAX_CONCURRENT_ACTIVE_RUNS}) reached`),
          { code: 'CONCURRENCY_LIMIT_EXCEEDED' }
        );
      }

      if (writePolicy === 'workspace_write') {
        const activeQuarantines = this.db
          .prepare("SELECT quarantine_id, cwd, run_id, reason FROM workspace_quarantines WHERE status = 'ACTIVE'")
          .all();
        for (const q of activeQuarantines) {
          let qReal = q.cwd;
          try { qReal = realpathSync(q.cwd); } catch {}
          if (isSubpathOrEqual(cwd, qReal) || isSubpathOrEqual(qReal, cwd)) {
            throw Object.assign(
              new Error(`WORKSPACE_QUARANTINED: workspace "${cwd}" overlaps active quarantine ${q.quarantine_id} on "${qReal}" (${q.reason})`),
              { code: 'WORKSPACE_QUARANTINED' }
            );
          }
        }
        for (const activeWriteCwd of this.activeWorkspaceWriteLocks.keys()) {
          if (isSubpathOrEqual(cwd, activeWriteCwd) || isSubpathOrEqual(activeWriteCwd, cwd)) {
            throw Object.assign(
              new Error(`WORKSPACE_WRITE_BUSY: workspace "${cwd}" overlaps an active workspace_write task on "${activeWriteCwd}"`),
              { code: 'WORKSPACE_WRITE_BUSY' }
            );
          }
        }
        const activeDbWrites = this.db
          .prepare("SELECT task_id, cwd FROM tasks WHERE write_policy = 'workspace_write' AND status IN ('QUEUED', 'RUNNING', 'RECOVERING')")
          .all();
        for (const row of activeDbWrites) {
          let otherReal = row.cwd;
          try { otherReal = realpathSync(row.cwd); } catch {}
          if (isSubpathOrEqual(cwd, otherReal) || isSubpathOrEqual(otherReal, cwd)) {
            throw Object.assign(
              new Error(`WORKSPACE_WRITE_BUSY: workspace "${cwd}" overlaps active task ${row.task_id} on "${otherReal}"`),
              { code: 'WORKSPACE_WRITE_BUSY' }
            );
          }
        }
      }

      thread = this.createOrGetThread(
        {
          thread_id: params.thread_id,
          title: params.title || prompt.slice(0, 80),
          owner_type: memberBots.length > 1 ? 'group' : (primaryBotId ? 'bot' : 'adhoc'),
          owner_slug: canonicalSlugs.join(','),
          bot_id: primaryBotId,
          default_cwd: cwd,
        },
        ctx
      );

      if (writePolicy === 'workspace_write' && (thread.group_id || thread.owner_type === 'group')) {
        throw Object.assign(
          new Error('FORBIDDEN_WRITE_POLICY: Group threads cannot run write_policy="workspace_write" tasks'),
          { code: 'FORBIDDEN_WRITE_POLICY' }
        );
      }

      const resolvedRuns = [];
      const txReservedTurnKeys = new Set();
      const txReservedLockKeys = new Set();

      for (const { bot, adapter } of memberBots) {
        let resumeSessionId = null;
        let turnKey = null;
        let lockKey = null;
        let lockedSessionGeneration = bot.session_generation ?? null;

        // F-02: Re-verify Bot ACTIVE status and session_generation INSIDE BEGIN IMMEDIATE so concurrent
        // config mutations cannot race with preamble preparation!
        if (bot.bot_id) {
          const freshBot = this.db
            .prepare('SELECT status, session_generation, write_policy_max FROM bots WHERE bot_id = ?')
            .get(bot.bot_id);
          if (!freshBot || freshBot.status !== 'ACTIVE') {
            throw Object.assign(new Error(`BOT_ARCHIVED: Bot "${bot.slug}" is no longer ACTIVE`), {
              code: 'BOT_ARCHIVED',
            });
          }
          if (writePolicy === 'workspace_write' && freshBot.write_policy_max !== 'workspace_write') {
            throw Object.assign(
              new Error(`FORBIDDEN_WRITE_POLICY: Bot "${bot.slug}" write_policy_max changed concurrently to "${freshBot.write_policy_max}"`),
              { code: 'FORBIDDEN_WRITE_POLICY' }
            );
          }
          if (Number(freshBot.session_generation) !== Number(bot.session_generation)) {
            throw Object.assign(
              new Error(`BOT_CONFIG_CHANGED: Bot "${bot.slug}" configuration changed concurrently; retry submission`),
              { code: 'BOT_CONFIG_CHANGED' }
            );
          }
          lockedSessionGeneration = Number(freshBot.session_generation);
        }

        if (mode !== 'independent') {
          turnKey = `${thread.thread_id}::${bot.member_key}`;
          const activeTurnInDb = this.db
            .prepare(`
              SELECT 1 FROM task_runs tr
              JOIN tasks t ON t.task_id = tr.task_id
              WHERE t.thread_id = ? AND COALESCE(tr.bot_id, LOWER(tr.bot_slug)) = ? AND t.mode != 'independent'
                AND tr.status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')
              LIMIT 1
            `)
            .get(thread.thread_id, bot.member_key);
          if (this.activeThreadBotTurns.has(turnKey) || txReservedTurnKeys.has(turnKey) || activeTurnInDb) {
            throw Object.assign(
              new Error(`PROVIDER_SESSION_BUSY: (${thread.thread_id}, ${bot.slug}) already has an in-flight stateful turn`),
              { code: 'PROVIDER_SESSION_BUSY' }
            );
          }

          const activeBinding = this.db
            .prepare("SELECT provider_session_id FROM provider_sessions WHERE thread_id = ? AND member_key = ? AND status = 'ACTIVE'")
            .get(thread.thread_id, bot.member_key);
          if (activeBinding) {
            resumeSessionId = activeBinding.provider_session_id;
            lockKey = `${bot.provider}:${resumeSessionId}`;
            const dbBusy = this.db
              .prepare("SELECT 1 FROM task_runs WHERE provider = ? AND provider_session_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
              .get(bot.provider, resumeSessionId);
            if (this.activeProviderSessions.has(lockKey) || txReservedLockKeys.has(lockKey) || dbBusy) {
              throw Object.assign(
                new Error(`PROVIDER_SESSION_BUSY: session ${resumeSessionId} for ${bot.slug} already has an active turn`),
                { code: 'PROVIDER_SESSION_BUSY' }
              );
            }
          }
          txReservedTurnKeys.add(turnKey);
          if (lockKey) txReservedLockKeys.add(lockKey);
        }
        resolvedRuns.push({ bot, adapter, resumeSessionId, turnKey, lockKey, lockedSessionGeneration });
      }

      this.db
        .prepare(`
          INSERT INTO tasks
            (task_id, thread_id, mode, origin, caller_conversation_id, parent_task_id, root_task_id, hop_depth, bot_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, workspace_baseline_json, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?)
        `)
        .run(
          taskId,
          thread.thread_id,
          mode,
          effectiveTaskOrigin,
          ctx.conversationId ?? null,
          parentTaskId,
          rootTaskId,
          hopDepth,
          primaryBotId,
          idemScope,
          idemKey,
          requestHash,
          prompt,
          cwd,
          writePolicy,
          null,
          now,
          now
        );

      this.db
        .prepare(`
          INSERT INTO thread_messages (message_id, thread_id, task_id, role, author_slug, content, reply_to_message_id, is_trusted_result, created_at)
          VALUES (?, ?, ?, 'user', 'owner', ?, ?, 1, ?)
        `)
        .run(
          `msg_u_${taskId}`,
          thread.thread_id,
          taskId,
          internalMeta.storedUserMessageContent ?? prompt,
          internalMeta.replyToMessageId || null,
          now
        );

      for (const item of resolvedRuns) {
        const runId = `run_${randomUUID().slice(0, 12)}`;
        const attemptId = `att_${randomUUID().slice(0, 12)}`;
        const runDir = join(this.paths.runsDir, runId);
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        const rec = {
          runId,
          attemptId,
          runDir,
          metaPath: join(runDir, `${attemptId}.meta.json`),
          eventsPath: join(runDir, `${attemptId}.events.jsonl`),
          receiptPath: join(runDir, `${attemptId}.receipt.json`),
          ...item,
        };
        this.db
          .prepare(`
            INSERT INTO task_runs
              (run_id, task_id, round_num, bot_id, bot_session_generation, bot_slug, provider, attempt_id, is_ephemeral, status, stage, resumed_from_session_id, provider_session_id, meta_path, events_path, receipt_path, updated_at)
            VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'SPAWNING', 'spawning', ?, ?, ?, ?, ?, ?)
          `)
          .run(
            runId,
            taskId,
            item.bot.bot_id || null,
            item.lockedSessionGeneration ?? null,
            item.bot.slug,
            item.bot.provider,
            attemptId,
            ephemeral ? 1 : 0,
            item.resumeSessionId,
            item.resumeSessionId,
            rec.metaPath,
            rec.eventsPath,
            rec.receiptPath,
            now
          );
        if (item.turnKey) {
          this.activeThreadBotTurns.set(item.turnKey, runId);
          newlyReservedTurnKeys.push({ key: item.turnKey, runId });
        }
        if (item.lockKey) {
          this.activeProviderSessions.set(item.lockKey, runId);
          newlyReservedLockKeys.push({ key: item.lockKey, runId });
        }
        if (writePolicy === 'workspace_write') {
          const writeLockKey = pathCompareKey(cwd);
          rec.workspaceWriteLockKey = writeLockKey;
          this.activeWorkspaceWriteLocks.set(writeLockKey, runId);
          newlyReservedWriteLockKeys.push({ key: writeLockKey, runId });
        }
        this.pendingRunReservations.set(runId, {
          attemptId,
          lockKey: item.lockKey || null,
          turnKey: item.turnKey || null,
          workspaceWriteLockKey: rec.workspaceWriteLockKey || null,
        });
        runRecords.push(rec);
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      for (const rec of runRecords) {
        this.pendingRunReservations.delete(rec.runId);
      }
      for (const tk of newlyReservedTurnKeys) {
        if (this.activeThreadBotTurns.get(tk.key) === tk.runId) this.activeThreadBotTurns.delete(tk.key);
      }
      for (const lk of newlyReservedLockKeys) {
        if (this.activeProviderSessions.get(lk.key) === lk.runId) this.activeProviderSessions.delete(lk.key);
      }
      for (const wl of newlyReservedWriteLockKeys) {
        if (this.activeWorkspaceWriteLocks.get(wl.key) === wl.runId) this.activeWorkspaceWriteLocks.delete(wl.key);
      }

      if (idemKey && String(err?.message || '').includes('UNIQUE')) {
        const existing = this.db
          .prepare('SELECT task_id, request_hash FROM tasks WHERE idempotency_scope = ? AND idempotency_key = ?')
          .get(idemScope, idemKey);
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw Object.assign(
              new Error(`IDEMPOTENCY_CONFLICT: key "${idemKey}" already used with a different request payload`),
              { code: 'IDEMPOTENCY_CONFLICT' }
            );
          }
          return {
            deduplicated: true,
            ...this.getTaskSnapshot({ task_id: existing.task_id }, ctx, {
              includeUiReadToken: ctx.authenticatedByHook,
            }),
          };
        }
      }
      throw err;
    }

    // Phase 3.2.2/3.2.3 (P1-R01 & P1-R02): Capture pre-run Git baseline ONLY AFTER exclusive workspaceWriteLock is acquired!
    // If wait_seconds === 0, run baseline + serialized launch asynchronously so cancel_task can cancel mid-baseline cleanly!
    const baselineAndLaunch = async () => {
      let workspaceBaseline = null;
      if (writePolicy === 'workspace_write') {
        try {
          workspaceBaseline = await this.#captureGitWorkspaceChangesAsync(cwd, null, { baselineOnly: true });
          this.db
            .prepare("UPDATE tasks SET workspace_baseline_json = ?, updated_at = ? WHERE task_id = ? AND status NOT IN ('SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED')")
            .run(JSON.stringify(workspaceBaseline), Date.now(), taskId);
        } catch (baseErr) {
          for (const rec of runRecords) {
            await this.#withRunFinalizerLock(rec.runId, async () => {
              const cur = this.db?.prepare('SELECT status FROM task_runs WHERE run_id = ? AND attempt_id = ?').get(rec.runId, rec.attemptId);
              if (!cur || cur.status !== 'SPAWNING') return;
              this.#failRunOnStartupError({
                taskId,
                runId: rec.runId,
                attemptId: rec.attemptId,
                lockKey: rec.lockKey,
                turnKey: rec.turnKey,
                workspaceWriteLockKey: rec.workspaceWriteLockKey || null,
                runTmpDir: null,
                sup: null,
                error: baseErr,
              });
            });
          }
          return;
        }
      }

      for (const rec of runRecords) {
        await this.#launchSupervisorForRun({ taskId, threadId: thread.thread_id, prompt, cwd, writePolicy, ephemeral, timeoutMs, workspaceBaseline, rec });
      }
    };

    const waitSec = Math.min(Math.max(0, Number(params.wait_seconds ?? 45)), 90);
    if (waitSec > 0) {
      await baselineAndLaunch();
      await this.waitForTask(taskId, waitSec * 1000);
    } else {
      void baselineAndLaunch();
    }

    return {
      deduplicated: false,
      ...this.getTaskSnapshot({ task_id: taskId }, ctx, {
        includeUiReadToken: ctx.authenticatedByHook,
      }),
    };
  }

  #releaseRunLocks({
    runId,
    lockKey = null,
    turnKey = null,
    workspaceWriteLockKey = null,
    runTmpDir = null,
    preserveRunTmpDir = false,
  }) {
    this.activeSupervisors.delete(runId);
    this.pendingRunReservations.delete(runId);
    this.eventCursors.delete(runId);
    if (lockKey && this.activeProviderSessions.get(lockKey) === runId) {
      this.activeProviderSessions.delete(lockKey);
    }
    if (turnKey && this.activeThreadBotTurns.get(turnKey) === runId) {
      this.activeThreadBotTurns.delete(turnKey);
    }
    if (workspaceWriteLockKey && this.activeWorkspaceWriteLocks.get(workspaceWriteLockKey) === runId) {
      this.activeWorkspaceWriteLocks.delete(workspaceWriteLockKey);
    }
    if (runTmpDir && !preserveRunTmpDir && !this.quarantinedRunTmpDirs.has(pathCompareKey(canonicalPath(runTmpDir) || runTmpDir))) {
      try { rmSyncSafe(runTmpDir); } catch {}
    }
  }

  #applyStartupFailureInDb({
    taskId,
    runId,
    attemptId,
    errorMessage,
    targetStatus = 'FAILED',
    requireSessionInvalidation = false,
    invalidateThreadId = null,
    invalidateMemberKey = null,
    invalidateBotSlug = null,
    releaseTurnKeyOnCommit = null,
    quarantineSpec = null,
  }) {
    if (!this.db) return;
    const targetMemberKey = invalidateMemberKey || (invalidateBotSlug ? String(invalidateBotSlug).toLowerCase() : null);
    if (requireSessionInvalidation && (!invalidateThreadId || !targetMemberKey)) {
      throw new Error('Cannot commit quarantine retry without guaranteed threadId and memberKey for session invalidation');
    }
    const now = Date.now();
    let parentStatus = null;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      if (requireSessionInvalidation || (invalidateThreadId && targetMemberKey)) {
        this.db
          .prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE thread_id = ? AND member_key = ? AND status = 'ACTIVE'")
          .run(now, invalidateThreadId, targetMemberKey);
      }
      if (quarantineSpec) {
        this.#recordWorkspaceQuarantineInTx({ ...quarantineSpec, now });
      }
      this.db
        .prepare(`
          UPDATE task_runs
          SET status = ?, stage = ?,
              error_message = ?,
              updated_at = ?, finished_at = ?
          WHERE run_id = ? AND attempt_id = ? AND status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED')
        `)
        .run(
          targetStatus,
          targetStatus === 'INTERRUPTED' ? 'interrupted' : 'failed',
          errorMessage,
          now,
          now,
          runId,
          attemptId
        );
      parentStatus = this.#recomputeParentTaskStatusInTx(taskId, now);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
    if (releaseTurnKeyOnCommit && this.activeThreadBotTurns.get(releaseTurnKeyOnCommit) === runId) {
      this.activeThreadBotTurns.delete(releaseTurnKeyOnCommit);
    }
    this.#notifyWaitersIfTerminal(taskId, parentStatus);
  }

  #failRunOnStartupError({ taskId, runId, attemptId, lockKey, turnKey, workspaceWriteLockKey = null, runTmpDir = null, sup = null, error }) {
    if (sup?.pid && isVerifiedSupervisorProcess(sup.pid, attemptId, null)) {
      terminatePid(sup.pid, 'SIGKILL');
    }
    this.#releaseRunLocks({ runId, lockKey, turnKey, workspaceWriteLockKey, runTmpDir, preserveRunTmpDir: false });
    const errorMessage = `Supervisor startup error: ${String(error?.message || error).slice(0, 400)}`;
    try {
      this.#applyStartupFailureInDb({ taskId, runId, attemptId, errorMessage });
      this.pendingFailedRuns.delete(runId);
    } catch {
      // Queue for automatic poller retry if SQLite was momentarily busy during error convergence!
      this.pendingFailedRuns.set(runId, { taskId, runId, attemptId, errorMessage });
    }
  }

  async #launchSupervisorForRun({ taskId, threadId, prompt, cwd, writePolicy, ephemeral, timeoutMs, workspaceBaseline = null, rec }) {
    const {
      runId, attemptId, bot, adapter, resumeSessionId, lockKey, turnKey,
      workspaceWriteLockKey = null, metaPath, eventsPath, receiptPath,
    } = rec;

    // Phase 3.2.3 (P1-R01): Serialize launch authorization with cancel & close through `#withRunFinalizerLock`!
    // If the run was already cancelled (e.g. during async pre-run baseline capture), NEVER spawn a supervisor!
    let abortedStatus = null;
    await this.#withRunFinalizerLock(runId, async () => {
      if (!this.db) return;
      const preCheck = this.db
        .prepare('SELECT status FROM task_runs WHERE run_id = ? AND attempt_id = ?')
        .get(runId, attemptId);
      if (!preCheck || preCheck.status !== 'SPAWNING') {
        this.pendingRunReservations.delete(runId);
        abortedStatus = preCheck?.status || 'MISSING';
        return;
      }

      let runTmpDir = null;
      let invocation;
      let sup;
      let settled = false;

      try {
        // Phase 3.2.1 (P1-02): Allocate per-run temp directory INSIDE try/catch so FS errors converge cleanly via #failRunOnStartupError!
        if (writePolicy === 'workspace_write') {
          mkdirSync(this.rwTmpRoot, { recursive: true, mode: 0o700 });
          runTmpDir = canonicalPath(mkdtempSync(join(this.rwTmpRoot, `${runId}_`)));
          chmodSafe(runTmpDir, 0o700);
        } else {
          runTmpDir = join(this.paths.tmpDir, `${runId}_${attemptId}`);
        }

        // Phase 3.2.2 (P2-01): Keep runtime policy synchronized with THIS turn's active write_policy on writable-capable
        // non-Group threads ONLY (read-only Group chat threads never receive policy boilerplate even for RW-capable Bots!).
        const threadRowForPreamble = threadId
          ? this.db.prepare('SELECT owner_type, group_id FROM threads WHERE thread_id = ?').get(threadId)
          : null;
        const isGroupThread = Boolean(threadRowForPreamble?.group_id || threadRowForPreamble?.owner_type === 'group');
        const adapterCaps = adapter.getCapabilities();
        const hasWriteSandbox = Boolean(adapterCaps?.supports_workspace_write_sandbox);
        const hasReadSandbox = Boolean(adapterCaps?.supports_readonly_sandbox);
        const sandboxIso = IS_WIN ? 'OS sandbox isolation' : 'Seatbelt isolation';
        const sandboxLabel = IS_WIN ? 'OS sandbox' : 'OS Seatbelt';
        const rwTurnPolicyText = hasWriteSandbox
          ? `[RUNTIME TURN POLICY: write_policy="workspace_write" — Workspace edits are enabled for this turn under ${sandboxIso} (.git, ~, dataRoot, and network remain kernel-denied).]`
          : `[RUNTIME TURN POLICY: write_policy="workspace_write" — Workspace edits are enabled for this turn under CLI sandbox mode without verified OS kernel isolation; stay strictly within the authorized workspace.]`;
        const roTurnPolicyText = hasReadSandbox
          ? `[RUNTIME TURN POLICY: write_policy="readonly" — ${sandboxLabel} enforces read-only mode on this turn (workspace writes and external paths are kernel-blocked); user-requested read/diagnostic/verification commands may still be run under sandbox enforcement.]`
          : `[RUNTIME TURN POLICY: write_policy="readonly" — CLI read-only mode is active on this turn without verified OS kernel isolation; do not modify workspace or external files.]`;
        const effectivePreamble = resumeSessionId
          ? (!isGroupThread && bot.write_policy_max === 'workspace_write'
              ? (writePolicy === 'workspace_write' ? rwTurnPolicyText : roTurnPolicyText)
              : '')
          : ((writePolicy === 'workspace_write' && bot.soul_rw) ? bot.soul_rw : bot.soul);

        invocation = adapter.buildInvocation({
          prompt,
          cwd,
          dataRoot: this.paths.dataRoot,
          writePolicy,
          runTmpDir: writePolicy === 'workspace_write' ? runTmpDir : null,
          resumeSessionId,
          ephemeral,
          systemPreamble: effectivePreamble,
        });

        sup = spawn(
          process.execPath,
          ['--no-warnings', SUPERVISOR_SCRIPT, `--run-id=${runId}`, `--attempt-id=${attemptId}`],
          {
            cwd,
            detached: true,
            windowsHide: true,
            stdio: ['pipe', 'ignore', 'ignore'],
          }
        );

        // Register listeners & tracking IMMEDIATELY after spawn (before DB write) so zero unhandled gap exists!
        this.activeSupervisors.set(runId, { child: sup, attemptId, lockKey, turnKey, workspaceWriteLockKey, runTmpDir });
        this.pendingRunReservations.delete(runId);

        sup.on('error', (err) => {
          if (settled) return;
          settled = true;
          this.#failRunOnStartupError({ taskId, runId, attemptId, lockKey, turnKey, workspaceWriteLockKey, runTmpDir, sup, error: err });
        });

        sup.on('close', () => {
          if (settled) return;
          settled = true;
          // Phase 3.2.2 (P1-R01 & P0-R01): Serialize close vs cancel via per-run finalizer lock AND preserve full process identity on error retry!
          void this.#withRunFinalizerLock(runId, async () => {
            let canReleaseSessionLock = false;
            let canReleaseTurnLock = false;
            try {
              const res = await this.#finalizeRunFromReceipt({
                taskId,
                runId,
                attemptId,
                provider: bot.provider,
                cwd,
                writePolicy,
                workspaceBaseline,
                runTmpDir,
                metaPath,
                eventsPath,
                receiptPath,
                turnKey,
              });
              if (!res?.unverifiedAlive) {
                canReleaseSessionLock = true;
                canReleaseTurnLock = true;
              } else if (res?.sessionInvalidatedInDb) {
                // Keep lockKey, workspaceWriteLockKey & runTmpDir quarantined, while allowing new readonly turns once old session is invalidated!
                canReleaseTurnLock = true;
              }
            } catch (finErr) {
              if (writePolicy === 'workspace_write' && runTmpDir) {
                this.quarantinedRunTmpDirs.add(pathCompareKey(canonicalPath(runTmpDir) || runTmpDir));
              }
              const errMeta = this.#readRunMeta(metaPath, attemptId);
              let dbPidRow = null;
              try {
                dbPidRow = this.db?.prepare('SELECT supervisor_pid, worker_pgid FROM task_runs WHERE run_id = ? AND attempt_id = ?').get(runId, attemptId);
              } catch {}
              const capturedSupPid = sup?.pid || dbPidRow?.supervisor_pid || errMeta?.supervisor_pid || null;
              const capturedSupLstart = errMeta?.supervisor_lstart || null;
              const capturedWorkerPgid = dbPidRow?.worker_pgid || errMeta?.worker_pgid || null;
              const capturedWorkerLstart = errMeta?.worker_lstart || null;
              this.pendingFailedRuns.set(runId, {
                taskId,
                runId,
                attemptId,
                targetStatus: 'INTERRUPTED',
                requireSessionInvalidation: true,
                invalidateThreadId: threadId,
                invalidateMemberKey: bot.member_key,
                releaseTurnKeyOnCommit: turnKey,
                quarantineSpec: writePolicy === 'workspace_write' && cwd
                  ? {
                      cwd,
                      taskId,
                      runId,
                      attemptId,
                      supervisorPid: capturedSupPid,
                      supervisorLstart: capturedSupLstart,
                      workerPgid: capturedWorkerPgid,
                      workerLstart: capturedWorkerLstart,
                      runTmpDir,
                      reason: `Finalization DB error (${String(finErr?.message || finErr).slice(0, 200)})`,
                    }
                  : null,
                errorMessage: `Finalization DB error (${String(finErr?.message || finErr).slice(0, 260)}); session invalidated & quarantined.`,
              });
            } finally {
              this.#releaseRunLocks({
                runId,
                lockKey: canReleaseSessionLock ? lockKey : null,
                turnKey: canReleaseTurnLock ? turnKey : null,
                workspaceWriteLockKey: canReleaseSessionLock ? workspaceWriteLockKey : null,
                runTmpDir,
                preserveRunTmpDir: !canReleaseSessionLock,
              });
            }
          });
        });

        const startedAt = Date.now();
        const startUpd = this.db
          .prepare(`
            UPDATE task_runs
            SET status = 'RUNNING', stage = 'starting', supervisor_pid = ?, started_at = ?, updated_at = ?
            WHERE run_id = ? AND attempt_id = ? AND status = 'SPAWNING'
          `)
          .run(sup.pid || null, startedAt, startedAt, runId, attemptId);

        if (startUpd.changes !== 1) {
          settled = true;
          if (sup?.pid) {
            terminatePid(sup.pid, 'SIGKILL');
          }
          this.#releaseRunLocks({
            runId,
            lockKey,
            turnKey,
            workspaceWriteLockKey,
            runTmpDir,
            preserveRunTmpDir: false,
          });
          return;
        }

        const payload = {
          taskId,
          runId,
          attemptId,
          provider: bot.provider,
          cmd: invocation.cmd,
          args: invocation.args,
          cwd: invocation.cwd,
          stdinPrompt: invocation.stdinPrompt,
          extraEnv: invocation.extraEnv,
          includeProxyEnv: invocation.includeProxyEnv,
          pathPrepend: invocation.pathPrepend || [],
          runTmpDir,
          metaPath,
          eventsPath,
          receiptPath,
          receiptHmacKey: this.receiptKey,
          timeoutMs,
        };

        sup.stdin.on('error', () => {});
        sup.stdin.end(JSON.stringify(payload));
        sup.unref();
      } catch (launchErr) {
        if (!settled) {
          settled = true;
          this.#failRunOnStartupError({ taskId, runId, attemptId, lockKey, turnKey, workspaceWriteLockKey, runTmpDir, sup, error: launchErr });
        }
      }
    });
    if (abortedStatus !== null && typeof this.gitCaptureOptions?.onLaunchAborted === 'function') {
      try { this.gitCaptureOptions.onLaunchAborted({ taskId, runId, attemptId, status: abortedStatus }); } catch {}
    }
  }

  async #finalizeRunFromReceipt({
    taskId,
    runId,
    attemptId,
    provider,
    cwd = null,
    writePolicy = 'readonly',
    workspaceBaseline = null,
    runTmpDir = null,
    metaPath,
    eventsPath,
    receiptPath,
    turnKey = null,
  }) {
    if (!this.db) return { unverifiedAlive: false, sessionInvalidatedInDb: false };
    const current = this.db
      .prepare(`
        SELECT tr.status, tr.supervisor_pid, tr.worker_pgid, tr.bot_id, tr.bot_slug, t.thread_id, t.workspace_baseline_json
        FROM task_runs tr
        JOIN tasks t ON t.task_id = tr.task_id
        WHERE tr.run_id = ? AND tr.attempt_id = ?
      `)
      .get(runId, attemptId);
    if (!current || TERMINAL_RUN_STATES.has(current.status)) {
      const hasActiveQuarantine = Boolean(
        this.db.prepare("SELECT 1 FROM workspace_quarantines WHERE run_id = ? AND status = 'ACTIVE'").get(runId)
      );
      return { unverifiedAlive: hasActiveQuarantine, sessionInvalidatedInDb: hasActiveQuarantine };
    }

    let effectiveBaseline = workspaceBaseline;
    if (!effectiveBaseline && current.workspace_baseline_json) {
      try { effectiveBaseline = JSON.parse(current.workspace_baseline_json); } catch {}
    }

    const meta = this.#readRunMeta(metaPath, attemptId);
    const supPid = current.supervisor_pid || meta?.supervisor_pid || null;
    const supLstart = meta?.supervisor_lstart || null;
    const pgid = current.worker_pgid || meta?.worker_pgid || null;
    const workerLstart = meta?.worker_lstart || null;
    const effectiveRunTmpDir = runTmpDir || meta?.run_tmp_dir || null;

    const verified = this.#verifyAndParseRunArtifacts({
      providerId: provider,
      receiptPath,
      eventsPath,
      taskId,
      runId,
      attemptId,
    });

    const pgBefore = verifyWorkerPgidIdentity(pgid, attemptId, workerLstart);
    const supervisorCleanupFailed = Boolean(verified.validReceipt?.cleanup_failed);
    let fenceRes = { fenced: true, unverifiedAlive: false, reason: null };
    let forcedInterruptReason = null;
    let sessionInvalidatedInDb = false;

    // Fence surviving worker PGID BEFORE committing terminal state or releasing mutex locks!
    if (!verified.validReceipt || !verified.integrityOk || pgBefore.state !== 'DEAD' || supervisorCleanupFailed) {
      fenceRes = await this.fenceWorkerProcesses({
        supervisorPid: supPid,
        supervisorLstart: supLstart,
        workerPgid: pgid,
        workerLstart,
        attemptId,
      });
      if (supervisorCleanupFailed && !fenceRes.unverifiedAlive) {
        fenceRes = {
          fenced: false,
          unverifiedAlive: true,
          reason: `[UNVERIFIED_DESCENDANT_CLEANUP] ${verified.validReceipt.cleanup_error || 'Supervisor reported unverified descendant process tree cleanup'}`,
        };
      }

      if (fenceRes.unverifiedAlive) {
        const currentMemberKey = this.#memberKeyForRun(current);
        forcedInterruptReason = `Supervisor exited abnormally and fencing was incomplete (${fenceRes.reason}); active session invalidated.`;
        const quarantineSpec = (writePolicy === 'workspace_write' && cwd)
          ? {
              cwd,
              taskId,
              runId,
              attemptId,
              supervisorPid: supPid,
              supervisorLstart: supLstart,
              workerPgid: pgid,
              workerLstart,
              runTmpDir: effectiveRunTmpDir,
              reason: fenceRes.reason || 'Unverified live worker after supervisor close',
            }
          : null;
        if (quarantineSpec?.runTmpDir) {
          this.quarantinedRunTmpDirs.add(pathCompareKey(canonicalPath(quarantineSpec.runTmpDir) || quarantineSpec.runTmpDir));
        }
        try {
          // Atomically invalidate ACTIVE session + persist workspace quarantine BEFORE committing INTERRUPTED!
          const qNow = Date.now();
          this.db.exec('BEGIN IMMEDIATE;');
          try {
            this.db
              .prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE thread_id = ? AND member_key = ? AND status = 'ACTIVE'")
              .run(qNow, current.thread_id, currentMemberKey);
            if (quarantineSpec) {
              this.#recordWorkspaceQuarantineInTx({ ...quarantineSpec, now: qNow });
            }
            this.db.exec('COMMIT;');
            sessionInvalidatedInDb = true;
          } catch (txErr) {
            try { this.db.exec('ROLLBACK;'); } catch {}
            throw txErr;
          }
          this.#commitRunTerminalAndParent({
            taskId,
            runId,
            attemptId,
            verified: { ...verified, validReceipt: null, integrityOk: false },
            supervisorPid: supPid,
            workerPgid: pgid,
            forcedInterruptReason,
          });
        } catch (dbErr) {
          this.pendingFailedRuns.set(runId, {
            taskId,
            runId,
            attemptId,
            targetStatus: 'INTERRUPTED',
            requireSessionInvalidation: true,
            invalidateThreadId: current.thread_id,
            invalidateMemberKey: currentMemberKey,
            releaseTurnKeyOnCommit: turnKey,
            quarantineSpec,
            errorMessage: forcedInterruptReason,
          });
          return { unverifiedAlive: true, sessionInvalidatedInDb: false };
        }
        return { unverifiedAlive: true, sessionInvalidatedInDb };
      } else if (!verified.validReceipt) {
        forcedInterruptReason = pgBefore.state !== 'DEAD'
          ? 'Supervisor exited abnormally without valid receipt; verified orphan worker fenced.'
          : 'Supervisor exited abnormally without valid receipt; no live worker remaining.';
      } else if (pgBefore.state !== 'DEAD') {
        forcedInterruptReason = 'Worker process group remained alive after supervisor exit; orphan worker fenced.';
      }
    }

    const workspaceChanges = (writePolicy === 'workspace_write' && cwd)
      ? await this.#captureGitWorkspaceChangesAsync(cwd, effectiveBaseline)
      : null;

    this.#commitRunTerminalAndParent({
      taskId,
      runId,
      attemptId,
      verified: forcedInterruptReason
        ? { ...verified, validReceipt: null, integrityOk: false }
        : verified,
      supervisorPid: supPid,
      workerPgid: pgid,
      forcedInterruptReason,
      workspaceChanges,
    });

    return { unverifiedAlive: false, sessionInvalidatedInDb: false };
  }

  waitForTask(taskId, maxWaitMs = 45000) {
    const row = this.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId);
    if (!row || TERMINAL_TASK_STATES.has(row.status)) return Promise.resolve();

    return new Promise((resolve) => {
      let set = this.taskWaiters.get(taskId);
      if (!set) {
        set = new Set();
        this.taskWaiters.set(taskId, set);
      }
      const timer = setTimeout(() => {
        set.delete(done);
        resolve();
      }, Math.min(maxWaitMs, 90000));
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve();
      };
      set.add(done);
    });
  }

  async cancelTask(params, ctx) {
    const taskId = params.task_id;
    if (!taskId || typeof taskId !== 'string') {
      throw Object.assign(new Error('cancelTask requires task_id'), { code: 'INVALID_PARAMS' });
    }
    const targetTask = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!targetTask) {
      throw Object.assign(new Error(`Task not found: ${taskId}`), { code: 'TASK_NOT_FOUND' });
    }
    this.#assertConversationOwnership(targetTask.caller_conversation_id, ctx, `Task ${taskId}`);
    return await this.#performTaskCancellation(targetTask, ctx);
  }

  async #performTaskCancellation(targetTask, ctx) {
    // P1-01: Persist cancellation intent FIRST in a short synchronous BEGIN IMMEDIATE transaction BEFORE
    //        any async `fenceWorkerProcesses()` wait, guaranteeing `#advanceGroupOrchestrationInTx` can NEVER
    //        spawn another round while running processes are being fenced!
    const cancelStartNow = Date.now();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const freshTask = this.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(targetTask.task_id);
      if (!freshTask || TERMINAL_TASK_STATES.has(freshTask.status)) {
        this.db.exec('COMMIT;');
        return this.getTaskSnapshot({ task_id: targetTask.task_id }, ctx, {
          includeUiReadToken: Boolean(ctx?.authenticatedByHook),
        });
      }
      const orch = this.db
        .prepare("SELECT state_json FROM group_orchestration_state WHERE task_id = ? AND phase = 'running'")
        .get(targetTask.task_id);
      if (orch) {
        let st = {};
        try { st = JSON.parse(orch.state_json || '{}'); } catch {}
        st.stop_reason = 'CANCELLED';
        this.db
          .prepare("UPDATE group_orchestration_state SET phase = 'cancelled', state_json = ?, updated_at = ? WHERE task_id = ? AND phase = 'running'")
          .run(JSON.stringify(st), cancelStartNow, targetTask.task_id);
      }
      this.db
        .prepare("UPDATE tasks SET queued_followup_json = NULL, notify_on_complete = 0, error_message = 'Cancelled by user or controller', updated_at = ? WHERE task_id = ? AND status NOT IN ('SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED')")
        .run(cancelStartNow, targetTask.task_id);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }

    const processedRunIds = new Set();
    let parentStatus = null;

    // Phase 3.2.2 (P1-R01): Serialize each run's cancel vs async close through `#withRunFinalizerLock`,
    // committing terminal status & workspace_changes BEFORE releasing locks/tmpDir so ONLY ONE finalizer owns each run!
    for (let pass = 0; pass < 3; pass++) {
      const activeRuns = this.db
        .prepare("SELECT * FROM task_runs WHERE task_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING')")
        .all(targetTask.task_id)
        .filter((r) => !processedRunIds.has(r.run_id));
      if (activeRuns.length === 0) break;

      for (const r of activeRuns) {
        processedRunIds.add(r.run_id);
        await this.#withRunFinalizerLock(r.run_id, async () => {
          const freshRun = this.db
            .prepare('SELECT * FROM task_runs WHERE run_id = ? AND attempt_id = ?')
            .get(r.run_id, r.attempt_id);
          if (!freshRun || TERMINAL_RUN_STATES.has(freshRun.status)) {
            return;
          }

          const meta = this.#readRunMeta(freshRun.meta_path, freshRun.attempt_id);
          const supPid = freshRun.supervisor_pid || meta?.supervisor_pid || null;
          const supLstart = meta?.supervisor_lstart || null;
          const pgid = freshRun.worker_pgid || meta?.worker_pgid || null;
          const workerLstart = meta?.worker_lstart || null;

          const fenceRes = await this.fenceWorkerProcesses({
            supervisorPid: supPid,
            supervisorLstart: supLstart,
            workerPgid: pgid,
            workerLstart,
            attemptId: freshRun.attempt_id,
          });

          const active = this.activeSupervisors.get(freshRun.run_id);
          const runTmpDir = active?.runTmpDir || meta?.run_tmp_dir || null;
          const freshTaskRow = this.db
            .prepare('SELECT write_policy, cwd, thread_id, workspace_baseline_json FROM tasks WHERE task_id = ?')
            .get(targetTask.task_id);
          let cancelBaseline = null;
          if (freshTaskRow?.workspace_baseline_json) {
            try { cancelBaseline = JSON.parse(freshTaskRow.workspace_baseline_json); } catch {}
          }

          let cancelChanges = null;
          if (!fenceRes.unverifiedAlive && freshTaskRow?.write_policy === 'workspace_write' && freshTaskRow.cwd) {
            cancelChanges = await this.#captureGitWorkspaceChangesAsync(freshTaskRow.cwd, cancelBaseline);
          } else if (fenceRes.unverifiedAlive && freshTaskRow?.write_policy === 'workspace_write' && runTmpDir) {
            this.quarantinedRunTmpDirs.add(pathCompareKey(canonicalPath(runTmpDir) || runTmpDir));
          }

          const now = Date.now();
          let committedThisRun = false;
          this.db.exec('BEGIN IMMEDIATE;');
          try {
            if (fenceRes.unverifiedAlive) {
              const reason = fenceRes.reason || 'Unverified live worker process group';
              const upd = this.db
                .prepare(`
                  UPDATE task_runs
                  SET status = 'INTERRUPTED', stage = 'interrupted',
                      error_message = ?, updated_at = ?, finished_at = ?
                  WHERE run_id = ? AND attempt_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING')
                `)
                .run(`Fencing incomplete (${reason}); active session invalidated.`, now, now, freshRun.run_id, freshRun.attempt_id);
              committedThisRun = upd.changes === 1;
              if (committedThisRun) {
                this.db
                  .prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE thread_id = ? AND member_key = ? AND status = 'ACTIVE'")
                  .run(now, freshTaskRow.thread_id, this.#memberKeyForRun(freshRun));
                if (freshTaskRow.write_policy === 'workspace_write' && freshTaskRow.cwd) {
                  this.#recordWorkspaceQuarantineInTx({
                    cwd: freshTaskRow.cwd,
                    taskId: targetTask.task_id,
                    runId: freshRun.run_id,
                    attemptId: freshRun.attempt_id,
                    supervisorPid: supPid,
                    supervisorLstart: supLstart,
                    workerPgid: pgid,
                    workerLstart,
                    runTmpDir,
                    reason,
                    now,
                  });
                }
              }
            } else {
              const upd = this.db
                .prepare(`
                  UPDATE task_runs
                  SET status = 'CANCELLED', stage = 'cancelled', error_message = 'Cancelled', updated_at = ?, finished_at = ?
                  WHERE run_id = ? AND attempt_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING')
                `)
                .run(now, now, freshRun.run_id, freshRun.attempt_id);
              committedThisRun = upd.changes === 1;
              if (committedThisRun && cancelChanges) {
                this.db
                  .prepare('UPDATE tasks SET workspace_changes_json = ?, updated_at = ? WHERE task_id = ?')
                  .run(JSON.stringify(cancelChanges), now, targetTask.task_id);
              }
            }
            this.db
              .prepare("UPDATE group_orchestration_state SET phase = 'cancelled', updated_at = ? WHERE task_id = ? AND phase = 'running'")
              .run(now, targetTask.task_id);
            parentStatus = this.#recomputeParentTaskStatusInTx(targetTask.task_id, now);
            this.db.exec('COMMIT;');
          } catch (err) {
            try { this.db.exec('ROLLBACK;'); } catch {}
            throw err;
          }

          // Release locks & runTmpDir strictly AFTER terminal DB commit (and NEVER on unverifiedAlive)!
          // Falls back to `pendingRunReservations` when cancelled while still in SPAWNING / pre-run baseline capture!
          const lockSource = (active && active.attemptId === freshRun.attempt_id)
            ? active
            : (() => {
                const p = this.pendingRunReservations.get(freshRun.run_id);
                return p && p.attemptId === freshRun.attempt_id ? p : null;
              })();
          if (committedThisRun && !fenceRes.unverifiedAlive && lockSource) {
            this.#releaseRunLocks({
              runId: freshRun.run_id,
              lockKey: lockSource.lockKey,
              turnKey: lockSource.turnKey,
              workspaceWriteLockKey: lockSource.workspaceWriteLockKey,
              runTmpDir: lockSource.runTmpDir || null,
              preserveRunTmpDir: false,
            });
          } else if (committedThisRun && fenceRes.unverifiedAlive && lockSource) {
            this.#releaseRunLocks({
              runId: freshRun.run_id,
              lockKey: null,
              turnKey: lockSource.turnKey,
              workspaceWriteLockKey: null,
              runTmpDir: lockSource.runTmpDir || null,
              preserveRunTmpDir: true,
            });
          }
        });
      }
    }

    // Ensure orchestration phase & parent status settle cleanly even if all runs finished just before cancel pass
    const settleNow = Date.now();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare("UPDATE group_orchestration_state SET phase = 'cancelled', updated_at = ? WHERE task_id = ? AND phase = 'running'")
        .run(settleNow, targetTask.task_id);
      parentStatus = this.#recomputeParentTaskStatusInTx(targetTask.task_id, settleNow);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }

    this.#notifyWaitersIfTerminal(targetTask.task_id, parentStatus);
    return this.getTaskSnapshot({ task_id: targetTask.task_id }, ctx, {
      includeUiReadToken: Boolean(ctx?.authenticatedByHook),
    });
  }

  getTaskSnapshot(
    { task_id, preview_chars = 4000 },
    ctx = { callerRole: 'local_admin', conversationId: null },
    { skipSync = false, includeUiReadToken = false } = {}
  ) {
    if (!skipSync) {
      this.#syncActiveRunEvents();
    }
    const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(task_id);
    if (!task) {
      throw Object.assign(new Error(`Task not found: ${task_id}`), { code: 'TASK_NOT_FOUND' });
    }
    this.#assertConversationOwnership(task.caller_conversation_id, ctx, `Task ${task_id}`);

    const rawRuns = this.db
      .prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY round_num, run_id')
      .all(task_id);
    const maxPreviewChars = Math.min(Math.max(256, Number(preview_chars) || 4000), 32000);
    const perRunByteCap = Math.max(1024, Math.floor(SNAPSHOT_PREVIEW_BYTE_BUDGET / Math.max(1, rawRuns.length)));

    const runs = rawRuns.map((r) => {
      const fullText = r.result_text || '';
      const charSliced = fullText.slice(0, maxPreviewChars);
      const byteCapped = truncateUtf8ByBytes(charSliced, perRunByteCap);
      return {
        run_id: r.run_id,
        round_num: r.round_num,
        bot_id: r.bot_id || null,
        bot_slug: r.bot_slug,
        provider: r.provider,
        attempt_id: r.attempt_id,
        status: r.status,
        stage: r.stage,
        tool_call_count: r.tool_call_count,
        provider_session_id: r.provider_session_id,
        events_sha256: r.events_sha256 || null,
        elapsed_ms: r.started_at ? ((r.finished_at || Date.now()) - r.started_at) : 0,
        result_preview: byteCapped.text,
        result_total_chars: fullText.length,
        has_more: byteCapped.text.length < fullText.length,
        error_message: r.error_message,
      };
    });

    const orchRow = this.db
      .prepare('SELECT * FROM group_orchestration_state WHERE task_id = ?')
      .get(task.task_id);
    let orchestration = null;
    if (orchRow) {
      let st = {};
      try { st = JSON.parse(orchRow.state_json || '{}'); } catch {}
      if (!st.no_dispatch) {
        orchestration = {
          group_id: orchRow.group_id,
          orchestration_kind: orchRow.orchestration_kind,
          current_round: Number(orchRow.current_round),
          max_rounds: Number(orchRow.max_rounds),
          auto_turns_used: Number(orchRow.auto_turns_used),
          max_auto_turns: Number(orchRow.max_auto_turns),
          runs_launched: Number(orchRow.runs_launched),
          total_runs_budget: Number(orchRow.total_runs_budget),
          phase: orchRow.phase,
          stop_reason: st.stop_reason || null,
          ignored_bot_all_mention: Boolean(st.ignored_bot_all_mention),
          ignored_bot_passive_mention: Boolean(st.ignored_bot_passive_mention),
          relay_truncated_by_cap: Boolean(st.relay_truncated_by_cap),
        };
      }
    }

    let workspaceChanges = null;
    if (task.workspace_changes_json) {
      try { workspaceChanges = JSON.parse(task.workspace_changes_json); } catch {}
    }

    const isRecordedNoDispatch = task.mode === 'conversation' && runs.length === 0 && task.status === 'SUCCEEDED';
    const out = {
      task_id: task.task_id,
      thread_id: task.thread_id,
      group_id: task.group_id || null,
      mode: task.mode,
      origin: task.origin,
      cwd: task.cwd,
      status: isRecordedNoDispatch ? 'RECORDED_NO_DISPATCH' : task.status,
      db_status: task.status,
      dispatched: runs.length > 0,
      error_message: task.error_message || null,
      write_policy: task.write_policy,
      ...(workspaceChanges ? { workspace_changes: workspaceChanges } : {}),
      created_at: task.created_at,
      updated_at: task.updated_at,
      finished_at: task.finished_at,
      ...(orchestration ? { orchestration } : {}),
      runs,
    };

    if (includeUiReadToken && ctx.conversationId) {
      out.ui_read_token = mintUiReadToken(this.uiCapKey, {
        conversationId: ctx.conversationId,
        scopeTaskId: task.task_id,
      });
    }

    return out;
  }

  getRunOutputPage(
    { run_id, expected_task_id = null, offset = 0, limit = 16000 },
    ctx = { callerRole: 'local_admin', conversationId: null }
  ) {
    const row = this.db
      .prepare(`
        SELECT tr.run_id, tr.task_id, tr.bot_slug, tr.status, tr.result_text, tr.error_message,
               t.caller_conversation_id
        FROM task_runs tr
        JOIN tasks t ON t.task_id = tr.task_id
        WHERE tr.run_id = ?
      `)
      .get(run_id);
    if (!row) {
      throw Object.assign(new Error(`TaskRun not found: ${run_id}`), { code: 'RUN_NOT_FOUND' });
    }
    if (expected_task_id && row.task_id !== expected_task_id) {
      throw Object.assign(new Error(`TaskRun ${run_id} does not belong to task ${expected_task_id}`), {
        code: 'TICKET_RESOURCE_MISMATCH',
      });
    }
    this.#assertConversationOwnership(row.caller_conversation_id, ctx, `TaskRun ${run_id}`);

    const full = row.result_text || '';
    const start = Math.max(0, Number(offset) || 0);
    const pageChars = Math.min(Math.max(512, Number(limit) || 16000), 48000);
    const rawSlice = full.slice(start, start + pageChars);
    const byteCapped = truncateUtf8ByBytes(rawSlice, 128 * 1024);
    const chunk = byteCapped.text;
    return {
      run_id: row.run_id,
      task_id: row.task_id,
      bot_slug: row.bot_slug,
      status: row.status,
      offset: start,
      chunk,
      total_chars: full.length,
      next_offset: chunk.length > 0 && start + chunk.length < full.length ? start + chunk.length : null,
      error_message: row.error_message,
    };
  }

  listTasks({ limit = 20, status = null } = {}, ctx = { callerRole: 'local_admin', conversationId: null }) {
    this.#syncActiveRunEvents();
    const cap = Math.min(Math.max(1, Number(limit) || 20), 50);

    let tasks;
    if (ctx.callerRole !== 'local_admin') {
      if (!ctx.conversationId) {
        throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED'), { code: 'RESOURCE_OWNERSHIP_DENIED' });
      }
      tasks = status
        ? this.db
            .prepare('SELECT task_id FROM tasks WHERE caller_conversation_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?')
            .all(ctx.conversationId, status, cap)
        : this.db
            .prepare('SELECT task_id FROM tasks WHERE caller_conversation_id = ? ORDER BY created_at DESC LIMIT ?')
            .all(ctx.conversationId, cap);
    } else {
      tasks = status
        ? this.db.prepare('SELECT task_id FROM tasks WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, cap)
        : this.db.prepare('SELECT task_id FROM tasks ORDER BY created_at DESC LIMIT ?').all(cap);
    }

    return {
      tasks: tasks.map((t) =>
        this.getTaskSnapshot({ task_id: t.task_id, preview_chars: 600 }, ctx, {
          skipSync: true,
          includeUiReadToken: false,
        })
      ),
    };
  }

  getWorkbenchOverview(ctx = { callerRole: 'local_admin', conversationId: null }, { includeUiReadToken = false } = {}) {
    const { agents } = this.listAgents();
    const { tasks } = this.listTasks({ limit: 12 }, ctx);
    const { threads } = this.listThreads({ limit: 10 }, ctx);

    let inbox;
    let outboxStats;
    if (ctx.callerRole !== 'local_admin') {
      inbox = this.db
        .prepare(
          'SELECT inbox_id, bot_slug, task_id, thread_id, severity, unread, title, summary, created_at FROM bot_inbox WHERE owner_conversation_id = ? ORDER BY created_at DESC LIMIT 20'
        )
        .all(ctx.conversationId);
      outboxStats = this.db
        .prepare('SELECT status, COUNT(*) as count FROM delivery_outbox WHERE target_conversation_id = ? GROUP BY status')
        .all(ctx.conversationId);
    } else {
      inbox = this.db
        .prepare('SELECT inbox_id, bot_slug, task_id, thread_id, severity, unread, title, summary, created_at FROM bot_inbox ORDER BY created_at DESC LIMIT 20')
        .all();
      outboxStats = this.db
        .prepare('SELECT status, COUNT(*) as count FROM delivery_outbox GROUP BY status')
        .all();
    }

    const { bots } = this.botManager.listBots({ include_archived: false }, ctx);
    const { groups } = this.groupManager.listGroups({ include_archived: false }, ctx);
    const { items: pinnedItems } = this.botManager.listPinnedItems({ status: 'OPEN', limit: 30 }, ctx);

    const out = {
      hub_pid: process.pid,
      boot_id: this.lock.bootId,
      agents,
      bots,
      groups,
      schedules: this.scheduleManager.listSchedules({ limit: 30 }, ctx).schedules.map(
        ({ name, status, target_slug, schedule_kind, next_run_at, schedule_id }) =>
          ({ name, status, target_slug, schedule_kind, next_run_at, schedule_id })
      ),
      authorized_checks: this.scheduleManager.listChecks({ limit: 30 }, ctx).checks,
      pinned_items: pinnedItems,
      recent_tasks: tasks,
      recent_threads: threads,
      inbox,
      outbox_stats: outboxStats,
    };

    if (includeUiReadToken && ctx.conversationId) {
      out.ui_read_token = mintUiReadToken(this.uiCapKey, {
        conversationId: ctx.conversationId,
        scopeTaskId: '*',
      });
    }

    return out;
  }

  // --- Authenticated Socket Framing & Default-Deny RPC Dispatcher ---

  #authenticateCallerRole(providedToken) {
    if (verifySecretConstantTime(providedToken, this.mcpToken)) return 'mcp_server';
    if (verifySecretConstantTime(providedToken, this.hookToken)) return 'pre_tool_hook';
    if (verifySecretConstantTime(providedToken, this.adminToken)) return 'local_admin';
    return null;
  }

  #handleSocketConnection(conn) {
    const decoder = new StringDecoder('utf8');
    let buf = '';

    conn.on('data', async (chunk) => {
      buf += decoder.write(chunk);
      if (Buffer.byteLength(buf, 'utf8') > MAX_SOCKET_FRAME_BYTES) {
        conn.end(JSON.stringify({ id: null, error: { code: 'FRAME_TOO_LARGE', message: 'Request exceeded 4 MiB' } }) + '\n');
        conn.destroy();
        return;
      }

      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;

        let req;
        try {
          req = JSON.parse(line);
        } catch {
          conn.write(JSON.stringify({ id: null, error: { code: 'INVALID_JSON', message: 'Malformed JSON' } }) + '\n');
          continue;
        }
        if (!req || typeof req !== 'object' || Array.isArray(req)) {
          conn.write(JSON.stringify({ id: null, error: { code: 'INVALID_JSON', message: 'Request frame must be a JSON object' } }) + '\n');
          continue;
        }

        const callerRole = this.#authenticateCallerRole(req.auth_token);
        if (!callerRole) {
          conn.end(JSON.stringify({ id: req.id ?? null, error: { code: 'UNAUTHORIZED', message: 'Invalid or missing role token' } }) + '\n');
          conn.destroy();
          return;
        }

        try {
          const params = req.params === undefined ? {} : req.params;
          if (!params || typeof params !== 'object' || Array.isArray(params)) {
            throw Object.assign(new Error('RPC params must be a JSON object'), { code: 'INVALID_PARAMS' });
          }
          const result = await this.#authorizeAndDispatchRpc(callerRole, req.method, params);
          conn.write(JSON.stringify({ id: req.id ?? null, result }) + '\n');
        } catch (err) {
          conn.write(
            JSON.stringify({
              id: req.id ?? null,
              error: {
                code: err?.code || 'HUB_RPC_ERROR',
                message: String(err?.message || err),
              },
            }) + '\n'
          );
        }
      }
    });
    conn.on('error', () => {});
  }

  async #authorizeAndDispatchRpc(callerRole, method, params) {
    // 1. PreToolUse Hook role: STRICTLY limited to minting tickets!
    if (callerRole === 'pre_tool_hook') {
      if (method === 'mint_ticket') {
        return this.mintHookTicket(params);
      }
      throw Object.assign(new Error(`Role "pre_tool_hook" is forbidden from calling "${method}"`), {
        code: 'FORBIDDEN_ROLE',
      });
    }

    // 2. Stateless engine metadata (no user/conversation data)
    if (method === 'ping') {
      return { ok: true, pid: process.pid, boot_id: this.lock.bootId, role: callerRole };
    }
    if (method === 'list_agents') {
      return this.listAgents();
    }

    const scheduleMethod = SCHEDULE_RPCS.get(method);
    if (scheduleMethod && (callerRole === 'local_admin' || callerRole === 'mcp_server')) {
      const unbound = ['check_list', 'schedule_list', 'schedule_create'].includes(method);
      const ctx = this.#buildAuthorizedContext(callerRole, method, unbound ? null : params.schedule_id, params);
      return this.scheduleManager[scheduleMethod](params, ctx);
    }

    // 3. Admin-only methods (direct CLI / test harness holding hub.admin.token)
    if (method === 'mark_system_delivery') {
      if (callerRole !== 'local_admin') {
        throw Object.assign(new Error('Only local_admin can mark system delivery windows'), { code: 'FORBIDDEN_ROLE' });
      }
      return this.markSystemDeliveryWindow(params);
    }
    if (method === 'mint_ticket') {
      throw Object.assign(new Error(`Role "${callerRole}" is forbidden from minting hook tickets`), {
        code: 'FORBIDDEN_ROLE',
      });
    }
    if (callerRole === 'local_admin') {
      const adminCtx = this.#buildAuthorizedContext('local_admin', method, null, params);
      switch (method) {
        case 'check_authorize':
          return this.scheduleManager.authorizeCheck(params, adminCtx);
        case 'check_revoke':
          return this.scheduleManager.revokeCheck(params, adminCtx);
        case 'scheduler_tick':
          return this.scheduleManager.tick();
        case 'get_task':
        case 'read_task':
          if (params.wait_seconds && Number(params.wait_seconds) > 0) {
            await this.waitForTask(params.task_id, Math.min(Number(params.wait_seconds), 90) * 1000);
          }
          return this.getTaskSnapshot(params, adminCtx);
        case 'get_run_page':
          return this.getRunOutputPage(params, adminCtx);
        case 'list_tasks':
          return this.listTasks(params, adminCtx);
        case 'list_threads':
          return this.listThreads(params, adminCtx);
        case 'get_thread':
        case 'read_thread':
          return this.getThreadDetail(params, adminCtx);
        case 'workbench_overview':
          return this.getWorkbenchOverview(adminCtx);
        case 'submit_task':
          return await this.submitTask(params, adminCtx);
        case 'queue_followup_task':
          return await this.queueFollowupTask(params, adminCtx);
        case 'followup_task':
          return await this.followupTask(params, adminCtx);
        case 'cancel_task':
          return await this.cancelTask(params, adminCtx);
        case 'create_thread':
          return this.createOrGetThread(params, adminCtx);
        case 'list_trusted_workspaces':
          return this.listTrustedWorkspaces();
        case 'add_trusted_workspace':
          return this.addTrustedWorkspace(params);
        case 'remove_trusted_workspace':
          return this.removeTrustedWorkspace(params);
        // Phase 2 Admin RPCs (includes USER.md write access)
        case 'bot_list':
          return this.botManager.listBots(params, adminCtx);
        case 'bot_get':
          return this.botManager.getBotDetail(params, adminCtx);
        case 'bot_create':
          return this.botManager.createBot(params, adminCtx);
        case 'bot_update':
          return this.botManager.updateBot(params, adminCtx);
        case 'bot_grant_user_sections':
          return this.botManager.grantUserSections(params, adminCtx);
        case 'bot_memory_append':
          return this.botManager.mutateBotMemory({ ...params, operation: 'append' }, adminCtx);
        case 'bot_memory_forget':
          return this.botManager.mutateBotMemory({ ...params, operation: 'forget' }, adminCtx);
        case 'bot_memory_revisions':
          return this.botManager.listMemoryRevisions(params, adminCtx);
        case 'bot_memory_undo':
          return this.botManager.undoBotMemory(params, adminCtx);
        case 'user_md_get':
          return this.botManager.getUserMdAdmin();
        case 'user_md_set_section':
          return this.botManager.setUserMdSectionAdmin(params);
        case 'item_list':
          return this.botManager.listPinnedItems(params, adminCtx);
        case 'item_add':
          return this.botManager.addPinnedItem(params, adminCtx);
        case 'item_update':
          return this.botManager.updatePinnedItem(params, adminCtx);
        case 'item_delete':
          return this.botManager.deletePinnedItem(params, adminCtx);
        case 'inbox_list':
          return this.botManager.listInbox(params, adminCtx);
        case 'inbox_mark_read':
          return this.botManager.markInboxRead(params, adminCtx);
        case 'bot_ask':
          return await this.botAsk(params, adminCtx);
        case 'bot_ask_audit_list':
          return this.listBotAskAudit(params, adminCtx);
        // Phase 3 Admin RPCs (Bot Groups & Continuous Group Chat)
        case 'group_list':
          return this.groupManager.listGroups(params, adminCtx);
        case 'group_get':
          return this.groupManager.getGroupDetail(params, adminCtx);
        case 'group_create':
          return this.groupManager.createGroup(params, adminCtx);
        case 'group_update':
          return this.groupManager.updateGroup(params, adminCtx);
        case 'group_add_member':
          return this.groupManager.addMember(params, adminCtx);
        case 'group_remove_member':
          return this.groupManager.removeMember(params, adminCtx);
        case 'group_memory_append':
          return this.groupManager.mutateGroupMemory({ ...params, operation: 'append' }, adminCtx);
        case 'group_memory_forget':
          return this.groupManager.mutateGroupMemory({ ...params, operation: 'forget' }, adminCtx);
        case 'group_memory_revisions':
          return this.groupManager.listGroupMemoryRevisions(params, adminCtx);
        case 'group_memory_undo':
          return this.groupManager.undoGroupMemory(params, adminCtx);
        case 'group_send':
          return await this.sendGroupMessage(params, adminCtx);
        // Phase 3.2.1 Admin RPCs (Workspace Quarantine Inspection & Release)
        case 'list_workspace_quarantines':
          return this.listWorkspaceQuarantines(params);
        case 'clear_workspace_quarantine':
          return await this.clearWorkspaceQuarantine(params);
      }
    }

    // 4. Strictly READ-ONLY conversation-scoped MCP App iframe polling (ZERO write/cancel methods exist!)
    if (method === 'get_task_ui') {
      const uiCtx = this.#buildUiReadContext(params.ui_read_token, params.task_id);
      return this.getTaskSnapshot({ task_id: params.task_id, preview_chars: 3000 }, uiCtx, {
        includeUiReadToken: false,
      });
    }
    if (method === 'get_run_page_ui') {
      const runRow = this.db.prepare('SELECT task_id FROM task_runs WHERE run_id = ?').get(params.run_id);
      if (!runRow) {
        throw Object.assign(new Error(`TaskRun not found: ${params.run_id}`), { code: 'RUN_NOT_FOUND' });
      }
      const uiCtx = this.#buildUiReadContext(params.ui_read_token, runRow.task_id);
      return this.getRunOutputPage(
        { run_id: params.run_id, offset: params.offset || 0, limit: params.limit || 16000 },
        uiCtx
      );
    }
    if (method === 'workbench_overview_ui') {
      const uiCtx = this.#buildUiReadContext(params.ui_read_token, null);
      return this.getWorkbenchOverview(uiCtx, { includeUiReadToken: false });
    }

    // 5. Hook-ticket-bound LLM operations on `mcp_server` (BOTH reads and writes!)
    if (callerRole === 'mcp_server') {
      switch (method) {
        case 'submit_task': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'submit_task', null, params);
          return await this.submitTask(params, ctx);
        }
        case 'queue_followup_task': {
          const ctx = this.#buildAuthorizedContext('mcp_server', method, params.task_id, params);
          return await this.queueFollowupTask(params, ctx);
        }
        case 'followup_task': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'followup_task', params.task_id, params);
          return await this.followupTask(params, ctx);
        }
        case 'cancel_task': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'cancel_task', params.task_id, params);
          return await this.cancelTask(params, ctx);
        }
        case 'read_task': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'read_task', params.task_id, params);
          return await this.readTaskOrRunPage(params, ctx);
        }
        case 'create_thread': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'create_thread', null, params);
          return this.createOrGetThread(params, ctx);
        }
        case 'list_threads': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'list_threads', null, params);
          return this.listThreads(params, ctx);
        }
        case 'read_thread': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'read_thread', params.thread_id, params);
          return this.getThreadDetail(params, ctx);
        }
        case 'workbench_overview': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'workbench_overview', null, params);
          return this.getWorkbenchOverview(ctx, { includeUiReadToken: true });
        }
        // Phase 2 Hook-Ticket-Bound LLM Operations (USER.md writes remain STRICTLY admin-only!)
        case 'bot_list': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_list', null, params);
          return this.botManager.listBots(params, ctx);
        }
        case 'bot_get': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_get', params.bot_id || params.slug, params);
          return this.botManager.getBotDetail(params, ctx);
        }
        case 'bot_create': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_create', null, params);
          return this.botManager.createBot(params, ctx);
        }
        case 'bot_update': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_update', params.bot_id || params.slug, params);
          return this.botManager.updateBot(params, ctx);
        }
        case 'bot_memory_append': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_memory_append', params.bot_id || params.slug, params);
          return this.botManager.mutateBotMemory({ ...params, operation: 'append' }, ctx);
        }
        case 'bot_memory_forget': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_memory_forget', params.bot_id || params.slug, params);
          return this.botManager.mutateBotMemory({ ...params, operation: 'forget' }, ctx);
        }
        case 'bot_memory_revisions': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_memory_revisions', params.bot_id || params.slug, params);
          return this.botManager.listMemoryRevisions(params, ctx);
        }
        case 'bot_memory_undo': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_memory_undo', params.bot_id || params.slug, params);
          return this.botManager.undoBotMemory(params, ctx);
        }
        case 'item_list': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'item_list', null, params);
          return this.botManager.listPinnedItems(params, ctx);
        }
        case 'item_add': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'item_add', null, params);
          return this.botManager.addPinnedItem(params, ctx);
        }
        case 'item_update': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'item_update', params.item_id, params);
          return this.botManager.updatePinnedItem(params, ctx);
        }
        case 'item_delete': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'item_delete', params.item_id, params);
          return this.botManager.deletePinnedItem(params, ctx);
        }
        case 'inbox_list': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'inbox_list', null, params);
          return this.botManager.listInbox(params, ctx);
        }
        case 'inbox_mark_read': {
          const targetId = params.all || params.action === 'inbox_ack_all' ? null : params.inbox_id;
          const ctx = this.#buildAuthorizedContext('mcp_server', 'inbox_mark_read', targetId, params);
          return this.botManager.markInboxRead(params, ctx);
        }
        case 'bot_ask': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_ask', params.target_bot_id || params.target_slug, params);
          return await this.botAsk(params, ctx);
        }
        case 'bot_ask_audit_list': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'bot_ask_audit_list', null, params);
          return this.listBotAskAudit(params, ctx);
        }
        // Phase 3 Hook-Ticket-Bound LLM Operations (Bot Groups & Continuous Group Chat)
        case 'group_list': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_list', null, params);
          return this.groupManager.listGroups(params, ctx);
        }
        case 'group_get': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_get', params.group_id || params.slug, params);
          return this.groupManager.getGroupDetail(params, ctx);
        }
        case 'group_create': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_create', null, params);
          return this.groupManager.createGroup(params, ctx);
        }
        case 'group_update': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_update', params.group_id || params.slug, params);
          return this.groupManager.updateGroup(params, ctx);
        }
        case 'group_add_member': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_add_member', params.group_id || params.slug, params);
          return this.groupManager.addMember(params, ctx);
        }
        case 'group_remove_member': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_remove_member', params.group_id || params.slug, params);
          return this.groupManager.removeMember(params, ctx);
        }
        case 'group_memory_append': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_memory_append', params.group_id || params.slug, params);
          return this.groupManager.mutateGroupMemory({ ...params, operation: 'append' }, ctx);
        }
        case 'group_memory_forget': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_memory_forget', params.group_id || params.slug, params);
          return this.groupManager.mutateGroupMemory({ ...params, operation: 'forget' }, ctx);
        }
        case 'group_memory_revisions': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_memory_revisions', params.group_id || params.slug, params);
          return this.groupManager.listGroupMemoryRevisions(params, ctx);
        }
        case 'group_memory_undo': {
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_memory_undo', params.group_id || params.slug, params);
          return this.groupManager.undoGroupMemory(params, ctx);
        }
        case 'group_send': {
          const sendTarget = params.thread_id
            ? String(params.thread_id)
            : (params.group_id ? String(params.group_id) : (params.group_slug ? String(params.group_slug) : ''));
          const ctx = this.#buildAuthorizedContext('mcp_server', 'group_send', sendTarget, params);
          return await this.sendGroupMessage(params, ctx);
        }
        default:
          throw Object.assign(
            new Error(`Method "${method}" is forbidden or unrecognized for role "mcp_server"`),
            { code: 'FORBIDDEN_ROLE' }
          );
      }
    }

    throw Object.assign(new Error(`Unknown Hub RPC method: ${method}`), { code: 'UNKNOWN_METHOD' });
  }
}
