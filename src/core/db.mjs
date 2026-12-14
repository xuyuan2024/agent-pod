import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 2;

export function openStateDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- 1. Logical conversation threads (decoupled 1:N from physical Provider Sessions)
    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('adhoc', 'bot', 'group')),
      owner_slug TEXT NOT NULL,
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
      is_trusted_result INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_messages_thread ON thread_messages(thread_id, created_at);

    -- 2. Provider Session bindings: reverse uniqueness + at most 1 ACTIVE binding per (thread_id, bot_slug)
    CREATE TABLE IF NOT EXISTS provider_sessions (
      binding_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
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
    CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_sessions_one_active
      ON provider_sessions(thread_id, bot_slug) WHERE status = 'ACTIVE';
    CREATE INDEX IF NOT EXISTS idx_provider_sessions_lookup
      ON provider_sessions(thread_id, bot_slug, status, updated_at DESC);

    -- 3. Parent async tasks with payload-bound idempotency keys
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
      origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'local_admin')),
      caller_conversation_id TEXT,
      idempotency_scope TEXT,
      idempotency_key TEXT,
      request_hash TEXT NOT NULL,
      prompt TEXT NOT NULL,
      cwd TEXT NOT NULL,
      write_policy TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy IN ('readonly', 'scoped_write', 'workspace_write')),
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER,
      UNIQUE (idempotency_scope, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_thread ON tasks(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);

    -- 4. Per-member / per-round execution attempts
    CREATE TABLE IF NOT EXISTS task_runs (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1,
      bot_slug TEXT NOT NULL,
      provider TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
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

    -- 5. Transactional notification outbox (auto-wakeup OFF by default in Phase 1)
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

    -- 7. One-time expiring PreToolUse tickets bound to exact action, target resource, and args digest
    CREATE TABLE IF NOT EXISTS hook_tickets (
      ticket_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL UNIQUE,
      expected_action TEXT NOT NULL,
      target_resource_id TEXT,
      args_sha256 TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'user_request',
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hook_tickets_expires ON hook_tickets(expires_at);
  `);

  // Safe lightweight migrations for existing Phase 1 state.sqlite databases
  const tryAlter = (sql) => {
    try { db.exec(sql); } catch {}
  };
  tryAlter('ALTER TABLE threads ADD COLUMN owner_conversation_id TEXT;');
  tryAlter('ALTER TABLE threads ADD COLUMN default_cwd TEXT;');
  tryAlter('ALTER TABLE thread_messages ADD COLUMN is_trusted_result INTEGER NOT NULL DEFAULT 1;');
  tryAlter('ALTER TABLE task_runs ADD COLUMN events_sha256 TEXT;');
  // Recreate hook_tickets if upgrading from v1 schema lacking expected_action / args_sha256
  const cols = db.prepare("PRAGMA table_info('hook_tickets')").all().map((c) => c.name);
  if (!cols.includes('expected_action') || !cols.includes('args_sha256')) {
    db.exec('DROP TABLE IF EXISTS hook_tickets;');
    db.exec(`
      CREATE TABLE hook_tickets (
        ticket_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL UNIQUE,
        expected_action TEXT NOT NULL,
        target_resource_id TEXT,
        args_sha256 TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'user_request',
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hook_tickets_expires ON hook_tickets(expires_at);
    `);
  }

  db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  return db;
}
