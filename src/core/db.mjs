import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { IS_WIN } from './platform.mjs';

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function isRetryableWinSqliteOpenErr(err) {
  if (!IS_WIN) return false;
  const msg = String(err?.message || err);
  return (
    err?.errcode === 5 || // SQLITE_BUSY
    err?.errcode === 10 || // SQLITE_IOERR
    err?.errcode === 14 || // SQLITE_CANTOPEN
    err?.code === 'EACCES' ||
    err?.code === 'EBUSY' ||
    msg.includes('SQLITE_BUSY') ||
    msg.includes('SQLITE_IOERR') ||
    msg.includes('database is locked')
  );
}

function openDbWithWinRetry(dbPath, options) {
  const maxAttempts = IS_WIN ? 4 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return options ? new DatabaseSync(dbPath, options) : new DatabaseSync(dbPath);
    } catch (err) {
      if (attempt < maxAttempts && isRetryableWinSqliteOpenErr(err)) {
        Atomics.wait(SLEEP_ARR, 0, 0, 35 * attempt);
        continue;
      }
      throw err;
    }
  }
  return options ? new DatabaseSync(dbPath, options) : new DatabaseSync(dbPath);
}

export const SCHEMA_VERSION = 17;

const SCHEDULER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS authorized_checks (
    check_id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    script_path TEXT NOT NULL,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
    default_timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (default_timeout_ms BETWEEN 1000 AND 60000),
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
    authorized_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    revoked_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS schedules (
    schedule_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'COMPLETED', 'ARCHIVED')),
    owner_conversation_id TEXT,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('bot', 'group')),
    target_bot_id TEXT,
    target_group_id TEXT,
    target_slug TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'independent' CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
    prompt TEXT NOT NULL,
    cwd TEXT NOT NULL,
    schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('interval', 'cron', 'once')),
    interval_ms INTEGER,
    cron_expr TEXT,
    run_at INTEGER,
    catchup_policy TEXT NOT NULL DEFAULT 'latest_only' CHECK (catchup_policy IN ('skip', 'latest_only')),
    catchup_grace_ms INTEGER NOT NULL DEFAULT 3600000,
    check_id TEXT REFERENCES authorized_checks(check_id),
    delivery_channel TEXT NOT NULL DEFAULT 'inbox_only' CHECK (delivery_channel IN ('inbox_only', 'conversation_notify')),
    delivery_conversation_id TEXT,
    max_runs_per_hour INTEGER NOT NULL DEFAULT 12 CHECK (max_runs_per_hour BETWEEN 1 AND 60),
    next_run_at INTEGER,
    last_slot_key TEXT,
    last_fired_at INTEGER,
    last_status TEXT,
    consecutive_errors INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(status, next_run_at);
  CREATE INDEX IF NOT EXISTS idx_schedules_owner ON schedules(owner_conversation_id, status);

  CREATE TABLE IF NOT EXISTS schedule_runs (
    schedule_run_id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL REFERENCES schedules(schedule_id) ON DELETE CASCADE,
    slot_key TEXT NOT NULL,
    planned_at INTEGER NOT NULL,
    triggered_at INTEGER NOT NULL,
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'catchup', 'manual')),
    status TEXT NOT NULL CHECK (status IN ('RUNNING_PRECHECK', 'PENDING_DISPATCH', 'SKIPPED_NO_CHANGE', 'PRECHECK_ERROR', 'DISPATCHED', 'SUCCEEDED', 'FAILED', 'SKIPPED_BUDGET', 'SKIPPED_OVERLAP', 'SKIPPED_INVALID_TARGET')),
    precheck_exit_code INTEGER,
    precheck_output_preview TEXT,
    dispatch_attempts INTEGER NOT NULL DEFAULT 0,
    next_dispatch_at INTEGER,
    snapshot_name TEXT,
    snapshot_target_slug TEXT,
    snapshot_config_sha256 TEXT,
    task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
    inbox_id TEXT,
    delivery_id TEXT,
    error_message TEXT,
    finished_at INTEGER,
    UNIQUE (schedule_id, slot_key)
  );
  CREATE INDEX IF NOT EXISTS idx_schedule_runs_task ON schedule_runs(task_id) WHERE task_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched ON schedule_runs(schedule_id, triggered_at DESC);
`;

function getColumnNames(db, tableName) {
  return new Set(db.prepare(`PRAGMA table_info('${tableName}')`).all().map((c) => c.name));
}

function getTableSql(db, tableName) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return row?.sql || '';
}

function hasTable(db, tableName) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
  );
}

function readAndValidateSchemaVersion(db) {
  if (!hasTable(db, 'schema_meta')) return 0;
  const prevRow = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
  if (!prevRow) return 0;
  const parsed = Number(prevRow.value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw Object.assign(
      new Error(`CORRUPT_SCHEMA_VERSION: invalid schema_version "${prevRow.value}"`),
      { code: 'UNSUPPORTED_FUTURE_SCHEMA_VERSION' }
    );
  }
  if (parsed > SCHEMA_VERSION) {
    throw Object.assign(
      new Error(
        `UNSUPPORTED_FUTURE_SCHEMA_VERSION: database schema_version=${parsed} is newer than supported SCHEMA_VERSION=${SCHEMA_VERSION}`
      ),
      { code: 'UNSUPPORTED_FUTURE_SCHEMA_VERSION' }
    );
  }
  return parsed;
}

export function openStateDb(dbPath) {
  // F-05 / P2-05: True zero-write future schema pre-check in read-only mode BEFORE opening RW or setting WAL!
  if (dbPath && dbPath !== ':memory:' && existsSync(dbPath)) {
    const roDb = openDbWithWinRetry(dbPath, { readOnly: true });
    try {
      readAndValidateSchemaVersion(roDb);
    } finally {
      try { roDb.close(); } catch {}
    }
  }

  const db = openDbWithWinRetry(dbPath);
  let prevVersion = 0;
  try {
    prevVersion = readAndValidateSchemaVersion(db);
  } catch (err) {
    try { db.close(); } catch {}
    throw err;
  }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- 0. Persistent Bots with immutable bot_id, mutable slug, admin-only USER.md grant ceiling,
    --    explicit public_summary, and monotonic session_generation for in-flight run coordination (F-02)
    CREATE TABLE IF NOT EXISTS bots (
      bot_id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'codex',
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
      owner_conversation_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'owner_only' CHECK (visibility IN ('owner_only', 'personal_global')),
      write_policy_max TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy_max IN ('readonly', 'scoped_write', 'workspace_write')),
      granted_user_sections_json TEXT NOT NULL DEFAULT '[]',
      allowed_user_sections_json TEXT NOT NULL DEFAULT '[]',
      public_summary_markdown TEXT NOT NULL DEFAULT '',
      allow_cross_bot_ask INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1,
      session_generation INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bots_owner ON bots(owner_conversation_id, status);

    -- 1. Logical conversation threads (decoupled 1:N from physical Provider Sessions)
    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('adhoc', 'bot', 'group')),
      owner_slug TEXT NOT NULL,
      bot_id TEXT,
      group_id TEXT,
      owner_conversation_id TEXT,
      default_cwd TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
      summary_markdown TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      task_id TEXT,
      run_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('user', 'bot', 'system')),
      author_slug TEXT NOT NULL,
      content TEXT NOT NULL,
      reply_to_message_id TEXT,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      is_trusted_result INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_messages_thread ON thread_messages(thread_id, created_at);

    -- 2. Provider Session bindings keyed by immutable member_key (bot_id for persistent Bots, builtin slug for built-ins)
    CREATE TABLE IF NOT EXISTS provider_sessions (
      binding_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      bot_id TEXT,
      member_key TEXT,
      bot_slug TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      storage_mode TEXT NOT NULL DEFAULT 'native',
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED', 'INVALIDATED')),
      turn_count INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (provider, provider_session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_provider_sessions_lookup
      ON provider_sessions(thread_id, bot_slug, status, updated_at DESC);

    -- 3. Parent async tasks with payload-bound idempotency keys & lineage tracking
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
      origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'local_admin')),
      caller_conversation_id TEXT,
      notify_on_complete INTEGER NOT NULL DEFAULT 0,
      queued_followup_json TEXT,
      parent_task_id TEXT,
      root_task_id TEXT,
      hop_depth INTEGER NOT NULL DEFAULT 0,
      bot_id TEXT,
      group_id TEXT,
      idempotency_scope TEXT,
      idempotency_key TEXT,
      request_hash TEXT NOT NULL,
      prompt TEXT NOT NULL,
      cwd TEXT NOT NULL,
      write_policy TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy IN ('readonly', 'scoped_write', 'workspace_write')),
      workspace_baseline_json TEXT,
      workspace_changes_json TEXT,
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER,
      UNIQUE (idempotency_scope, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_thread ON tasks(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);

    -- 4. Per-member / per-round execution attempts (recording bot_session_generation at launch)
    CREATE TABLE IF NOT EXISTS task_runs (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1,
      bot_id TEXT,
      bot_session_generation INTEGER,
      delivered_msg_rowid INTEGER,
      bot_slug TEXT NOT NULL,
      provider TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      is_ephemeral INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      stage TEXT NOT NULL DEFAULT 'queued',
      provider_session_id TEXT,
      resumed_from_session_id TEXT,
      supervisor_pid INTEGER,
      worker_pgid INTEGER,
      events_path TEXT,
      meta_path TEXT,
      receipt_path TEXT,
      events_sha256 TEXT,
      result_text TEXT,
      error_message TEXT,
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, round_num);
    CREATE INDEX IF NOT EXISTS idx_task_runs_active_session ON task_runs(provider, provider_session_id, status);

    -- 4b. Persistent workspace quarantine records (Phase 3.2.1 P0-01: survives Hub restarts until verified dead)
    CREATE TABLE IF NOT EXISTS workspace_quarantines (
      quarantine_id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      task_id TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      attempt_id TEXT NOT NULL,
      supervisor_pid INTEGER,
      supervisor_lstart TEXT,
      worker_pgid INTEGER,
      worker_lstart TEXT,
      run_tmp_dir TEXT,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED')),
      created_at INTEGER NOT NULL,
      released_at INTEGER,
      release_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_quarantines_active ON workspace_quarantines(status, cwd);

    -- 5. Transactional notification outbox (auto-wakeup OFF by default)
    CREATE TABLE IF NOT EXISTS delivery_outbox (
      delivery_id TEXT PRIMARY KEY,
      task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
      target_conversation_id TEXT,
      channel TEXT NOT NULL CHECK (channel IN ('inbox_only', 'conversation_notify')),
      origin TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'DEFERRED', 'SENT', 'ACKNOWLEDGED', 'FAILED')),
      payload_json TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      acknowledged_at INTEGER
    );

    -- 6. Authoritative Bot Inbox
    CREATE TABLE IF NOT EXISTS bot_inbox (
      inbox_id TEXT PRIMARY KEY,
      bot_slug TEXT NOT NULL,
      owner_conversation_id TEXT,
      task_id TEXT,
      thread_id TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('info', 'action_required', 'urgent')),
      unread INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bot_inbox_unread ON bot_inbox(unread, created_at DESC);

    -- 7. One-time expiring PreToolUse tickets bound to action, resource, args digest, and host trusted workspaces
    CREATE TABLE IF NOT EXISTS hook_tickets (
      ticket_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL UNIQUE,
      expected_action TEXT NOT NULL,
      target_resource_id TEXT,
      args_sha256 TEXT NOT NULL,
      trusted_workspace_roots_json TEXT NOT NULL DEFAULT '[]',
      origin TEXT NOT NULL DEFAULT 'user_request',
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hook_tickets_expires ON hook_tickets(expires_at);

    -- 8. Memory revision snapshots (pre-write backup, conflict audit, and undo)
    CREATE TABLE IF NOT EXISTS memory_revisions (
      revision_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      file_kind TEXT NOT NULL CHECK (file_kind IN ('MEMORY', 'SOUL')),
      operation TEXT NOT NULL CHECK (operation IN ('init', 'append', 'forget', 'undo', 'update', 'conflict')),
      prev_sha256 TEXT,
      next_sha256 TEXT NOT NULL,
      prev_content TEXT NOT NULL,
      next_content TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      actor_origin TEXT NOT NULL,
      actor_conversation_id TEXT,
      source_task_id TEXT,
      source_run_id TEXT,
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_revisions_bot ON memory_revisions(bot_id, created_at DESC);

    -- 9. Conversation-scoped Pinned Items (personal TODOs, watchlists, action items)
    CREATE TABLE IF NOT EXISTS pinned_items (
      item_id TEXT PRIMARY KEY,
      bot_id TEXT REFERENCES bots(bot_id) ON DELETE CASCADE,
      bot_slug TEXT NOT NULL,
      owner_conversation_id TEXT,
      title TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'DONE', 'ARCHIVED')),
      due_at INTEGER,
      source_task_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_pinned_items_owner ON pinned_items(owner_conversation_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pinned_items_bot ON pinned_items(bot_id, status, updated_at DESC);

    -- 10. Privacy-preserving Cross-Bot Q&A audit & loop/hop tracker
    CREATE TABLE IF NOT EXISTS bot_ask_audit (
      ask_id TEXT PRIMARY KEY,
      requester_bot_id TEXT,
      requester_slug TEXT NOT NULL,
      target_bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      target_slug TEXT NOT NULL,
      caller_conversation_id TEXT,
      origin TEXT NOT NULL,
      root_task_id TEXT,
      parent_task_id TEXT,
      child_task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
      hop_depth INTEGER NOT NULL DEFAULT 1,
      max_hops INTEGER NOT NULL DEFAULT 3,
      call_chain_json TEXT NOT NULL DEFAULT '[]',
      question_summary TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'DENIED', 'CANCELLED', 'INTERRUPTED')),
      denial_reason TEXT,
      created_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_bot_ask_audit_conv ON bot_ask_audit(caller_conversation_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_bot_ask_audit_root ON bot_ask_audit(root_task_id, created_at DESC);

    -- 11. Persisted system_delivery re-entrancy windows (survives Hub restarts)
    CREATE TABLE IF NOT EXISTS system_delivery_windows (
      conversation_id TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_system_delivery_expires ON system_delivery_windows(expires_at);

    -- 12. Authoritative SQLite commit receipts for cross-FS transactions (F-03: unambiguous tx_id proof!)
    CREATE TABLE IF NOT EXISTS committed_fs_txns (
      tx_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_committed_fs_txns_bot ON committed_fs_txns(bot_id, created_at DESC);

    -- 13. Phase 3 Persistent Bot Groups (immutable group_id, mutable slug, team charter & routing policy)
    CREATE TABLE IF NOT EXISTS groups (
      group_id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
      owner_conversation_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'owner_only' CHECK (visibility IN ('owner_only', 'personal_global')),
      default_mode TEXT NOT NULL DEFAULT 'independent' CHECK (default_mode IN ('independent', 'lead', 'debate', 'conversation')),
      routing_policy TEXT NOT NULL DEFAULT 'mention' CHECK (routing_policy IN ('mention', 'lead', 'broadcast', 'passive')),
      lead_bot_id TEXT REFERENCES bots(bot_id),
      max_rounds INTEGER NOT NULL DEFAULT 2 CHECK (max_rounds BETWEEN 1 AND 4),
      max_auto_turns INTEGER NOT NULL DEFAULT 3 CHECK (max_auto_turns BETWEEN 0 AND 6),
      revision INTEGER NOT NULL DEFAULT 1,
      rules_generation INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_groups_owner ON groups(owner_conversation_id, status);

    -- 14. Group membership keyed by immutable bot_id (survives Bot slug renames!) + clock-independent membership_id epoch
    CREATE TABLE IF NOT EXISTS group_members (
      group_id TEXT NOT NULL REFERENCES groups(group_id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL REFERENCES bots(bot_id),
      membership_id TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('lead', 'member')),
      response_policy TEXT NOT NULL DEFAULT 'default' CHECK (response_policy IN ('default', 'mention', 'passive')),
      sort_order INTEGER NOT NULL DEFAULT 0,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, bot_id)
    );
    CREATE INDEX IF NOT EXISTS idx_group_members_bot ON group_members(bot_id);

    -- 15. Group RULES.md / MEMORY.md revision history (pre-write backup, conflict audit, undo)
    CREATE TABLE IF NOT EXISTS group_memory_revisions (
      revision_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groups(group_id) ON DELETE CASCADE,
      file_kind TEXT NOT NULL CHECK (file_kind IN ('RULES', 'MEMORY')),
      operation TEXT NOT NULL CHECK (operation IN ('init', 'update', 'append', 'forget', 'undo', 'conflict')),
      prev_sha256 TEXT,
      next_sha256 TEXT NOT NULL,
      prev_content TEXT NOT NULL,
      next_content TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      actor_origin TEXT NOT NULL,
      actor_conversation_id TEXT,
      source_task_id TEXT,
      source_run_id TEXT,
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_group_memory_revisions_group ON group_memory_revisions(group_id, created_at DESC);

    -- 16. Authoritative SQLite commit receipts for Group cross-FS transactions
    CREATE TABLE IF NOT EXISTS committed_group_fs_txns (
      tx_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_committed_group_fs_txns_group ON committed_group_fs_txns(group_id, created_at DESC);

    -- 17. Durable multi-round Group orchestration state (independent/lead/debate/conversation auto-relay)
    CREATE TABLE IF NOT EXISTS group_orchestration_state (
      task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES groups(group_id),
      orchestration_kind TEXT NOT NULL CHECK (orchestration_kind IN ('independent', 'lead', 'debate', 'conversation')),
      current_round INTEGER NOT NULL DEFAULT 1,
      max_rounds INTEGER NOT NULL DEFAULT 1,
      max_auto_turns INTEGER NOT NULL DEFAULT 0,
      auto_turns_used INTEGER NOT NULL DEFAULT 0,
      total_runs_budget INTEGER NOT NULL DEFAULT 16,
      runs_launched INTEGER NOT NULL DEFAULT 0,
      phase TEXT NOT NULL DEFAULT 'running' CHECK (phase IN ('running', 'settled', 'cancelled', 'interrupted')),
      state_json TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL
    );

    -- 18. Phase 3.1/3.1.1 Per-member delivered message watermark cursors bound to actual provider_session_id (P1-06-R)
    CREATE TABLE IF NOT EXISTS thread_member_cursors (
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      member_key TEXT NOT NULL,
      provider_session_id TEXT,
      session_generation INTEGER NOT NULL DEFAULT 0,
      last_delivered_msg_rowid INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, member_key)
    );

    ${SCHEDULER_SCHEMA}
  `);

  runMigrations(db, prevVersion);
  return db;
}

function runMigrations(db, prevVersion) {
  const tasksSql = getTableSql(db, 'tasks');
  const needsTasksTableRebuild = !tasksSql.includes("'local_admin'");

  if (needsTasksTableRebuild) {
    db.exec('PRAGMA foreign_keys = OFF;');
  }

  db.exec('BEGIN IMMEDIATE;');
  try {
    const botCols = getColumnNames(db, 'bots');
    if (!botCols.has('granted_user_sections_json')) {
      db.exec("ALTER TABLE bots ADD COLUMN granted_user_sections_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!botCols.has('public_summary_markdown')) {
      db.exec("ALTER TABLE bots ADD COLUMN public_summary_markdown TEXT NOT NULL DEFAULT '';");
    }
    if (!botCols.has('session_generation')) {
      db.exec('ALTER TABLE bots ADD COLUMN session_generation INTEGER NOT NULL DEFAULT 1;');
    }

    const threadCols = getColumnNames(db, 'threads');
    if (!threadCols.has('owner_conversation_id')) {
      db.exec('ALTER TABLE threads ADD COLUMN owner_conversation_id TEXT;');
    }
    if (!threadCols.has('default_cwd')) {
      db.exec('ALTER TABLE threads ADD COLUMN default_cwd TEXT;');
    }
    if (!threadCols.has('bot_id')) {
      db.exec('ALTER TABLE threads ADD COLUMN bot_id TEXT;');
    }
    if (!threadCols.has('group_id')) {
      db.exec('ALTER TABLE threads ADD COLUMN group_id TEXT;');
    }

    const msgCols = getColumnNames(db, 'thread_messages');
    if (!msgCols.has('is_trusted_result')) {
      db.exec('ALTER TABLE thread_messages ADD COLUMN is_trusted_result INTEGER NOT NULL DEFAULT 0;');
    }
    if (!msgCols.has('reply_to_message_id')) {
      db.exec('ALTER TABLE thread_messages ADD COLUMN reply_to_message_id TEXT;');
    }
    if (!msgCols.has('mentions_json')) {
      db.exec("ALTER TABLE thread_messages ADD COLUMN mentions_json TEXT NOT NULL DEFAULT '[]';");
    }

    const sessionCols = getColumnNames(db, 'provider_sessions');
    if (!sessionCols.has('bot_id')) {
      db.exec('ALTER TABLE provider_sessions ADD COLUMN bot_id TEXT;');
    }
    if (!sessionCols.has('member_key')) {
      db.exec('ALTER TABLE provider_sessions ADD COLUMN member_key TEXT;');
    }

    const runCols = getColumnNames(db, 'task_runs');
    if (!runCols.has('events_sha256')) {
      db.exec('ALTER TABLE task_runs ADD COLUMN events_sha256 TEXT;');
    }
    if (!runCols.has('is_ephemeral')) {
      db.exec('ALTER TABLE task_runs ADD COLUMN is_ephemeral INTEGER NOT NULL DEFAULT 0;');
    }
    if (!runCols.has('bot_id')) {
      db.exec('ALTER TABLE task_runs ADD COLUMN bot_id TEXT;');
    }
    if (!runCols.has('bot_session_generation')) {
      db.exec('ALTER TABLE task_runs ADD COLUMN bot_session_generation INTEGER;');
    }
    if (!runCols.has('delivered_msg_rowid')) {
      db.exec('ALTER TABLE task_runs ADD COLUMN delivered_msg_rowid INTEGER;');
    }

    const cursorCols = getColumnNames(db, 'thread_member_cursors');
    if (!cursorCols.has('provider_session_id')) {
      db.exec('ALTER TABLE thread_member_cursors ADD COLUMN provider_session_id TEXT;');
    }

    const gmCols = getColumnNames(db, 'group_members');
    if (!gmCols.has('membership_id')) {
      db.exec("ALTER TABLE group_members ADD COLUMN membership_id TEXT NOT NULL DEFAULT '';");
    }
    db.exec(`
      UPDATE group_members
      SET membership_id = 'mem_legacy_' || group_id || '_' || bot_id
      WHERE membership_id IS NULL OR TRIM(membership_id) = '';
    `);

    const inboxCols = getColumnNames(db, 'bot_inbox');
    if (!inboxCols.has('owner_conversation_id')) {
      db.exec('ALTER TABLE bot_inbox ADD COLUMN owner_conversation_id TEXT;');
    }

    const ticketCols = getColumnNames(db, 'hook_tickets');
    if (!ticketCols.has('expected_action') || !ticketCols.has('args_sha256')) {
      db.exec('DROP TABLE IF EXISTS hook_tickets;');
      db.exec(`
        CREATE TABLE hook_tickets (
          ticket_id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          tool_call_id TEXT NOT NULL UNIQUE,
          expected_action TEXT NOT NULL,
          target_resource_id TEXT,
          args_sha256 TEXT NOT NULL,
          trusted_workspace_roots_json TEXT NOT NULL DEFAULT '[]',
          origin TEXT NOT NULL DEFAULT 'user_request',
          expires_at INTEGER NOT NULL,
          consumed_at INTEGER,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_hook_tickets_expires ON hook_tickets(expires_at);
      `);
    } else if (!ticketCols.has('trusted_workspace_roots_json')) {
      db.exec("ALTER TABLE hook_tickets ADD COLUMN trusted_workspace_roots_json TEXT NOT NULL DEFAULT '[]';");
    }

    if (needsTasksTableRebuild) {
      db.exec(`
        CREATE TABLE tasks_v8_new (
          task_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(thread_id),
          mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
          origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'local_admin')),
          caller_conversation_id TEXT,
          parent_task_id TEXT,
          root_task_id TEXT,
          hop_depth INTEGER NOT NULL DEFAULT 0,
          bot_id TEXT,
          group_id TEXT,
          idempotency_scope TEXT,
          idempotency_key TEXT,
          request_hash TEXT NOT NULL,
          prompt TEXT NOT NULL,
          cwd TEXT NOT NULL,
          write_policy TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy IN ('readonly', 'scoped_write', 'workspace_write')),
          workspace_baseline_json TEXT,
          workspace_changes_json TEXT,
          status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER,
          UNIQUE (idempotency_scope, idempotency_key)
        );
        INSERT INTO tasks_v8_new
          (task_id, thread_id, mode, origin, caller_conversation_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, status, error_message, created_at, updated_at, finished_at)
        SELECT
          task_id, thread_id, mode,
          CASE
            WHEN origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'local_admin') THEN origin
            ELSE 'local_admin'
          END,
          caller_conversation_id, idempotency_scope, idempotency_key, request_hash, prompt, cwd, write_policy, status, error_message, created_at, updated_at, finished_at
        FROM tasks;
        DROP TABLE tasks;
        ALTER TABLE tasks_v8_new RENAME TO tasks;
        CREATE INDEX idx_tasks_thread ON tasks(thread_id, created_at DESC);
        CREATE INDEX idx_tasks_status ON tasks(status, updated_at DESC);
      `);
    } else {
      const taskCols = getColumnNames(db, 'tasks');
      if (!taskCols.has('parent_task_id')) db.exec('ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;');
      if (!taskCols.has('root_task_id')) db.exec('ALTER TABLE tasks ADD COLUMN root_task_id TEXT;');
      if (!taskCols.has('hop_depth')) db.exec('ALTER TABLE tasks ADD COLUMN hop_depth INTEGER NOT NULL DEFAULT 0;');
      if (!taskCols.has('bot_id')) db.exec('ALTER TABLE tasks ADD COLUMN bot_id TEXT;');
      if (!taskCols.has('group_id')) db.exec('ALTER TABLE tasks ADD COLUMN group_id TEXT;');
      if (!taskCols.has('workspace_baseline_json')) db.exec('ALTER TABLE tasks ADD COLUMN workspace_baseline_json TEXT;');
      if (!taskCols.has('workspace_changes_json')) db.exec('ALTER TABLE tasks ADD COLUMN workspace_changes_json TEXT;');
    }

    const taskColumns = getColumnNames(db, 'tasks');
    if (!taskColumns.has('notify_on_complete')) db.exec('ALTER TABLE tasks ADD COLUMN notify_on_complete INTEGER NOT NULL DEFAULT 0');
    if (!taskColumns.has('queued_followup_json')) db.exec('ALTER TABLE tasks ADD COLUMN queued_followup_json TEXT');

    // Phase 3.2.1 (P0-01): Persistent workspace quarantine records surviving Hub restarts
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_quarantines (
        quarantine_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        attempt_id TEXT NOT NULL,
        supervisor_pid INTEGER,
        supervisor_lstart TEXT,
        worker_pgid INTEGER,
        worker_lstart TEXT,
        run_tmp_dir TEXT,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED')),
        created_at INTEGER NOT NULL,
        released_at INTEGER,
        release_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_quarantines_active ON workspace_quarantines(status, cwd);
    `);

    // Phase 3.2.1 (P2-04): Fail-closed downgrade of any historical 'scoped_write' Bot policy -> 'readonly'
    db.prepare(`
      UPDATE bots
      SET write_policy_max = 'readonly',
          session_generation = session_generation + 1,
          updated_at = ?
      WHERE write_policy_max = 'scoped_write'
    `).run(Date.now());

    // F-01: Drop legacy unique indexes FIRST inside the migration transaction BEFORE updating historical bot_slug/member_key,
    // so pre-rename + post-rename ACTIVE sessions on the same thread NEVER collide with idx_provider_sessions_one_active!
    db.exec(`
      DROP INDEX IF EXISTS idx_provider_sessions_one_active;
      DROP INDEX IF EXISTS idx_provider_sessions_one_active_member;
    `);

    // F-01: Strict historical provider_sessions ownership backfill & v5/v6/v7/v8 corrective audit:
    //   Snapshot ALL pre-existing rows FIRST into TEMP TABLE `_pre_migration_sessions` so Step 0 resetting
    //   unverified bot_id values can NEVER erase foreign-member evidence before Step 3 runs!
    if (prevVersion < 9) {
      db.exec(`
        DROP TABLE IF EXISTS temp._pre_migration_sessions;
        CREATE TEMP TABLE _pre_migration_sessions (
          binding_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          orig_bot_id TEXT,
          orig_bot_slug TEXT NOT NULL
        );
        INSERT INTO _pre_migration_sessions (binding_id, thread_id, orig_bot_id, orig_bot_slug)
        SELECT binding_id, thread_id, bot_id, bot_slug FROM provider_sessions;

        -- Step 0: Corrective reset for any pre-v9 row that does NOT already have immutable task_runs proof
        --         matching its bot_id (and timestamp constraint).
        UPDATE provider_sessions
        SET bot_id = NULL,
            member_key = NULL
        WHERE bot_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM task_runs tr
            JOIN bots b ON b.bot_id = tr.bot_id
            WHERE tr.provider = provider_sessions.provider
              AND tr.provider_session_id = provider_sessions.provider_session_id
              AND tr.bot_id = provider_sessions.bot_id
              AND b.created_at <= provider_sessions.created_at
          );

        -- Step 1: Exact immutable evidence from task_runs (unique non-null bot_id matching provider + provider_session_id)
        UPDATE provider_sessions
        SET bot_id = (
          SELECT MIN(tr.bot_id)
          FROM task_runs tr
          JOIN bots b ON b.bot_id = tr.bot_id
          WHERE tr.provider = provider_sessions.provider
            AND tr.provider_session_id = provider_sessions.provider_session_id
            AND tr.bot_id IS NOT NULL
            AND b.created_at <= provider_sessions.created_at
          GROUP BY tr.provider, tr.provider_session_id
          HAVING COUNT(DISTINCT tr.bot_id) = 1
        )
        WHERE bot_id IS NULL AND (member_key IS NULL OR TRIM(member_key) = '');

        UPDATE provider_sessions
        SET member_key = bot_id,
            bot_slug = COALESCE((SELECT b.slug FROM bots b WHERE b.bot_id = provider_sessions.bot_id), bot_slug)
        WHERE bot_id IS NOT NULL AND (member_key IS NULL OR TRIM(member_key) = '');

        -- Step 2: Built-in engines with zero persistent bot_id task_runs for that session
        UPDATE provider_sessions
        SET member_key = LOWER(bot_slug)
        WHERE (member_key IS NULL OR TRIM(member_key) = '')
          AND LOWER(bot_slug) IN ('@codex', '@mock', '@mock2', '@mock_fail')
          AND NOT EXISTS (
            SELECT 1 FROM task_runs tr
            WHERE tr.provider = provider_sessions.provider
              AND tr.provider_session_id = provider_sessions.provider_session_id
              AND tr.bot_id IS NOT NULL
          );

        -- Step 3: Provably single-Bot thread ONLY — checks BOTH task_runs AND pre-Step-0 temp._pre_migration_sessions
        --         so cleared foreign bot_ids or mismatched foreign slugs can NEVER be silently attributed to th.bot_id!
        UPDATE provider_sessions
        SET bot_id = (
          SELECT th.bot_id
          FROM threads th
          JOIN bots b ON b.bot_id = th.bot_id
          WHERE th.thread_id = provider_sessions.thread_id
            AND th.owner_type = 'bot'
            AND th.bot_id IS NOT NULL
            AND b.created_at <= provider_sessions.created_at
            AND LOWER(provider_sessions.bot_slug) = LOWER(b.slug)
            AND NOT EXISTS (
              SELECT 1 FROM task_runs tr
              JOIN tasks t ON t.task_id = tr.task_id
              WHERE t.thread_id = th.thread_id
                AND (tr.bot_id IS NULL OR tr.bot_id != th.bot_id)
            )
            AND NOT EXISTS (
              SELECT 1 FROM temp._pre_migration_sessions pre
              WHERE pre.thread_id = th.thread_id
                AND (
                  (pre.orig_bot_id IS NOT NULL AND pre.orig_bot_id != th.bot_id)
                  OR LOWER(pre.orig_bot_slug) IN ('@codex', '@mock', '@mock2', '@mock_fail')
                  OR LOWER(pre.orig_bot_slug) != LOWER(b.slug)
                )
            )
        )
        WHERE bot_id IS NULL AND (member_key IS NULL OR TRIM(member_key) = '');

        UPDATE provider_sessions
        SET member_key = bot_id,
            bot_slug = COALESCE((SELECT b.slug FROM bots b WHERE b.bot_id = provider_sessions.bot_id), bot_slug)
        WHERE bot_id IS NOT NULL AND (member_key IS NULL OR TRIM(member_key) = '');

        -- Step 4: Fail-closed invalidation for ANY remaining ambiguous historical session!
        UPDATE provider_sessions
        SET status = 'INVALIDATED',
            bot_id = NULL,
            member_key = 'legacy_unverified:' || binding_id
        WHERE member_key IS NULL OR TRIM(member_key) = '';

        DROP TABLE IF EXISTS temp._pre_migration_sessions;
      `);
    }

    db.exec(`
      UPDATE provider_sessions
      SET status = 'ROTATED'
      WHERE status = 'ACTIVE' AND rowid NOT IN (
        SELECT MAX(rowid) FROM provider_sessions WHERE status = 'ACTIVE' GROUP BY thread_id, member_key
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_sessions_one_active_member
        ON provider_sessions(thread_id, member_key) WHERE status = 'ACTIVE';
      CREATE INDEX IF NOT EXISTS idx_provider_sessions_member_lookup
        ON provider_sessions(thread_id, member_key, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_inbox_owner ON bot_inbox(owner_conversation_id, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_ask_audit_child_task
        ON bot_ask_audit(child_task_id) WHERE child_task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_threads_group ON threads(group_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(group_id, created_at DESC);
    `);

    if (prevVersion < 3) {
      db.exec(`
        UPDATE thread_messages
        SET is_trusted_result = CASE
          WHEN role = 'user' THEN 1
          WHEN role = 'bot' AND run_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM task_runs tr WHERE tr.run_id = thread_messages.run_id AND tr.status = 'SUCCEEDED'
          ) THEN 1
          ELSE 0
        END;
      `);

      db.exec(`
        UPDATE bot_inbox
        SET owner_conversation_id = (
          SELECT NULLIF(TRIM(t.caller_conversation_id), '') FROM tasks t WHERE t.task_id = bot_inbox.task_id
        )
        WHERE owner_conversation_id IS NULL AND task_id IS NOT NULL;
      `);
    }

    if (prevVersion < 4) {
      db.exec(`
        UPDATE threads
        SET owner_conversation_id = NULL
        WHERE EXISTS (
          SELECT 1 FROM tasks t
          WHERE t.thread_id = threads.thread_id
            AND (
              NULLIF(TRIM(t.caller_conversation_id), '') IS NULL
              OR (threads.owner_conversation_id IS NOT NULL AND TRIM(t.caller_conversation_id) != threads.owner_conversation_id)
            )
        );
      `);

      db.exec(`
        UPDATE threads
        SET owner_conversation_id = (
          SELECT MIN(TRIM(t.caller_conversation_id))
          FROM tasks t
          WHERE t.thread_id = threads.thread_id
          GROUP BY t.thread_id
          HAVING COUNT(*) > 0
            AND COUNT(*) = COUNT(NULLIF(TRIM(t.caller_conversation_id), ''))
            AND COUNT(DISTINCT TRIM(t.caller_conversation_id)) = 1
        )
        WHERE owner_conversation_id IS NULL;
      `);
    }

    if (prevVersion < 16) db.exec(SCHEDULER_SCHEMA);
    // Early v16 databases need a table rebuild to widen the run status CHECK.
    if (!getColumnNames(db, 'schedule_runs').has('dispatch_attempts')) {
      db.exec(`
        ALTER TABLE schedule_runs RENAME TO schedule_runs_legacy;
        DROP INDEX IF EXISTS idx_schedule_runs_task;
        DROP INDEX IF EXISTS idx_schedule_runs_sched;
        ${SCHEDULER_SCHEMA}
        INSERT INTO schedule_runs
          (schedule_run_id, schedule_id, slot_key, planned_at, triggered_at, trigger_kind, status,
           precheck_exit_code, precheck_output_preview, task_id, inbox_id, delivery_id, error_message, finished_at)
        SELECT schedule_run_id, schedule_id, slot_key, planned_at, triggered_at, trigger_kind, status,
               precheck_exit_code, precheck_output_preview, task_id, inbox_id, delivery_id, error_message, finished_at
        FROM schedule_runs_legacy;
        DROP TABLE schedule_runs_legacy;
      `);
    }

    if (!getColumnNames(db, 'schedule_runs').has('snapshot_config_sha256')) {
      db.exec('ALTER TABLE schedule_runs ADD COLUMN snapshot_config_sha256 TEXT;');
    }

    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new Error(`Database migration foreign_key_check failed: ${JSON.stringify(fkViolations)}`);
    }

    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    if (needsTasksTableRebuild) {
      try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
    }
    throw err;
  }

  if (needsTasksTableRebuild) {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}
