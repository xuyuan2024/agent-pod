# Phase 3.2 – 3.2.5 Summary — Controlled Codex `workspace_write` (`SCHEMA_VERSION = 15`)

> **Audit Lineage**:
> - Phase 3.1.4 (`972f56e`): Signed **`🟢 GO`** by independent read-only `@codex` (`tsk_27b82164-03c`, `run_2b158fbe-e5d`).
> - Phase 3.2 (`457fad2`) -> `3.2.1` (`a9ada9f`) -> `3.2.2` (`c64bb4c`) -> `3.2.3` (`45a48f1`) -> `3.2.4` (`aec8b00`): Audited by `@codex` (`tsk_bb9aca53-357`), which closed Cases B/C, 6-map cleanup, `#releaseRunLocks`, 300 KiB sampling, and recursive DOM checks, leaving only 3 minimal items (Case A post-finalizer `onLaunchAborted` signal removing fixed 120ms wait, tightening 3 coverage assertions/descriptions, and fresh test archive).
> - **Phase 3.2.5** (this release, `SCHEMA_VERSION = 15`): Closes those final 3 items, verified by **`16/16 PASS`** (`docs/evidence/phase3_2_5_test_run.txt`).

---

## Scope & Core Invariants
Enable explicit workspace code editing (`write_policy: "workspace_write"`) **only for verified Codex (`codex` adapter)** while enforcing:
1. Default `write_policy: "readonly"` on every `pod_submit` and `pod_task(action="followup")` call (including followups on prior `workspace_write` tasks).
2. Non-Codex adapters advertise `supported_write_policies: ['readonly']` only.
3. Group structured submit, `pod_send`, Group `followup`, and direct `pod_submit(thread_id=<group_thread>, write_policy="workspace_write")` are rejected with `FORBIDDEN_WRITE_POLICY`.

---

## Implementation Summary

### 1. Codex Seatbelt Configuration (`src/core/adapters/codex.mjs`, `base.mjs`, `supervisor.mjs`)
- **CLI flags (`CodexAdapter.buildInvocation`)**: `--json`, `--ignore-user-config`, `--ignore-rules`, `--disable apps`, `--disable plugins`, `--disable hooks`, `--disable memories`, `-c approval_policy="never"`, `-c default_permissions="pod_ro"|"pod_rw"`, `-c permissions.<profile>.filesystem=<TOML>`, `--skip-git-repo-check`, `-C <realWorkspaceCwd>`.
- **Filesystem policy (`buildWorkspaceFilesystemToml`)**:
  - Shared read entries: `":minimal"`, `"/opt/homebrew"`, `"/usr/local"`, plus `"/Library/Developer"` & `"/Applications/Xcode.app"` when present.
  - Shared deny entries: `<realHome>`, `<realDataRoot>` (when provided).
  - `pod_ro`: `<realWorkspaceCwd> = "read"`.
  - `pod_rw`: `<realWorkspaceCwd> = "write"`, `join(<realWorkspaceCwd>, '.git') = "read"`, `<canonRunTmpDir> = "write"` (validated non-symlink dir inside OS `tmpdir()`/`/tmp`, outside `<realHome>` and `<realDataRoot>`).
- **Caller-scoped Git environment (`P2-02`)**: `buildSafeChildEnv()` omits `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`, and `/Library/Developer/CommandLineTools/usr/bin` by default and validates opt-in keys/values against fixed allowlists; currently only `CodexAdapter.buildInvocation()` passes them.
- **Startup self-test (`#probeBinary`)**: Runs synthetic temporary probes under `codex sandbox` verifying `pod_ro` read/deny + `pod_rw` workspace/tmp write and denials on `.git/hooks/pre-commit`, `.git/config`, `.git` rename, non-git `mkdir .git`, sibling write, and `probeSecret` read; fails closed to `['readonly']` on failure.

### 2. Unified Workspace Quarantine & Serialized Launch/Cancel/Close Lifecycle (`P0-R01`, `P1-R01`, `P1-02`)
- **SQLite `workspace_quarantines` (`SCHEMA_VERSION = 15`)**: Persists `cwd`, `task_id`, `run_id`, `attempt_id`, `supervisor_pid`, `supervisor_lstart`, `worker_pgid`, `worker_lstart`, `run_tmp_dir`, `reason`, `status ('ACTIVE'|'RELEASED')`, `released_at`, `release_reason`.
- **Unified `UNKNOWN != DEAD` across BOTH recovery paths**:
  - Persisted `ACTIVE` quarantines without process identity (`supervisor_pid` and `worker_pgid` both absent) stay `ACTIVE` (`unverifiedAlive: true`) across restarts until `local_admin` runs `clear_workspace_quarantine(force: true)`.
  - First-time recovery of residual `workspace_write` `task_runs` lacking both `supervisor_pid`/`worker_pgid` and a verified signed receipt (except pure `QUEUED` with no `meta`/temp dir) fails closed into an `ACTIVE` `workspace_quarantines` record and preserves `run_tmp_dir` across restarts.
  - `sup.on('close')` outer error handler reads `meta.json` and `task_runs` before queueing `pendingFailedRuns.quarantineSpec`.
- **Per-run serialized launch / cancel / close (`#withRunFinalizerLock`)**:
  - `#executeTaskSubmission` registers pre-spawn reservations in `pendingRunReservations`, acquires `activeWorkspaceWriteLocks` + commits `SPAWNING`, captures pre-run baseline asynchronously, and invokes `#launchSupervisorForRun`.
  - `#launchSupervisorForRun`, `#performTaskCancellation`, and `sup.on('close')` serialize on `#withRunFinalizerLock(runId, ...)`.
  - If `startUpd.changes !== 1` after spawn, `#launchSupervisorForRun` terminates the supervisor and calls unified `#releaseRunLocks(...)` without sending payload.
  - Only the winning finalizer (`changes === 1`) writes `tasks.workspace_changes_json`; `#performTaskCancellation` releases locks and `run_tmp_dir` strictly after `COMMIT`; `#recomputeParentTaskStatusInTx` directly sets `error_message = ?` (clearing any pre-cancel error on `SUCCEEDED`).
- **Startup temp allocation**: `rwTmpRoot` `mkdirSync` / `mkdtempSync` execute inside `#launchSupervisorForRun`'s `try/catch`, converging FS errors to `FAILED` via `#failRunOnStartupError`.

### 3. Subdirectory-Safe Async Git Capture & Attribution (`P1-R02`)
- Caches `DEFAULT_GIT_BIN` at module load, resolves `repoRoot` via `git --no-optional-locks rev-parse --show-toplevel`, parses `git --no-optional-locks status --porcelain=v1 -z -uall`, and hashes files asynchronously via `fs/promises` (exact SHA-256 up to 256 KiB; size + `mtimeNs` + head/tail 4 KiB SHA-256 above 256 KiB flagged `sampled: true`; `ENOENT` -> `missing`; other FS read errors -> `unreadable: true`).
- Reports distinct `capture_status` (`'ok' | 'not_git' | 'timeout' | 'overflow' | 'error'`, `is_git_repo: null` on failure), `unreadable_entries_count`, `sampled_large_entries_count`, `baseline_entries_truncated`, `current_entries_truncated`, `changed_paths_truncated`, and `attribution_complete`.

### 4. Runtime Policy Sync, UI & Historical Migration (`P2-01`, `P2-03`, `P2-04`)
- Injects `[RUNTIME TURN POLICY: write_policy="..."]` on resumed turns only when `!isGroupThread && bot.write_policy_max === 'workspace_write'`.
- Both `src/mcp/ui/task_card.mjs` and `src/mcp/ui/workbench.mjs` render `capture_status`, `dirty_before_run`, `changed_paths_since_baseline` (`[归因已截断]`), `attribution_complete === false` (`⚠ 归因不完整`), separate `--- git status ---` and `--- git diff --stat ---` sections with truncation notices, and empty-change states via `textContent` (Workbench caps independently by Unicode code points via `Array.from`).
- `SCHEMA_VERSION = 15` migration downgrades legacy `bots.write_policy_max = 'scoped_write'` to `'readonly'` and bumps `session_generation`.

---

## Verified Test Coverage (`16/16 PASS`)
Full verbatim test output archived in [`docs/evidence/phase3_2_5_test_run.txt`](evidence/phase3_2_5_test_run.txt) (`106.53s`, `pass 16`, `fail 0`).

| Test | Directly Asserted Coverage |
|---|---|
| `P3.2-1` (`tests/phase3_2_workspace_write.test.mjs`) | Capability matrix; Bot `write_policy_max` ceiling, provider-switch block & `session_generation` bump; `personal_global` owner-only RW gate; Group structured/`pod_send`/followup/group-thread RW denial; bidirectional parent↔child write lock + concurrent RO + cancel baseline; fixed-session `RW -> RO -> RW` & `RO -> RW` policy sync; Group chat Turn-2 isolation; `system_delivery` block; executable simplified-DOM VM text-rendering regressions for **both** Workbench AND Task Card (dirty warning, both `status` & `diff`, `[status]`/`[归因已截断]` notices, `归因不完整` warning, `timeout`, empty summary, visible `<script>alert(1)</script>` text with deep-subtree no-`script`-element check, and unbroken Unicode surrogate-pair regex checks on **both** UIs). |
| `P3.2-1b` (`tests/phase3_2_workspace_write.test.mjs`) | `rwTmpRoot` startup failure on a resumed fixed session (`followup_task` after Turn-1 readonly bind) asserting write, provider session, and turn locks are all `0` after `FAILED`; Git `not_git`/`error`/`overflow`/`timeout`/`ok` + display truncation; `-z` parsing of literal `'a -> b.txt'`; same-8-byte edit detection; subdirectory workspace (`packages/sub`) root resolution; unreadable (`chmod 0o000`) file (`unreadable_entries_count >= 1`, `attribution_complete = false`); large `300 KiB` file (`sampled_large_entries_count >= 1`, `attribution_complete = false`); independent `changed_paths_truncated`; **barrier-synchronized 3-way lifecycle tests on a resumed fixed session holding all 3 lock maps** (`Case A`: paused at `baseline` barrier while `SPAWNING` with write/session/turn/reservation locks = 1 -> cancelled -> barrier released -> deterministically awaits post-finalizer `onLaunchAborted` signal verifying exact `runId` & `status === 'CANCELLED'` before checking `supervisor_pid = null`, no file written, and 6-map cleanup; `Case B`: verified `RUNNING` + `supervisor_pid` + 3 lock maps = 1 -> cancelled; `Case C`: paused at `post_run` barrier inside `#withRunFinalizerLock` while task is still `RUNNING` and all 3 lock maps = 1 -> `cancel_task` writes pre-lock cancel intent and stays blocked until barrier release -> `close` commits `SUCCEEDED` with `error_message = null` and `close_wins_file.txt` -> unblocked cancel no-ops; all 3 cases assert all 6 maps `activeWorkspaceWriteLocks`, `activeProviderSessions`, `activeThreadBotTurns`, `pendingRunReservations`, `activeSupervisors`, `runFinalizerChains` === 0); multi-restart quarantine (unverified decoy PID + auto-release when dead; first-time residual `RUNNING` RW run with `NULL` PIDs creating & retaining `ACTIVE` quarantine across 2 restarts until `force: true`; `pendingFailedRuns` poller flush preserving `worker_pgid`/`worker_lstart` across restart); authentic `972f56e` v13 `ALTER TABLE` upgrade + `scoped_write` downgrade; `P2-02` `buildSafeChildEnv` checks. |
| `P3.2-2` (`tests/phase3_2_workspace_write.test.mjs`) | Live Codex CLI 4-turn E2E (asserts detected non-empty `codexCap.version`): Turn 1 `workspace_write` (13 OS probes including `git commit` non-zero exit + stderr permission-error matching, `.git/hooks`, `.git/config`, `.git` rename, sibling, `admin.token`, `receipt.key`, `$HOME` probe, Unix socket, loopback TCP) -> Turn 2 default `readonly` resume on same UUID -> Turn 3 explicit `workspace_write` resume on same UUID -> Turn 4 independent `readonly` Reviewer producing a valid non-null native UUID distinct from `uuidCoder`, reading Coder edits while write-blocked. |
| `T12` (`tests/hub_lock_and_recovery.test.mjs`) | Physical `v1`, `v3`, `v4`, `v5`, `v6`, `v9 -> v15` migrations + zero-write `schema_version=99` rejection. |

**Explicit Scope Boundaries**: Automated tests do not perform adversarial symlink-escape or nested-subrepo penetration certification; `git commit` denial is verified via non-zero exit plus stderr permission-error text matching rather than syscall `errno` tracing; UI tests run inside a simplified Node `vm` DOM model verifying text-rendering regressions rather than full browser security certification; `pendingFailedRuns` tests poller flushing of a populated `quarantineSpec` rather than live SQLite fault injection mid-`close`; independent Antigravity host review is executed interactively outside Node unit tests.
