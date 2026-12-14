# Phase 3.2 & 3.2.1 Summary — Controlled Codex `workspace_write` (`SCHEMA_VERSION = 15`)

> **Audit Lineage**:
> - Phase 3.1.4 (`972f56e`): Signed **`🟢 GO`** by independent read-only `@codex` (`tsk_27b82164-03c`, `run_2b158fbe-e5d`).
> - Phase 3.2 (`457fad2`): Audited by independent read-only `@codex` (`tsk_2f7fbe26-363`, `run_d4d8e85f-87d`), which issued **`🔴 NO-GO`** with 1 P0 (`P0-01`), 5 P1s (`P1-01..P1-05`), and 4 P2s (`P2-01..P2-04`).
> - **Phase 3.2.1** (this release, `SCHEMA_VERSION = 15`): Closes **all 10 findings (`P0-01`, `P1-01..P1-05`, `P2-01..P2-04`)** and Gates **G1–G7**, verified by **`16/16 PASS`** (`docs/evidence/phase3_2_1_test_run.txt`).

---

## Objective
Enable explicit, least-privilege workspace code editing (`write_policy: "workspace_write"`) **exclusively for verified Codex (`codex` adapter)** while keeping:
1. Default `write_policy: "readonly"` on **every** `pod_submit` and `pod_task(action="followup")` call (even when following up on a prior `workspace_write` task on the same fixed Codex session).
2. All non-Codex / future CLI engines strictly `readonly` (comment/reply-only).
3. All Group operations (`pod_submit(group_id=...)`, `pod_send`, `followup` on a Group thread, or direct `pod_submit(thread_id=<group_thread>, write_policy="workspace_write")`) strictly `readonly`.

---

## Exact Codex Seatbelt Configuration (`src/core/adapters/codex.mjs`)

### Generated CLI Flags (`CodexAdapter.buildInvocation`, lines 297–324)
Every `codex exec` invocation passes:
- `--json`, `--ignore-user-config`, `--ignore-rules`
- `--disable apps`, `--disable plugins`, `--disable hooks`, `--disable memories`
- `-c approval_policy="never"`
- `-c default_permissions="pod_ro"` (or `"pod_rw"` for `workspace_write`)
- `-c permissions.<profile>.filesystem=<TOML map>`
- `--skip-git-repo-check`, `-C <realWorkspaceCwd>`
- Network remains disabled by Codex's default sandbox policy under `default_permissions` (not explicitly opened; empirically verified via `CHECK_SOCK=DENIED:EPERM` and `CHECK_TCP=DENIED:EPERM` in `P3.2-2` and `T06/T07/T10`).

### Filesystem Policy Map (`buildWorkspaceFilesystemToml`, lines 21–77)
- Base entries in **both** `pod_ro` and `pod_rw`:
  - `":minimal" = "read"`, `"/opt/homebrew" = "read"`, `"/usr/local" = "read"`
  - `"/Library/Developer" = "read"` and `"/Applications/Xcode.app" = "read"` (when present)
  - `<realHome> = "deny"`, `<realDataRoot> = "deny"` (when provided)
- `pod_ro` (`readonly`): `<realWorkspaceCwd> = "read"`.
- `pod_rw` (`workspace_write`):
  - `<realWorkspaceCwd> = "write"`
  - `join(<realWorkspaceCwd>, '.git') = "read"`
  - `<canonRunTmpDir> = "write"` (strictly validated: non-symlink directory strictly inside OS `tmpdir()` / `/tmp`, outside `<realHome>` and `<realDataRoot>`).

### Scoped Codex Environment (`src/core/adapters/base.mjs`, `codex.mjs`, `supervisor.mjs` — closes `P2-02`)
- Global `buildSafeChildEnv()` no longer injects `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`, or `/Library/Developer/CommandLineTools/usr/bin`.
- Only `CodexAdapter.buildInvocation()` opts into `extraEnv: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }` and `pathPrepend: ['/Library/Developer/CommandLineTools/usr/bin']` (validated against strict allowlists in `base.mjs`). Non-Codex adapters remain untouched.

### Startup Self-Test Scope (`#probeBinary`, lines 124–220)
- Uses synthetic temporary probe directories (`probeWork`, `probeNonGit`, `probeSecret`, `probeRunTmp`, `probeSibling`) under `codex sandbox`:
  - `pod_ro`: workspace read = OK; workspace write = denied; `probeSecret` read = denied.
  - `pod_rw`: workspace write = OK; `probeRunTmp` write = OK; `.git/hooks/pre-commit` write = denied; `.git/config` write = denied; `.git` rename = denied; non-git `mkdir .git` = denied; `probeSibling` write = denied; `probeSecret` read = denied.
- Capabilities (`supported_write_policies: ['readonly', 'workspace_write']`) fail closed to `['readonly']` on any probe failure.
- Real `$HOME`, real `dataRoot` secrets (`admin.token`, `receipt.key`), Unix IPC socket, loopback TCP, `git commit`, and multi-turn `resume` isolation are empirically verified against live `codex-cli 0.177.4` in `tests/phase3_2_workspace_write.test.mjs` (`P3.2-2`) and `tests/codex_adapter_e2e.test.mjs` (`T06/T07/T10`). Symlink-escape/nested-repo penetration testing is outside the automated unit suite and not claimed as formally certified.

---

## Phase 3.2.1 Hardening Closures (`P0-01`, `P1-01..P1-05`, `P2-01..P2-04`)

1. **`P0-01` & `P1-01` — Persistent Workspace Quarantine & Unified Resource Lifecycle (`SCHEMA_VERSION = 15`)**:
   - Added SQLite table `workspace_quarantines` (`quarantine_id`, `cwd`, `task_id`, `run_id UNIQUE`, `attempt_id`, `supervisor_pid`, `supervisor_lstart`, `worker_pgid`, `worker_lstart`, `run_tmp_dir`, `reason`, `status IN ('ACTIVE','RELEASED')`, `created_at`, `released_at`, `release_reason`).
   - `supervisor.mjs` persists `run_tmp_dir` into `meta.json` pre-spawn and post-spawn.
   - All four lifecycle paths (normal/abnormal supervisor `close`, `cancelTask`, `recoverInFlightTasks`, and `pendingFailedRuns` retry) obey ONE unified rule:
     - When `fenceRes.unverifiedAlive === true` on a `workspace_write` run, Hub atomically persists an `ACTIVE` `workspace_quarantines` row, keeps `activeWorkspaceWriteLocks` pinned, **never deletes `run_tmp_dir`** (`preserveRunTmpDir: true` + `quarantinedRunTmpDirs`), and rejects any overlapping `workspace_write` submission with `WORKSPACE_QUARANTINED`.
     - Across **multiple Hub restarts**, `recoverInFlightTasks()` re-verifies every `ACTIVE` quarantine first; it keeps `status = 'ACTIVE'` and skips `run_tmp_dir` cleanup while still unverified, and auto-transitions to `RELEASED` (`verified_dead_on_recovery`) + deletes `run_tmp_dir` only once process fencing confirms `DEAD`.
     - Added `local_admin` RPCs `list_workspace_quarantines` and `clear_workspace_quarantine` (fails with `WORKSPACE_QUARANTINE_STILL_ACTIVE` unless verified dead or `force: true`).
2. **`P1-02` — Startup `rwTmpRoot` Allocation Inside Unified `try/catch`**:
   - Moved `mkdirSync(this.rwTmpRoot)` and `mkdtempSync(...)` inside `#launchSupervisorForRun`'s `try/catch` so filesystem allocation failures converge cleanly to `FAILED` via `#failRunOnStartupError` and release all session/turn/write locks.
3. **`P1-03` & `P1-04` — Async Bounded Git Capture & Baseline Attribution**:
   - Replaced blocking `execFileSync` with non-blocking `#captureGitWorkspaceChangesAsync` sharing a single total deadline (`totalBudgetMs`, default `3000ms`).
   - Explicit `capture_status`: `'ok' | 'not_git' | 'timeout' | 'overflow' | 'error'` with `is_git_repo: null` on failure (never disguised as `not_git`).
   - Uses `.trimEnd()` (never `.trim()`) to preserve leading porcelain status spaces (e.g. `' M hello.txt'`), retains `status_short_truncated` & `diff_stat_truncated`, persists `tasks.workspace_baseline_json` (pre-run `dirty_before_run` + dirty entry signatures) across normal finish, cancel, and recovery, and computes `changed_paths_since_baseline`. Includes an explicit note reminding independent reviewers to inspect the workspace directly.
4. **`P2-01` — Per-Turn Runtime Policy Synchronization**:
   - On resumed turns for `workspace_write`-capable targets, `#launchSupervisorForRun` prepends an explicit `[RUNTIME TURN POLICY: write_policy="..."]` header matching the active turn's exact sandbox policy (`RO -> RW`, `RW -> RO`, and `RW -> RO -> RW`).
5. **`P2-03` — Complete UI Change Summary Rendering & Executable DOM Tests**:
   - Both `src/mcp/ui/task_card.mjs` and `src/mcp/ui/workbench.mjs` render `capture_status` errors/timeouts, `dirty_before_run` warnings, `changed_paths_since_baseline`, both `status_short` and `diff_stat` with truncation notices, and empty-change states strictly via `textContent`.
6. **`P2-04` — Historical `scoped_write` Compatibility**:
   - `SCHEMA_VERSION = 15` migration atomically downgrades any legacy `bots.write_policy_max = 'scoped_write'` to `'readonly'` and increments `session_generation` by 1; `BotManager.updateBot` safely normalizes non-`workspace_write` legacy values so routine edits are never blocked.

---

## Verification Evidence Matrix (`16/16 PASS`)
Full verbatim run archived in [`docs/evidence/phase3_2_1_test_run.txt`](evidence/phase3_2_1_test_run.txt) (`101.67s`, `pass 16`, `fail 0`).

| Test | Scope Verified |
|---|---|
| `P3.2-1` (`tests/phase3_2_workspace_write.test.mjs`) | Capability matrix; Bot `write_policy_max` ceiling, provider-switch block & direct `session_generation` bump; `personal_global` owner-only RW gate; Group structured/`pod_send`/followup/direct-group-thread denial; **bidirectional** parent↔child exclusive write locks + concurrent RO + cancel baseline preservation; fixed-session `RW -> default RO -> RW` AND `RO -> RW` runtime policy sync + tracked leading-space porcelain status (`' M hello.txt'`) + baseline path attribution; `system_delivery` block; executable VM DOM tests for **both** Workbench and Task Card (dirty warning, status+diff, timeout, empty summary, Unicode & `<script>` XSS safety). |
| `P3.2-1b` (`tests/phase3_2_workspace_write.test.mjs`) | `rwTmpRoot` startup FS failure convergence + lock release; distinct Git capture statuses (`not_git`, `error`, `overflow`, `timeout`, `ok` + `status_short_truncated`); persistent `workspace_quarantines` surviving **two restarts** with `run_tmp_dir` preserved and `WORKSPACE_QUARANTINED` enforcement, followed by auto-release & tmp cleanup on Restart #3 once worker PGID is verified dead; real `v13 -> v15` migration with legacy `scoped_write` fail-closed downgrade & `session_generation` bump; `P2-02` non-Codex child env isolation. |
| `P3.2-2` (`tests/phase3_2_workspace_write.test.mjs`) | Live `codex-cli 0.177.4` 4-turn E2E: Turn 1 `workspace_write` (13 OS probes: workspace write, `$TMPDIR`, `git status`, `.git/hooks`, `.git/config`, `git commit`, `.git` rename, sibling, `admin.token`, `receipt.key`, `$HOME` probe, Unix socket, loopback TCP) -> Turn 2 default `readonly` resume on SAME UUID (nonce recall + workspace write/`admin.token`/`$HOME` denied) -> Turn 3 explicit `workspace_write` resume on SAME UUID (workspace write OK + `.git/hooks`, `.git/config`, `admin.token`, `$HOME` still denied) -> Turn 4 independent `readonly` Reviewer on a **separate** native Codex Session UUID reading Coder edits while write-blocked. |
| `T12` (`tests/hub_lock_and_recovery.test.mjs`) | Physical `v1 -> v15`, `v3 -> v15`, `v4 -> v15`, `v5 -> v15`, `v6 -> v15`, `v9 -> v15` migrations + zero-write `schema_version=99` rejection. |
