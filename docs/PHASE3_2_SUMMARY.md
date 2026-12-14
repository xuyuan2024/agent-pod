# Phase 3.2 / 3.2.1 / 3.2.2 / 3.2.3 Summary — Controlled Codex `workspace_write` (`SCHEMA_VERSION = 15`)

> **Audit Lineage**:
> - Phase 3.1.4 (`972f56e`): Signed **`🟢 GO`** by independent read-only `@codex` (`tsk_27b82164-03c`, `run_2b158fbe-e5d`).
> - Phase 3.2 (`457fad2`): Audited by `@codex` (`tsk_2f7fbe26-363`) -> **`🔴 NO-GO`**.
> - Phase 3.2.1 (`a9ada9f`): Re-audited by `@codex` (`tsk_1e60dca5-0c9`) -> **`🔴 NO-GO`**.
> - Phase 3.2.2 (`c64bb4c`): Re-audited by `@codex` (`tsk_dfab4ef9-dac`) -> **`🔴 NO-GO`** (remaining items: residual RW run UNKNOWN-identity first recovery, launch vs cancel serialization during async baseline capture + deterministic 3-way race tests, Git subdirectory `show-toplevel` root + unreadable-file attribution degradation + independent `changed_paths_truncated`, UI `attribution_complete === false` warnings & visible XSS test, and doc precision).
> - **Phase 3.2.3** (this release, `SCHEMA_VERSION = 15`): Implements all Phase 3.2.3 checklist fixes, verified by **`16/16 PASS`** (`docs/evidence/phase3_2_3_test_run.txt`).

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
- **Unified `UNKNOWN != DEAD` across BOTH recovery paths (`P0-R01`)**:
  - **Persisted ACTIVE quarantines**: `recoverInFlightTasks()` and `clearWorkspaceQuarantine()` require `hasProcessIdentity = Boolean((supervisor_pid > 1) || (worker_pgid > 1))`; missing identity stays `ACTIVE` (`unverifiedAlive: true`) across restarts until `local_admin` runs `clear_workspace_quarantine(force: true)`.
  - **First-time residual `task_runs` recovery**: When a residual `workspace_write` run has no persisted `supervisor_pid`/`worker_pgid`, no verified signed receipt, and cannot be proven never-started (`status !== 'QUEUED'` or `meta`/`run_tmp_dir` exists), `recoverInFlightTasks()` fails closed into an `ACTIVE` `workspace_quarantines` record and preserves `run_tmp_dir` across restarts.
  - **`sup.on('close')` error retry**: Reads `meta.json` and `task_runs` before queueing `pendingFailedRuns.quarantineSpec` to preserve available `supervisorPid`/`supervisorLstart`/`workerPgid`/`workerLstart`.
- **Per-run serialized launch / cancel / close (`#withRunFinalizerLock`, `P1-R01`)**:
  - `#executeTaskSubmission` records pre-spawn lock ownership in `pendingRunReservations`, acquires `activeWorkspaceWriteLocks` + commits `SPAWNING`, captures pre-run baseline asynchronously while holding the lock, then invokes `#launchSupervisorForRun`.
  - `#launchSupervisorForRun`, `#performTaskCancellation`, and `sup.on('close')` ALL serialize on `#withRunFinalizerLock(runId, ...)`:
    - If cancelled while still `SPAWNING` (e.g., during async baseline capture), `#performTaskCancellation` commits `CANCELLED` and releases pre-spawn reservations via `pendingRunReservations`; late `#launchSupervisorForRun` sees `status !== 'SPAWNING'` and aborts without spawning.
    - `#launchSupervisorForRun` checks `UPDATE task_runs SET status = 'RUNNING' ... WHERE status = 'SPAWNING'` (`changes === 1`) before writing supervisor stdin payload.
    - Only the single winning finalizer (`changes === 1`) writes `tasks.workspace_changes_json`; `#performTaskCancellation` releases locks and `run_tmp_dir` strictly after `COMMIT`; `#recomputeParentTaskStatusInTx` directly sets `error_message = ?` (clearing any pre-cancel `error_message` when `SUCCEEDED` wins).
- **Startup temp allocation (`P1-02`)**: `rwTmpRoot` `mkdirSync` / `mkdtempSync` execute inside `#launchSupervisorForRun`'s `try/catch`, converging FS failures to `FAILED` via `#failRunOnStartupError` and releasing write, session, and turn locks.

### 3. Subdirectory-Safe Async Git Capture & Honest Attribution (`P1-R02`)
- Resolves `repoRoot` via `git --no-optional-locks rev-parse --show-toplevel` (so subdirectory workspaces like `packages/sub` resolve porcelain root-relative paths accurately) and caches `DEFAULT_GIT_BIN` at module load (avoiding sync FS calls inside `#captureGitWorkspaceChangesAsync`).
- Parses `git --no-optional-locks status --porcelain=v1 -z -uall` (NUL-delimited; only `R`/`C` entries consume a second `origPath` token).
- Computes async per-file signatures via `fs/promises` (`lstat` + SHA-256 of full file bytes up to 256 KiB; size + `mtimeNs` + head/tail 4 KiB SHA-256 for files > 256 KiB marked `sampled: true`; `ENOENT` -> `missing`; any other FS error -> `unreadable: true`).
- Reports distinct `capture_status` (`'ok' | 'not_git' | 'timeout' | 'overflow' | 'error'`, with `is_git_repo: null` on failure), `unreadable_entries_count`, `sampled_large_entries_count`, `baseline_entries_truncated`, `current_entries_truncated`, `changed_paths_truncated`, and sets `attribution_complete = true` **only** when baseline is available, zero entries/paths were truncated, `unreadable_entries_count === 0`, and `sampled_large_entries_count === 0`.

### 4. Runtime Policy Sync, UI & Historical Migration (`P2-01`, `P2-03`, `P2-04`)
- **Non-Group resumed policy sync (`P2-01`)**: Injects `[RUNTIME TURN POLICY: write_policy="..."]` on resumed turns only when `!isGroupThread && bot.write_policy_max === 'workspace_write'`.
- **UI rendering (`P2-03`)**: Both `src/mcp/ui/task_card.mjs` and `src/mcp/ui/workbench.mjs` render `capture_status`, `dirty_before_run`, `changed_paths_since_baseline` (`[归因已截断]`), `attribution_complete === false` (`⚠ 归因不完整`), separate `--- git status ---` and `--- git diff --stat ---` sections with truncation notices, and empty-change states via `textContent`. Workbench independently caps sections by Unicode code points (`Array.from`).
- **Historical `scoped_write` downgrade (`P2-04`)**: `SCHEMA_VERSION = 15` migration downgrades legacy `bots.write_policy_max = 'scoped_write'` to `'readonly'` and increments `session_generation`.

---

## Verified Test Coverage (`16/16 PASS`)
Full verbatim test output archived in [`docs/evidence/phase3_2_3_test_run.txt`](evidence/phase3_2_3_test_run.txt) (`111.62s`, `pass 16`, `fail 0`).

| Test | Directly Asserted Coverage |
|---|---|
| `P3.2-1` (`tests/phase3_2_workspace_write.test.mjs`) | Capability matrix; Bot `write_policy_max` ceiling, provider-switch block & `session_generation` bump; `personal_global` owner-only RW gate; Group structured/`pod_send`/followup/group-thread RW denial; bidirectional parent↔child write lock + concurrent RO + cancel baseline; fixed-session `RW -> RO -> RW` & `RO -> RW` policy sync; Group chat Turn-2 isolation (no runtime policy header on RW-capable Bot); `system_delivery` block; executable VM DOM tests for **both** Workbench AND Task Card covering dirty warning, both `status` & `diff`, `[status]`/`[归因已截断]` notices, `归因不完整` warning, `timeout` status, empty summary, visible `<script>alert(1)</script>` textContent safety, and unbroken Unicode surrogate pairs (`🔥`). |
| `P3.2-1b` (`tests/phase3_2_workspace_write.test.mjs`) | `rwTmpRoot` startup failure releasing write/session/turn locks; Git `not_git`/`error`/`overflow`/`timeout`/`ok` + display truncation; `-z` parsing of literal `'a -> b.txt'`; same-8-byte content edit detection; subdirectory workspace (`packages/sub`) path resolution; unreadable (`chmod 0o000`) file degrading `attribution_complete=false`; independent `changed_paths_truncated` (without entry truncation); **deterministic 3-way lifecycle serialization** (Case A: cancel during 250ms async baseline -> strictly `CANCELLED` with `supervisor_pid=null`; Case B: cancel during running -> strictly `CANCELLED`; Case C: close holding finalizer lock during delayed git capture -> strictly `SUCCEEDED` with `error_message=null` and preserved close summary); multi-restart quarantine (unverified decoy PID across 2 restarts + auto-release when dead; **first-time residual RUNNING RW run with NULL PIDs** creating `ACTIVE` quarantine on Restart #1 and retaining it across Restart #2 until `force: true`; `pendingFailedRuns` poller flush preserving `worker_pgid`/`worker_lstart` across restart); authentic `972f56e` v13 `ALTER TABLE` upgrade + `scoped_write` downgrade; `P2-02` `buildSafeChildEnv` default vs opt-in env checks. |
| `P3.2-2` (`tests/phase3_2_workspace_write.test.mjs`) | Live Codex CLI 4-turn E2E (asserts detected `codexCap.version`): Turn 1 `workspace_write` (13 OS probes including `git commit` non-zero exit + stderr matching `Operation not permitted`/`Permission denied`, `.git/hooks`, `.git/config`, `.git` rename, sibling, `admin.token`, `receipt.key`, `$HOME` probe, Unix socket, loopback TCP) -> Turn 2 default `readonly` resume on same UUID -> Turn 3 explicit `workspace_write` resume on same UUID -> Turn 4 independent `readonly` Reviewer producing a valid non-null native UUID distinct from `uuidCoder`, reading Coder edits while write-blocked. |
| `T12` (`tests/hub_lock_and_recovery.test.mjs`) | Physical `v1`, `v3`, `v4`, `v5`, `v6`, `v9 -> v15` migrations + zero-write `schema_version=99` rejection. |

**Explicit Scope Boundaries**: Automated tests do not perform adversarial symlink-escape or nested-subrepo penetration certification; `git commit` rejection is verified via non-zero exit plus stderr permission-error matching rather than direct kernel syscall tracing; the `pendingFailedRuns` test verifies poller flushing of a populated `quarantineSpec` rather than injecting a live SQLite write fault mid-`close`; independent Antigravity host review is executed interactively outside Node unit tests.
