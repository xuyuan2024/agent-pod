# Codex Phase 3 Independent Audit Archive (`490df0e..95c46bc`)

- **Task ID**: `tsk_9e049335-d52` (`run_e65d905a-d7d`)
- **Commit Audited**: `95c46bc` (Phase 3, `SCHEMA_VERSION = 10`)
- **Verdict**: `🔴 NO-GO` — 6 P1 blockers (`P1-01..P1-06`), 8 P2 items (`P2-01..P2-08`), and physical `v9->v10` migration test gap.

## Resolution Applied in Phase 3.1 (`SCHEMA_VERSION = 11`)

1. **`P1-01` (Cancel race launching next round)**: `#performTaskCancellation` now persists `group_orchestration_state.phase = 'cancelled'` and task cancel intent in a synchronous `BEGIN IMMEDIATE` transaction **BEFORE** any async `fenceWorkerProcesses()` wait, and re-queries active runs across passes so zero post-cancel rounds can ever spawn. Verified by partial-specialist-succeeded cancel race test in `P3-4`.
2. **`P1-02` (Restart recovery ordering)**: `recoverInFlightTasks()` now freezes incomplete multi-round `group_orchestration_state` rows to `'interrupted'` **BEFORE** recovering individual residual `task_runs`. Verified in `P3-4` for both valid-R1-receipt Debate without R2 (`INTERRUPTED`, never `SUCCEEDED`) and half-finished Lead (`INTERRUPTED`, never `PARTIAL`).
3. **`P1-03` (Required orchestration stage completion gate)**: `#recomputeParentTaskStatusInTx` enforces explicit mode-specific completion gates (`lead` requires `stage === 'lead_synthesis'` + `LEAD_SYNTHESIS_COMPLETED` + Lead run `SUCCEEDED`; `debate` requires `current_round === max_rounds` + `MAX_ROUNDS_COMPLETED`; `conversation` requires clean policy stop), settling incomplete runs to `PARTIAL`/`FAILED` with explicit `error_message`. Verified by mid-Round-1 Lead removal test in `P3-4`.
4. **`P1-04` (Stale committed Group FS journal + foreign `group_create` rollback guard)**: Committed roll-forward verifies receipt identity (`group_id`, `kind`), DB revision (`> committed_revision` discards stale journal after verifying live files without overwriting), and slug; uncommitted `group_create` rollback verifies slug DB ownership and `group.json` `group_id` (or strict expected partial filenames) before removing directory. Verified in `P3-4`.
5. **`P1-05` (Atomic FS journal publish/retire + parent-dir `fsync`)**: `writeFileAtomicSecure` adds `fsyncDirSafe(parentDir)`; `GroupManager.#writeFsTxnJournal` builds in hidden `.staging_<tx>` + `fsyncDirSafe` before atomic `renameSync` publish; `#removeFsTxnJournal` atomically renames to `.retired_<tx>` + `fsyncDirSafe` before `rmSync`; startup recovery sweeps `.staging_*`/`.retired_*` cleanly while keeping published `<tx>` fail-closed. Verified in `P3-4`.
6. **`P1-06` (True per-member delivered message watermark cursor)**: Added `thread_member_cursors(thread_id, member_key, session_generation, last_delivered_msg_rowid)` and `task_runs.delivered_msg_rowid` (`SCHEMA_VERSION = 11`). Incremental digest packs newest-first under byte budget, guarantees `mustIncludeMessageId` inclusion, and advances cursor ONLY up to `delivered_msg_rowid` (never up to the Bot's own later reply rowid). Verified by exact T1–T4 concurrent peer message test in `P3-4`.
7. **`P2-01..P2-08` & `v9 -> v11` Migration + Workbench DOM**:
   - `P2-01/P2-02`: Unified `bot_id`/`bot_slug` in `createOrGetThread` and validated/persisted `reply_to_message_id` on Bot Thread `pod_send`.
   - `P2-03`: Removed dynamic resolved targets from `pod_send` `requestHash`; unified `RECORDED_NO_DISPATCH` / `dispatched` in `getTaskSnapshot`.
   - `P2-04`: Distinguished member `response_policy` (`default` vs `mention` vs `passive`); removing Lead from `routing_policy='lead'` Group falls back `routing_policy` to `'mention'`.
   - `P2-05`: Synchronized `group.json` `revision` & `updated_at` inside `mutateGroupMemory` / `undoGroupMemory` FS transactions.
   - `P2-06`: Dedicated 32 KiB Bot + 16 KiB Group preamble split and Group context refresh on resumed `conversation` turns.
   - `P2-07`: CommonMark multi-backtick & multi-line inline code span stripping in `extractMentions`.
   - `P2-08`: `bot_inbox` selects highest-round representative run (e.g. Round 2 Lead synthesis).
   - Added real physical `v9 -> v11` migration + Group CRUD + `pod_send` + second-reopen test in `T12`, dual `system_delivery` assertions (`pod_send` + Group `pod_submit`), and executable `node:vm` Workbench Group DOM rendering test in `P3-3`.
