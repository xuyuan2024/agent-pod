# Agent Pod Phase 4 Specification — Autonomous Scheduling, SHA-256 Prechecks & Controlled Delivery (`SCHEMA_VERSION = 16`)

> **Workflow**: Authored by Antigravity -> Implemented by fixed `@codex` Coder Thread (`mode="single"`, `write_policy="workspace_write"`) -> Independently dual-reviewed by a separate read-only `@codex` Reviewer (`mode="independent"`, `write_policy="readonly"`) + Antigravity -> Committed and live-reloaded by Antigravity.

## Goals & Non-Negotiable Security Invariants
1. **Single-Writer Hub**: All schedule evaluation, precheck execution, task dispatch, `bot_inbox` writes, and `delivery_outbox` transitions happen strictly inside `AgentPodHub` (`src/core/scheduler.mjs` + `src/core/hub.mjs`).
2. **Zero Arbitrary Shell Commands**: Models and MCP callers can **NEVER** pass arbitrary shell strings or unapproved script paths. Prechecks MUST reference a `local_admin`-authorized script registered in `authorized_checks` with a pinned SHA-256 digest, re-verified on every execution (rejecting symlinks, non-regular files, world-writable files, protected paths, and hash mismatches) and executed directly via `execFile` without a shell.
3. **3-State Zero-Token Prechecks**:
   - Exit `0`: wake target Bot/Group (appending truncated precheck stdout as context).
   - Exit `10`: `SKIPPED_NO_CHANGE` (zero LLM call, zero inbox noise, resets `consecutive_errors = 0`).
   - Any other exit code, signal, timeout, output overflow, or integrity mismatch: `PRECHECK_ERROR` (zero LLM call, increments `consecutive_errors`, writes actionable alert to `bot_inbox`).
4. **Strict Read-Only Scheduled Execution**: All scheduled tasks execute with `origin = 'scheduled_job'`, `write_policy = 'readonly'` (NEVER `workspace_write`, even if target Bot has `write_policy_max = 'workspace_write'`), and ephemeral isolated execution sessions so background patrols never pollute active conversation Threads.
5. **Bounded Sleep/Wake Catch-Up & Exact Slot Deduplication**: Uses `UNIQUE(schedule_id, slot_key)` in `schedule_runs`, `catchup_policy IN ('skip', 'latest_only')` (default `'latest_only'`), and `catchup_grace_ms` (default `3600000` ms / 1 hour) so waking from multi-hour Mac sleep fires at most ONE latest eligible slot (never a burst) and never duplicates across restarts.
6. **Safe-Default Delivery & Re-entrancy Guard**: `delivery_channel` defaults strictly to `'inbox_only'` (always writing to `bot_inbox`). Explicit opt-in `'conversation_notify'` MUST activate `system_delivery_windows` BEFORE delivering so `PreToolUse` blocks any recursive `pod_submit`/`pod_send`/`pod_bot_ask`/`pod_schedule_manage` loops, with bounded retry on failure.
7. **Zero External Dependencies**: Pure Node.js 22 ESM (`node:sqlite`, `node:child_process`, `node:crypto`, `node:fs`, etc.).

---

## 1. Database Schema (`src/core/db.mjs`, `SCHEMA_VERSION = 16`)
Bump `SCHEMA_VERSION = 16`. Preserve full backwards-compatible migration from `v1..v15` -> `v16` (update schema version assertions in `tests/hub_lock_and_recovery.test.mjs` and `tests/phase3_2_workspace_write.test.mjs` from `'15'` to `'16'`).

Add 3 tables (in both fresh DDL and `migrateSchema`):
1. **`authorized_checks`**:
   - `check_id TEXT PRIMARY KEY`
   - `name TEXT NOT NULL UNIQUE` (`^[a-z0-9][a-z0-9_-]{0,63}$`)
   - `script_path TEXT NOT NULL` (canonical `realpathSync` path)
   - `sha256 TEXT NOT NULL` (lowercase 64-hex SHA-256)
   - `default_timeout_ms INTEGER NOT NULL DEFAULT 10000` (`1000..60000`)
   - `description TEXT NOT NULL DEFAULT ''`
   - `status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED'))`
   - `authorized_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`, `revoked_at INTEGER`
2. **`schedules`**:
   - `schedule_id TEXT PRIMARY KEY`
   - `name TEXT NOT NULL`
   - `status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'COMPLETED', 'ARCHIVED'))`
   - `owner_conversation_id TEXT`
   - `target_kind TEXT NOT NULL CHECK (target_kind IN ('bot', 'group'))`
   - `target_bot_id TEXT` (nullable for built-in `@codex`/`@mock`)
   - `target_group_id TEXT`
   - `target_slug TEXT NOT NULL`
   - `mode TEXT NOT NULL DEFAULT 'independent' CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation'))`
   - `prompt TEXT NOT NULL`
   - `cwd TEXT NOT NULL`
   - `schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('interval', 'cron', 'once'))`
   - `interval_ms INTEGER`
   - `cron_expr TEXT`
   - `run_at INTEGER`
   - `catchup_policy TEXT NOT NULL DEFAULT 'latest_only' CHECK (catchup_policy IN ('skip', 'latest_only'))`
   - `catchup_grace_ms INTEGER NOT NULL DEFAULT 3600000`
   - `check_id TEXT REFERENCES authorized_checks(check_id)`
   - `delivery_channel TEXT NOT NULL DEFAULT 'inbox_only' CHECK (delivery_channel IN ('inbox_only', 'conversation_notify'))`
   - `delivery_conversation_id TEXT`
   - `max_runs_per_hour INTEGER NOT NULL DEFAULT 12` (`1..60`)
   - `next_run_at INTEGER`
   - `last_slot_key TEXT`, `last_fired_at INTEGER`, `last_status TEXT`
   - `consecutive_errors INTEGER NOT NULL DEFAULT 0`
   - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
   - Indexes: `idx_schedules_due ON schedules(status, next_run_at)`, `idx_schedules_owner ON schedules(owner_conversation_id, status)`.
3. **`schedule_runs`**:
   - `schedule_run_id TEXT PRIMARY KEY`
   - `schedule_id TEXT NOT NULL REFERENCES schedules(schedule_id) ON DELETE CASCADE`
   - `slot_key TEXT NOT NULL`
   - `planned_at INTEGER NOT NULL`, `triggered_at INTEGER NOT NULL`
   - `trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'catchup', 'manual'))`
   - `status TEXT NOT NULL CHECK (status IN ('RUNNING_PRECHECK', 'PENDING_DISPATCH', 'SKIPPED_NO_CHANGE', 'PRECHECK_ERROR', 'DISPATCHED', 'SUCCEEDED', 'FAILED', 'SKIPPED_BUDGET', 'SKIPPED_OVERLAP', 'SKIPPED_INVALID_TARGET'))`
   - `precheck_exit_code INTEGER`, `precheck_output_preview TEXT`
   - `dispatch_attempts INTEGER NOT NULL DEFAULT 0`, `next_dispatch_at INTEGER`
   - `snapshot_name TEXT`, `snapshot_target_slug TEXT`, `snapshot_config_sha256 TEXT`
   - `task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL`
   - `inbox_id TEXT`, `delivery_id TEXT`, `error_message TEXT`, `finished_at INTEGER`
   - `UNIQUE (schedule_id, slot_key)`
   - Index: `idx_schedule_runs_sched ON schedule_runs(schedule_id, triggered_at DESC)`.

---

## 2. Scheduler Module (`src/core/scheduler.mjs`)
Export `ScheduleManager`, `parseCronExpression`, `nextCronTimeAfter`, `prevCronTimeAtOrBefore`:
- **5-field Cron Parser**: Supports `*`, `*/step`, single values, comma lists, `a-b` ranges, `a-b/step`, DOW `0` & `7` both Sunday, standard cron DOM/DOW union when both restricted vs intersection when either is `*`. Rejects invalid expressions (`INVALID_CRON_EXPR`). Evaluated in local wall time with bounded iteration (up to 4 years, DST-safe).
- **Precheck Authorization (`local_admin` ONLY)**:
  - `authorizeCheck({ name, script_path, description, default_timeout_ms })`: Validates `name` (`^[a-z0-9][a-z0-9_-]{0,63}$`, rejecting reserved `chk_` prefix to avoid ID/name ambiguity) and `description` (`<= 512` chars), checks script via `lstatSync` + `accessSync(..., R_OK | X_OK)` (not symlink, regular file, not world-writable `mode & 0o002`, readable and executable), resolves `realpathSync`, verifies path is NOT inside `dataRoot` or protected credential/system roots (reuse `validateSafeWorkspaceCwd` rules on `dirname(scriptPath)` + never inside `dataRoot`), computes SHA-256 of exact file bytes, inserts/updates `authorized_checks` as `ACTIVE`.
  - `revokeCheck({ check_id, name })`: Sets `status = 'REVOKED'`, `revoked_at = now`.
  - `listChecks({ include_revoked = false, limit = 50, offset = 0 })`: Bounded paginated read-only list (`limit` 1..100 default 50, `offset` >= 0, `has_more`, `next_offset`; `check_id`, `name`, `default_timeout_ms`, `description` <= 512 chars, `status`, `authorized_at`; `script_path` and `sha256` included for `local_admin` and omitted for `mcp_server`).
- **Schedule CRUD, Pagination & Access Control**:
  - `createSchedule`, `updateSchedule` (caps `name` <= 128 chars), `listSchedules` (bounded `limit` 1..100 default 50, `offset` >= 0, SQL-projected `prompt` preview <= 512 chars + `prompt_truncated`, `has_more`, `next_offset`), `getSchedule` (full row), `pauseSchedule`, `resumeSchedule`, `deleteSchedule` (sets `status = 'ARCHIVED', next_run_at = NULL`), `listScheduleRuns` (bounded `limit` 1..100 default 25, `offset` >= 0, SQL-projected `precheck_output_preview` <= 512 chars + `precheck_output_truncated`, `has_more`, `next_offset`), `runScheduleNow`.
  - Validates `parseCronExpression(cron_expr)` explicitly during schedule normalization whenever `schedule_kind === 'cron'` (rejecting missing/malformed cron with `INVALID_CRON_EXPR`).
  - Enforces strict conversation ownership (`owner_conversation_id === ctx.conversationId` for `mcp_server`), validates target Bot/Group readability & ACTIVE status, validates `cwd` via Hub's `#resolveAuthorizedCwd`, validates `check_id`/`check_name` points to an `ACTIVE` `authorized_checks` row, validates `delivery_conversation_id` (for `mcp_server`, if `conversation_notify` is chosen, `delivery_conversation_id` MUST equal `ctx.conversationId`).
  - Minimum interval: `this.minIntervalMs` (default `60000`, injectable via Hub constructor option for fast tests).
- **Tick Loop, Catch-Up, Capacity Retry & Execution**:
  - Injectable clock `this.now = () => number` (default `Date.now`), injectable `schedulerTickMs` (default `5000`; `0` disables background interval while allowing explicit `tick()`), injectable `conversationDeliveryAdapter` (default uses `agentapi send-message` if present, without `--as-user`).
  - **Non-blocking claim vs async execution**: Separate synchronous/serialized slot claiming & selection from bounded asynchronous execution (`#inFlightRuns` / `#delivering` dedup + `#pending` tracking for clean `stop()`). Subsequent ticks NEVER wait on slow prechecks or slow delivery retries from an earlier tick before claiming newly eligible schedules!
  - Due schedule handling:
    - Computes latest eligible slot `<= tickNow` and advances `next_run_at` to strictly `> tickNow` (`NULL` + `COMPLETED` for `once`), persisting `snapshot_name`, `snapshot_target_slug`, and immutable `snapshot_config_sha256` (SHA-256 over `{ check_id, cwd, target_kind, target_group_id, target_bot_id, target_slug, prompt, mode }`) at claim time.
    - If overdue beyond `catchup_grace_ms` (or `catchup_policy === 'skip'` when overdue > 1 slot): advances `next_run_at` without firing stale burst!
    - Overlap guard: if this `schedule_id` already has an active `RUNNING_PRECHECK`, `PENDING_DISPATCH`, or `DISPATCHED` run whose task is still non-terminal -> insert `SKIPPED_OVERLAP`.
    - Hourly budget guard: count `schedule_runs` in `[tickNow - 3600000, tickNow]` with `status IN ('PENDING_DISPATCH', 'DISPATCHED', 'SUCCEEDED', 'FAILED')`; if `>= max_runs_per_hour` -> insert `SKIPPED_BUDGET`.
    - Atomic `INSERT INTO schedule_runs` enforces `UNIQUE(schedule_id, slot_key)` inside `BEGIN IMMEDIATE` (duplicate slot silently skipped!).
  - **Precheck Execution**:
    - Re-checks DB `status === 'ACTIVE'`, `lstat` + `R_OK | X_OK`, reads exact bytes & compares SHA-256; on mismatch -> `PRECHECK_ERROR` + `bot_inbox` alert!
    - Executes via async `execFile(check.script_path, [], { cwd, env: buildSafeChildEnv({}), timeout: check.default_timeout_ms, maxBuffer: 64 * 1024 })` (no shell!).
    - Exit `0` -> wake; Exit `10` -> `SKIPPED_NO_CHANGE`; other exit/timeout/overflow/error -> `PRECHECK_ERROR` + `bot_inbox` alert!
  - **Read-Only Scheduled Task Dispatch, Capacity Retry & Completion Hook**:
    - Re-validates `cwd`, target Bot/Group `ACTIVE` status, and immutable `snapshot_config_sha256` (so edits during precheck OR capacity backoff — with or without Hub restart — are caught as `SCHEDULE_CHANGED` -> `SKIPPED_INVALID_TARGET` + `bot_inbox` alert, never submitting modified prompts/targets!).
    - Dispatches via Hub with `origin: 'scheduled_job'`, `write_policy: 'readonly'`, `ephemeral: true` — ALSO enforced centrally inside `AgentPodHub.submitTask()` for ALL `origin === 'scheduled_job'` callers!
    - On transient `CONCURRENCY_LIMIT_EXCEEDED`: transition run to `PENDING_DISPATCH` (incrementing `dispatch_attempts`, setting bounded backoff `next_dispatch_at`) preserving original `slot_key`/`planned_at` and retrying on subsequent ticks up to 3 dispatch attempts / deadline (`planned_at + max(catchup_grace_ms, 60000)`), transitioning to `FAILED` + `bot_inbox` alert if exhausted. Other unexpected submission errors transition to `FAILED` + `bot_inbox` alert.
    - When the dispatched task settles (hooked cleanly from `#notifyWaitersIfTerminal`), reconciles the linked `schedule_runs` row (`SUCCEEDED` / `FAILED`) using immutable `snapshot_name`/`snapshot_target_slug` for attribution, resets or increments `consecutive_errors`, writes an authoritative `bot_inbox` entry, creates a `delivery_outbox` record, and if `delivery_channel === 'conversation_notify'` activates `markSystemDeliveryWindow` BEFORE invoking the delivery adapter (recording `status = 'DEFERRED', last_error = 'ATTEMPT_IN_FLIGHT'` as an explicit attempt lease, with at-least-once retry up to 3 attempts on failure; external delivery during crash has unknown-outcome semantics resolved explicitly on startup).
  - **Hub Restart Recovery (`reconcileOnStartup`)**:
    - Performs fast DB-only recovery BEFORE Hub opens its socket (does NOT await external delivery adapters during startup; pending delivery retries run asynchronously after `start()` or on `tick()`).
    - Marks any residual `RUNNING_PRECHECK` rows without a committed task as `PRECHECK_ERROR` (`'Hub restarted during precheck'`), and links committed-but-unlinked tasks cleanly.
    - Reconciles any `DISPATCHED` rows whose linked `task_id` is already terminal (`SUCCEEDED` -> `SUCCEEDED`, others -> `FAILED`) and ensures `bot_inbox` entry exists (preserving snapshot attribution).
    - Reconciles any interrupted `delivery_outbox` rows (`status = 'DEFERRED'` / `ATTEMPT_IN_FLIGHT`, or `PENDING` with `attempt_count >= 3`): if `attempt_count >= 3`, marks terminal `FAILED` (`'Hub restarted during final delivery attempt (outcome unknown; check inbox)'`) and writes an actionable `bot_inbox` alert; if `attempt_count < 3`, marks `FAILED` with `next_attempt_at = now` for retry.

---

## 3. Hub Integration, Hook, MCP Server, CLI, UI & Skill
1. **`src/core/hub.mjs`**:
   - Accept optional constructor params: `clock`, `schedulerTickMs`, `minScheduleIntervalMs`, `conversationDeliveryAdapter`.
   - Instantiate `this.scheduleManager = new ScheduleManager(this, ...)`; call `this.scheduleManager.reconcileOnStartup()` in `recoverInFlightTasks()`; start scheduler timer after socket listen and stop cleanly in `stop()`.
   - Notify `this.scheduleManager.onTaskSettled(taskId, parentStatus)` when a terminal task settles.
   - Add `local_admin` RPCs: `check_authorize`, `check_revoke`, `check_list`, `schedule_list`, `schedule_get`, `schedule_create`, `schedule_update`, `schedule_pause`, `schedule_resume`, `schedule_delete`, `schedule_run_now`, `schedule_runs`, `scheduler_tick` (admin/test trigger!).
   - Add `mcp_server` hook-ticket-bound RPCs: `check_list`, `schedule_list`, `schedule_get`, `schedule_create`, `schedule_update`, `schedule_pause`, `schedule_resume`, `schedule_delete`, `schedule_run_now`, `schedule_runs` (NEVER `check_authorize` / `check_revoke`!).
   - Enforce `system_delivery` window denial in `mintTicket` for ALL mutating schedule actions (`schedule_create`, `schedule_update`, `schedule_pause`, `schedule_resume`, `schedule_delete`, `schedule_run_now`).
   - Include `schedules` and `authorized_checks` in `getWorkbenchOverview(ctx)`.
2. **`src/hooks/pre_tool_use.mjs`**:
   - Add `pod_schedule_manage` classification for all 10 actions (`list`, `get`, `create`, `update`, `pause`, `resume`, `delete`, `run_now`, `runs`, `checks_list`).
3. **`src/mcp/server.mjs`**:
   - Register `pod_schedule_manage` MCP tool and route all 10 actions to the Hub RPCs.
4. **`bin/agent-pod.mjs`**:
   - Add `checks <list|authorize <name> <script_path> [description...]|revoke <check_id_or_name>>` and `schedules <list|pause <id>|resume <id>|run-now <id>>`.
5. **`src/mcp/ui/workbench.mjs`**:
   - Add read-only tab `定时任务` (`data-tab="schedules"`) displaying `overviewData.schedules` and `overviewData.authorized_checks` strictly via `textContent`.
6. **`skills/agent-pod/SKILL.md`**:
   - Document Phase 4 scheduling, `pod_schedule_manage`, `agent-pod.mjs checks authorize`, 3-state precheck exit codes (`0`/`10`/other), and default `inbox_only` delivery.

---

## 4. Acceptance Tests (`tests/phase4_scheduler.test.mjs`)
All existing 16 tests + new Phase 4 tests (`P4-1`, `P4-2`, `P4-3`) must pass (`npm test` -> **19/19 PASS**, zero regressions):
- **`P4-1`**: Admin-only `check_authorize`/`revoke`, symlink/world-writable/protected-root rejection, 3-state prechecks (`0` wakes readonly Bot with precheck stdout + inbox; `10` = `SKIPPED_NO_CHANGE` with 0 tasks/0 inbox; exit `1`, timeout, and post-auth SHA-256 tampering = `PRECHECK_ERROR` with 0 tasks + inbox alert).
- **`P4-2`**: Cron parser (valid expressions, DOM/DOW semantics, Sunday `0`/`7`, malformed rejection), one-shot (`once` -> `COMPLETED`), simulated 6-hour Mac sleep catch-up (`latest_only` fires ONCE, `skip` skips, `UNIQUE(schedule_id, slot_key)` prevents duplicates across ticks & restarts), `SKIPPED_OVERLAP`, `SKIPPED_BUDGET`, and crash recovery of `RUNNING_PRECHECK` + `DISPATCHED` runs.
- **`P4-3`**: `inbox_only` default vs `conversation_notify` (verifies `system_delivery` window is active BEFORE delivery & blocks recursive `pod_submit`/`pod_schedule_manage` via real `pre_tool_use.mjs` hook, plus retry on transient failure), cross-conversation ownership denial, `scheduled_job` forbidden from `workspace_write` even on RW-capable Bot, `v15 -> v16` migration, and executable Workbench `schedules` tab VM DOM test (including `<script>` XSS safety).
