import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, readFileSync, writeFileSync, unlinkSync, chmodSync, mkdirSync, rmSync,
  openSync, fstatSync, readSync, closeSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDataPaths, validateSafeWorkspaceCwd } from './config.mjs';
import { ExclusiveHubLock } from './lock.mjs';
import { openStateDb } from './db.mjs';
import {
  loadOrCreateSecret,
  verifySecretConstantTime,
  canonicalJson,
  sha256Hex,
  hmacSha256Hex,
  computeTicketArgsHash,
  verifySupervisorReceipt,
} from './crypto.mjs';
import { CodexAdapter } from './adapters/codex.mjs';
import { MockAdapter } from './adapters/mock.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_SCRIPT = join(__dirname, 'supervisor.mjs');

const MAX_SOCKET_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_MEMBERS_PER_TASK = 6;
const MAX_CONCURRENT_ACTIVE_RUNS = 8;
const SNAPSHOT_PREVIEW_BYTE_BUDGET = 128 * 1024; // 128 KiB total across runs
const THREAD_PAGE_BYTE_BUDGET = 128 * 1024; // 128 KiB total across thread messages
const TERMINAL_TASK_STATES = new Set(['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED']);
const TERMINAL_RUN_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED']);

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isPgidAlive(pgid) {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function getProcessPsField(pid, field) {
  if (!pid || pid <= 0) return null;
  try {
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', `${field}=`], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

function isVerifiedSupervisorProcess(pid, attemptId, expectedLstart = null) {
  if (!isPidAlive(pid) || pid === process.pid) return false;
  const cmdline = getProcessPsField(pid, 'command');
  if (!cmdline || !cmdline.includes('supervisor.mjs')) return false;
  if (attemptId && !cmdline.includes(`--attempt-id=${attemptId}`)) return false;
  if (expectedLstart) {
    const actualLstart = getProcessPsField(pid, 'lstart');
    if (actualLstart && actualLstart !== expectedLstart) return false;
  }
  return true;
}

function isVerifiedWorkerPgid(pgid, expectedWorkerLstart = null) {
  if (!pgid || pgid <= 1 || pgid === process.pid) return false;
  if (!isPgidAlive(pgid)) return false;
  if (isPidAlive(pgid)) {
    if (expectedWorkerLstart) {
      const actualLstart = getProcessPsField(pgid, 'lstart');
      if (actualLstart && actualLstart !== expectedWorkerLstart) {
        return false;
      }
    }
    return true;
  }
  // If PGID leader exited while PGID is still alive, POSIX guarantees the PGID number cannot be recycled
  // as a new PID until all orphan descendants in that process group exit. Require expectedWorkerLstart
  // (or confirmed positive pgid recorded by supervisor meta.json) before signalling -pgid.
  return Boolean(expectedWorkerLstart);
}

async function fenceWorkerProcesses({
  supervisorPid,
  supervisorLstart = null,
  workerPgid,
  workerLstart = null,
  attemptId = null,
}) {
  const canKillSup = Boolean(
    supervisorPid && isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart)
  );
  const canKillPgid = Boolean(
    workerPgid && isVerifiedWorkerPgid(workerPgid, workerLstart)
  );

  if (canKillPgid) {
    try { process.kill(-workerPgid, 'SIGTERM'); } catch {}
  }
  if (canKillSup) {
    try { process.kill(supervisorPid, 'SIGTERM'); } catch {}
  }
  if (!canKillPgid && !canKillSup) return;

  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const pgAlive = canKillPgid ? isPgidAlive(workerPgid) : false;
    const supAlive = canKillSup ? isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart) : false;
    if (!pgAlive && !supAlive) return;
    await new Promise((r) => setTimeout(r, 75));
  }

  if (canKillPgid && isVerifiedWorkerPgid(workerPgid, workerLstart)) {
    try { process.kill(-workerPgid, 'SIGKILL'); } catch {}
  }
  if (canKillSup && isVerifiedSupervisorProcess(supervisorPid, attemptId, supervisorLstart)) {
    try { process.kill(supervisorPid, 'SIGKILL'); } catch {}
  }
}

export function truncateUtf8ByBytes(text, maxBytes) {
  const str = String(text || '');
  if (maxBytes <= 0) return { text: '', truncated: str.length > 0 };
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
    return { text: str, truncated: false };
  }
  const buf = Buffer.from(str, 'utf8');
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes (10xxxxxx) so we never emit U+FFFD replacement chars
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function computeFileDigest(filePath) {
  const hasher = createHash('sha256');
  const fd = openSync(filePath, 'r');
  let totalBytes = 0;
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hasher.update(buf.subarray(0, n));
      totalBytes += n;
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: hasher.digest('hex'), bytes: totalBytes };
}

export class AgentPodHub {
  constructor({
    dataDir,
    enableTestMock = process.env.AGENT_POD_ENABLE_TEST_MOCK === '1',
    requireHookTicket = process.env.AGENT_POD_REQUIRE_TICKET !== '0',
  } = {}) {
    this.paths = resolveDataPaths(dataDir);
    this.requireHookTicket = requireHookTicket;
    this.lock = new ExclusiveHubLock(this.paths.lockDbPath);
    this.db = null;
    this.server = null;

    this.adminToken = null;
    this.hookToken = null;
    this.mcpToken = null;
    this.receiptKey = null;
    this.uiCapKey = null;

    this.adapters = new Map();
    this.adapters.set('codex', new CodexAdapter());
    if (enableTestMock) {
      this.adapters.set('mock', new MockAdapter());
      this.adapters.set('mock_fail', new MockAdapter({ failByDefault: true, idOverride: 'mock_fail' }));
    }

    this.builtinBots = new Map([
      [
        '@codex',
        {
          slug: '@codex',
          name: 'Codex Advisor',
          provider: 'codex',
          soul: 'You are an independent, rigorous Principal Engineer advisor and code/architecture reviewer. Verify facts directly in read-only files and state concrete findings concisely.',
        },
      ],
    ]);
    if (enableTestMock) {
      this.builtinBots.set('@mock', {
        slug: '@mock',
        name: 'Mock Advisor',
        provider: 'mock',
        soul: 'Deterministic mock advisor.',
      });
      this.builtinBots.set('@mock2', {
        slug: '@mock2',
        name: 'Mock Advisor 2',
        provider: 'mock',
        soul: 'Deterministic second mock advisor.',
      });
      this.builtinBots.set('@mock_fail', {
        slug: '@mock_fail',
        name: 'Mock Failing Advisor',
        provider: 'mock_fail',
        soul: 'Deterministic failing mock advisor for PARTIAL aggregation tests.',
      });
    }

    this.taskWaiters = new Map(); // task_id -> Set<() => void>
    this.activeSupervisors = new Map(); // run_id -> { child, attemptId, lockKey, turnKey, runTmpDir }
    this.activeProviderSessions = new Set(); // `${provider}:${uuid}`
    this.activeThreadBotTurns = new Set(); // `${threadId}::${botSlug}`
    this.eventCursors = new Map(); // run_id -> incremental byte cursor
    this.systemDeliveryConversations = new Map(); // convId -> expiresAtMs
    this.progressPoller = null;
  }

  async start() {
    // 1. MUST acquire OS-level exclusive fcntl lock FIRST before touching socket, secrets, or DB!
    const lockRes = this.lock.tryAcquire();
    if (!lockRes.acquired) {
      const err = new Error(`Hub singleton lock denied: ${lockRes.reason}`);
      err.code = 'HUB_ALREADY_RUNNING';
      throw err;
    }

    // Remove legacy single hub.token if upgrading from v0.1 Phase 1
    const legacyTokenPath = join(this.paths.runtimeDir, 'hub.token');
    if (existsSync(legacyTokenPath)) {
      try { unlinkSync(legacyTokenPath); } catch {}
    }

    this.adminToken = loadOrCreateSecret(this.paths.adminTokenPath, 32);
    this.hookToken = loadOrCreateSecret(this.paths.hookTokenPath, 32);
    this.mcpToken = loadOrCreateSecret(this.paths.mcpTokenPath, 32);
    this.receiptKey = loadOrCreateSecret(this.paths.receiptKeyPath, 32);
    this.uiCapKey = loadOrCreateSecret(this.paths.uiCapKeyPath, 32);

    this.db = openStateDb(this.paths.dbPath);

    // 2. Recover any residual QUEUED / SPAWNING / RUNNING / RECOVERING tasks before accepting traffic
    await this.recoverInFlightTasks();

    // 3. Bind authenticated Unix Domain Socket with 0600 permissions
    if (existsSync(this.paths.socketPath)) {
      try { unlinkSync(this.paths.socketPath); } catch {}
    }

    this.server = net.createServer((conn) => this.#handleSocketConnection(conn));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.paths.socketPath, () => {
        try { chmodSync(this.paths.socketPath, 0o600); } catch {}
        resolve();
      });
    });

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
    }, 350);
    this.progressPoller.unref?.();

    return {
      pid: process.pid,
      bootId: this.lock.bootId,
      socketPath: this.paths.socketPath,
    };
  }

  async stop() {
    if (this.progressPoller) {
      clearInterval(this.progressPoller);
      this.progressPoller = null;
    }
    if (this.server) {
      await new Promise((r) => this.server.close(() => r()));
      this.server = null;
    }
    if (existsSync(this.paths.socketPath)) {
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

  #verifyReceiptAndEvents({ receiptPath, eventsPath, taskId, runId, attemptId }) {
    if (!receiptPath || !existsSync(receiptPath)) {
      return { validReceipt: null, integrityOk: false, actualSha: null, integrityError: 'Missing receipt' };
    }
    let candidate;
    try {
      candidate = JSON.parse(readFileSync(receiptPath, 'utf8'));
    } catch {
      return { validReceipt: null, integrityOk: false, actualSha: null, integrityError: 'Malformed receipt JSON' };
    }
    if (
      !verifySupervisorReceipt(this.receiptKey, candidate) ||
      candidate.task_id !== taskId ||
      candidate.run_id !== runId ||
      candidate.attempt_id !== attemptId
    ) {
      return { validReceipt: null, integrityOk: false, actualSha: null, integrityError: 'Invalid receipt HMAC or identity mismatch' };
    }
    if (candidate.events_write_error) {
      return {
        validReceipt: candidate,
        integrityOk: false,
        actualSha: null,
        integrityError: `Supervisor reported events write failure: ${candidate.events_write_error}`,
      };
    }
    if (!eventsPath || !existsSync(eventsPath) || typeof candidate.events_sha256 !== 'string') {
      return {
        validReceipt: candidate,
        integrityOk: false,
        actualSha: null,
        integrityError: 'Events file or signed events_sha256 missing',
      };
    }
    try {
      const { sha256, bytes } = computeFileDigest(eventsPath);
      if (sha256 !== candidate.events_sha256 || (typeof candidate.events_bytes === 'number' && bytes !== candidate.events_bytes)) {
        return {
          validReceipt: candidate,
          integrityOk: false,
          actualSha: sha256,
          integrityError: `Events SHA-256/byte mismatch (expected ${candidate.events_sha256}/${candidate.events_bytes}, got ${sha256}/${bytes})`,
        };
      }
      return { validReceipt: candidate, integrityOk: true, actualSha: sha256, integrityError: null };
    } catch (err) {
      return {
        validReceipt: candidate,
        integrityOk: false,
        actualSha: null,
        integrityError: `Failed reading events file for digest check: ${err?.message || err}`,
      };
    }
  }

  async recoverInFlightTasks() {
    const residuals = this.db
      .prepare("SELECT * FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
      .all();

    const affectedTasks = new Set();
    for (const run of residuals) {
      affectedTasks.add(run.task_id);
      this.db
        .prepare("UPDATE task_runs SET status = 'RECOVERING', stage = 'recovering', updated_at = ? WHERE run_id = ? AND attempt_id = ?")
        .run(Date.now(), run.run_id, run.attempt_id);

      const meta = this.#readRunMeta(run.meta_path, run.attempt_id);
      const supPid = run.supervisor_pid || meta?.supervisor_pid || null;
      const supLstart = meta?.supervisor_lstart || null;
      const pgid = run.worker_pgid || meta?.worker_pgid || null;
      const workerLstart = meta?.worker_lstart || null;

      const wasStillRunningAtBoot =
        Boolean(supPid && isVerifiedSupervisorProcess(supPid, run.attempt_id, supLstart)) ||
        Boolean(pgid && isVerifiedWorkerPgid(pgid, workerLstart));

      // Fence any surviving verified orphan processes FIRST!
      await fenceWorkerProcesses({
        supervisorPid: supPid,
        supervisorLstart: supLstart,
        workerPgid: pgid,
        workerLstart,
        attemptId: run.attempt_id,
      });

      const parsed = this.#parseFullEventsFile(run.provider, run.events_path);
      const check = !wasStillRunningAtBoot
        ? this.#verifyReceiptAndEvents({
            receiptPath: run.receipt_path,
            eventsPath: run.events_path,
            taskId: run.task_id,
            runId: run.run_id,
            attemptId: run.attempt_id,
          })
        : { validReceipt: null, integrityOk: false, actualSha: null };

      this.#commitRunTerminalAndParent({
        taskId: run.task_id,
        runId: run.run_id,
        attemptId: run.attempt_id,
        parsed,
        check,
        supervisorPid: supPid,
        workerPgid: pgid,
        forcedInterruptReason: wasStillRunningAtBoot
          ? 'Hub restarted while worker was still active; orphan worker fenced.'
          : null,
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
  }

  #parseFullEventsFile(providerId, eventsPath) {
    const adapter = this.adapters.get(providerId);
    const summary = { providerSessionId: null, lastMessage: null, stage: null, toolCalls: 0, errors: [] };
    if (!adapter || !eventsPath || !existsSync(eventsPath)) return summary;
    try {
      const content = readFileSync(eventsPath, 'utf8');
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const ev = adapter.parseEventLine(row.raw);
        if (!ev) continue;
        if (ev.providerSessionId) summary.providerSessionId = ev.providerSessionId;
        if (ev.stage) summary.stage = ev.stage;
        if (ev.isToolCall) summary.toolCalls += 1;
        if (typeof ev.agentMessage === 'string') summary.lastMessage = ev.agentMessage;
        if (ev.errorText) summary.errors.push(ev.errorText);
      }
    } catch {}
    return summary;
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
          cursor.remainder = lines.pop() ?? '';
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
            if (ev.errorText) cursor.errors.push(ev.errorText);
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

  #commitRunTerminalAndParent({
    taskId,
    runId,
    attemptId,
    parsed,
    check,
    supervisorPid = null,
    workerPgid = null,
    forcedInterruptReason = null,
  }) {
    if (!this.db) return null;
    const now = Date.now();
    const { validReceipt, integrityOk, actualSha, integrityError } = check;

    let finalStatus;
    let errMsg = null;
    let trustedSessionId = null;

    if (forcedInterruptReason || !validReceipt) {
      finalStatus = 'INTERRUPTED';
      errMsg = forcedInterruptReason || 'Missing or invalid HMAC supervisor receipt on exit; orphan worker fenced.';
    } else if (validReceipt.cancelled) {
      finalStatus = 'CANCELLED';
      errMsg = 'Cancelled by user or controller';
    } else if (validReceipt.timed_out) {
      finalStatus = 'FAILED';
      errMsg = 'Execution timed out';
    } else if (validReceipt.spawn_error || validReceipt.exit_code !== 0) {
      finalStatus = 'FAILED';
      const detail = validReceipt.spawn_error || validReceipt.stderr_tail || (parsed.errors || []).join('; ') || '';
      errMsg = `Provider exited with code ${validReceipt.exit_code}: ${String(detail).slice(0, 400)}`;
    } else if (!integrityOk) {
      finalStatus = 'INTERRUPTED';
      errMsg = `Untrusted completion rejected: ${integrityError || 'events digest mismatch'}`;
    } else {
      finalStatus = 'SUCCEEDED';
      trustedSessionId = parsed.providerSessionId || null;
    }

    let parentStatus = null;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          UPDATE task_runs
          SET status = ?, stage = ?,
              supervisor_pid = COALESCE(?, supervisor_pid),
              worker_pgid = COALESCE(?, worker_pgid),
              provider_session_id = CASE WHEN ? = 'SUCCEEDED' THEN COALESCE(?, provider_session_id) ELSE provider_session_id END,
              events_sha256 = ?,
              result_text = COALESCE(?, result_text),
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
          finalStatus,
          trustedSessionId,
          actualSha || null,
          parsed.lastMessage || null,
          errMsg,
          parsed.toolCalls || 0,
          now,
          validReceipt?.finished_at || now,
          runId,
          attemptId
        );

      parentStatus = this.#recomputeParentTaskStatusInTx(taskId, now);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }

    this.#notifyWaitersIfTerminal(taskId, parentStatus);
    return parentStatus;
  }

  #recomputeParentTaskStatusInTx(taskId, now = Date.now()) {
    const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!task) return null;

    // One-time terminal transition invariant: if parent task is already terminal, NEVER re-apply side effects!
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

    let nextStatus;
    if (counts.SUCCEEDED === runs.length && runs.length > 0) nextStatus = 'SUCCEEDED';
    else if (counts.CANCELLED === runs.length && runs.length > 0) nextStatus = 'CANCELLED';
    else if (counts.SUCCEEDED > 0) nextStatus = 'PARTIAL';
    else if (counts.INTERRUPTED > 0) nextStatus = 'INTERRUPTED';
    else nextStatus = 'FAILED';

    const upd = this.db
      .prepare(`
        UPDATE tasks
        SET status = ?, updated_at = ?, finished_at = ?
        WHERE task_id = ? AND status NOT IN ('SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED')
      `)
      .run(nextStatus, now, now, taskId);

    if (upd.changes === 1) {
      // Apply terminal business side effects AT MOST ONCE!
      for (const r of runs) {
        if (r.status === 'SUCCEEDED') {
          if (r.provider_session_id && task.mode !== 'independent') {
            this.#bindProviderSession({
              threadId: task.thread_id,
              botSlug: r.bot_slug,
              provider: r.provider,
              providerSessionId: r.provider_session_id,
              now,
            });
          }
          if (r.result_text) {
            this.db
              .prepare(`
                INSERT OR IGNORE INTO thread_messages
                  (message_id, thread_id, task_id, run_id, role, author_slug, content, is_trusted_result, created_at)
                VALUES (?, ?, ?, ?, 'bot', ?, ?, 1, ?)
              `)
              .run(`msg_${r.run_id}`, task.thread_id, task.task_id, r.run_id, r.bot_slug, r.result_text, now);
          }
        }
      }

      this.db.prepare('UPDATE threads SET updated_at = ? WHERE thread_id = ?').run(now, task.thread_id);

      // Durable transactional outbox (auto-wakeup OFF by default -> inbox_only)
      this.db
        .prepare(`
          INSERT OR IGNORE INTO delivery_outbox
            (delivery_id, task_id, target_conversation_id, channel, origin, status, payload_json, created_at, updated_at)
          VALUES (?, ?, ?, 'inbox_only', ?, 'PENDING', ?, ?, ?)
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

      // Authoritative Bot Inbox entry so Workbench and Phase 2 Inbox API immediately reflect outcomes
      const primaryBot = runs[0]?.bot_slug || '@codex';
      const firstPreview = (runs.find((r) => r.status === 'SUCCEEDED')?.result_text || runs[0]?.error_message || nextStatus)
        .replace(/\s+/g, ' ')
        .slice(0, 220);
      const severity = nextStatus === 'SUCCEEDED' ? 'info' : 'action_required';
      this.db
        .prepare(`
          INSERT OR IGNORE INTO bot_inbox
            (inbox_id, bot_slug, task_id, thread_id, severity, unread, title, summary, detail_markdown, created_at)
          VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
        `)
        .run(
          `ibx_${task.task_id}`,
          primaryBot,
          task.task_id,
          task.thread_id,
          severity,
          `[${nextStatus}] ${task.prompt.replace(/\s+/g, ' ').slice(0, 72)}`,
          firstPreview,
          '',
          now
        );
    }

    return nextStatus;
  }

  #notifyWaitersIfTerminal(taskId, status) {
    if (status && TERMINAL_TASK_STATES.has(status)) {
      const waiters = this.taskWaiters.get(taskId);
      if (waiters) {
        this.taskWaiters.delete(taskId);
        for (const fn of waiters) fn();
      }
    }
  }

  #bindProviderSession({ threadId, botSlug, provider, providerSessionId, now }) {
    const existingByUuid = this.db
      .prepare('SELECT * FROM provider_sessions WHERE provider = ? AND provider_session_id = ?')
      .get(provider, providerSessionId);

    if (existingByUuid) {
      if (existingByUuid.thread_id !== threadId || existingByUuid.bot_slug !== botSlug) {
        throw new Error(
          `SECURITY_VIOLATION: provider_session_id ${providerSessionId} already owned by (${existingByUuid.thread_id}, ${existingByUuid.bot_slug})`
        );
      }
      this.db
        .prepare('UPDATE provider_sessions SET turn_count = turn_count + 1, updated_at = ? WHERE binding_id = ?')
        .run(now, existingByUuid.binding_id);
      return;
    }

    this.db
      .prepare("UPDATE provider_sessions SET status = 'ROTATED', updated_at = ? WHERE thread_id = ? AND bot_slug = ? AND status = 'ACTIVE'")
      .run(now, threadId, botSlug);

    this.db
      .prepare(`
        INSERT INTO provider_sessions
          (binding_id, thread_id, bot_slug, provider, provider_session_id, storage_mode, status, turn_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'native', 'ACTIVE', 1, ?, ?)
      `)
      .run(`ps_${randomUUID().slice(0, 12)}`, threadId, botSlug, provider, providerSessionId, now, now);
  }

  #computeUiCancelToken(taskId) {
    return hmacSha256Hex(this.uiCapKey, { purpose: 'ui_cancel_task', task_id: taskId });
  }

  // --- Ticket & Role Authorization ---

  mintHookTicket({
    conversation_id,
    tool_call_id,
    expected_action,
    target_resource_id = null,
    args_sha256,
  }) {
    if (!conversation_id || typeof conversation_id !== 'string') {
      throw Object.assign(new Error('mintHookTicket requires non-empty conversation_id'), { code: 'INVALID_HOOK_REQUEST' });
    }
    if (!tool_call_id || typeof tool_call_id !== 'string') {
      throw Object.assign(new Error('mintHookTicket requires non-empty host tool_call_id'), { code: 'INVALID_HOOK_REQUEST' });
    }
    if (!['submit_task', 'followup_task', 'cancel_task', 'create_thread'].includes(expected_action)) {
      throw Object.assign(new Error(`Unsupported expected_action: ${expected_action}`), { code: 'INVALID_HOOK_REQUEST' });
    }
    if (!args_sha256 || typeof args_sha256 !== 'string' || args_sha256.length !== 64) {
      throw Object.assign(new Error('mintHookTicket requires 64-char hex args_sha256'), { code: 'INVALID_HOOK_REQUEST' });
    }

    const now = Date.now();
    // Opportunistic GC of stale tickets older than 1 hour (keeps recently-expired tickets for accurate EXPIRED_HOOK_TICKET diagnostics)
    this.db.prepare('DELETE FROM hook_tickets WHERE expires_at < ?').run(now - 3600_000);

    const deliveryExpiry = this.systemDeliveryConversations.get(conversation_id);
    if (deliveryExpiry && deliveryExpiry > now) {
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
          (ticket_id, conversation_id, tool_call_id, expected_action, target_resource_id, args_sha256, origin, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'user_request', ?, ?)
      `)
      .run(
        ticketId,
        conversation_id,
        tool_call_id,
        expected_action,
        target_resource_id ? String(target_resource_id) : null,
        args_sha256,
        now + ttlMs,
        now
      );

    return { allow: true, ticket_id: ticketId, conversation_id };
  }

  markSystemDeliveryWindow({ conversation_id, duration_ms = 30000 }) {
    if (!conversation_id) throw new Error('conversation_id required');
    this.systemDeliveryConversations.set(conversation_id, Date.now() + Number(duration_ms));
    return { ok: true };
  }

  #consumeHookTicket({ ticketId, expectedAction, targetResourceId = null, rawParams }) {
    if (!ticketId || typeof ticketId !== 'string') {
      throw Object.assign(
        new Error('MISSING_HOOK_TICKET: Mutating MCP request rejected (missing trusted PreToolUse ticket; fail-closed)'),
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

    const deliveryExpiry = this.systemDeliveryConversations.get(row.conversation_id);
    if (deliveryExpiry && deliveryExpiry > now) {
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

    return {
      callerRole: 'mcp_server',
      origin: row.origin,
      conversationId: row.conversation_id,
      authenticatedByHook: true,
    };
  }

  #buildAuthorizedMutatingContext(callerRole, expectedAction, targetResourceId, params) {
    if (callerRole === 'local_admin') {
      if (params.origin === 'system_delivery') {
        throw Object.assign(new Error('FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY'), {
          code: 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY',
        });
      }
      if (params.caller_conversation_id) {
        const exp = this.systemDeliveryConversations.get(params.caller_conversation_id);
        if (exp && exp > Date.now()) {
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
      if (params._pod_ticket || this.requireHookTicket) {
        return this.#consumeHookTicket({
          ticketId: params._pod_ticket,
          expectedAction,
          targetResourceId,
          rawParams: params,
        });
      }
      return {
        callerRole: 'mcp_server',
        origin: 'user_request',
        conversationId: null,
        authenticatedByHook: false,
      };
    }

    throw Object.assign(new Error(`Role "${callerRole}" is not permitted to invoke "${expectedAction}"`), {
      code: 'FORBIDDEN_ROLE',
    });
  }

  #assertConversationOwnership(resourceOwnerConversationId, ctx, resourceLabel) {
    if (
      ctx.callerRole === 'mcp_server' &&
      resourceOwnerConversationId &&
      ctx.conversationId &&
      resourceOwnerConversationId !== ctx.conversationId
    ) {
      throw Object.assign(
        new Error(`RESOURCE_OWNERSHIP_DENIED: ${resourceLabel} is owned by a different conversation`),
        { code: 'RESOURCE_OWNERSHIP_DENIED' }
      );
    }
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
    { thread_id, title, owner_type = 'adhoc', owner_slug = '@codex', default_cwd = null },
    ctx = { callerRole: 'local_admin', conversationId: null }
  ) {
    const now = Date.now();
    if (thread_id) {
      const existing = this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(thread_id);
      if (!existing) {
        throw Object.assign(new Error(`Thread not found: ${thread_id}`), { code: 'THREAD_NOT_FOUND' });
      }
      this.#assertConversationOwnership(existing.owner_conversation_id, ctx, `Thread ${thread_id}`);
      return existing;
    }
    const safeDefaultCwd = default_cwd ? validateSafeWorkspaceCwd(default_cwd, this.paths) : null;
    const newId = `thr_${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(`
        INSERT INTO threads
          (thread_id, title, owner_type, owner_slug, owner_conversation_id, default_cwd, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
      `)
      .run(
        newId,
        String(title || 'Consultation Thread').slice(0, 160),
        owner_type,
        owner_slug,
        ctx.conversationId || null,
        safeDefaultCwd,
        now,
        now
      );
    return this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(newId);
  }

  listThreads({ limit = 20 } = {}) {
    const rows = this.db
      .prepare('SELECT * FROM threads ORDER BY updated_at DESC LIMIT ?')
      .all(Math.min(Math.max(1, Number(limit) || 20), 100));
    return { threads: rows };
  }

  getThreadDetail({ thread_id, limit = 30, offset = 0 }) {
    const thread = this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(thread_id);
    if (!thread) {
      throw Object.assign(new Error(`Thread not found: ${thread_id}`), { code: 'THREAD_NOT_FOUND' });
    }
    const startOffset = Math.max(0, Number(offset) || 0);
    const maxCount = Math.min(Math.max(1, Number(limit) || 30), 50);
    const rawMessages = this.db
      .prepare('SELECT * FROM thread_messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?')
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
      .prepare('SELECT binding_id, bot_slug, provider, provider_session_id, status, turn_count, updated_at FROM provider_sessions WHERE thread_id = ?')
      .all(thread_id);
    return {
      thread,
      messages,
      next_offset: hitLimit ? startOffset + messages.length : null,
      provider_sessions: sessions,
    };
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

    const parentRuns = this.db
      .prepare('SELECT bot_slug FROM task_runs WHERE task_id = ? ORDER BY round_num, run_id')
      .all(parentTaskId);
    const members = [...new Set(parentRuns.map((r) => r.bot_slug))];

    return await this.#executeTaskSubmission(
      {
        prompt,
        thread_id: parentTask.thread_id,
        mode: 'single',
        members: members.length > 0 ? members : ['@codex'],
        cwd: parentTask.cwd,
        write_policy: 'readonly',
        wait_seconds: params.wait_seconds ?? 45,
        idempotency_key: params.idempotency_key,
      },
      ctx
    );
  }

  async submitTask(params, ctx) {
    return await this.#executeTaskSubmission(params, ctx);
  }

  async #executeTaskSubmission(params, ctx) {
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

    const members = Array.isArray(params.members) && params.members.length > 0
      ? params.members.map((m) => String(m))
      : ['@codex'];
    if (members.length > MAX_MEMBERS_PER_TASK) {
      throw Object.assign(
        new Error(`TOO_MANY_MEMBERS: maximum ${MAX_MEMBERS_PER_TASK} advisors per task (got ${members.length})`),
        { code: 'TOO_MANY_MEMBERS' }
      );
    }
    if (new Set(members).size !== members.length) {
      throw Object.assign(
        new Error('DUPLICATE_TASK_MEMBERS: duplicate advisor/bot slugs in members array are forbidden'),
        { code: 'DUPLICATE_TASK_MEMBERS' }
      );
    }

    const cwd = validateSafeWorkspaceCwd(params.cwd || process.cwd(), this.paths);
    const writePolicy = params.write_policy || 'readonly';
    if (writePolicy !== 'readonly') {
      throw Object.assign(new Error('Phase 1 enforces write_policy="readonly" across external tasks'), {
        code: 'FORBIDDEN_WRITE_POLICY',
      });
    }

    const ephemeral = Boolean(params.ephemeral) || (mode === 'independent' && !params.keep_session && !params.thread_id);
    const timeoutMs = Math.min(Math.max(5000, Number(params.timeout_ms) || 240000), 600000);

    const requestHash = sha256Hex(
      canonicalJson({
        mode,
        members,
        prompt,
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
          ...this.getTaskSnapshot({ task_id: existing.task_id }),
        };
      }
    }

    // Validate bots & adapter readiness before opening write transaction
    const memberBots = [];
    for (const slug of members) {
      const bot = this.builtinBots.get(slug);
      if (!bot) {
        throw Object.assign(new Error(`Unknown bot/advisor "${slug}"`), { code: 'UNKNOWN_BOT' });
      }
      const adapter = this.adapters.get(bot.provider);
      const caps = adapter?.getCapabilities();
      if (!adapter || !caps?.available) {
        throw Object.assign(
          new Error(`PROVIDER_UNAVAILABLE: provider "${bot.provider}" is missing or failed flag verification`),
          { code: 'PROVIDER_UNAVAILABLE' }
        );
      }
      memberBots.push({ bot, adapter });
    }

    const now = Date.now();
    const taskId = `tsk_${randomUUID().slice(0, 12)}`;
    const runRecords = [];
    const newlyReservedTurnKeys = [];
    const newlyReservedLockKeys = [];
    let thread;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      // Global concurrency quota check
      const activeCountRow = this.db
        .prepare("SELECT COUNT(*) as count FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
        .get();
      if ((activeCountRow?.count || 0) + memberBots.length > MAX_CONCURRENT_ACTIVE_RUNS) {
        throw Object.assign(
          new Error(`CONCURRENCY_LIMIT_EXCEEDED: active runs limit (${MAX_CONCURRENT_ACTIVE_RUNS}) reached`),
          { code: 'CONCURRENCY_LIMIT_EXCEEDED' }
        );
      }

      // Resolve or create logical Thread (with ownership enforcement!)
      thread = this.createOrGetThread(
        {
          thread_id: params.thread_id,
          title: params.title || prompt.slice(0, 80),
          owner_type: members.length > 1 ? 'group' : 'adhoc',
          owner_slug: members.join(','),
          default_cwd: cwd,
        },
        ctx
      );

      // Atomic (thread_id, bot_slug) & Provider Session mutex check INSIDE BEGIN IMMEDIATE!
      const resolvedRuns = [];
      for (const { bot, adapter } of memberBots) {
        let resumeSessionId = null;
        let turnKey = null;
        let lockKey = null;

        if (mode !== 'independent') {
          turnKey = `${thread.thread_id}::${bot.slug}`;
          const activeTurnInDb = this.db
            .prepare(`
              SELECT 1 FROM task_runs tr
              JOIN tasks t ON t.task_id = tr.task_id
              WHERE t.thread_id = ? AND tr.bot_slug = ? AND t.mode != 'independent'
                AND tr.status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')
              LIMIT 1
            `)
            .get(thread.thread_id, bot.slug);
          if (this.activeThreadBotTurns.has(turnKey) || activeTurnInDb) {
            throw Object.assign(
              new Error(`PROVIDER_SESSION_BUSY: (${thread.thread_id}, ${bot.slug}) already has an in-flight stateful turn`),
              { code: 'PROVIDER_SESSION_BUSY' }
            );
          }

          const activeBinding = this.db
            .prepare("SELECT provider_session_id FROM provider_sessions WHERE thread_id = ? AND bot_slug = ? AND status = 'ACTIVE'")
            .get(thread.thread_id, bot.slug);
          if (activeBinding) {
            resumeSessionId = activeBinding.provider_session_id;
            lockKey = `${bot.provider}:${resumeSessionId}`;
            const dbBusy = this.db
              .prepare("SELECT 1 FROM task_runs WHERE provider = ? AND provider_session_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
              .get(bot.provider, resumeSessionId);
            if (this.activeProviderSessions.has(lockKey) || dbBusy) {
              throw Object.assign(
                new Error(`PROVIDER_SESSION_BUSY: session ${resumeSessionId} for ${bot.slug} already has an active turn`),
                { code: 'PROVIDER_SESSION_BUSY' }
              );
            }
          }
        }
        resolvedRuns.push({ bot, adapter, resumeSessionId, turnKey, lockKey });
      }

      this.db
        .prepare(`
          INSERT INTO tasks
            (task_id, thread_id, mode, origin, caller_conversation_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?)
        `)
        .run(
          taskId,
          thread.thread_id,
          mode,
          ctx.origin,
          ctx.conversationId,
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
              (run_id, task_id, round_num, bot_slug, provider, attempt_id, status, stage, resumed_from_session_id, provider_session_id, meta_path, events_path, receipt_path, updated_at)
            VALUES (?, ?, 1, ?, ?, ?, 'SPAWNING', 'spawning', ?, ?, ?, ?, ?, ?)
          `)
          .run(
            runId,
            taskId,
            item.bot.slug,
            item.bot.provider,
            attemptId,
            item.resumeSessionId,
            item.resumeSessionId,
            rec.metaPath,
            rec.eventsPath,
            rec.receiptPath,
            now
          );
        if (item.turnKey) {
          this.activeThreadBotTurns.add(item.turnKey);
          newlyReservedTurnKeys.push(item.turnKey);
        }
        if (item.lockKey) {
          this.activeProviderSessions.add(item.lockKey);
          newlyReservedLockKeys.push(item.lockKey);
        }
        runRecords.push(rec);
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      for (const tk of newlyReservedTurnKeys) this.activeThreadBotTurns.delete(tk);
      for (const lk of newlyReservedLockKeys) this.activeProviderSessions.delete(lk);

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
          return { deduplicated: true, ...this.getTaskSnapshot({ task_id: existing.task_id }) };
        }
      }
      throw err;
    }

    for (const rec of runRecords) {
      this.#launchSupervisorForRun({ taskId, prompt, cwd, writePolicy, ephemeral, timeoutMs, rec });
    }

    const waitSec = Math.min(Math.max(0, Number(params.wait_seconds ?? 45)), 90);
    if (waitSec > 0) {
      await this.waitForTask(taskId, waitSec * 1000);
    }

    return {
      deduplicated: false,
      ...this.getTaskSnapshot({ task_id: taskId }),
    };
  }

  #releaseRunLocks({ runId, lockKey, turnKey, runTmpDir }) {
    this.activeSupervisors.delete(runId);
    this.eventCursors.delete(runId);
    if (lockKey) this.activeProviderSessions.delete(lockKey);
    if (turnKey) this.activeThreadBotTurns.delete(turnKey);
    if (runTmpDir) {
      try { rmSync(runTmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  #failRunOnStartupError({ taskId, runId, attemptId, lockKey, turnKey, runTmpDir, error }) {
    this.#releaseRunLocks({ runId, lockKey, turnKey, runTmpDir });
    if (!this.db) return;
    const now = Date.now();
    let parentStatus = null;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          UPDATE task_runs
          SET status = 'FAILED', stage = 'failed',
              error_message = ?,
              updated_at = ?, finished_at = ?
          WHERE run_id = ? AND attempt_id = ? AND status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED')
        `)
        .run(`Supervisor startup error: ${String(error?.message || error).slice(0, 400)}`, now, now, runId, attemptId);
      parentStatus = this.#recomputeParentTaskStatusInTx(taskId, now);
      this.db.exec('COMMIT;');
    } catch {
      try { this.db.exec('ROLLBACK;'); } catch {}
    }
    this.#notifyWaitersIfTerminal(taskId, parentStatus);
  }

  #launchSupervisorForRun({ taskId, prompt, cwd, writePolicy, ephemeral, timeoutMs, rec }) {
    const { runId, attemptId, bot, adapter, resumeSessionId, lockKey, turnKey, metaPath, eventsPath, receiptPath } = rec;
    const runTmpDir = join(this.paths.tmpDir, `${runId}_${attemptId}`);

    let invocation;
    let sup;
    try {
      invocation = adapter.buildInvocation({
        prompt,
        cwd,
        writePolicy,
        resumeSessionId,
        ephemeral,
        systemPreamble: resumeSessionId ? '' : bot.soul,
      });

      sup = spawn(
        process.execPath,
        ['--no-warnings', SUPERVISOR_SCRIPT, `--run-id=${runId}`, `--attempt-id=${attemptId}`],
        {
          cwd,
          detached: true,
          stdio: ['pipe', 'ignore', 'ignore'],
        }
      );
    } catch (launchErr) {
      this.#failRunOnStartupError({ taskId, runId, attemptId, lockKey, turnKey, runTmpDir, error: launchErr });
      return;
    }

    const startedAt = Date.now();
    this.db
      .prepare(`
        UPDATE task_runs
        SET status = 'RUNNING', stage = 'starting', supervisor_pid = ?, started_at = ?, updated_at = ?
        WHERE run_id = ? AND attempt_id = ? AND status = 'SPAWNING'
      `)
      .run(sup.pid || null, startedAt, startedAt, runId, attemptId);

    this.activeSupervisors.set(runId, { child: sup, attemptId, lockKey, turnKey, runTmpDir });

    let settled = false;
    sup.on('error', (err) => {
      if (settled) return;
      settled = true;
      this.#failRunOnStartupError({ taskId, runId, attemptId, lockKey, turnKey, runTmpDir, error: err });
    });

    sup.on('close', () => {
      if (settled) return;
      settled = true;
      this.#releaseRunLocks({ runId, lockKey, turnKey, runTmpDir });
      try {
        this.#finalizeRunFromReceipt({ taskId, runId, attemptId, provider: bot.provider, eventsPath, receiptPath });
      } catch (finErr) {
        this.#failRunOnStartupError({
          taskId,
          runId,
          attemptId,
          lockKey: null,
          turnKey: null,
          runTmpDir: null,
          error: finErr,
        });
      }
    });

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
      runTmpDir,
      metaPath,
      eventsPath,
      receiptPath,
      receiptHmacKey: this.receiptKey,
      timeoutMs,
    };

    try {
      sup.stdin.on('error', () => {});
      sup.stdin.end(JSON.stringify(payload));
      sup.unref();
    } catch (writeErr) {
      if (!settled) {
        settled = true;
        this.#failRunOnStartupError({ taskId, runId, attemptId, lockKey, turnKey, runTmpDir, error: writeErr });
      }
    }
  }

  #finalizeRunFromReceipt({ taskId, runId, attemptId, provider, eventsPath, receiptPath }) {
    if (!this.db) return;
    const current = this.db
      .prepare('SELECT status FROM task_runs WHERE run_id = ? AND attempt_id = ?')
      .get(runId, attemptId);
    if (!current || TERMINAL_RUN_STATES.has(current.status)) {
      return;
    }

    const parsed = this.#parseFullEventsFile(provider, eventsPath);
    const check = this.#verifyReceiptAndEvents({ receiptPath, eventsPath, taskId, runId, attemptId });
    this.#commitRunTerminalAndParent({ taskId, runId, attemptId, parsed, check });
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
    return await this.#performTaskCancellation(targetTask);
  }

  async cancelTaskFromUi({ task_id, ui_cancel_token }) {
    if (!task_id || typeof task_id !== 'string') {
      throw Object.assign(new Error('cancel_task_ui requires task_id'), { code: 'INVALID_PARAMS' });
    }
    const expected = this.#computeUiCancelToken(task_id);
    if (!verifySecretConstantTime(ui_cancel_token, expected)) {
      throw Object.assign(new Error('INVALID_UI_CAPABILITY_TOKEN: unauthorized UI cancel request'), {
        code: 'INVALID_UI_CAPABILITY_TOKEN',
      });
    }
    const targetTask = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(task_id);
    if (!targetTask) {
      throw Object.assign(new Error(`Task not found: ${task_id}`), { code: 'TASK_NOT_FOUND' });
    }
    return await this.#performTaskCancellation(targetTask);
  }

  async #performTaskCancellation(targetTask) {
    if (TERMINAL_TASK_STATES.has(targetTask.status)) {
      // Idempotent no-op when already terminal! Never re-triggers terminal side effects.
      return this.getTaskSnapshot({ task_id: targetTask.task_id });
    }

    const runs = this.db
      .prepare("SELECT * FROM task_runs WHERE task_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING')")
      .all(targetTask.task_id);

    for (const r of runs) {
      const meta = this.#readRunMeta(r.meta_path, r.attempt_id);
      const supPid = r.supervisor_pid || meta?.supervisor_pid || null;
      const supLstart = meta?.supervisor_lstart || null;
      const pgid = r.worker_pgid || meta?.worker_pgid || null;
      const workerLstart = meta?.worker_lstart || null;

      await fenceWorkerProcesses({
        supervisorPid: supPid,
        supervisorLstart: supLstart,
        workerPgid: pgid,
        workerLstart,
        attemptId: r.attempt_id,
      });

      const active = this.activeSupervisors.get(r.run_id);
      if (active) {
        this.#releaseRunLocks({
          runId: r.run_id,
          lockKey: active.lockKey,
          turnKey: active.turnKey,
          runTmpDir: active.runTmpDir,
        });
      }
    }

    const now = Date.now();
    let parentStatus = null;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const r of runs) {
        this.db
          .prepare(`
            UPDATE task_runs
            SET status = 'CANCELLED', stage = 'cancelled', error_message = 'Cancelled', updated_at = ?, finished_at = ?
            WHERE run_id = ? AND attempt_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING')
          `)
          .run(now, now, r.run_id, r.attempt_id);
      }
      parentStatus = this.#recomputeParentTaskStatusInTx(targetTask.task_id, now);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }

    this.#notifyWaitersIfTerminal(targetTask.task_id, parentStatus);
    return this.getTaskSnapshot({ task_id: targetTask.task_id });
  }

  getTaskSnapshot({ task_id, preview_chars = 4000 }, { skipSync = false } = {}) {
    if (!skipSync) {
      this.#syncActiveRunEvents();
    }
    const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(task_id);
    if (!task) {
      throw Object.assign(new Error(`Task not found: ${task_id}`), { code: 'TASK_NOT_FOUND' });
    }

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

    return {
      task_id: task.task_id,
      thread_id: task.thread_id,
      mode: task.mode,
      origin: task.origin,
      cwd: task.cwd,
      status: task.status,
      write_policy: task.write_policy,
      ui_cancel_token: TERMINAL_TASK_STATES.has(task.status) ? null : this.#computeUiCancelToken(task.task_id),
      created_at: task.created_at,
      updated_at: task.updated_at,
      finished_at: task.finished_at,
      runs,
    };
  }

  getRunOutputPage({ run_id, offset = 0, limit = 16000 }) {
    const row = this.db
      .prepare('SELECT run_id, task_id, bot_slug, status, result_text, error_message FROM task_runs WHERE run_id = ?')
      .get(run_id);
    if (!row) {
      throw Object.assign(new Error(`TaskRun not found: ${run_id}`), { code: 'RUN_NOT_FOUND' });
    }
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

  listTasks({ limit = 20, status = null } = {}) {
    this.#syncActiveRunEvents();
    const cap = Math.min(Math.max(1, Number(limit) || 20), 50);
    const tasks = status
      ? this.db.prepare('SELECT task_id FROM tasks WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, cap)
      : this.db.prepare('SELECT task_id FROM tasks ORDER BY created_at DESC LIMIT ?').all(cap);
    return {
      tasks: tasks.map((t) => this.getTaskSnapshot({ task_id: t.task_id, preview_chars: 600 }, { skipSync: true })),
    };
  }

  getWorkbenchOverview() {
    const { agents } = this.listAgents();
    const { tasks } = this.listTasks({ limit: 12 });
    const { threads } = this.listThreads({ limit: 10 });
    const inbox = this.db
      .prepare('SELECT inbox_id, bot_slug, task_id, thread_id, severity, unread, title, summary, created_at FROM bot_inbox ORDER BY created_at DESC LIMIT 20')
      .all();
    const outboxStats = this.db
      .prepare('SELECT status, COUNT(*) as count FROM delivery_outbox GROUP BY status')
      .all();
    return {
      hub_pid: process.pid,
      boot_id: this.lock.bootId,
      agents,
      recent_tasks: tasks,
      recent_threads: threads,
      inbox,
      outbox_stats: outboxStats,
    };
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

    // 2. Read-only queries permitted for both `mcp_server` and `local_admin`
    switch (method) {
      case 'ping':
        return { ok: true, pid: process.pid, boot_id: this.lock.bootId, role: callerRole };
      case 'list_agents':
        return this.listAgents();
      case 'get_task':
        if (params.wait_seconds && Number(params.wait_seconds) > 0) {
          await this.waitForTask(params.task_id, Math.min(Number(params.wait_seconds), 90) * 1000);
        }
        return this.getTaskSnapshot(params);
      case 'get_run_page':
        return this.getRunOutputPage(params);
      case 'list_tasks':
        return this.listTasks(params);
      case 'list_threads':
        return this.listThreads(params);
      case 'get_thread':
        return this.getThreadDetail(params);
      case 'workbench_overview':
        return this.getWorkbenchOverview();
    }

    // 3. Privileged admin-only methods
    if (method === 'mark_system_delivery') {
      if (callerRole !== 'local_admin') {
        throw Object.assign(new Error('Only local_admin can mark system delivery windows'), {
          code: 'FORBIDDEN_ROLE',
        });
      }
      return this.markSystemDeliveryWindow(params);
    }

    if (method === 'mint_ticket') {
      throw Object.assign(new Error(`Role "${callerRole}" is forbidden from minting hook tickets`), {
        code: 'FORBIDDEN_ROLE',
      });
    }

    // 4. UI-capability guarded task cancel (requires valid per-task HMAC ui_cancel_token)
    if (method === 'cancel_task_ui') {
      if (callerRole !== 'mcp_server' && callerRole !== 'local_admin') {
        throw Object.assign(new Error('Unauthorized caller role for cancel_task_ui'), { code: 'FORBIDDEN_ROLE' });
      }
      return await this.cancelTaskFromUi(params);
    }

    // 5. Ticket-bound mutating operations
    if (method === 'submit_task') {
      const ctx = this.#buildAuthorizedMutatingContext(callerRole, 'submit_task', null, params);
      return await this.submitTask(params, ctx);
    }
    if (method === 'followup_task') {
      const ctx = this.#buildAuthorizedMutatingContext(callerRole, 'followup_task', params.task_id, params);
      return await this.followupTask(params, ctx);
    }
    if (method === 'cancel_task') {
      const ctx = this.#buildAuthorizedMutatingContext(callerRole, 'cancel_task', params.task_id, params);
      return await this.cancelTask(params, ctx);
    }
    if (method === 'create_thread') {
      const ctx = this.#buildAuthorizedMutatingContext(callerRole, 'create_thread', null, params);
      return this.createOrGetThread(params, ctx);
    }

    throw Object.assign(new Error(`Unknown Hub RPC method: ${method}`), { code: 'UNKNOWN_METHOD' });
  }
}
