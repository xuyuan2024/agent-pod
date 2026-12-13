import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import {
  existsSync, readFileSync, writeFileSync, unlinkSync, chmodSync, mkdirSync, rmSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { resolveDataPaths } from './config.mjs';
import { ExclusiveHubLock } from './lock.mjs';
import { openStateDb } from './db.mjs';
import {
  loadOrCreateSecret, verifySecretConstantTime, canonicalJson, sha256Hex, verifySupervisorReceipt,
} from './crypto.mjs';
import { CodexAdapter } from './adapters/codex.mjs';
import { MockAdapter } from './adapters/mock.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_SCRIPT = join(__dirname, 'supervisor.mjs');
const MAX_SOCKET_FRAME_BYTES = 4 * 1024 * 1024;
const TERMINAL_TASK_STATES = new Set(['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED']);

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

function isExpectedWorkerProcess(pid) {
  if (!isPidAlive(pid)) return false;
  try {
    const cmdline = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 1500,
    }).trim();
    return (
      cmdline.includes('supervisor.mjs') ||
      cmdline.includes('codex') ||
      cmdline.includes('node')
    );
  } catch {
    return false;
  }
}

async function fenceWorkerProcesses({ supervisorPid, workerPgid }) {
  if (workerPgid && workerPgid > 0 && isPgidAlive(workerPgid)) {
    try { process.kill(-workerPgid, 'SIGTERM'); } catch {}
  }
  if (supervisorPid && supervisorPid > 0 && isExpectedWorkerProcess(supervisorPid)) {
    try { process.kill(supervisorPid, 'SIGTERM'); } catch {}
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const pgAlive = workerPgid ? isPgidAlive(workerPgid) : false;
    const supAlive = supervisorPid ? isPidAlive(supervisorPid) : false;
    if (!pgAlive && !supAlive) return;
    await new Promise((r) => setTimeout(r, 75));
  }
  if (workerPgid && workerPgid > 0 && isPgidAlive(workerPgid)) {
    try { process.kill(-workerPgid, 'SIGKILL'); } catch {}
  }
  if (supervisorPid && supervisorPid > 0 && isExpectedWorkerProcess(supervisorPid)) {
    try { process.kill(supervisorPid, 'SIGKILL'); } catch {}
  }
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
    this.authToken = null;
    this.receiptKey = null;
    this.adapters = new Map();
    this.adapters.set('codex', new CodexAdapter());
    if (enableTestMock) {
      this.adapters.set('mock', new MockAdapter());
    }

    // Built-in ephemeral advisor definitions (allows zero-setup consultation)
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
    }

    this.taskWaiters = new Map(); // task_id -> Set<() => void>
    this.activeSupervisors = new Map(); // run_id -> { child, attemptId }
    this.activeProviderSessions = new Set(); // `${provider}:${uuid}` mutex
    this.systemDeliveryConversations = new Map(); // convId -> expiresAtMs
    this.progressPoller = null;
  }

  async start() {
    // 1. MUST acquire OS-level exclusive fcntl lock FIRST before touching socket or DB!
    const lockRes = this.lock.tryAcquire();
    if (!lockRes.acquired) {
      const err = new Error(`Hub singleton lock denied: ${lockRes.reason}`);
      err.code = 'HUB_ALREADY_RUNNING';
      throw err;
    }

    this.authToken = loadOrCreateSecret(this.paths.tokenPath, 32);
    this.receiptKey = loadOrCreateSecret(this.paths.receiptKeyPath, 32);
    this.db = openStateDb(this.paths.dbPath);

    // 2. Recover any residual SPAWNING / RUNNING / RECOVERING tasks before accepting traffic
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

  async recoverInFlightTasks() {
    // Include RECOVERING so a crash mid-recovery is also cleanly converged on next boot!
    const residuals = this.db
      .prepare("SELECT * FROM task_runs WHERE status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING')")
      .all();

    const affectedTasks = new Set();
    for (const run of residuals) {
      affectedTasks.add(run.task_id);
      this.db
        .prepare("UPDATE task_runs SET status = 'RECOVERING', stage = 'recovering', updated_at = ? WHERE run_id = ? AND attempt_id = ?")
        .run(Date.now(), run.run_id, run.attempt_id);

      let supPid = run.supervisor_pid;
      let pgid = run.worker_pgid;
      if (run.meta_path && existsSync(run.meta_path)) {
        try {
          const meta = JSON.parse(readFileSync(run.meta_path, 'utf8'));
          if (meta.attempt_id === run.attempt_id) {
            supPid = supPid || meta.supervisor_pid;
            pgid = pgid || meta.worker_pgid;
          }
        } catch {}
      }

      const wasStillRunningAtBoot =
        Boolean(supPid && isExpectedWorkerProcess(supPid)) ||
        Boolean(pgid && isPgidAlive(pgid));

      // Always fence any surviving orphan worker processes FIRST!
      await fenceWorkerProcesses({ supervisorPid: supPid, workerPgid: pgid });

      // Salvage events progress (never trusting text for status!)
      const parsed = this.#parseEventsFile(run.provider, run.events_path);

      // Only trust a completion receipt if the supervisor & worker PGID had ALREADY exited cleanly
      // before startup fencing; if startup recovery had to kill a live orphan, it is strictly INTERRUPTED.
      let validReceipt = null;
      if (!wasStillRunningAtBoot && run.receipt_path && existsSync(run.receipt_path)) {
        try {
          const candidate = JSON.parse(readFileSync(run.receipt_path, 'utf8'));
          if (
            verifySupervisorReceipt(this.receiptKey, candidate) &&
            candidate.task_id === run.task_id &&
            candidate.run_id === run.run_id &&
            candidate.attempt_id === run.attempt_id
          ) {
            validReceipt = candidate;
          }
        } catch {}
      }

      const now = Date.now();
      if (validReceipt) {
        const finalStatus =
          validReceipt.cancelled
            ? 'CANCELLED'
            : !validReceipt.timed_out && validReceipt.exit_code === 0
              ? 'SUCCEEDED'
              : 'FAILED';
        const errMsg =
          finalStatus === 'SUCCEEDED'
            ? null
            : validReceipt.timed_out
              ? 'Timed out'
              : validReceipt.cancelled
                ? 'Cancelled'
                : `Exit code ${validReceipt.exit_code}: ${(validReceipt.stderr_tail || '').slice(0, 300)}`;
        this.db
          .prepare(`
            UPDATE task_runs
            SET status = ?, stage = ?, provider_session_id = COALESCE(?, provider_session_id),
                result_text = COALESCE(?, result_text), error_message = ?, tool_call_count = ?,
                updated_at = ?, finished_at = ?
            WHERE run_id = ? AND attempt_id = ?
          `)
          .run(
            finalStatus,
            finalStatus.toLowerCase(),
            parsed.providerSessionId || null,
            parsed.lastMessage || null,
            errMsg,
            parsed.toolCalls,
            now,
            validReceipt.finished_at || now,
            run.run_id,
            run.attempt_id
          );
      } else {
        this.db
          .prepare(`
            UPDATE task_runs
            SET status = 'INTERRUPTED', stage = 'interrupted',
                provider_session_id = COALESCE(?, provider_session_id),
                result_text = COALESCE(?, result_text),
                error_message = 'Hub restarted before trusted supervisor receipt was committed; orphan worker fenced.',
                tool_call_count = ?, updated_at = ?, finished_at = ?
            WHERE run_id = ? AND attempt_id = ?
          `)
          .run(
            parsed.providerSessionId || null,
            parsed.lastMessage || null,
            parsed.toolCalls,
            now,
            now,
            run.run_id,
            run.attempt_id
          );
      }
    }

    // Also include any parent tasks stuck in RUNNING/RECOVERING
    const stuckParentTasks = this.db
      .prepare("SELECT task_id FROM tasks WHERE status IN ('QUEUED', 'RUNNING', 'RECOVERING')")
      .all();
    for (const t of stuckParentTasks) affectedTasks.add(t.task_id);

    for (const taskId of affectedTasks) {
      this.#recomputeParentTaskStatus(taskId);
    }
  }

  #parseEventsFile(providerId, eventsPath) {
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

  #syncActiveRunEvents() {
    for (const [runId, active] of this.activeSupervisors.entries()) {
      const row = this.db
        .prepare('SELECT provider, events_path, meta_path, supervisor_pid, worker_pgid FROM task_runs WHERE run_id = ? AND attempt_id = ?')
        .get(runId, active.attemptId);
      if (!row) continue;

      let pgid = row.worker_pgid;
      if (!pgid && row.meta_path && existsSync(row.meta_path)) {
        try {
          const m = JSON.parse(readFileSync(row.meta_path, 'utf8'));
          if (m.attempt_id === active.attemptId && m.worker_pgid) pgid = m.worker_pgid;
        } catch {}
      }

      const parsed = this.#parseEventsFile(row.provider, row.events_path);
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

  #recomputeParentTaskStatus(taskId) {
    const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!task) return null;
    const runs = this.db.prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY round_num, run_id').all(taskId);

    const anyActive = runs.some((r) => ['QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING'].includes(r.status));
    let nextStatus = 'RUNNING';
    if (!anyActive) {
      const counts = { SUCCEEDED: 0, FAILED: 0, CANCELLED: 0, INTERRUPTED: 0 };
      for (const r of runs) counts[r.status] = (counts[r.status] || 0) + 1;

      if (counts.INTERRUPTED > 0 && counts.SUCCEEDED === 0) nextStatus = 'INTERRUPTED';
      else if (counts.SUCCEEDED === runs.length && runs.length > 0) nextStatus = 'SUCCEEDED';
      else if (counts.CANCELLED === runs.length && runs.length > 0) nextStatus = 'CANCELLED';
      else if (counts.SUCCEEDED > 0) nextStatus = 'PARTIAL';
      else if (counts.INTERRUPTED > 0) nextStatus = 'INTERRUPTED';
      else nextStatus = 'FAILED';
    }

    const now = Date.now();
    const isTerminal = TERMINAL_TASK_STATES.has(nextStatus);

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          UPDATE tasks
          SET status = ?, updated_at = ?, finished_at = CASE WHEN ? THEN COALESCE(finished_at, ?) ELSE NULL END
          WHERE task_id = ?
        `)
        .run(nextStatus, now, isTerminal ? 1 : 0, now, taskId);

      if (isTerminal) {
        // Persist successful provider session bindings & thread messages + transactional delivery_outbox
        for (const r of runs) {
          if (r.status === 'SUCCEEDED' && r.provider_session_id && task.mode !== 'independent') {
            this.#bindProviderSession({
              threadId: task.thread_id,
              botSlug: r.bot_slug,
              provider: r.provider,
              providerSessionId: r.provider_session_id,
              now,
            });
          }
          if (r.result_text) {
            const msgId = `msg_${r.run_id}`;
            this.db
              .prepare(`
                INSERT OR IGNORE INTO thread_messages (message_id, thread_id, task_id, run_id, role, author_slug, content, created_at)
                VALUES (?, ?, ?, ?, 'bot', ?, ?, ?)
              `)
              .run(msgId, task.thread_id, task.task_id, r.run_id, r.bot_slug, r.result_text, now);
          }
        }

        // Write durable delivery_outbox entry in the exact same transaction (auto-wakeup OFF by default -> inbox_only)
        const deliveryId = `dlv_${task.task_id}`;
        this.db
          .prepare(`
            INSERT OR IGNORE INTO delivery_outbox
              (delivery_id, task_id, target_conversation_id, channel, origin, status, payload_json, created_at, updated_at)
            VALUES (?, ?, ?, 'inbox_only', ?, 'PENDING', ?, ?, ?)
          `)
          .run(
            deliveryId,
            task.task_id,
            task.caller_conversation_id || null,
            task.origin,
            JSON.stringify({ event: 'TASK_SETTLED', task_id: task.task_id, status: nextStatus }),
            now,
            now
          );
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }

    if (isTerminal) {
      const waiters = this.taskWaiters.get(taskId);
      if (waiters) {
        this.taskWaiters.delete(taskId);
        for (const fn of waiters) fn();
      }
    }
    return nextStatus;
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

    // Rotate any older ACTIVE binding for this (threadId, botSlug)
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

  // --- Public RPC Handlers ---

  listAgents() {
    const list = [];
    for (const adapter of this.adapters.values()) {
      list.push(adapter.getCapabilities());
    }
    return { agents: list };
  }

  mintHookTicket({ conversation_id, tool_call_id, tool_name }) {
    if (!conversation_id || !tool_call_id || !tool_name) {
      throw new Error('mintHookTicket requires conversation_id, tool_call_id, and tool_name');
    }
    const now = Date.now();
    const deliveryExpiry = this.systemDeliveryConversations.get(conversation_id);
    if (deliveryExpiry && deliveryExpiry > now) {
      return {
        allow: false,
        reason: `Blocked re-entrant dispatch from system_delivery turn in conversation ${conversation_id}`,
      };
    }

    const ticketId = `tkt_${randomUUID()}`;
    this.db
      .prepare(`
        INSERT INTO hook_tickets (ticket_id, conversation_id, tool_call_id, tool_name, origin, expires_at, created_at)
        VALUES (?, ?, ?, ?, 'user_request', ?, ?)
      `)
      .run(ticketId, conversation_id, tool_call_id, tool_name, now + 60000, now);

    return { allow: true, ticket_id: ticketId, conversation_id };
  }

  markSystemDeliveryWindow({ conversation_id, duration_ms = 30000 }) {
    this.systemDeliveryConversations.set(conversation_id, Date.now() + duration_ms);
    return { ok: true };
  }

  #resolveExecutionContext({ ticketId, surface = 'mcp_model', explicitOrigin = null }) {
    if (surface === 'app_ui') {
      return { origin: 'app_ui', conversationId: null, authenticatedByHook: false };
    }
    if (ticketId) {
      const now = Date.now();
      const row = this.db
        .prepare('SELECT * FROM hook_tickets WHERE ticket_id = ?')
        .get(ticketId);
      if (!row) {
        const err = new Error('INVALID_HOOK_TICKET');
        err.code = 'INVALID_HOOK_TICKET';
        throw err;
      }
      if (row.consumed_at !== null) {
        const err = new Error('REPLAYED_HOOK_TICKET');
        err.code = 'REPLAYED_HOOK_TICKET';
        throw err;
      }
      if (row.expires_at < now) {
        const err = new Error('EXPIRED_HOOK_TICKET');
        err.code = 'EXPIRED_HOOK_TICKET';
        throw err;
      }
      this.db
        .prepare('UPDATE hook_tickets SET consumed_at = ? WHERE ticket_id = ? AND consumed_at IS NULL')
        .run(now, ticketId);

      const deliveryExpiry = this.systemDeliveryConversations.get(row.conversation_id);
      if (deliveryExpiry && deliveryExpiry > now) {
        const err = new Error('FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY');
        err.code = 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY';
        throw err;
      }
      return {
        origin: row.origin,
        conversationId: row.conversation_id,
        authenticatedByHook: true,
      };
    }

    if (explicitOrigin === 'system_delivery') {
      const err = new Error('FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY');
      err.code = 'FORBIDDEN_SYSTEM_DELIVERY_REENTRANCY';
      throw err;
    }

    if (surface === 'mcp_model' && this.requireHookTicket) {
      const err = new Error('MISSING_HOOK_TICKET: Mutating MCP request rejected (missing trusted PreToolUse ticket; fail-closed)');
      err.code = 'MISSING_HOOK_TICKET';
      throw err;
    }

    return {
      origin: explicitOrigin || 'user_request',
      conversationId: null,
      authenticatedByHook: false,
    };
  }

  createOrGetThread({ thread_id, title, owner_type = 'adhoc', owner_slug = '@codex' }) {
    const now = Date.now();
    if (thread_id) {
      const existing = this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(thread_id);
      if (!existing) throw new Error(`Thread not found: ${thread_id}`);
      return existing;
    }
    const newId = `thr_${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(`
        INSERT INTO threads (thread_id, title, owner_type, owner_slug, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)
      `)
      .run(newId, (title || 'Consultation Thread').slice(0, 160), owner_type, owner_slug, now, now);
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
    if (!thread) throw new Error(`Thread not found: ${thread_id}`);
    const messages = this.db
      .prepare('SELECT * FROM thread_messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?')
      .all(thread_id, Math.min(Number(limit) || 30, 50), Math.max(0, Number(offset) || 0));
    const sessions = this.db
      .prepare('SELECT binding_id, bot_slug, provider, provider_session_id, status, turn_count, updated_at FROM provider_sessions WHERE thread_id = ?')
      .all(thread_id);
    return { thread, messages, provider_sessions: sessions };
  }

  async submitTask(params, callerMeta = {}) {
    const ctx = this.#resolveExecutionContext({
      ticketId: params._pod_ticket || callerMeta.ticketId,
      surface: callerMeta.surface || 'mcp_model',
      explicitOrigin: params.origin,
    });

    if (ctx.origin === 'app_ui' || ctx.origin === 'system_delivery') {
      const err = new Error(`Origin "${ctx.origin}" is not authorized to dispatch agent tasks`);
      err.code = 'UNAUTHORIZED_ORIGIN';
      throw err;
    }

    const prompt = String(params.prompt || '').trim();
    if (!prompt) throw new Error('submitTask requires a non-empty prompt');

    const mode = params.mode || 'independent';
    if (!['single', 'independent'].includes(mode)) {
      throw new Error(`Phase 1 supports mode="single" or "independent" (got "${mode}")`);
    }

    const members = Array.isArray(params.members) && params.members.length > 0
      ? params.members
      : ['@codex'];
    const cwd = params.cwd || process.cwd();
    const writePolicy = params.write_policy || 'readonly';
    if (writePolicy !== 'readonly') {
      throw new Error('Phase 1 enforces write_policy="readonly" across external tasks');
    }

    const requestHash = sha256Hex(
      canonicalJson({
        mode,
        members,
        prompt,
        cwd,
        thread_id: params.thread_id || null,
        write_policy: writePolicy,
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
          const err = new Error(`IDEMPOTENCY_CONFLICT: key "${idemKey}" already used with a different request payload`);
          err.code = 'IDEMPOTENCY_CONFLICT';
          throw err;
        }
        return {
          deduplicated: true,
          ...this.getTaskSnapshot({ task_id: existing.task_id }),
        };
      }
    }

    // Resolve bots & adapters + check Provider Session mutex BEFORE creating task rows
    const resolvedRuns = [];
    for (const slug of members) {
      const bot = this.builtinBots.get(slug);
      if (!bot) throw new Error(`Unknown bot/advisor "${slug}"`);
      const adapter = this.adapters.get(bot.provider);
      if (!adapter) throw new Error(`Provider "${bot.provider}" is not available`);

      let resumeSessionId = null;
      if (params.thread_id && mode !== 'independent') {
        const activeBinding = this.db
          .prepare("SELECT provider_session_id FROM provider_sessions WHERE thread_id = ? AND bot_slug = ? AND status = 'ACTIVE'")
          .get(params.thread_id, bot.slug);
        if (activeBinding) {
          resumeSessionId = activeBinding.provider_session_id;
          const lockKey = `${bot.provider}:${resumeSessionId}`;
          const dbBusy = this.db
            .prepare("SELECT 1 FROM task_runs WHERE provider = ? AND provider_session_id = ? AND status IN ('SPAWNING', 'RUNNING')")
            .get(bot.provider, resumeSessionId);
          if (this.activeProviderSessions.has(lockKey) || dbBusy) {
            const err = new Error(`PROVIDER_SESSION_BUSY: session ${resumeSessionId} for ${bot.slug} already has an active turn`);
            err.code = 'PROVIDER_SESSION_BUSY';
            throw err;
          }
        }
      }
      resolvedRuns.push({ bot, adapter, resumeSessionId });
    }

    const thread = this.createOrGetThread({
      thread_id: params.thread_id,
      title: params.title || prompt.slice(0, 80),
      owner_type: members.length > 1 ? 'group' : 'adhoc',
      owner_slug: members.join(','),
    });

    const now = Date.now();
    const taskId = `tsk_${randomUUID().slice(0, 12)}`;
    const ephemeral = Boolean(params.ephemeral) || (mode === 'independent' && !params.keep_session && !params.thread_id);
    const timeoutMs = Math.min(Math.max(5000, Number(params.timeout_ms) || 240000), 600000);

    const runRecords = [];
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          INSERT INTO tasks
            (task_id, thread_id, mode, origin, caller_conversation_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?)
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
          INSERT INTO thread_messages (message_id, thread_id, task_id, role, author_slug, content, created_at)
          VALUES (?, ?, ?, 'user', 'owner', ?, ?)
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
        runRecords.push(rec);
      }

      this.db.prepare("UPDATE tasks SET status = 'RUNNING', updated_at = ? WHERE task_id = ?").run(now, taskId);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      if (idemKey && String(err?.message || '').includes('UNIQUE')) {
        const existing = this.db
          .prepare('SELECT task_id FROM tasks WHERE idempotency_scope = ? AND idempotency_key = ?')
          .get(idemScope, idemKey);
        if (existing) {
          return { deduplicated: true, ...this.getTaskSnapshot({ task_id: existing.task_id }) };
        }
      }
      throw err;
    }

    // Spawn isolated supervisor for each TaskRun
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

  #launchSupervisorForRun({ taskId, prompt, cwd, writePolicy, ephemeral, timeoutMs, rec }) {
    const { runId, attemptId, bot, adapter, resumeSessionId, metaPath, eventsPath, receiptPath } = rec;
    const lockKey = resumeSessionId ? `${bot.provider}:${resumeSessionId}` : null;
    if (lockKey) this.activeProviderSessions.add(lockKey);

    const invocation = adapter.buildInvocation({
      prompt,
      cwd,
      writePolicy,
      resumeSessionId,
      ephemeral,
      systemPreamble: resumeSessionId ? '' : bot.soul,
    });

    const runTmpDir = join(this.paths.tmpDir, `${runId}_${attemptId}`);
    const sup = spawn(process.execPath, ['--no-warnings', SUPERVISOR_SCRIPT], {
      cwd,
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });

    const startedAt = Date.now();
    this.db
      .prepare(`
        UPDATE task_runs
        SET status = 'RUNNING', stage = 'starting', supervisor_pid = ?, started_at = ?, updated_at = ?
        WHERE run_id = ? AND attempt_id = ?
      `)
      .run(sup.pid, startedAt, startedAt, runId, attemptId);

    this.activeSupervisors.set(runId, { child: sup, attemptId, lockKey, runTmpDir });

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

    sup.stdin.on('error', () => {});
    sup.stdin.end(JSON.stringify(payload));
    sup.unref();

    sup.on('close', () => {
      this.activeSupervisors.delete(runId);
      if (lockKey) this.activeProviderSessions.delete(lockKey);
      try { rmSync(runTmpDir, { recursive: true, force: true }); } catch {}
      try {
        this.#finalizeRunFromReceipt({ taskId, runId, attemptId, provider: bot.provider, eventsPath, receiptPath });
      } catch {}
    });
  }

  #finalizeRunFromReceipt({ taskId, runId, attemptId, provider, eventsPath, receiptPath }) {
    if (!this.db) return;
    const current = this.db
      .prepare('SELECT status FROM task_runs WHERE run_id = ? AND attempt_id = ?')
      .get(runId, attemptId);
    if (!current || ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(current.status)) {
      return;
    }

    const parsed = this.#parseEventsFile(provider, eventsPath);
    let receipt = null;
    if (existsSync(receiptPath)) {
      try {
        const candidate = JSON.parse(readFileSync(receiptPath, 'utf8'));
        if (
          verifySupervisorReceipt(this.receiptKey, candidate) &&
          candidate.task_id === taskId &&
          candidate.run_id === runId &&
          candidate.attempt_id === attemptId
        ) {
          receipt = candidate;
        }
      } catch {}
    }

    const now = Date.now();
    if (!receipt) {
      this.db
        .prepare(`
          UPDATE task_runs
          SET status = 'INTERRUPTED', stage = 'interrupted',
              provider_session_id = COALESCE(?, provider_session_id),
              result_text = COALESCE(?, result_text),
              error_message = 'Missing or invalid HMAC supervisor receipt on exit',
              tool_call_count = ?, updated_at = ?, finished_at = ?
          WHERE run_id = ? AND attempt_id = ?
        `)
        .run(parsed.providerSessionId, parsed.lastMessage, parsed.toolCalls, now, now, runId, attemptId);
    } else {
      const finalStatus =
        receipt.cancelled
          ? 'CANCELLED'
          : !receipt.timed_out && receipt.exit_code === 0
            ? 'SUCCEEDED'
            : 'FAILED';
      const errMsg =
        finalStatus === 'SUCCEEDED'
          ? null
          : receipt.timed_out
            ? 'Execution timed out'
            : receipt.cancelled
              ? 'Cancelled by user or controller'
              : `Provider exited with code ${receipt.exit_code}: ${(receipt.stderr_tail || parsed.errors.join('; ') || '').slice(0, 400)}`;

      this.db
        .prepare(`
          UPDATE task_runs
          SET status = ?, stage = ?,
              provider_session_id = COALESCE(?, provider_session_id),
              result_text = COALESCE(?, result_text),
              error_message = ?, tool_call_count = ?, updated_at = ?, finished_at = ?
          WHERE run_id = ? AND attempt_id = ?
        `)
        .run(
          finalStatus,
          finalStatus.toLowerCase(),
          parsed.providerSessionId,
          parsed.lastMessage,
          errMsg,
          parsed.toolCalls,
          now,
          receipt.finished_at || now,
          runId,
          attemptId
        );
    }

    this.#recomputeParentTaskStatus(taskId);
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

  async cancelTask(params, callerMeta = {}) {
    const ctx = this.#resolveExecutionContext({
      ticketId: params._pod_ticket || callerMeta.ticketId,
      surface: callerMeta.surface || 'mcp_model',
      explicitOrigin: params.origin,
    });
    if (ctx.origin === 'system_delivery') {
      throw Object.assign(new Error('system_delivery cannot cancel tasks'), { code: 'UNAUTHORIZED_ORIGIN' });
    }
    const { task_id } = params;
    const runs = this.db
      .prepare("SELECT * FROM task_runs WHERE task_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING')")
      .all(task_id);

    for (const r of runs) {
      let pgid = r.worker_pgid;
      if (!pgid && r.meta_path && existsSync(r.meta_path)) {
        try { pgid = JSON.parse(readFileSync(r.meta_path, 'utf8')).worker_pgid; } catch {}
      }
      if (r.supervisor_pid && isPidAlive(r.supervisor_pid)) {
        try { process.kill(r.supervisor_pid, 'SIGTERM'); } catch {}
      }
      await fenceWorkerProcesses({ supervisorPid: r.supervisor_pid, workerPgid: pgid });
      const now = Date.now();
      this.db
        .prepare(`
          UPDATE task_runs
          SET status = 'CANCELLED', stage = 'cancelled', error_message = 'Cancelled', updated_at = ?, finished_at = ?
          WHERE run_id = ? AND attempt_id = ? AND status IN ('QUEUED', 'SPAWNING', 'RUNNING')
        `)
        .run(now, now, r.run_id, r.attempt_id);
    }
    this.#recomputeParentTaskStatus(task_id);
    return this.getTaskSnapshot({ task_id });
  }

  /**
   * Returns a compact task snapshot guaranteed well below MCP Apps' 1 MiB CallToolResult limit.
   * Large outputs are truncated in summary and fetched via getRunOutputPage().
   */
  getTaskSnapshot({ task_id, preview_chars = 4000 }) {
    this.#syncActiveRunEvents();
    const task = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(task_id);
    if (!task) throw new Error(`Task not found: ${task_id}`);

    const maxPreview = Math.min(Math.max(256, Number(preview_chars) || 4000), 32000);
    const runs = this.db
      .prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY round_num, run_id')
      .all(task_id)
      .map((r) => {
        const fullText = r.result_text || '';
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
          elapsed_ms: r.started_at ? ((r.finished_at || Date.now()) - r.started_at) : 0,
          result_preview: fullText.slice(0, maxPreview),
          result_total_chars: fullText.length,
          has_more: fullText.length > maxPreview,
          error_message: r.error_message,
        };
      });

    return {
      task_id: task.task_id,
      thread_id: task.thread_id,
      mode: task.mode,
      origin: task.origin,
      status: task.status,
      write_policy: task.write_policy,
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
    if (!row) throw new Error(`TaskRun not found: ${run_id}`);
    const full = row.result_text || '';
    const start = Math.max(0, Number(offset) || 0);
    const pageLen = Math.min(Math.max(512, Number(limit) || 16000), 64000);
    const chunk = full.slice(start, start + pageLen);
    return {
      run_id: row.run_id,
      task_id: row.task_id,
      bot_slug: row.bot_slug,
      status: row.status,
      offset: start,
      chunk,
      total_chars: full.length,
      next_offset: start + chunk.length < full.length ? start + chunk.length : null,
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
      tasks: tasks.map((t) => this.getTaskSnapshot({ task_id: t.task_id, preview_chars: 600 })),
    };
  }

  getWorkbenchOverview() {
    const { agents } = this.listAgents();
    const { tasks } = this.listTasks({ limit: 12 });
    const { threads } = this.listThreads({ limit: 10 });
    const inbox = this.db
      .prepare('SELECT inbox_id, bot_slug, severity, unread, title, summary, created_at FROM bot_inbox ORDER BY created_at DESC LIMIT 20')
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

  #handleSocketConnection(conn) {
    let buf = '';
    conn.on('data', async (chunk) => {
      buf += chunk.toString('utf8');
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

        // Enforce mandatory constant-time token authentication on EVERY request!
        if (!verifySecretConstantTime(req.auth_token, this.authToken)) {
          conn.end(JSON.stringify({ id: req.id ?? null, error: { code: 'UNAUTHORIZED', message: 'Invalid or missing hub.token' } }) + '\n');
          conn.destroy();
          return;
        }

        try {
          const result = await this.#dispatchRpc(req.method, req.params || {}, req.meta || {});
          conn.write(JSON.stringify({ id: req.id, result }) + '\n');
        } catch (err) {
          conn.write(
            JSON.stringify({
              id: req.id,
              error: {
                code: err.code || 'HUB_RPC_ERROR',
                message: String(err?.message || err),
              },
            }) + '\n'
          );
        }
      }
    });
    conn.on('error', () => {});
  }

  async #dispatchRpc(method, params, meta) {
    switch (method) {
      case 'ping':
        return { ok: true, pid: process.pid, boot_id: this.lock.bootId };
      case 'list_agents':
        return this.listAgents();
      case 'mint_ticket':
        return this.mintHookTicket(params);
      case 'mark_system_delivery':
        return this.markSystemDeliveryWindow(params);
      case 'submit_task':
        return await this.submitTask(params, meta);
      case 'get_task':
        if (params.wait_seconds && Number(params.wait_seconds) > 0) {
          await this.waitForTask(params.task_id, Math.min(Number(params.wait_seconds), 90) * 1000);
        }
        return this.getTaskSnapshot(params);
      case 'get_run_page':
        return this.getRunOutputPage(params);
      case 'cancel_task':
        return await this.cancelTask(params, meta);
      case 'list_tasks':
        return this.listTasks(params);
      case 'create_thread':
        return this.createOrGetThread(params);
      case 'list_threads':
        return this.listThreads(params);
      case 'get_thread':
        return this.getThreadDetail(params);
      case 'workbench_overview':
        return this.getWorkbenchOverview();
      default:
        throw Object.assign(new Error(`Unknown Hub RPC method: ${method}`), { code: 'UNKNOWN_METHOD' });
    }
  }
}
