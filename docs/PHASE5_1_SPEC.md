# Agent Pod Phase 5.1 Specification — Stability & Daily UX Polish

> **Source**: Independent dual review by `@codex` + `@qoder` (`tsk_6a7f2e4a-106`).
> **Scope Rule (Personal Single-User Mac Tool)**: Fix the 4 concrete daily-use pain points cleanly with minimal, readable code. No DB schema bump (`SCHEMA_VERSION` stays `17`), no big refactor of `hub.mjs`, no enterprise bloat.

---

## 1. Non-Blocking Async CLI Capability Probing (`codex.mjs`, `stream_json.mjs`, `hub.mjs`)
- Increase capability cache TTL from `60_000` ms to `600_000` ms (10 minutes) in both `CodexAdapter` and `ReadonlyCliAdapter`.
- Add `async refreshCapabilities()` using async `execFile` (non-blocking) to both `CodexAdapter` (running its Seatbelt self-test probes asynchronously via `execFile` instead of `spawnSync`/`execFileSync`!) and `ReadonlyCliAdapter`.
- In `getCapabilities()`:
  - If a cached probe exists and is still fresh (`< 600_000` ms), return it immediately.
  - If a cached probe exists and is stale (`>= 600_000` ms), return the cached probe immediately AND trigger `void this.refreshCapabilities()` in the background (deduplicated with a single `#refreshPromise`) so the Hub event loop is NEVER blocked!
  - Only if `#probe` is `null` (cold cache when called directly outside `hub.start()`), run a one-time probe.
- In `AgentPodHub.start()`: pre-warm all adapters in parallel via `await Promise.allSettled([...this.adapters.values()].map(a => a.refreshCapabilities?.()))` BEFORE opening the socket (or non-blocking on startup — wait: awaiting parallel async probes before returning from `start()` takes <1s total and keeps `list_agents` immediately warm without blocking event-loop ticks!).

## 2. Reliable Interactive Wakeup & `queue_followup` Recovery + Retry (`hub.mjs`)
- **Mark `inbox_only` outbox rows as `'SENT'`** at `hub.mjs:2636` when `#recomputeParentTaskStatusInTx` inserts `dlv_<task_id>` (since `bot_inbox` is written atomically in the same transaction), so Workbench pending counts are accurate.
- **Keep `queued_followup_json` durable until dispatched**:
  - In `#onInteractiveTaskSettled(taskId, status)`: use an in-memory `this.activeCompletionTasks` Set to prevent concurrent duplicate handling instead of wiping `queued_followup_json` before `followupTask` succeeds!
  - Only clear `queued_followup_json = NULL` AFTER `followupTask` commits (or if `status === 'CANCELLED'` / non-retryable failure).
  - If `followupTask` fails with transient `CONCURRENCY_LIMIT_EXCEEDED`, retry up to 2 times with a short backoff (1s, 2s) before falling back to waking the user with the error note.
- **Retry failed interactive wakeups (`delivery_outbox`)**:
  - If `taskWakeupAdapter` fails transiently in `#sendTaskWakeup`, retry up to 2 more times (3 total attempts, 2s / 5s delay, tracked in `this.pendingWakeups`, stopping cleanly if `this.stopping` / `!this.server?.listening`).
- **Post-listen recovery in `AgentPodHub.start()`**:
  - Right after `server.listen()` succeeds, call `this.#recoverInteractiveCompletions()` to scan:
    1. Terminal non-cancelled tasks with `notify_on_complete = 1 OR queued_followup_json IS NOT NULL` -> call `this.#trackCompletion(row.task_id, row.status)`.
    2. Failed/pending `delivery_outbox` rows with `origin = 'user_request' AND channel = 'conversation_notify' AND status IN ('PENDING', 'FAILED') AND attempt_count < 3` -> re-attempt wakeup cleanly.

## 3. Unified Follow-Up Context, Group Follow-Up Routing & Bot Memory Session Refresh (`hub.mjs`, `bots.mjs`)
- **Unified context in `followupTask`**:
  - Inside `followupTask`, if the parent thread has no `ACTIVE` `provider_sessions` binding, apply `this.#withFallbackContext(parentTask, prompt)` (avoiding double-wrapping if the prompt already starts with `[Context from previous turn]`), so plain `pod_task(action="followup")` after an `independent` task remembers the prior turn just like `queue_followup`!
- **Group follow-up routing**:
  - Inside `followupTask`, if `parentTask.group_id` is set, route through `this.sendGroupMessage({ group_id: parentTask.group_id, thread_id: parentTask.thread_id, message: prompt, cwd: parentTask.cwd, wait_seconds: params.wait_seconds, notify_on_complete: params.notify_on_complete }, ctx)` (enforcing `write_policy === 'readonly'`) so Group `@mention` routing, `RULES.md`, and Group `MEMORY.md` are preserved cleanly on both `followup` and `queue_followup`!
- **Bot memory / `USER.md` session refresh (`src/core/bots.mjs`)**:
  - When `memory_append`, `memory_forget`, or `memory_undo` mutates a Bot's `MEMORY.md`, invalidate that Bot's `ACTIVE` `provider_sessions` (`status = 'INVALIDATED'`) and bump `bots.session_generation` so the next turn starts a fresh session with the updated memory (especially important for immediate forgetting!).
  - When `user_md_set_section` updates a section in `USER.md`, invalidate `ACTIVE` `provider_sessions` (and bump `session_generation`) for active Bots whose effective allowed sections include that section!
  - Check existing `tests/phase2_bots_memory_and_ask.test.mjs` to ensure no existing assertion expects an old session UUID to survive a memory edit (update/verify cleanly if needed).

## 4. Personal Mac Proxy Env, Zero-Grace Cron Jitter & Workbench Auto-Refresh (`base.mjs`, `stream_json.mjs`, `scheduler.mjs`, `workbench.mjs`)
- **Proxy env for non-Codex CLIs (`src/core/adapters/base.mjs`, `src/core/adapters/stream_json.mjs`, `src/core/supervisor.mjs`)**:
  - Support opt-in `includeProxyEnv: true` on `buildSafeChildEnv` (forwarded via supervisor spec from `ReadonlyCliAdapter`, default `false` so Codex Seatbelt tests `T06` remain 100% untouched!) passing through `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` (and lowercase variants) when set in host env.
- **Zero-grace cron jitter safety (`src/core/scheduler.mjs`)**:
  - For normal non-missed slots (`!missed`), apply a poll-jitter floor of `Math.max(s.catchup_grace_ms, this.schedulerTickMs * 2)` before skipping (note when `schedulerTickMs === 0` in deterministic tests, floor is `0`, preserving all existing tests while preventing 5s production poll jitter from dropping `catchup_grace_ms: 0` jobs!).
- **Workbench auto-refresh & error notice (`src/mcp/ui/workbench.mjs`)**:
  - Display a visible error text notice (via `textContent`) when manual/auto refresh returns null or an error instead of failing silently.
  - When `overviewData.recent_tasks` contains any non-terminal task (`QUEUED`/`RUNNING`/`SPAWNING`/`RECOVERING`), automatically trigger a gentle 5-second refresh timer (cancelled when all tasks settle or on `refresh` reset).

## 5. Idle-Queued & Batched Interactive Wakeup (`src/core/hub.mjs`)
- **Do not interrupt active Antigravity turns (`wakeConversation`)**:
  - When querying `GetConversation` (`conv = data.conversation ?? data`), in addition to returning `{ skipped: true }` if `conv?.annotations?.archived === true`, check `conv?.state?.runState === 'RUN_STATE_RUNNING'` and return **`{ deferred: true }`** without calling `sendConversationMessage`.
- **Per-conversation FIFO wakeup drain & batching (`src/core/hub.mjs`)**:
  - Serialize interactive wakeups per `conversation_id` (using `delivery_outbox` rows where `origin = 'user_request' AND channel = 'conversation_notify' AND status IN ('PENDING','FAILED') AND attempt_count < 3 ORDER BY created_at ASC, rowid ASC`) with at most one active drain loop per `conversation_id` (tracked in `this.pendingWakeups`, stopped cleanly on `this.completionStop.signal`).
  - When `taskWakeupAdapter` returns `{ deferred: true }`: do **NOT** increment `attempt_count` or mark `FAILED`; wait `this.wakeupPollMs` (constructor option, default `2000` ms, bounded max continuous defer window e.g. 15 min) and re-query `delivery_outbox` until the conversation becomes `RUN_STATE_IDLE`.
  - When **1** pending wakeup exists for that conversation: keep the exact existing single-task wakeup message format and `taskWakeupAdapter` payload (`{ conversation_id, task_id, mode, status, message }`) for 100% backward compatibility.
  - When **multiple** tasks finish while the conversation is busy: merge them in FIFO order into **one** clean batched wakeup message (`[Agent Pod 批量任务完成] 共 N 个任务已完成：...`, bounded preview per task, noting `pod_task(action="result", task_id="...")`), pass `{ conversation_id, task_id: rows[0].task_id, task_ids, mode: 'batch', status: 'BATCH', message }`, and mark all included outbox rows `SENT` together (or retry transient failures together up to 3 attempts).

---

## Focused Verification (`tests/phase5_1_polish.test.mjs`)
Add concise, practical tests verifying:
1. Async capability refresh returns stale cache immediately without blocking and updates in background; 10-min TTL respected.
2. Hub restart recovers unconsumed `notify_on_complete=1` and `queued_followup_json` on terminal tasks; transient wakeup adapter failure retries and succeeds; `inbox_only` outbox row is `'SENT'`.
3. Plain `followup` after an `independent` task preserves prior turn context; Group `followup` / `queue_followup` routes cleanly via `sendGroupMessage` preserving `@mention` routing.
4. Bot `memory_append` / `memory_forget` invalidates active `provider_sessions` so the next turn does not reuse stale session memory.
5. `buildSafeChildEnv({ includeProxyEnv: true })` passes `HTTPS_PROXY` while default `false` strips it; zero-grace `once` schedule with `schedulerTickMs: 5000` survives 3s normal poll jitter; Workbench VM test verifies refresh error display.
6. Idle-queued & batched wakeup: while `taskWakeupAdapter` returns `{ deferred: true }` (simulating `RUN_STATE_RUNNING`), Hub does NOT burn `attempt_count` and keeps both completed tasks queued in FIFO order; once the conversation turns idle, Hub delivers ONE merged wakeup containing both task IDs and marks both `delivery_outbox` rows `SENT` (also unit-test `wakeConversation` returning `{ deferred: true }` when `GetConversation` reports `state.runState === 'RUN_STATE_RUNNING'`).
