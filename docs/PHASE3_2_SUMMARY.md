# Phase 3.2 Summary — Controlled Codex `workspace_write` (`SCHEMA_VERSION = 14`)

> **Prerequisite Gate**: Phase 3.1.4 (`972f56e`) was formally signed off **`🟢 GO`** by independent read-only `@codex` (`tsk_27b82164-03c`, `run_2b158fbe-e5d`).

## Objective
Enable explicit, least-privilege workspace code editing (`write_policy: "workspace_write"`) **exclusively for verified Codex (`codex` adapter)** while keeping:
1. Default `write_policy: "readonly"` on **every** `pod_submit` and `pod_task(action="followup")` call (even when following up on a prior `workspace_write` task on the same fixed Codex session).
2. All non-Codex / future CLI engines strictly `readonly` (comment/reply-only).
3. All Group operations (`pod_submit(group_id=...)`, `pod_send`, `followup` on a Group thread, or direct `pod_submit(thread_id=group_thread_id, write_policy="workspace_write")`) strictly `readonly`.

---

## Key Architectural & Security Changes

### 1. macOS Seatbelt `pod_rw` Kernel Profile (`src/core/adapters/codex.mjs`, `src/core/adapters/base.mjs`)
- **`buildWorkspaceFilesystemToml(realWorkspaceCwd, realDataRoot, realHome, writePolicy, realRunTmpDir)`**:
  - `pod_ro` (`readonly`): unchanged (`/` read, `realHome` deny, `realDataRoot` deny, `realWorkspaceCwd` read).
  - `pod_rw` (`workspace_write`):
    - `realWorkspaceCwd = "write"`
    - `join(realWorkspaceCwd, '.git') = "read"` — kernel-blocks writing `.git/hooks/*`, `.git/config`, `.git/index.lock` (`git commit` denied), renaming `.git`, AND creating `.git` inside non-git workspaces.
    - `realRunTmpDir = "write"` — isolated per-run temporary directory under Hub-scoped `rwTmpRoot` (validated outside `realHome` and `realDataRoot`) so `npm`/`node`/compilers have writable `$TMPDIR` without opening global `/tmp` or `$HOME`.
    - Keeps `realHome = "deny"`, `realDataRoot = "deny"`, `network.enabled = false`, `network.allow_unix_sockets = []`, `features.apps/codex_hooks/plugins = false`, and explicit `mcp_servers.<name>.enabled = false`.
- **Empirical Startup Self-Test (`#probeBinary`)**:
  - Proves on real macOS Seatbelt that `pod_rw` permits creating/removing a probe file inside `rwProbeDir` while kernel-blocking writes into `rwProbeDir/.git/hooks`, sibling directories, and reading `dataRoot` / `$HOME`.
  - Exposes `supported_write_policies: ['readonly', 'workspace_write']` and `seatbelt_workspace_write_verified: true` **only** when verified; fails closed to `['readonly']` otherwise.
- **Git Read Compatibility Inside Seatbelt (`src/core/adapters/base.mjs`)**:
  - Prepends `/Library/Developer/CommandLineTools/usr/bin` ahead of `/usr/bin` in `STANDARD_BIN_DIRS` (bypasses Apple `xcrun` cache writes that fail inside Seatbelt) and sets `GIT_CONFIG_GLOBAL=/dev/null` + `GIT_CONFIG_NOSYSTEM=1`, allowing read-only `git --no-optional-locks status/diff/log` while keeping `$HOME` and `.git` writes kernel-denied.

### 2. Governance, Locking & Recovery Invariants (`src/core/hub.mjs`, `src/core/bots.mjs`, `src/core/db.mjs`)
- **Database Schema (`SCHEMA_VERSION = 14`)**: Added `workspace_changes_json TEXT` to `tasks` (fresh DDL + `tasks_v8_new` rebuild + `ALTER TABLE` idempotent upgrade).
- **7 Enforced `workspace_write` Gates**:
  1. **Origin Gate**: Only `user_request` and `local_admin` may request `workspace_write` (`scheduled_job`, `bot_internal`, `group_turn`, `system_delivery` rejected with `FORBIDDEN_WRITE_POLICY`).
  2. **Single-Target Gate**: Requires `members.length === 1` (no concurrent multi-agent edits).
  3. **Adapter Capability Gate**: Rejects any provider without `supported_write_policies.includes('workspace_write')` (`WRITE_POLICY_UNSUPPORTED`).
  4. **Bot Ceiling Gate**: `createBot` / `updateBot` only allow `write_policy_max = 'workspace_write'` when the Bot's provider supports it; switching a `workspace_write` Bot to a readonly-only provider fails closed; changing `write_policy_max` bumps `session_generation` and syncs `bot.json` atomically; `#executeTaskSubmission` re-verifies `freshBot.write_policy_max` inside `BEGIN IMMEDIATE`.
  5. **Owner Gate**: Non-owner conversations cannot invoke a `personal_global` Bot with `workspace_write` (while `readonly` remains permitted).
  6. **Group Denial**: `pod_submit(group_id=...)`, `pod_send`, Group `followup`, and `pod_submit(thread_id=<group_thread>, write_policy="workspace_write")` are all rejected with `FORBIDDEN_WRITE_POLICY`.
  7. **Exclusive Overlapping Workspace Write Lock**: `activeWorkspaceWriteLocks` + SQLite `tasks` check reject any concurrent `workspace_write` whose canonical `cwd` equals, is an ancestor of, or is a descendant of an active `workspace_write` (`WORKSPACE_WRITE_BUSY`). Concurrent `readonly` tasks in the same workspace remain allowed. On `unverifiedAlive` fencing failure (normal exit OR Hub restart recovery), the write lock and per-run temp directory remain quarantined fail-closed.
- **Read-Only Post-Run Workspace Change Summary**:
  - Hub captures `dirty_before_run` pre-run and `git --no-optional-locks status --short` + `diff --stat` (each UTF-8 capped at 3072 bytes) upon run completion, clean cancellation, and clean crash recovery, persisting into `tasks.workspace_changes_json` and exposing `workspace_changes` on `getTaskSnapshot()`.
- **Fixed-Session `RW <-> RO <-> RW` Workflow**:
  - `pod_task(action="followup")` supports optional `write_policy` defaulting strictly to `'readonly'`. A single persistent `@codex` coding Thread (`mode="single"`) can run `workspace_write` -> `readonly` inspection -> `workspace_write` refinement on ONE continuous native Codex Session UUID, while a separate `mode="independent"` `write_policy="readonly"` `@codex` task independently audits the diff.

### 3. MCP Surface, UI & Skill (`src/mcp/server.mjs`, `src/mcp/ui/*`, `skills/agent-pod/SKILL.md`)
- Exposed `write_policy` on `pod_submit` and `pod_task` (`followup`), and `write_policy_max` on `pod_bot_manage`.
- Added amber `[RW]` badge and `workspace_changes` diff summary card in `task_card.mjs` & `workbench.mjs`, plus `权限上限=<write_policy_max>` in the Workbench Bots tab.
- Updated `skills/agent-pod/SKILL.md` with controlled `workspace_write` rules and the fixed Coder Thread + independent Read-Only Reviewer dual-audit workflow.

---

## Verification Evidence
Full 6-file, 15-test suite (`npm --prefix /Users/yang/Projects/agent-pod test`): **15/15 PASS (`fail 0`, `73.60s`)** — verbatim log archived in [`docs/evidence/phase3_2_test_run.txt`](evidence/phase3_2_test_run.txt).
- **`P3.2-1` (Deterministic Governance & UI)**: Adapter capability matrix, Bot `write_policy_max` ceiling + provider-switch block + `session_generation` bump, non-owner denial on `personal_global`, Group structured/send/followup/group-thread `workspace_write` denial, exact/parent/child exclusive write lock + readonly coexistence + cancel diff capture, fixed-session `RW -> default RO -> RW`, and Task Card + Workbench DOM assertions.
- **`P3.2-2` (Live Codex `0.177.4` Seatbelt E2E)**: 3 real sequential turns (`workspace_write` -> default `readonly` followup -> `workspace_write` followup) on ONE fixed native Codex Session UUID verifying workspace file creation/edits on RW turns, workspace write denial on default RO turn, and OS kernel denial of `.git/hooks`, `.git/config`, `git commit`, sibling writes, `~` reads, `dataRoot` secret reads, Unix IPC, and outbound TCP across all turns.
