# Phase 4 Summary — Autonomous Scheduling, SHA-256 Prechecks & Controlled Delivery (`SCHEMA_VERSION = 16`)

> **Self-Hosting Development & Dual-Review Lineage**:
> - **Spec authored by Antigravity**: [`docs/PHASE4_SPEC.md`](PHASE4_SPEC.md).
> - **Implemented by ONE Fixed Codex Coder Thread** (`thr_69527264-fc9`, persistent native Codex Session UUID `01a27837-a9fe-7632-943e-6185c1484b65`, `mode="single"`, `write_policy="workspace_write"` under Seatbelt `pod_rw`):
>   - Initial implementation across 3 focused turns (`tsk_4053aee7-11f`, `tsk_8fdda091-51e`, `tsk_6981ec98-a7d`), followed by iterative review fix turns on the exact same fixed Codex Session UUID (`tsk_f1ee968c-6b2`, `tsk_74a403ee-731`, `tsk_45c5e1c8-599`, `tsk_029e8dfb-6ac`, `tsk_d17c0f98-9e1`, `tsk_46f0a0c4-cfa`, `tsk_73a6ce4d-521`).
> - **Independent Dual-Review (Antigravity + 5 Separate Independent Read-Only Codex Reviewers)**:
>   - Round 1 (`tsk_e2d97d7d-178`, UUID `01a2783f-4212-7812-8d12-cb2423c1f81d`): identified `P1-01..P1-04` and `P2-01..P2-05`.
>   - Round 2 (`tsk_37920280-263`, UUID `01a27851-4a32-75e0-8c7d-b6faad90f9a2`): closed `P1-03`, `P2-01..P2-04`; identified `P1-R2-01` (cross-tick starvation), `P1-R2-02` (immutable backoff config fingerprint), `P2-R2-01..P2-R2-03`.
>   - Round 3 (`tsk_e0529b78-f15`, UUID `01a2788c-bc35-7bf0-bc5c-87f4ac1cd21f`): closed `P1-R2-01`, `P2-R2-01`; identified `P1-R3-01` (fail-closed NULL fingerprint), `P1-R3-02` (reject `thread_id` on `scheduled_job`), `P2-R3-01`.
>   - Round 4 (`tsk_9662c006-863`, UUID `01a27890-7986-7812-9d65-2c6001bd3cfe`): **0 P0, 0 P1, 0 production defects**, closed `P1-R3-01` and `P1-R3-02`; requested expanding `P2-R3-01` from 2 items to 5 items against 4 workers.
>   - Round 5 (`tsk_6d988dc4-d51`, UUID `01a27894-0dcb-7a30-8a62-1dd83e4affe2`): confirmed `P2-R3-01` **fully closed** via independent mutation check (0 remaining code or test defects).

---

## Core Architecture & Security Invariants

1. **Single-Writer Hub Scheduler (`src/core/scheduler.mjs` + `src/core/hub.mjs`)**:
   - All schedule evaluation, slot claiming, precheck execution, task dispatch, `bot_inbox` writing, and `delivery_outbox` state transitions execute exclusively inside `AgentPodHub` (`ScheduleManager`).
   - Synchronous claim/select phase inside `tick()` claims all eligible slots and reserves due `#retryingRuns` and `#delivering` IDs BEFORE dispatching bounded async execution pools (`mapBounded`, concurrency 4), preventing slow prechecks or slow deliveries from starving subsequent ticks or expiring unrelated jobs.
   - `reconcileOnStartup()` runs DB-only recovery before the Hub opens its Unix socket; external delivery retries run asynchronously after `start()` or on `tick()`.

2. **Zero Arbitrary Shell Commands & SHA-256 Prechecks**:
   - `check_authorize` and `check_revoke` are strictly `local_admin`-only (`bin/agent-pod.mjs checks authorize|revoke`), reserving the `chk_` prefix (`INVALID_CHECK_NAME`).
   - `inspectScript()` rejects symlinks, non-regular files, world-writable files (`mode & 0o002`), non-readable/non-executable files (`R_OK | X_OK`), paths inside `dataRoot`, and protected system/credential roots (`validateSafeWorkspaceCwd`), storing canonical `realpathSync` + exact byte SHA-256.
   - `listChecks()` returns `script_path` and `sha256` ONLY to `local_admin` and redacts both for `mcp_server` / Workbench.
   - Prechecks re-verify active DB status, file integrity, and SHA-256 on every run and execute directly via `execFile(..., { shell: false, env: buildSafeChildEnv({}), timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 })`:
     - Exit `0`: wakes isolated readonly task with truncated stdout (max 4096 chars, labeled untrusted data).
     - Exit `10`: `SKIPPED_NO_CHANGE` (zero LLM call, zero inbox alert, resets `consecutive_errors = 0`).
     - Any other exit, signal, timeout, `maxBuffer` overflow, revoked check, or SHA-256 mismatch: `PRECHECK_ERROR` (zero LLM call, increments `consecutive_errors`, writes actionable `bot_inbox` alert).

3. **Strict Isolated Read-Only Scheduled Execution (Central Hub Boundary)**:
   - Enforced centrally inside `AgentPodHub.submitTask()` for ALL `origin === 'scheduled_job'` callers (both single Bot and persistent Group): rejects `write_policy !== 'readonly'` (`FORBIDDEN_WRITE_POLICY`), rejects `ephemeral === false` (`INVALID_PARAMS`), and rejects any existing `thread_id` (`INVALID_PARAMS`) so scheduled runs never write code, never resume active provider sessions, and never pollute user conversation threads.

4. **Cron, Bounded Sleep/Wake Catch-Up, Durable Capacity Retries & Crash Recovery**:
   - Zero-dependency 5-field local-wall-time cron parser/evaluator (`parseCronExpression`, `nextCronTimeAfter`, `prevCronTimeAtOrBefore`) supporting `*`, `*/step`, comma lists, `a-b` ranges, `a-b/step`, Sunday `0`/`7`, and standard DOM/DOW union vs intersection semantics.
   - Exact slot deduplication via `UNIQUE(schedule_id, slot_key)` inside `BEGIN IMMEDIATE`, `catchup_policy IN ('latest_only', 'skip')`, `catchup_grace_ms`, `SKIPPED_OVERLAP`, and rolling 1-hour `SKIPPED_BUDGET`.
   - Transient `CONCURRENCY_LIMIT_EXCEEDED` transitions runs to durable `PENDING_DISPATCH` (up to 3 attempts within deadline, exponential backoff 1s/2s), preserving `slot_key`, `planned_at`, `snapshot_name`, `snapshot_target_slug`, and immutable `snapshot_config_sha256` (fail-closed `SCHEDULE_CHANGED` if edited during backoff or if a migrated row lacks a digest).
   - Startup recovery reconciles committed-but-unlinked tasks first, marks orphaned `RUNNING_PRECHECK` as `PRECHECK_ERROR`, reconciles terminal `DISPATCHED` runs + `bot_inbox`, and resolves interrupted `delivery_outbox` leases (`status = 'DEFERRED'`, `ATTEMPT_IN_FLIGHT`): retries `< 3` attempts and finalizes `>= 3` attempts as explicit `FAILED` (unknown outcome) with a deduplicated `ibx_dlv_<delivery_id>` alert.

5. **Safe-Default Delivery, Re-Entrancy Guard, Pagination & UI**:
   - `delivery_channel` defaults to `'inbox_only'`. Explicit `'conversation_notify'` enforces `delivery_conversation_id === ctx.conversationId` for `mcp_server`, activates `system_delivery_windows` BEFORE calling `conversationDeliveryAdapter` (blocking `pod_submit` and all 6 mutating `pod_schedule_manage` actions via `PreToolUse` + `mintTicket`), and uses at-least-once retry (max 3 attempts).
   - Bounded pagination (`limit` 1..100, `offset`, `has_more`, `next_offset`), explicit name/description length caps (128/512 chars), SQL-projected 512-char previews (`substr(...)`), and 30-item Workbench caps.
   - Exposed via `pod_schedule_manage` MCP tool + `src/hooks/pre_tool_use.mjs` (10 actions), `bin/agent-pod.mjs` (`checks` / `schedules`), `src/mcp/ui/workbench.mjs` (`定时任务` tab via `textContent`), and `skills/agent-pod/SKILL.md`.

---

## Database Schema (`src/core/db.mjs`, `SCHEMA_VERSION = 16`)
- Added `authorized_checks`, `schedules`, and `schedule_runs` tables + indexes (`idx_schedules_due`, `idx_schedules_owner`, `idx_schedule_runs_task`, `idx_schedule_runs_sched`) via shared `SCHEDULER_SCHEMA` in both fresh DDL and `runMigrations` (`v1..v15 -> v16`, plus automatic rebuild/column upgrades for earlier v16 dev schemas).

---

## Verified Test Coverage (`19/19 PASS`)
Full verbatim test output archived in [`docs/evidence/phase4_test_run.txt`](evidence/phase4_test_run.txt) (`97.82s`, `pass 19`, `fail 0`).

| Test | Directly Asserted Coverage |
|---|---|
| `P4-1` (`tests/phase4_scheduler.test.mjs`) | Admin-only `check_authorize`/`check_revoke`, `chk_` prefix reservation, symlink/world-writable/`0644`/directory/`dataRoot`/`/etc/hosts` rejection, non-admin `checks_list` redaction (`script_path`/`sha256` omitted), 3-state prechecks (`0` wake + untrusted stdout, `10` `SKIPPED_NO_CHANGE`, exit `1`/timeout/`>64 KiB` maxBuffer overflow/SHA-256 tamper/revoked -> `PRECHECK_ERROR` + `bot_inbox` alert), bounded `schedule_list`/`schedule_runs`/`check_list` pagination & length caps, Workbench 30-item cap for both schedules & checks, real `bin/agent-pod.mjs` CLI subprocess (`checks` & `schedules`), and real `src/mcp/server.mjs` stdio JSON-RPC subprocess (`tools/list` + read & mutating `pod_schedule_manage` calls via real `PreToolUse` tickets). |
| `P4-2` (`tests/phase4_scheduler.test.mjs`) | 5-field cron parser & evaluator (ranges, steps, Sunday `0`/`7`, DOM/DOW union vs intersection, missing/malformed `INVALID_CRON_EXPR`), one-shot (`once` -> `COMPLETED`), simulated 6-hour sleep catch-up (`latest_only`, grace expiry, `skip`, `UNIQUE(schedule_id, slot_key)` across restarts), `SKIPPED_OVERLAP`, `SKIPPED_BUDGET`, restart recovery (orphaned `RUNNING_PRECHECK`, terminal `DISPATCHED`, committed-but-unlinked tasks), actual cron-driven persistent Bot Group dispatch + pause/resume/retime, real 8-slot Hub capacity saturation -> `PENDING_DISPATCH` -> retry success, capacity exhaustion & deadline expiry, config edits during backoff (live, across restart, and migrated intermediate-v16 NULL-digest fail-closed), central `submitTask` `scheduled_job` boundary (`workspace_write`, `ephemeral: false`, and existing `thread_id` with active session rejected), live early-settlement ordering, 5-item/4-worker `AggregateError` queue-drain & `#retryingRuns` reservation release, and concurrent slow-precheck isolation. |
| `P4-3` (`tests/phase4_scheduler.test.mjs`) | `inbox_only` default vs `conversation_notify` (verifies `system_delivery_windows` active BEFORE adapter call + real `pre_tool_use.mjs` hook denying `pod_submit` and all 6 mutating `pod_schedule_manage` actions), transient failure retry, cross-tick starvation isolation (Tick 2 claims newly due `once` schedule while Tick 1's gated delivery remains blocked), non-blocking startup watchdog, interrupted delivery recovery (`DEFERRED` `attempt_count = 1` retry, `DEFERRED` & legacy `PENDING` `attempt_count = 3` terminal `FAILED` + deduplicated `ibx_dlv_` alert + 2nd-restart idempotency), immutable mid-run rename/target attribution snapshot, cross-conversation ownership denial across all actions, `v15 -> v16` and early-v16 rebuild migrations, and executable `node:vm` Workbench `定时任务` tab DOM test with `<script>alert(1)</script>` XSS check. |
| Existing 16 Suites | All 16 Phase 1–3.2 tests (`T02/T03`, `T06/T07/T10`, `T09-1..3/T04/T11/T12`, `P2-1..P2-4`, `P3-1..P3-4`, `P3.2-1/1b/2`) pass with zero regressions. |

**Explicit Scope Boundaries**: Automated `conversation_notify` tests inject a deterministic `conversationDeliveryAdapter` rather than sending messages into a live Antigravity UI conversation (host `agentapi send-message` delivery itself is verified separately in `T02/T03`); cron evaluation operates in local wall time treating repeated DST fall-back minutes as distinct physical instants; external delivery provides at-least-once retry semantics with explicit unknown-outcome diagnostics if the Hub crashes during the final attempt; Workbench UI tests run inside a simplified Node `vm` DOM model verifying text-rendering safety rather than full browser certification.
