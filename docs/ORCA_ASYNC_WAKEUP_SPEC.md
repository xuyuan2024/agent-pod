# Lightweight Orca-Style Async Wakeup & Queued Follow-Up (`SCHEMA_VERSION = 17`)

> **Design Principle (Personal Single-User Tool)**:
> Agent Pod is a personal macOS productivity plugin for one user. Keep this implementation **small, clean, direct, and easy to maintain** (~120–180 lines of production code). Avoid speculative multi-tenant or enterprise defensive bloat.

## Goals
Give Antigravity the same non-blocking async workflow as Orca:
1. Antigravity dispatches a task (`pod_submit`, `pod_task(action="followup")`, `pod_send`) with `wait_seconds: 0`, replies 1 concise sentence, and **stops its turn immediately** (`RUN_STATE_IDLE`) while Codex runs detached in the Hub Sidecar.
2. While Codex is running, the user can freely chat with Antigravity or send supplemental info **without stopping/killing Codex**.
3. When Codex finishes, Hub automatically wakes the caller conversation via `agentapi send-message <caller_conversation_id> <summary>` (checking it is not archived, sending at most once, and NOT setting `system_delivery_windows` on user-initiated tasks so Antigravity can continue working immediately).
4. If the user sends supplemental instructions while Codex is still running, Antigravity can call `pod_task(action="queue_followup", task_id=..., prompt=...)` so Hub automatically runs a follow-up turn on the same Thread/Session right after the current turn settles (never killing the in-flight run unless the user explicitly cancels).

---

## Minimal Changes Required

### 1. Database (`src/core/db.mjs`, `SCHEMA_VERSION = 17`)
- Bump `SCHEMA_VERSION = 17` (update `'16'` -> `'17'` in `tests/hub_lock_and_recovery.test.mjs`, `tests/phase3_2_workspace_write.test.mjs`, and `tests/phase4_scheduler.test.mjs`).
- Add 2 columns to `tasks` (both fresh DDL and `runMigrations` via `ALTER TABLE tasks ADD COLUMN ...` if missing):
  - `notify_on_complete INTEGER NOT NULL DEFAULT 0`
  - `queued_followup_json TEXT`

### 2. Hub (`src/core/hub.mjs`)
- Add optional constructor option `taskWakeupAdapter` (injectable for fast tests; default helper checks `GetConversation` if `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` exist to skip archived chats, then executes `agentapi send-message <conversation_id> <message>` without `--as-user`; when `this.enableTestMock && !customTaskWakeupAdapter`, default adapter is a no-op so existing mock tests never hit the live Antigravity host).
- **Arming completion wakeup (`#armTaskWakeupIfRunning`)**:
  - Support optional boolean `params.notify_on_complete` on `submit_task`, `followup_task`, and `group_send`.
  - Default `wantsNotify`: `params.notify_on_complete !== undefined ? Boolean(params.notify_on_complete) : (ctx.callerRole === 'mcp_server' && effectiveOrigin === 'user_request')`.
  - Right before returning the snapshot from `submitTask`, `followupTask`, or `sendGroupMessage`:
    - Only if `wantsNotify && ctx.conversationId && !TERMINAL_TASK_STATES.has(snapshot.status)`: set `notify_on_complete = 1` on `tasks` (if the task already finished in the millisecond before setting it, trigger `#handleTaskCompletionHooks` immediately so there is no missed wakeup).
    - If `snapshot.status` is already terminal when returned inline -> do NOT arm wakeup (caller already received the result!).
- **Queue Follow-Up (`queueFollowupTask(params, ctx)`)**:
  - RPC method `queue_followup_task` (added to `VALID_TICKET_ACTIONS` & `MUTATING_TICKET_ACTIONS` and routed for both `local_admin` and `mcp_server`).
  - Validates ownership of `task_id` (same check as `followupTask`), non-empty `prompt`, and `write_policy` (`'readonly'` default, or `'workspace_write'` if explicitly requested).
  - Inside a short `BEGIN IMMEDIATE` transaction:
    - Read `tasks` row. If `status` is already terminal (`SUCCEEDED`, `PARTIAL`, `FAILED`, `INTERRUPTED`): release tx and dispatch `this.followupTask({ task_id, prompt, write_policy, wait_seconds: 0, notify_on_complete: true }, ctx)` immediately, returning `{ queued: false, dispatched_immediately: true, task }`.
    - If `status === 'CANCELLED'`: reject with `TASK_CANCELLED`.
    - Otherwise (still `QUEUED`/`RUNNING`): append `prompt` into `queued_followup_json` (`{ prompts: [...], write_policy, caller_role: ctx.callerRole, conversation_id: ctx.conversationId, trusted_workspace_roots: ctx.trustedWorkspaceRoots || [] }`), ensure `notify_on_complete = 1` if `ctx.conversationId`, and return `{ queued: true, task_id, queued_count: data.prompts.length, write_policy: data.write_policy, status: task.status }`.
  - In `cancelTask`: clear `queued_followup_json = NULL, notify_on_complete = 0` so cancelled tasks neither auto-chain nor wake up unexpectedly.
- **Completion Hook (`#onInteractiveTaskSettled(taskId, status)` called from `#notifyWaitersIfTerminal`)**:
  - Only runs when `this.server?.listening` (never on startup recovery).
  - Atomically inspect & claim (`UPDATE tasks SET queued_followup_json = NULL WHERE ...` / `UPDATE tasks SET notify_on_complete = 0 WHERE ...`) in a transaction:
    1. If `queued_followup_json` was present AND `status !== 'CANCELLED'`:
       - Join `prompts` with `\n\n` and dispatch `this.followupTask({ task_id: taskId, prompt: combinedPrompt, write_policy: queued.write_policy, wait_seconds: 0, notify_on_complete: true }, savedCtx)` asynchronously!
       - If launching the queued follow-up fails, fall through to send the wakeup notification mentioning both the completed task and the follow-up error.
       - Otherwise return (the chained follow-up will wake Antigravity once it settles).
    2. If `notify_on_complete` was `1` and `caller_conversation_id` is non-null:
       - Build a concise plain-text wakeup message (`[Agent Pod 任务完成] task_id=... status=... mode=...\n结果摘要（如需全文请调用 pod_task(action="result", task_id="...")）：\n<preview up to 1200 chars>`).
       - Call `taskWakeupAdapter({ conversation_id, task_id, status, mode, message })` (do NOT call `markSystemDeliveryWindow` on `user_request` tasks so Antigravity can act immediately!).
       - Update `delivery_outbox` (`channel = 'conversation_notify'`, `status = 'SENT'` or `'FAILED'`).
- Track pending wakeup/chained-followup promises in `this.pendingWakeups` and await `Promise.allSettled` in `stop()`.

### 3. Hook, MCP Server & Skill
- **`src/hooks/pre_tool_use.mjs`**: Under `pod_task`, classify `action === 'queue_followup'` as `{ requiresTicket: true, expectedAction: 'queue_followup_task', targetResourceId: taskId }`.
- **`src/mcp/server.mjs`**:
  - Add `'queue_followup'` to `pod_task`'s `action` enum and route it to `queue_followup_task`.
  - Add optional `notify_on_complete` (`boolean`) to `pod_submit`, `pod_task`, and `pod_send`, and update `wait_seconds` description to recommend `0` for non-blocking Orca-style dispatch with auto-wakeup.
- **`skills/agent-pod/SKILL.md`**:
  - Clearly document the Orca-style non-blocking workflow: pass `wait_seconds: 0` on `pod_submit`/`pod_task(followup)`/`pod_send`, reply 1 short line and end your turn immediately so the user can keep chatting or use `pod_task(action="queue_followup")` to supplement a running task without stopping Codex; Hub automatically wakes the conversation when done.

### 4. Focused Tests (`tests/async_wakeup_and_queue.test.mjs`)
Keep tests concise and practical (1 focused test file covering real daily flows):
1. Non-blocking `wait_seconds: 0` dispatch (`mcp_server`) returns `RUNNING` immediately and fires `taskWakeupAdapter` **exactly once** when the task finishes (with `task_id`, `status`, preview, and **zero** `system_delivery_windows` block so Antigravity can immediately call follow-up tools).
2. Inline completion (`wait_seconds: 10` on fast `@mock`) returns `SUCCEEDED` directly and fires **zero** redundant wakeup notifications.
3. `pod_task(action="queue_followup")` while Codex is running (`__SLEEP_MS=800__`) does NOT cancel the running turn, supports appending 2 supplemental prompts, automatically chains 1 follow-up turn on the **exact same Thread** once Turn 1 settles, and fires wakeup **only once** after the chained follow-up finishes.
4. `queue_followup` called after a task already settled dispatches immediately (`dispatched_immediately: true`); `cancel_task` clears any queued follow-up and suppresses wakeup.
5. `notify_on_complete: false` suppresses wakeup; `v16 -> v17` migration preserves existing data cleanly.
