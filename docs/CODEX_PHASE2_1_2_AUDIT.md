# Codex Phase 2.1.2 Delta Audit Archive (`cbd8d32..8f21a49`)

- **Task ID**: `tsk_26a4a6d6-ee0` (`run_f3d51cdf-4a1`)
- **Commit Audited**: `8f21a49` (Phase 2.1.2, `SCHEMA_VERSION = 8`)
- **Verdict**: Conditional — 4 final micro-gaps before Phase 3 entry (`F-01`, `F-03`, `F-04`, `F-07`)

## Remaining Findings Addressed in Phase 2.1.3 (`SCHEMA_VERSION = 9`)

1. **`F-01` (P1) — Pre-Step-0 Evidence Erasure in `src/core/db.mjs`**:
   - Clearing unverified `bot_id` in Step 0 before Step 3 ran allowed a historical `provider_sessions` row belonging to `bot_B` (`@beta`) on a `bot_A`-owned thread with zero `task_runs` to lose its `bot_B` evidence and be misattributed to `bot_A`; also lacked a second-reopen idempotency check in the v6 corrective test.
   - **Resolution in Phase 2.1.3**: Bump `SCHEMA_VERSION = 9`; snapshot all pre-existing `provider_sessions` rows into `TEMP TABLE _pre_migration_sessions` BEFORE Step 0; Step 3 checks BOTH `task_runs` AND `temp._pre_migration_sessions` (requiring `orig_bot_id` & `orig_bot_slug` consistency with `th.bot_id` / `b.slug`, plus `LOWER(provider_sessions.bot_slug) = LOWER(b.slug)`). Added exact `bot_alpha`/`bot_beta` counterexample (`thr_v6_a_with_b` / `ps_v6_a_with_b`) AND second-reopen check (`hubV6Reopen`) in `tests/hub_lock_and_recovery.test.mjs`.

2. **`F-03` (P1) — Manifest Schema Validation, Missing `botDir`, and Real Live Quarantine Test in `src/core/bots.mjs`**:
   - Manifest validation only checked minimal top-level keys (allowing a valid JSON manifest missing `files` to skip restoration and delete the journal); uncommitted rollback when target `botDir` was missing did not fail closed; quarantine test previously used manual `quarantinedBots.add()`.
   - **Resolution in Phase 2.1.3**: Added strict `#validateFsTxnManifest(journal, txDir)` validating top-level schema, `tx_id === basename(txDir)`, `is_rename` consistency, `base_revision`, non-empty `files`, kind-specific required file sets, 64-hex SHA-256 digests, and non-`bot_create` `prev_blob` requirements; added fail-closed checks for missing or ambiguous dual `botDir` on both roll-forward and rollback (`FS_ROLLFORWARD_MISSING_DIR`, `FS_ROLLFORWARD_AMBIGUOUS_DIR`, `FS_ROLLBACK_MISSING_DIR`, `FS_ROLLBACK_AMBIGUOUS_DIR`, `FS_INTERLEAVED_MISSING_DIR`, `FS_INTERLEAVED_MISSING_FILE`); replaced manual quarantine setup in tests with a real SQLite `TEMP TRIGGER` calling `sabotage_fs_txn_prev_blob()` inside a live `memory_append` transaction to trigger production `FS_COMPENSATION_FAILED` and automatic `quarantinedBots` admission.

3. **`F-04` (P2) — Mixed EOL, Missing EOF Newline, and Non-Canonical Whitespace in `src/core/memory.mjs`**:
   - Assuming a single global EOL and always appending a trailing newline prevented exact byte-for-byte undo on mixed LF/CRLF, missing EOF newline, or non-canonical fact whitespace.
   - **Resolution in Phase 2.1.3**: Track per-line `lineEol` (`'\r\n'`, `'\n'`, `''`), preserve `rawLine` verbatim for untouched facts, and slice `targetParsed.learnedRawSlice` directly between `currentParsed.protectedPrefix` and `currentParsed.trailingAfterLearned` in `computeLearnedFactsUndo`. Verified with mixed LF/CRLF + missing EOF newline + non-canonical fact whitespace `forget` + `undo` byte-for-byte assertions in `tests/phase2_bots_memory_and_ask.test.mjs`.

4. **`F-07` (P2) — Summary Documentation Alignment**:
   - Synchronized `docs/PHASE2_SUMMARY.md` to `SCHEMA_VERSION = 9` and exact verified guarantees.
