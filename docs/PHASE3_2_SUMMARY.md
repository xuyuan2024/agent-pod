# Phase 3.2 / 3.2.1 / 3.2.2 Summary — Controlled Codex `workspace_write` (`SCHEMA_VERSION = 15`)

> **Audit Lineage**:
> - Phase 3.1.4 (`972f56e`): Signed **`🟢 GO`** by independent read-only `@codex` (`tsk_27b82164-03c`, `run_2b158fbe-e5d`).
> - Phase 3.2 (`457fad2`): Audited by independent read-only `@codex` (`tsk_2f7fbe26-363`, `run_d4d8e85f-87d`) -> **`🔴 NO-GO`** (1 P0, 5 P1, 4 P2).
> - Phase 3.2.1 (`a9ada9f`): Re-audited by independent read-only `@codex` (`tsk_1e60dca5-0c9`, `run_c76e7364-9c7`) -> **`🔴 NO-GO`** (1 P0 `P0-R01`, 3 P1 `P1-R01..P1-R03`, plus `P2-01`/`P2-03`/`P2-04` polish items).
> - **Phase 3.2.2** (this release, `SCHEMA_VERSION = 15`): Directly addresses every remaining item from `tsk_1e60dca5-0c9`, backed by **`16/16 PASS`** (`docs/evidence/phase3_2_2_test_run.txt`).

---

## Scope & Guarantees
Enable explicit, least-privilege workspace code editing (`write_policy: "workspace_write"`) **only for verified Codex (`codex` adapter)** while enforcing:
1. Default `write_policy: "readonly"` on every `pod_submit` and `pod_task(action="followup")` call (including followups on prior `workspace_write` tasks).
2. Non-Codex adapters remain `readonly`-only (`supported_write_policies: ['readonly']`).
3. Group tasks, Group chat (`pod_send`), Group `followup`, and direct `pod_submit(thread_id=<group_thread>, write_policy="workspace_write")` are rejected with `FORBIDDEN_WRITE_POLICY`.

---

## Key Implementation Details

### 1. Codex Seatbelt Configuration (`src/core/adapters/codex.mjs`, `base.mjs`, `supervisor.mjs`)
- **CLI flags (`CodexAdapter.buildInvocation`)**: `--json`, `--ignore-user-config`, `--ignore-rules`, `--disable apps`, `--disable plugins`, `--disable hooks`, `--disable memories`, `-c approval_policy="never"`, `-c default_permissions="pod_ro"|"pod_rw"`, `-c permissions.<profile>.filesystem=<TOML>`, `--skip-git-repo-check`, `-C <realWorkspaceCwd>`.
- **Filesystem policy (`buildWorkspaceFilesystemToml`)**:
  - Shared read entries: `":minimal"`, `"/opt/homebrew"`, `"/usr/local"`, plus `"/Library/Developer"` & `"/Applications/Xcode.app"` when present.
  - Shared deny entries: `<realHome>`, `<realDataRoot>` (when provided).
  - `pod_ro`: `<realWorkspaceCwd> = "read"`.
  - `pod_rw`: `<realWorkspaceCwd> = "write"`, `join(<realWorkspaceCwd>, '.git') = "read"`, `<canonRunTmpDir> = "write"` (non-symlink dir inside OS `tmpdir()`/`/tmp`, outside `<realHome>` and `<realDataRoot>`).
- **Caller-scoped Git environment (`P2-02`)**: `buildSafeChildEnv()` omits `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`, and `/Library/Developer/CommandLineTools/usr/bin` by default and validates opt-in keys/values against fixed allowlists. Currently only `CodexAdapter.buildInvocation()` opts into those entries.
- **Startup self-test (`#probeBinary`)**: Uses temporary probe dirs (`probeWork`, `probeNonGit`, `probeSecret`, `probeRunTmp`, `probeSibling`) under `codex sandbox` checking `pod_ro` read/deny + `pod_rw` workspace/tmp writes and denials for `.git/hooks/pre-commit`, `.git/config`, `.git` rename, non-git `mkdir .git`, sibling write, and `probeSecret` read; fails closed to `['readonly']` on failure.

### 2. Persistent Workspace Quarantine & Single-Finalizer Lifecycle (`P0-R01`, `P1-R01`, `P1-02`)
- **SQLite `workspace_quarantines` (`SCHEMA_VERSION = 15`)**: Persists `cwd`, `task_id`, `run_id`, `attempt_id`, `supervisor_pid`, `supervisor_lstart`, `worker_pgid`, `worker_lstart`, `run_tmp_dir`, `reason`, `status ('ACTIVE'|'RELEASED')`, `released_at`, `release_reason`.
- **Full identity capture & `UNKNOWN != DEAD` (`P0-R01`)**:
  - `sup.on('close')` outer `catch (finErr)` reads `meta.json` and `task_runs` before populating `pendingFailedRuns.quarantineSpec` so `supervisorPid`, `supervisorLstart`, `workerPgid`, and `workerLstart` are preserved across retries.
  - Both `recoverInFlightTasks()` and `clearWorkspaceQuarantine()` check `hasProcessIdentity = Boolean((supervisor_pid > 1) || (worker_pgid > 1))`. Missing identity is treated as **`UNKNOWN` (`unverifiedAlive: true`)**, NEVER `DEAD`: it stays `ACTIVE` across arbitrary Hub restarts, keeps `activeWorkspaceWriteLocks` + `run_tmp_dir` pinned, blocks overlapping `workspace_write` with `WORKSPACE_QUARANTINED`, and rejects `clear_workspace_quarantine(force: false)` with `WORKSPACE_QUARANTINE_STILL_ACTIVE` until `local_admin` explicitly runs `force: true`.
- **Per-run serialized finalization (`#withRunFinalizerLock`, `P1-R01`)**:
  - Both `sup.on('close')` and `#performTaskCancellation` serialize on `#withRunFinalizerLock(runId, ...)`.
  - Only the single winning finalizer (`runUpd.changes === 1`) writes `tasks.workspace_changes_json` and settles terminal run status; `#performTaskCancellation` releases locks and `run_tmp_dir` **strictly after** `COMMIT` (and preserves both if `unverifiedAlive`).
  - `#recomputeParentTaskStatusInTx` clears any pre-cancel `error_message` if all runs settled `SUCCEEDED`.
- **Startup temp allocation (`P1-02`)**: `rwTmpRoot` `mkdirSync` / `mkdtempSync` run inside `#launchSupervisorForRun`'s `try/catch`, converging FS failures to `FAILED` via `#failRunOnStartupError` and releasing write, session, and turn locks.

### 3. Unambiguous Fully-Async Git Capture & Baseline Timing (`P1-R02`)
- **Inside exclusive write lock**: `#executeTaskSubmission` commits `tasks` + acquires `activeWorkspaceWriteLocks` first, then captures pre-run baseline asynchronously while holding the lock, persists `tasks.workspace_baseline_json`, and then spawns the supervisor.
- **Zero sync FS calls & NUL-delimited `-z` parsing**:
  - Uses `git --no-optional-locks status --porcelain=v1 -z -uall` (unquoted, NUL-delimited; only `R`/`C` entries consume a second `origPath` token, so literal filenames like `a -> b.txt` parse verbatim).
  - Computes async file content signatures via `fs/promises` (`lstat` + SHA-256 of full bytes up to 256 KiB, or size + `mtimeNs` + head/tail 4 KiB SHA-256 above 256 KiB), detecting exact same-byte-size edits without `lstatSync`.
- **Non-silent errors & truncation metadata**:
  - Distinct `capture_status`: `'ok' | 'not_git' | 'timeout' | 'overflow' | 'error'` (`is_git_repo: null` on failure).
  - Explicit `baseline_available`, `baseline_entries_truncated`, `baseline_total_entries`, `current_entries_truncated`, `current_total_entries`, `status_short_truncated`, `diff_stat_truncated`, `changed_paths_since_baseline`, `changed_paths_total`, `changed_paths_truncated`, and `attribution_complete`.

### 4. Runtime Policy Sync, UI & Historical Migration (`P2-01`, `P2-03`, `P2-04`)
- **Non-Group resumed policy sync (`P2-01`)**: `[RUNTIME TURN POLICY: write_policy="..."]` is injected on resumed turns **only** when `!isGroupThread && bot.write_policy_max === 'workspace_write'`; read-only Group chat threads never receive this header even for RW-capable Bots.
- **UI rendering (`P2-03`)**: Both `src/mcp/ui/task_card.mjs` and `src/mcp/ui/workbench.mjs` render `capture_status`, `dirty_before_run`, `changed_paths_since_baseline`, separate `--- git status ---` and `--- git diff --stat ---` sections with truncation notices, and clean-workspace empty states via `textContent`. Workbench caps sections independently by Unicode code points (`Array.from`) so long status output never hides `diff_stat` or splits surrogate pairs.
- **Historical `scoped_write` downgrade (`P2-04`)**: `SCHEMA_VERSION = 15` migration downgrades legacy `bots.write_policy_max = 'scoped_write'` to `'readonly'` and bumps `session_generation`; `BotManager.updateBot` normalizes legacy values safely.

---

## Verified Test Coverage (`16/16 PASS`)
Full verbatim test output archived in [`docs/evidence/phase3_2_2_test_run.txt`](evidence/phase3_2_2_test_run.txt) (`104.76s`, `pass 16`, `fail 0`).

| Suite / Test | Specifically Verified Assertions |
|---|---|
| `P3.2-1` (`tests/phase3_2_workspace_write.test.mjs`) | Capability matrix; Bot `write_policy_max` ceiling, provider-switch block & direct `session_generation` bump; `personal_global` owner-only RW gate; Group structured/`pod_send`/followup/direct-group-thread RW denial; bidirectional parent↔child write lock + concurrent RO + cancel baseline; fixed-session `RW -> default RO -> RW` AND `RO -> RW` policy sync; Group chat Turn-2 isolation (no runtime policy header on RW-capable Bot); `system_delivery` block; **symmetrical executable VM DOM tests for both Workbench AND Task Card** (dirty warning, both `status` & `diff`, truncation notices, timeout error, empty summary, Unicode surrogate-pair integrity, and `<script>` textContent safety). |
| `P3.2-1b` (`tests/phase3_2_workspace_write.test.mjs`) | `rwTmpRoot` startup FS failure convergence releasing write, session, and turn locks; Git `not_git`/`error`/`overflow`/`timeout`/`ok` + display truncation; `-z` parsing of literal `'a -> b.txt'`; same-8-byte content edit detection; explicit non-silent attribution truncation (`current_entries_truncated`, `attribution_complete: false`); bidirectional `cancel` vs `close` race serialization (`30ms`/`80ms`/`600ms`) with clean `error_message` and zero leaked locks/chains; multi-restart persisted quarantine (known unverified PID across 2 restarts + auto-release when dead; UNKNOWN-identity `NULL` PID staying `ACTIVE` across 2 restarts until `force: true`; `pendingFailedRuns` retry flushing full `worker_pgid`/`worker_lstart` and surviving restart); authentic `972f56e` v13 `ALTER TABLE` upgrade preserving existing task row + downgrading `scoped_write -> readonly`; `P2-02` `buildSafeChildEnv` default vs explicit env verification. |
| `P3.2-2` (`tests/phase3_2_workspace_write.test.mjs`) | Live `codex-cli 0.177.4` 4-turn E2E: Turn 1 `workspace_write` (13 OS probes including `CHECK_GIT_COMMIT=DENIED_EPERM` checking `Operation not permitted`/`Permission denied` stderr, `.git/hooks`, `.git/config`, `.git` rename, sibling, `admin.token`, `receipt.key`, `$HOME` probe, Unix IPC, loopback TCP) -> Turn 2 default `readonly` resume on same UUID -> Turn 3 explicit `workspace_write` resume on same UUID -> Turn 4 independent `readonly` Reviewer producing a **valid non-null native Codex UUID** distinct from `uuidCoder`, reading Coder edits while write-blocked. |
| `T12` (`tests/hub_lock_and_recovery.test.mjs`) | Physical `v1`, `v3`, `v4`, `v5`, `v6`, `v9 -> v15` migrations + zero-write `schema_version=99` rejection. |

**Explicit Non-Claims**: Automated tests do not perform adversarial symlink-escape or nested-subrepo penetration certification, and independent Antigravity host review is executed as part of the live conversation workflow rather than inside Node unit tests.
