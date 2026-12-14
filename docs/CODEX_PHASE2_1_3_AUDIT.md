# Codex Phase 2.1.3 Delta Audit Archive (`8f21a49..6f38a45`)

- **Task ID**: `tsk_ea2aaef8-99f` (`run_31bb02cd-9b2`)
- **Commit Audited**: `6f38a45` (Phase 2.1.3, `SCHEMA_VERSION = 9`)
- **Verdict**: `F-01` 🟢 已闭环、`F-04` 🟢 已闭环；唯一阻断项 **P1-01**（`#validateFsTxnManifest` 拒绝生产 `bot_create` 写入的 `base_revision: 0`）。

## Minimal Closure Applied in Phase 2.1.4

1. **`src/core/bots.mjs`**:
   - `#validateFsTxnManifest` accepts `base_revision === 0 || base_revision === null || base_revision === undefined` for `kind === 'bot_create'`.
   - `grantUserSections` and `updateBot` fail closed (`BOT_FILE_MISSING`) if pre-existing `bot.json` / `SOUL.md` is missing on disk, preventing any non-`bot_create` transaction from writing a `prev_blob: null` manifest.
2. **`tests/phase2_bots_memory_and_ask.test.mjs`**:
   - Added real production `bot_create` journal recovery tests (`base_revision: 0`) via SQLite `TEMP TRIGGER` capture: online rollback, crash uncommitted rollback + second-restart idempotency, AND crash committed roll-forward + second-restart idempotency.
   - Fixed `fstx_998_missing_files` fixture with valid `base_revision: 1`, `created_at`, AND a real `committed_fs_txns` receipt, explicitly asserting `err.message.includes('manifest.files must be a non-empty array')`.
3. **`tests/codex_adapter_e2e.test.mjs`**:
   - Kept all 10 macOS Seatbelt OS-level probes identical while neutralizing printed `CHECK_*` tokens and Turn 1/2 runner prompt wording to eliminate LLM false-positive self-refusals.
4. **`docs/PHASE2_SUMMARY.md` & `docs/evidence/phase2_1_4_test_run.txt`**:
   - Aligned documentation and archived full 9/9 passing evidence (`49,258.874875 ms`).
