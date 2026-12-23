import { mkdirSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './crypto.mjs';
import { chmodSafe, renameSyncWithRetry, rmSyncSafe } from './platform.mjs';
import {
  BUILTIN_RESERVED_SLUGS,
  normalizeBotSlug,
  resolveBotFiles,
  writeFileAtomicSecure,
  readFileSafeUtf8,
  renderInitialSoulMarkdown,
  renderInitialMemoryMarkdown,
  sanitizePublicSummary,
  sanitizeUserSectionList,
  intersectUserSections,
  parseUserMdSections,
  parseMemoryMarkdown,
  computeMemoryMutation,
  computeLearnedFactsUndo,
  writeMemoryConflictArtifact,
  assertPathNoSymlink,
  assertContainedInDir,
  lstatOrNull,
} from './memory.mjs';

export const MAX_BOT_ASK_HOPS = 3;
export const MAX_BOT_ASKS_PER_ROOT = 6;
const MAX_BOTS_TOTAL = 64;
const MAX_PINNED_ITEMS_PER_CONV = 200;

function parseJsonArraySafe(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function renderBotJsonContent(botRow) {
  const grantedSections = parseJsonArraySafe(botRow.granted_user_sections_json);
  const allowedSections = parseJsonArraySafe(botRow.allowed_user_sections_json);
  const manifest = {
    bot_id: botRow.bot_id,
    slug: botRow.slug,
    display_name: botRow.display_name,
    provider: botRow.provider,
    status: botRow.status,
    visibility: botRow.visibility,
    write_policy_max: botRow.write_policy_max,
    granted_user_sections: grantedSections,
    allowed_user_sections: allowedSections,
    effective_user_sections: intersectUserSections(allowedSections, grantedSections),
    public_summary: botRow.public_summary_markdown || '',
    allow_cross_bot_ask: Boolean(botRow.allow_cross_bot_ask),
    revision: botRow.revision,
    session_generation: botRow.session_generation ?? 1,
    created_at: botRow.created_at,
    updated_at: botRow.updated_at,
  };
  return JSON.stringify(manifest, null, 2) + '\n';
}

export class BotManager {
  constructor(hub) {
    this.hub = hub;
    this.quarantinedBots = new Set(); // bot_ids quarantined after an unresolved FS compensation failure
  }

  get db() {
    return this.hub.db;
  }

  get paths() {
    return this.hub.paths;
  }

  #assertBotNotQuarantined(botId, slug) {
    if (botId && this.quarantinedBots.has(botId)) {
      throw Object.assign(
        new Error(`BOT_RECOVERY_QUARANTINED: Bot ${slug || botId} is quarantined due to an unresolved filesystem compensation failure`),
        { code: 'BOT_RECOVERY_QUARANTINED' }
      );
    }
  }

  // --- Durable Directory-Backed FS Transaction Journal & Unambiguous SQLite Commit Receipts (F-03) ---

  /**
   * Stores each FS transaction inside `.runtime/fs_txn/<tx_id>/`:
   *   - `manifest.json` (< 2 KiB metadata + SHA-256 digests only — NEVER embeds huge file bodies!)
   *   - `prev_<i>.blob` / `next_<i>.blob` (separate individual files so legal 600+ KiB MEMORY.md files NEVER exceed 1 MiB read limits!)
   */
  #writeFsTxnJournal(journal) {
    const txDir = assertContainedInDir(join(this.paths.fsTxnDir, journal.tx_id), this.paths.fsTxnDir);
    mkdirSync(txDir, { recursive: false, mode: 0o700 });
    chmodSafe(txDir, 0o700);

    const fileEntries = [];
    for (let i = 0; i < (journal.files || []).length; i++) {
      const f = journal.files[i];
      let prevBlob = null;
      let prevSha = null;
      if (f.prev_content !== null && f.prev_content !== undefined) {
        prevBlob = `prev_${i}.blob`;
        prevSha = sha256Hex(f.prev_content);
        writeFileAtomicSecure(join(txDir, prevBlob), f.prev_content, this.paths.fsTxnDir);
      }
      const nextBlob = `next_${i}.blob`;
      const nextSha = sha256Hex(f.next_content);
      writeFileAtomicSecure(join(txDir, nextBlob), f.next_content, this.paths.fsTxnDir);

      fileEntries.push({
        rel_name: f.rel_name,
        prev_blob: prevBlob,
        prev_sha256: prevSha,
        next_blob: nextBlob,
        next_sha256: nextSha,
      });
    }

    const manifest = {
      tx_id: journal.tx_id,
      kind: journal.kind,
      bot_id: journal.bot_id,
      base_revision: journal.base_revision ?? null,
      committed_revision: journal.committed_revision,
      old_slug: journal.old_slug,
      new_slug: journal.new_slug || journal.old_slug,
      is_rename: Boolean(journal.is_rename),
      files: fileEntries,
      created_at: journal.created_at,
    };
    writeFileAtomicSecure(join(txDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', this.paths.fsTxnDir);
    return txDir;
  }

  #removeFsTxnJournal(txDir) {
    if (!txDir) return;
    assertContainedInDir(txDir, this.paths.fsTxnDir);
    rmSyncSafe(txDir);
  }

  #recordCommittedFsTxnInTx(txId, botId, kind, now) {
    this.db
      .prepare('INSERT INTO committed_fs_txns (tx_id, bot_id, kind, created_at) VALUES (?, ?, ?, ?)')
      .run(txId, botId, kind, now);
  }

  #recordRecoveryFailureAlert(txRef, botSlug, detail) {
    try {
      this.db
        .prepare(`
          INSERT INTO bot_inbox
            (inbox_id, bot_slug, owner_conversation_id, severity, unread, title, summary, detail_markdown, created_at)
          VALUES (?, ?, NULL, 'action_required', 1, ?, ?, ?, ?)
        `)
        .run(
          `inb_fs_${randomUUID().slice(0, 10)}`,
          botSlug || '@system',
          `文件系统事务恢复异常 (${txRef})`,
          'Bot 文件与 SQLite 状态恢复补偿失败，已阻断不一致状态并保留暂存日志。',
          String(detail || '').slice(0, 4000),
          Date.now()
        );
    } catch (alertErr) {
      process.stderr.write(
        `[agent-pod][CRITICAL] Failed writing bot_inbox recovery alert for ${txRef}: ${String(alertErr?.message || alertErr)}; detail=${String(detail)}\n`
      );
    }
  }

  /**
   * Deterministically reconciles ONE durable FS transaction directory against SQLite `committed_fs_txns`:
   * - Authoritative commit proof is ONLY `SELECT 1 FROM committed_fs_txns WHERE tx_id = ?` (NEVER `revision >= N`!).
   * - If COMMITTED: ROLL FORWARD directory rename and per-file `next_*.blob` contents, verifying SHA-256.
   * - If NOT COMMITTED:
   *     - If SQLite has moved past `base_revision` via a different newer committed transaction, ONLY roll back
   *       if live disk STILL holds this uncommitted transaction's exact `next_sha256` (never clobbering a newer committed tx!);
   *       otherwise discard the stale uncommitted journal cleanly after verifying live files are intact!
   *     - Otherwise ROLL BACK directory rename and per-file `prev_*.blob` contents, verifying SHA-256!
   * Never silently swallows errors — throws on any failure while keeping the journal intact on disk!
   */
  #validateFsTxnManifest(journal, txDir) {
    if (!journal || typeof journal !== 'object' || Array.isArray(journal)) {
      throw new Error(`CORRUPT_FS_TXN_JOURNAL: manifest must be a JSON object in ${txDir}`);
    }
    const validKinds = new Set(['bot_create', 'bot_update', 'bot_grant', 'memory_mutate', 'memory_undo']);
    if (
      typeof journal.tx_id !== 'string' || !journal.tx_id ||
      journal.tx_id !== basename(txDir) ||
      !validKinds.has(journal.kind) ||
      typeof journal.bot_id !== 'string' || !journal.bot_id.startsWith('bot_') ||
      typeof journal.old_slug !== 'string' || !journal.old_slug ||
      typeof journal.new_slug !== 'string' || !journal.new_slug ||
      typeof journal.is_rename !== 'boolean' ||
      (journal.old_slug !== journal.new_slug) !== journal.is_rename ||
      !Number.isInteger(journal.committed_revision) || journal.committed_revision < 1
    ) {
      throw new Error(`CORRUPT_FS_TXN_JOURNAL: missing or invalid top-level fields in ${txDir}`);
    }
    if (journal.kind === 'bot_create') {
      if (journal.base_revision !== 0 && journal.base_revision !== null && journal.base_revision !== undefined) {
        throw new Error(`CORRUPT_FS_TXN_JOURNAL: bot_create must have base_revision 0 or null in ${txDir}`);
      }
    } else if (!Number.isInteger(journal.base_revision) || journal.base_revision < 1) {
      throw new Error(`CORRUPT_FS_TXN_JOURNAL: ${journal.kind} requires integer base_revision >= 1 in ${txDir}`);
    }
    if (!Array.isArray(journal.files) || journal.files.length === 0) {
      throw new Error(`CORRUPT_FS_TXN_JOURNAL: manifest.files must be a non-empty array in ${txDir}`);
    }
    const allowedRelNames = new Set(['SOUL.md', 'MEMORY.md', 'bot.json']);
    const validBlobName = (n) => typeof n === 'string' && n !== '.' && n !== '..' && /^[a-zA-Z0-9._-]+$/.test(n);
    const seenRel = new Set();
    for (const f of journal.files) {
      if (
        !f || typeof f !== 'object' ||
        !allowedRelNames.has(f.rel_name) ||
        seenRel.has(f.rel_name) ||
        !validBlobName(f.next_blob) ||
        typeof f.next_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.next_sha256)
      ) {
        throw new Error(`CORRUPT_FS_TXN_JOURNAL: invalid file entry in ${txDir}`);
      }
      seenRel.add(f.rel_name);
      if (f.prev_blob !== null && f.prev_blob !== undefined) {
        if (
          !validBlobName(f.prev_blob) ||
          typeof f.prev_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.prev_sha256)
        ) {
          throw new Error(`CORRUPT_FS_TXN_JOURNAL: invalid prev_blob metadata for ${f.rel_name} in ${txDir}`);
        }
      } else if (journal.kind !== 'bot_create') {
        throw new Error(`CORRUPT_FS_TXN_JOURNAL: ${journal.kind} requires prev_blob for ${f.rel_name} in ${txDir}`);
      }
    }
    const requiredByKind = {
      bot_create: ['SOUL.md', 'MEMORY.md', 'bot.json'],
      bot_update: ['bot.json'],
      bot_grant: ['bot.json'],
      memory_mutate: ['MEMORY.md'],
      memory_undo: ['MEMORY.md'],
    };
    for (const reqFile of requiredByKind[journal.kind]) {
      if (!seenRel.has(reqFile)) {
        throw new Error(`CORRUPT_FS_TXN_JOURNAL: kind=${journal.kind} missing required file "${reqFile}" in ${txDir}`);
      }
    }
  }

  reconcileSingleFsTransaction(txDir) {
    assertContainedInDir(txDir, this.paths.fsTxnDir);
    const manifestPath = join(txDir, 'manifest.json');
    const rawManifest = readFileSafeUtf8(manifestPath, this.paths.fsTxnDir);
    if (!rawManifest) {
      throw new Error(`CORRUPT_FS_TXN_JOURNAL: missing manifest.json in ${txDir}`);
    }
    const journal = JSON.parse(rawManifest);
    this.#validateFsTxnManifest(journal, txDir);

    const commitReceipt = this.db
      .prepare('SELECT 1 FROM committed_fs_txns WHERE tx_id = ?')
      .get(journal.tx_id);
    const dbCommitted = Boolean(commitReceipt);

    const oldFiles = resolveBotFiles(this.paths, journal.old_slug);
    const newFiles = resolveBotFiles(this.paths, journal.new_slug);

    if (dbCommitted) {
      if (journal.kind === 'bot_create') {
        if (lstatOrNull(newFiles.botDir) === null) {
          mkdirSync(newFiles.botDir, { recursive: true, mode: 0o700 });
          chmodSafe(newFiles.botDir, 0o700);
        }
        if (lstatOrNull(newFiles.checksDir) === null) mkdirSync(newFiles.checksDir, { recursive: true, mode: 0o700 });
        if (lstatOrNull(newFiles.skillsDir) === null) mkdirSync(newFiles.skillsDir, { recursive: true, mode: 0o700 });
      } else {
        if (journal.is_rename) {
          const oldExists = lstatOrNull(oldFiles.botDir) !== null;
          const newExists = lstatOrNull(newFiles.botDir) !== null;
          if (oldExists && newExists) {
            throw new Error(`FS_ROLLFORWARD_AMBIGUOUS_DIR: both old and new botDir exist for committed ${journal.tx_id}`);
          }
          if (oldExists && !newExists) {
            assertPathNoSymlink(oldFiles.botDir);
            renameSyncWithRetry(oldFiles.botDir, newFiles.botDir);
          }
        }
        if (lstatOrNull(newFiles.botDir) === null) {
          throw new Error(`FS_ROLLFORWARD_MISSING_DIR: target botDir missing for committed ${journal.tx_id} (${newFiles.botDir})`);
        }
      }

      for (const f of journal.files) {
        const nextContent = readFileSafeUtf8(join(txDir, f.next_blob), this.paths.fsTxnDir);
        if (nextContent === null || sha256Hex(nextContent) !== f.next_sha256) {
          throw new Error(`CORRUPT_FS_TXN_BLOB: next blob integrity failed for ${f.rel_name}`);
        }
        const targetPath = assertContainedInDir(join(newFiles.botDir, f.rel_name), this.paths.botsDir);
        writeFileAtomicSecure(targetPath, nextContent, this.paths.botsDir);
        const verify = readFileSafeUtf8(targetPath, this.paths.botsDir);
        if (verify === null || sha256Hex(verify) !== f.next_sha256) {
          throw new Error(`FS_ROLLFORWARD_SHA_MISMATCH: ${f.rel_name}`);
        }
      }

      this.#removeFsTxnJournal(txDir);
      return { tx_id: journal.tx_id, action: 'ROLLED_FORWARD', bot_id: journal.bot_id };
    }

    // NOT COMMITTED in `committed_fs_txns`:
    const currentBotRow = this.db
      .prepare('SELECT bot_id, slug, revision FROM bots WHERE bot_id = ?')
      .get(journal.bot_id);
    if (
      journal.kind !== 'bot_create' &&
      currentBotRow &&
      journal.base_revision !== null &&
      Number(currentBotRow.revision) > Number(journal.base_revision)
    ) {
      const curFiles = resolveBotFiles(this.paths, currentBotRow.slug);
      if (lstatOrNull(curFiles.botDir) === null) {
        throw new Error(`FS_INTERLEAVED_MISSING_DIR: current botDir missing while checking stale ${journal.tx_id}`);
      }
      for (const f of journal.files) {
        const livePath = assertContainedInDir(join(curFiles.botDir, f.rel_name), this.paths.botsDir);
        const liveContent = readFileSafeUtf8(livePath, this.paths.botsDir);
        if (liveContent === null) {
          throw new Error(
            `FS_INTERLEAVED_MISSING_FILE: ${f.rel_name} missing on disk while checking stale ${journal.tx_id}`
          );
        }
        if (sha256Hex(liveContent) === f.next_sha256 && f.next_sha256 !== f.prev_sha256) {
          throw new Error(
            `FS_INTERLEAVED_CONFLICT: uncommitted ${journal.tx_id} payload still on disk while DB moved to rev ${currentBotRow.revision}`
          );
        }
      }
      this.#removeFsTxnJournal(txDir);
      return { tx_id: journal.tx_id, action: 'DISCARDED_STALE_UNCOMMITTED', bot_id: journal.bot_id };
    }

    if (journal.kind === 'bot_create') {
      if (lstatOrNull(newFiles.botDir) !== null) {
        assertPathNoSymlink(newFiles.botDir);
        rmSyncSafe(newFiles.botDir);
      }
    } else {
      const oldExists = lstatOrNull(oldFiles.botDir) !== null;
      const newExists = lstatOrNull(newFiles.botDir) !== null;
      if (!oldExists && !newExists) {
        throw new Error(`FS_ROLLBACK_MISSING_DIR: neither old nor new botDir exists for uncommitted ${journal.tx_id}`);
      }
      if (journal.is_rename && oldExists && newExists) {
        throw new Error(`FS_ROLLBACK_AMBIGUOUS_DIR: both old and new botDir exist for uncommitted ${journal.tx_id}`);
      }
      const activeDir = (journal.is_rename && newExists && !oldExists) ? newFiles.botDir : oldFiles.botDir;

      for (const f of journal.files) {
        const filePath = assertContainedInDir(join(activeDir, f.rel_name), this.paths.botsDir);
        if (f.prev_blob) {
          const prevContent = readFileSafeUtf8(join(txDir, f.prev_blob), this.paths.fsTxnDir);
          if (prevContent === null || sha256Hex(prevContent) !== f.prev_sha256) {
            throw new Error(`CORRUPT_FS_TXN_BLOB: prev blob integrity failed for ${f.rel_name}`);
          }
          writeFileAtomicSecure(filePath, prevContent, this.paths.botsDir);
          const verify = readFileSafeUtf8(filePath, this.paths.botsDir);
          if (verify === null || sha256Hex(verify) !== f.prev_sha256) {
            throw new Error(`FS_ROLLBACK_SHA_MISMATCH: ${f.rel_name}`);
          }
        }
      }

      if (journal.is_rename && newExists && !oldExists) {
        assertPathNoSymlink(newFiles.botDir);
        renameSyncWithRetry(newFiles.botDir, oldFiles.botDir);
      }
    }

    this.#removeFsTxnJournal(txDir);
    return { tx_id: journal.tx_id, action: 'ROLLED_BACK', bot_id: journal.bot_id };
  }

  /**
   * Fail-closed startup recovery sweep over `.runtime/fs_txn/*`:
   * - Propagates directory scan errors (never silently ignores I/O failures!).
   * - Records `action_required` alerts AND throws `FS_TXN_RECOVERY_FAILED` if ANY pending journal fails to recover!
   */
  reconcilePendingFsTransactions() {
    const recovered = [];
    const failed = [];
    let entries = [];
    try {
      entries = readdirSync(this.paths.fsTxnDir).sort();
    } catch (err) {
      if (err?.code === 'ENOENT') return { recovered, failed };
      throw Object.assign(
        new Error(`FS_TXN_SCAN_FAILED: cannot scan ${this.paths.fsTxnDir}: ${String(err?.message || err)}`),
        { code: 'FS_TXN_RECOVERY_FAILED', cause: err }
      );
    }

    for (const entryName of entries) {
      if (entryName.startsWith('.')) continue;
      const entryPath = join(this.paths.fsTxnDir, entryName);
      try {
        const st = lstatOrNull(entryPath);
        if (!st) continue;
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`UNEXPECTED_FS_TXN_ENTRY: ${entryName} is not a transaction directory`);
        }
        const res = this.reconcileSingleFsTransaction(entryPath);
        recovered.push(res);
      } catch (err) {
        const detail = `Failed reconciling ${entryName}: ${String(err?.message || err)}`;
        failed.push({ entryName, error: detail });
        this.#recordRecoveryFailureAlert(entryName, '@system', detail);
      }
    }

    if (failed.length > 0) {
      throw Object.assign(
        new Error(`FS_TXN_RECOVERY_FAILED: ${failed.length} unresolved Bot filesystem transaction(s): ${failed.map((f) => f.error).join('; ')}`),
        { code: 'FS_TXN_RECOVERY_FAILED', recovered, failed }
      );
    }
    return { recovered, failed };
  }

  #compensateOrThrow(txDir, botId, botSlug, originalErr) {
    if (!txDir) throw originalErr;
    try {
      this.reconcileSingleFsTransaction(txDir);
    } catch (compErr) {
      if (botId) this.quarantinedBots.add(botId);
      const detail = `Original error: ${String(originalErr?.message || originalErr)}; Compensation error: ${String(compErr?.message || compErr)}`;
      this.#recordRecoveryFailureAlert(txDir, botSlug, detail);
      throw Object.assign(
        new Error(`FS_COMPENSATION_FAILED: ${detail}`),
        { code: 'FS_COMPENSATION_FAILED', cause: originalErr, compensationError: compErr }
      );
    }
    throw originalErr;
  }

  isBotOwnerOrAdmin(botRow, ctx) {
    if (ctx.callerRole === 'local_admin') return true;
    return Boolean(ctx.conversationId && botRow.owner_conversation_id && botRow.owner_conversation_id === ctx.conversationId);
  }

  assertBotReadAccess(botRow, ctx) {
    if (ctx.callerRole === 'local_admin') return;
    if (!ctx.conversationId) {
      throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED: missing conversation context'), {
        code: 'RESOURCE_OWNERSHIP_DENIED',
      });
    }
    if (botRow.visibility === 'personal_global') return;
    if (botRow.owner_conversation_id && botRow.owner_conversation_id === ctx.conversationId) return;
    throw Object.assign(
      new Error(`RESOURCE_OWNERSHIP_DENIED: Bot ${botRow.slug} is private to a different conversation or admin`),
      { code: 'RESOURCE_OWNERSHIP_DENIED' }
    );
  }

  assertBotWriteAccess(botRow, ctx) {
    if (ctx.callerRole === 'local_admin') return;
    if (!ctx.conversationId) {
      throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED: missing conversation context'), {
        code: 'RESOURCE_OWNERSHIP_DENIED',
      });
    }
    if (!botRow.owner_conversation_id || botRow.owner_conversation_id !== ctx.conversationId) {
      throw Object.assign(
        new Error(`RESOURCE_OWNERSHIP_DENIED: Only the owning conversation or local_admin may modify Bot ${botRow.slug}`),
        { code: 'RESOURCE_OWNERSHIP_DENIED' }
      );
    }
  }

  resolveBotRow(identifier) {
    if (!identifier || typeof identifier !== 'string') {
      throw Object.assign(new Error('Bot identifier (bot_id or slug) is required'), { code: 'INVALID_PARAMS' });
    }
    const trimmed = identifier.trim();
    let row = null;
    if (trimmed.startsWith('bot_')) {
      row = this.db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(trimmed);
    } else {
      const slug = normalizeBotSlug(trimmed);
      row = this.db.prepare('SELECT * FROM bots WHERE slug = ?').get(slug);
    }
    if (!row) {
      throw Object.assign(new Error(`Bot not found: ${identifier}`), { code: 'BOT_NOT_FOUND' });
    }
    return row;
  }

  formatBotSummary(row) {
    const grantedSections = parseJsonArraySafe(row.granted_user_sections_json);
    const allowedSections = parseJsonArraySafe(row.allowed_user_sections_json);
    return {
      bot_id: row.bot_id,
      slug: row.slug,
      display_name: row.display_name,
      provider: row.provider,
      status: row.status,
      visibility: row.visibility,
      write_policy_max: row.write_policy_max,
      granted_user_sections: grantedSections,
      allowed_user_sections: allowedSections,
      effective_user_sections: intersectUserSections(allowedSections, grantedSections),
      public_summary: row.public_summary_markdown || '',
      allow_cross_bot_ask: Boolean(row.allow_cross_bot_ask),
      revision: row.revision,
      session_generation: row.session_generation ?? 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  #assertAllowedSubsetOfGranted(requestedAllowed, grantedSections) {
    const grantedLower = new Set(grantedSections.map((s) => s.toLowerCase()));
    const unauthorized = requestedAllowed.filter((s) => !grantedLower.has(s.toLowerCase()));
    if (unauthorized.length > 0) {
      throw Object.assign(
        new Error(
          `USER_SECTION_NOT_GRANTED: sections [${unauthorized.join(', ')}] have not been granted to this Bot by local_admin (run "agent-pod.mjs bots grant-user-sections")`
        ),
        { code: 'USER_SECTION_NOT_GRANTED' }
      );
    }
  }

  // --- Bot Registry CRUD ---

  listBots({ include_archived = false } = {}, ctx) {
    let rows;
    if (ctx.callerRole === 'local_admin') {
      rows = include_archived
        ? this.db.prepare('SELECT * FROM bots ORDER BY updated_at DESC').all()
        : this.db.prepare("SELECT * FROM bots WHERE status = 'ACTIVE' ORDER BY updated_at DESC").all();
    } else {
      if (!ctx.conversationId) {
        throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED'), { code: 'RESOURCE_OWNERSHIP_DENIED' });
      }
      rows = include_archived
        ? this.db
            .prepare("SELECT * FROM bots WHERE owner_conversation_id = ? OR visibility = 'personal_global' ORDER BY updated_at DESC")
            .all(ctx.conversationId)
        : this.db
            .prepare("SELECT * FROM bots WHERE status = 'ACTIVE' AND (owner_conversation_id = ? OR visibility = 'personal_global') ORDER BY updated_at DESC")
            .all(ctx.conversationId);
    }
    return { bots: rows.map((r) => this.formatBotSummary(r)) };
  }

  getBotDetail({ bot_id, slug }, ctx) {
    const row = this.resolveBotRow(bot_id || slug);
    this.assertBotReadAccess(row, ctx);

    if (!this.isBotOwnerOrAdmin(row, ctx)) {
      return {
        bot: this.formatBotSummary(row),
        private_fields_redacted: true,
      };
    }

    const files = resolveBotFiles(this.paths, row.slug);
    const soulContent = readFileSafeUtf8(files.soulPath, this.paths.botsDir) || '';
    const memoryContent = readFileSafeUtf8(files.memoryPath, this.paths.botsDir) || '';
    let parsedFacts = [];
    let memoryStructureError = null;
    try {
      const parsedMem = parseMemoryMarkdown(memoryContent);
      parsedFacts = parsedMem.facts.map(({ fact_id, meta, text }) => ({ fact_id, meta, text }));
    } catch (err) {
      memoryStructureError = String(err?.message || err);
    }

    const revisions = this.db
      .prepare(`
        SELECT revision_id, file_kind, operation, prev_sha256, next_sha256, actor_role, actor_origin, source_task_id, source_run_id, summary, created_at
        FROM memory_revisions
        WHERE bot_id = ?
        ORDER BY rowid DESC
        LIMIT 20
      `)
      .all(row.bot_id);

    return {
      bot: this.formatBotSummary(row),
      private_fields_redacted: false,
      soul_markdown: soulContent,
      soul_sha256: sha256Hex(soulContent),
      memory_markdown: memoryContent,
      memory_sha256: sha256Hex(memoryContent),
      memory_structure_error: memoryStructureError,
      learned_facts_count: parsedFacts.length,
      learned_facts: parsedFacts,
      recent_revisions: revisions,
    };
  }

  createBot(params, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot create Bots`), {
        code: 'UNAUTHORIZED_ORIGIN',
      });
    }
    const countRow = this.db.prepare('SELECT COUNT(*) as c FROM bots').get();
    if ((countRow?.c || 0) >= MAX_BOTS_TOTAL) {
      throw Object.assign(new Error(`MAX_BOTS_EXCEEDED: limit ${MAX_BOTS_TOTAL} reached`), {
        code: 'MAX_BOTS_EXCEEDED',
      });
    }

    const slug = normalizeBotSlug(params.slug);
    if (BUILTIN_RESERVED_SLUGS.has(slug)) {
      throw Object.assign(new Error(`RESERVED_BOT_SLUG: "${slug}" is reserved for built-in engines`), {
        code: 'RESERVED_BOT_SLUG',
      });
    }

    const provider = String(params.provider || 'codex').trim();
    if (!this.hub.adapters.has(provider)) {
      throw Object.assign(new Error(`UNKNOWN_PROVIDER: "${provider}" is not registered`), {
        code: 'INVALID_PARAMS',
      });
    }

    const displayName = String(params.display_name || slug.slice(1)).trim().slice(0, 80);
    if (!displayName) {
      throw Object.assign(new Error('display_name cannot be empty'), { code: 'INVALID_PARAMS' });
    }

    const visibility = params.visibility === 'personal_global' ? 'personal_global' : 'owner_only';
    const writePolicyMax = params.write_policy_max || 'readonly';
    if (!['readonly', 'workspace_write'].includes(writePolicyMax)) {
      throw Object.assign(new Error(`FORBIDDEN_WRITE_POLICY: unsupported write_policy_max "${writePolicyMax}" (allowed: readonly, workspace_write)`), {
        code: 'FORBIDDEN_WRITE_POLICY',
      });
    }
    const providerCaps = this.hub.adapters.get(provider)?.getCapabilities();
    const supportedPolicies = Array.isArray(providerCaps?.supported_write_policies)
      ? providerCaps.supported_write_policies
      : ['readonly'];
    if (writePolicyMax !== 'readonly' && !supportedPolicies.includes(writePolicyMax)) {
      throw Object.assign(
        new Error(`FORBIDDEN_WRITE_POLICY: provider "${provider}" does not support write_policy_max="${writePolicyMax}"`),
        { code: 'FORBIDDEN_WRITE_POLICY' }
      );
    }

    if (params.granted_user_sections !== undefined && ctx.callerRole !== 'local_admin') {
      throw Object.assign(
        new Error('FORBIDDEN_ROLE: only local_admin may set granted_user_sections'),
        { code: 'FORBIDDEN_ROLE' }
      );
    }
    const grantedUserSections = ctx.callerRole === 'local_admin'
      ? sanitizeUserSectionList(params.granted_user_sections || [])
      : [];
    const allowedUserSections = sanitizeUserSectionList(params.allowed_user_sections || []);
    this.#assertAllowedSubsetOfGranted(allowedUserSections, grantedUserSections);

    const publicSummary = sanitizePublicSummary(params.public_summary || '');
    const allowCrossBotAsk = params.allow_cross_bot_ask === false ? 0 : 1;

    const files = resolveBotFiles(this.paths, slug);
    const botId = `bot_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const soulContent = renderInitialSoulMarkdown({ displayName, slug, soul: params.soul });
    const memoryContent = renderInitialMemoryMarkdown({
      displayName,
      slug,
      initialUserNotes: ctx.callerRole === 'local_admin' ? params.initial_user_notes : '',
    });

    const ownerConvId = ctx.callerRole === 'local_admin'
      ? (params.owner_conversation_id || null)
      : ctx.conversationId;

    const syntheticRow = {
      bot_id: botId,
      slug,
      display_name: displayName,
      provider,
      status: 'ACTIVE',
      visibility,
      write_policy_max: writePolicyMax,
      granted_user_sections_json: JSON.stringify(grantedUserSections),
      allowed_user_sections_json: JSON.stringify(allowedUserSections),
      public_summary_markdown: publicSummary,
      allow_cross_bot_ask: allowCrossBotAsk,
      revision: 1,
      session_generation: 1,
      created_at: now,
      updated_at: now,
    };
    const botJsonContent = renderBotJsonContent(syntheticRow);

    let journalPath = null;
    const txId = `fstx_${now}_${randomUUID().slice(0, 8)}`;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const existingRow = this.db.prepare('SELECT 1 FROM bots WHERE slug = ?').get(slug);
      assertPathNoSymlink(files.botDir);
      if (existingRow || lstatOrNull(files.botDir) !== null) {
        throw Object.assign(new Error(`BOT_ALREADY_EXISTS: ${slug} already exists`), {
          code: 'BOT_ALREADY_EXISTS',
        });
      }

      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'bot_create',
        bot_id: botId,
        base_revision: 0,
        committed_revision: 1,
        old_slug: slug,
        new_slug: slug,
        is_rename: false,
        files: [
          { rel_name: 'SOUL.md', prev_content: null, next_content: soulContent },
          { rel_name: 'MEMORY.md', prev_content: null, next_content: memoryContent },
          { rel_name: 'bot.json', prev_content: null, next_content: botJsonContent },
        ],
        created_at: now,
      });

      this.db
        .prepare(`
          INSERT INTO bots
            (bot_id, slug, display_name, provider, status, owner_conversation_id, visibility, write_policy_max, granted_user_sections_json, allowed_user_sections_json, public_summary_markdown, allow_cross_bot_ask, revision, session_generation, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
        `)
        .run(
          botId,
          slug,
          displayName,
          provider,
          ownerConvId,
          visibility,
          writePolicyMax,
          syntheticRow.granted_user_sections_json,
          syntheticRow.allowed_user_sections_json,
          publicSummary,
          allowCrossBotAsk,
          now,
          now
        );

      mkdirSync(files.botDir, { recursive: false, mode: 0o700 });
      chmodSafe(files.botDir, 0o700);
      mkdirSync(files.checksDir, { recursive: true, mode: 0o700 });
      mkdirSync(files.skillsDir, { recursive: true, mode: 0o700 });

      writeFileAtomicSecure(files.soulPath, soulContent, this.paths.botsDir);
      writeFileAtomicSecure(files.memoryPath, memoryContent, this.paths.botsDir);
      writeFileAtomicSecure(files.botJsonPath, botJsonContent, this.paths.botsDir);

      this.db
        .prepare(`
          INSERT INTO memory_revisions
            (revision_id, bot_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, summary, created_at)
          VALUES (?, ?, 'SOUL', 'init', NULL, ?, '', ?, ?, ?, ?, 'Initial SOUL.md', ?),
                 (?, ?, 'MEMORY', 'init', NULL, ?, '', ?, ?, ?, ?, 'Initial MEMORY.md', ?)
        `)
        .run(
          `rev_${randomUUID().slice(0, 12)}`, botId, sha256Hex(soulContent), soulContent, ctx.callerRole, ctx.origin, ctx.conversationId, now,
          `rev_${randomUUID().slice(0, 12)}`, botId, sha256Hex(memoryContent), memoryContent, ctx.callerRole, ctx.origin, ctx.conversationId, now
        );

      this.#recordCommittedFsTxnInTx(txId, botId, 'bot_create', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, botId, slug, err);
    }

    return this.getBotDetail({ bot_id: botId }, ctx);
  }

  /**
   * P0-02 + F-02 + F-03: Strictly `local_admin`-only USER.md section grant/revocation.
   * Atomically narrows `allowed_user_sections`, increments `session_generation` (blocking any in-flight
   * older-generation run from establishing an ACTIVE session!), invalidates ACTIVE sessions, and uses durable fs_txn!
   */
  grantUserSections({ bot_id, slug, sections = [] }, ctx) {
    if (ctx.callerRole !== 'local_admin') {
      throw Object.assign(new Error('FORBIDDEN_ROLE: only local_admin may grant or revoke USER.md sections'), {
        code: 'FORBIDDEN_ROLE',
      });
    }
    const granted = sanitizeUserSectionList(sections);
    const now = Date.now();
    let botRowId = null;
    let botSlug = null;
    let journalPath = null;
    const txId = `fstx_${now}_${randomUUID().slice(0, 8)}`;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.resolveBotRow(bot_id || slug);
      botRowId = row.bot_id;
      botSlug = row.slug;
      this.#assertBotNotQuarantined(row.bot_id, row.slug);
      const botFiles = resolveBotFiles(this.paths, row.slug);
      const prevBotJson = readFileSafeUtf8(botFiles.botJsonPath, this.paths.botsDir);
      if (prevBotJson === null) {
        throw Object.assign(new Error(`BOT_FILE_MISSING: bot.json missing on disk for ${row.slug}`), {
          code: 'BOT_FILE_MISSING',
        });
      }

      const prevAllowed = parseJsonArraySafe(row.allowed_user_sections_json);
      const nextAllowed = intersectUserSections(prevAllowed, granted);
      const nextRev = Number(row.revision) + 1;
      const nextGen = Number(row.session_generation || 1) + 1;

      const updatedPreview = {
        ...row,
        granted_user_sections_json: JSON.stringify(granted),
        allowed_user_sections_json: JSON.stringify(nextAllowed),
        revision: nextRev,
        session_generation: nextGen,
        updated_at: now,
      };
      const nextBotJson = renderBotJsonContent(updatedPreview);

      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'bot_grant',
        bot_id: row.bot_id,
        base_revision: Number(row.revision),
        committed_revision: nextRev,
        old_slug: row.slug,
        new_slug: row.slug,
        is_rename: false,
        files: [{ rel_name: 'bot.json', prev_content: prevBotJson, next_content: nextBotJson }],
        created_at: now,
      });

      this.db
        .prepare(`
          UPDATE bots
          SET granted_user_sections_json = ?,
              allowed_user_sections_json = ?,
              revision = ?,
              session_generation = ?,
              updated_at = ?
          WHERE bot_id = ?
        `)
        .run(
          updatedPreview.granted_user_sections_json,
          updatedPreview.allowed_user_sections_json,
          nextRev,
          nextGen,
          now,
          row.bot_id
        );

      this.db
        .prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE member_key = ? AND status = 'ACTIVE'")
        .run(now, row.bot_id);

      writeFileAtomicSecure(botFiles.botJsonPath, nextBotJson, this.paths.botsDir);
      this.#recordCommittedFsTxnInTx(txId, row.bot_id, 'bot_grant', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, botRowId, botSlug, err);
    }

    return this.getBotDetail({ bot_id: botRowId }, ctx);
  }

  updateBot(params, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot update Bots`), {
        code: 'UNAUTHORIZED_ORIGIN',
      });
    }
    if (params.granted_user_sections !== undefined && ctx.callerRole !== 'local_admin') {
      throw Object.assign(
        new Error('FORBIDDEN_ROLE: only local_admin may set granted_user_sections'),
        { code: 'FORBIDDEN_ROLE' }
      );
    }

    let journalPath = null;
    let targetBotId = null;
    let targetBotSlug = null;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.resolveBotRow(params.bot_id || params.slug);
      targetBotId = row.bot_id;
      targetBotSlug = row.slug;
      this.#assertBotNotQuarantined(row.bot_id, row.slug);
      this.assertBotWriteAccess(row, ctx);

      let nextSlug = row.slug;
      const isRenaming = Boolean(params.rename_slug && normalizeBotSlug(params.rename_slug) !== row.slug);
      if (isRenaming) {
        nextSlug = normalizeBotSlug(params.rename_slug);
        if (BUILTIN_RESERVED_SLUGS.has(nextSlug)) {
          throw Object.assign(new Error(`RESERVED_BOT_SLUG: "${nextSlug}" is reserved`), {
            code: 'RESERVED_BOT_SLUG',
          });
        }
        const busyRun = this.db
          .prepare("SELECT 1 FROM task_runs WHERE (bot_id = ? OR bot_slug = ?) AND status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'RECOVERING') LIMIT 1")
          .get(row.bot_id, row.slug);
        if (busyRun) {
          throw Object.assign(new Error(`BOT_BUSY_RENAME_DENIED: cannot rename ${row.slug} while runs are active`), {
            code: 'BOT_BUSY_RENAME_DENIED',
          });
        }
        const candidateNewFiles = resolveBotFiles(this.paths, nextSlug);
        const existsInDb = this.db.prepare('SELECT 1 FROM bots WHERE slug = ?').get(nextSlug);
        assertPathNoSymlink(candidateNewFiles.botDir);
        if (existsInDb || lstatOrNull(candidateNewFiles.botDir) !== null) {
          throw Object.assign(new Error(`BOT_ALREADY_EXISTS: target slug ${nextSlug} already exists`), {
            code: 'BOT_ALREADY_EXISTS',
          });
        }
      }

      const nextDisplayName = params.display_name !== undefined
        ? String(params.display_name).trim().slice(0, 80)
        : row.display_name;
      if (!nextDisplayName) {
        throw Object.assign(new Error('display_name cannot be empty'), { code: 'INVALID_PARAMS' });
      }

      const nextProvider = params.provider !== undefined ? String(params.provider).trim() : row.provider;
      if (!this.hub.adapters.has(nextProvider)) {
        throw Object.assign(new Error(`UNKNOWN_PROVIDER: "${nextProvider}"`), { code: 'INVALID_PARAMS' });
      }

      const nextStatus = params.status !== undefined ? String(params.status) : row.status;
      if (!['ACTIVE', 'ARCHIVED'].includes(nextStatus)) {
        throw Object.assign(new Error(`Invalid Bot status: ${nextStatus}`), { code: 'INVALID_PARAMS' });
      }

      const nextVisibility = params.visibility !== undefined ? String(params.visibility) : row.visibility;
      if (!['owner_only', 'personal_global'].includes(nextVisibility)) {
        throw Object.assign(new Error(`Invalid Bot visibility: ${nextVisibility}`), { code: 'INVALID_PARAMS' });
      }

      const currentEffectivePolicyMax = row.write_policy_max === 'workspace_write' ? 'workspace_write' : 'readonly';
      const nextWritePolicyMax = params.write_policy_max !== undefined
        ? String(params.write_policy_max)
        : currentEffectivePolicyMax;
      if (!['readonly', 'workspace_write'].includes(nextWritePolicyMax)) {
        throw Object.assign(
          new Error(`FORBIDDEN_WRITE_POLICY: unsupported write_policy_max "${nextWritePolicyMax}" (allowed: readonly, workspace_write)`),
          { code: 'FORBIDDEN_WRITE_POLICY' }
        );
      }
      const nextProviderCaps = this.hub.adapters.get(nextProvider)?.getCapabilities();
      const nextSupportedPolicies = Array.isArray(nextProviderCaps?.supported_write_policies)
        ? nextProviderCaps.supported_write_policies
        : ['readonly'];
      if (nextWritePolicyMax !== 'readonly' && !nextSupportedPolicies.includes(nextWritePolicyMax)) {
        throw Object.assign(
          new Error(`FORBIDDEN_WRITE_POLICY: provider "${nextProvider}" does not support write_policy_max="${nextWritePolicyMax}"`),
          { code: 'FORBIDDEN_WRITE_POLICY' }
        );
      }

      const nextGrantedSections = params.granted_user_sections !== undefined
        ? sanitizeUserSectionList(params.granted_user_sections)
        : parseJsonArraySafe(row.granted_user_sections_json);
      let nextAllowedSections = params.allowed_user_sections !== undefined
        ? sanitizeUserSectionList(params.allowed_user_sections)
        : parseJsonArraySafe(row.allowed_user_sections_json);
      if (params.allowed_user_sections !== undefined) {
        this.#assertAllowedSubsetOfGranted(nextAllowedSections, nextGrantedSections);
      } else {
        nextAllowedSections = intersectUserSections(nextAllowedSections, nextGrantedSections);
      }

      const nextPublicSummary = params.public_summary !== undefined
        ? sanitizePublicSummary(params.public_summary)
        : (row.public_summary_markdown || '');

      const nextAllowCrossBotAsk = params.allow_cross_bot_ask !== undefined
        ? (params.allow_cross_bot_ask ? 1 : 0)
        : row.allow_cross_bot_ask;

      const now = Date.now();
      const oldFiles = resolveBotFiles(this.paths, row.slug);
      const targetFiles = resolveBotFiles(this.paths, nextSlug);
      const prevBotJsonContent = readFileSafeUtf8(oldFiles.botJsonPath, this.paths.botsDir);
      if (prevBotJsonContent === null) {
        throw Object.assign(new Error(`BOT_FILE_MISSING: bot.json missing on disk for ${row.slug}`), {
          code: 'BOT_FILE_MISSING',
        });
      }

      let soulUpdate = null;
      if (params.soul !== undefined) {
        if (ctx.callerRole !== 'local_admin' && ctx.origin !== 'user_request') {
          throw Object.assign(new Error('SOUL_WRITE_FORBIDDEN: only user_request or local_admin may update SOUL.md'), {
            code: 'SOUL_WRITE_FORBIDDEN',
          });
        }
        const prevSoulContent = readFileSafeUtf8(oldFiles.soulPath, this.paths.botsDir);
        if (prevSoulContent === null) {
          throw Object.assign(new Error(`BOT_FILE_MISSING: SOUL.md missing on disk for ${row.slug}`), {
            code: 'BOT_FILE_MISSING',
          });
        }
        const prevSoulSha = sha256Hex(prevSoulContent);
        if (params.expected_soul_sha256 && params.expected_soul_sha256 !== prevSoulSha) {
          throw Object.assign(
            new Error(`SOUL_CONFLICT: SOUL.md changed on disk (expected ${params.expected_soul_sha256}, current ${prevSoulSha})`),
            { code: 'SOUL_CONFLICT' }
          );
        }
        const nextSoul = renderInitialSoulMarkdown({ displayName: nextDisplayName, slug: nextSlug, soul: params.soul });
        soulUpdate = { prevSoul: prevSoulContent, prevSoulSha, nextSoul, nextSoulSha: sha256Hex(nextSoul) };
      }

      const shouldBumpSessionGen =
        nextProvider !== row.provider ||
        nextStatus !== row.status ||
        nextWritePolicyMax !== (row.write_policy_max || 'readonly') ||
        Boolean(soulUpdate) ||
        JSON.stringify(nextAllowedSections) !== row.allowed_user_sections_json ||
        JSON.stringify(nextGrantedSections) !== row.granted_user_sections_json;

      const nextRev = Number(row.revision) + 1;
      const nextGen = Number(row.session_generation || 1) + (shouldBumpSessionGen ? 1 : 0);

      const nextRowPreview = {
        ...row,
        slug: nextSlug,
        display_name: nextDisplayName,
        provider: nextProvider,
        status: nextStatus,
        visibility: nextVisibility,
        write_policy_max: nextWritePolicyMax,
        granted_user_sections_json: JSON.stringify(nextGrantedSections),
        allowed_user_sections_json: JSON.stringify(nextAllowedSections),
        public_summary_markdown: nextPublicSummary,
        allow_cross_bot_ask: nextAllowCrossBotAsk,
        revision: nextRev,
        session_generation: nextGen,
        updated_at: now,
      };
      const nextBotJsonContent = renderBotJsonContent(nextRowPreview);

      const journalFiles = [{ rel_name: 'bot.json', prev_content: prevBotJsonContent, next_content: nextBotJsonContent }];
      if (soulUpdate) {
        journalFiles.unshift({ rel_name: 'SOUL.md', prev_content: soulUpdate.prevSoul, next_content: soulUpdate.nextSoul });
      }

      const txId = `fstx_${now}_${randomUUID().slice(0, 8)}`;
      // F-03: Write durable per-file blob journal BEFORE touching live directory/files!
      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'bot_update',
        bot_id: row.bot_id,
        base_revision: Number(row.revision),
        committed_revision: nextRev,
        old_slug: row.slug,
        new_slug: nextSlug,
        is_rename: isRenaming,
        files: journalFiles,
        created_at: now,
      });

      if (isRenaming) {
        assertPathNoSymlink(oldFiles.botDir);
        renameSyncWithRetry(oldFiles.botDir, targetFiles.botDir);
        this.db.prepare('UPDATE pinned_items SET bot_slug = ? WHERE bot_id = ?').run(nextSlug, row.bot_id);
        this.db.prepare('UPDATE threads SET owner_slug = ? WHERE bot_id = ?').run(nextSlug, row.bot_id);
        this.db.prepare('UPDATE task_runs SET bot_slug = ? WHERE bot_id = ?').run(nextSlug, row.bot_id);
        this.db
          .prepare('UPDATE provider_sessions SET bot_slug = ?, updated_at = ? WHERE member_key = ?')
          .run(nextSlug, now, row.bot_id);
      }

      this.db
        .prepare(`
          UPDATE bots
          SET slug = ?, display_name = ?, provider = ?, status = ?, visibility = ?, write_policy_max = ?,
              granted_user_sections_json = ?, allowed_user_sections_json = ?,
              public_summary_markdown = ?, allow_cross_bot_ask = ?,
              revision = ?, session_generation = ?, updated_at = ?
          WHERE bot_id = ?
        `)
        .run(
          nextSlug,
          nextDisplayName,
          nextProvider,
          nextStatus,
          nextVisibility,
          nextWritePolicyMax,
          nextRowPreview.granted_user_sections_json,
          nextRowPreview.allowed_user_sections_json,
          nextPublicSummary,
          nextAllowCrossBotAsk,
          nextRev,
          nextGen,
          now,
          row.bot_id
        );

      if (shouldBumpSessionGen) {
        this.db
          .prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE member_key = ? AND status = 'ACTIVE'")
          .run(now, row.bot_id);
      }

      if (soulUpdate) {
        writeFileAtomicSecure(targetFiles.soulPath, soulUpdate.nextSoul, this.paths.botsDir);
        this.db
          .prepare(`
            INSERT INTO memory_revisions
              (revision_id, bot_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, summary, created_at)
            VALUES (?, ?, 'SOUL', 'update', ?, ?, ?, ?, ?, ?, ?, 'Updated SOUL.md', ?)
          `)
          .run(
            `rev_${randomUUID().slice(0, 12)}`,
            row.bot_id,
            soulUpdate.prevSoulSha,
            soulUpdate.nextSoulSha,
            soulUpdate.prevSoul,
            soulUpdate.nextSoul,
            ctx.callerRole,
            ctx.origin,
            ctx.conversationId,
            now
          );
      }

      writeFileAtomicSecure(targetFiles.botJsonPath, nextBotJsonContent, this.paths.botsDir);
      this.#recordCommittedFsTxnInTx(txId, row.bot_id, 'bot_update', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, targetBotId, targetBotSlug, err);
    }

    return this.getBotDetail({ bot_id: targetBotId }, ctx);
  }

  // --- 3-Layer Protected Memory Mutations (## Learned Facts ONLY; ## User Notes Immutable!) ---

  #verifyTrustedMemorySource({ source_task_id = null, source_run_id = null }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`UNTRUSTED_MEMORY_SOURCE: origin "${ctx.origin}" cannot write memory`), {
        code: 'UNTRUSTED_MEMORY_SOURCE',
      });
    }

    if (source_run_id) {
      const r = this.db
        .prepare(`
          SELECT tr.run_id, tr.task_id, tr.status, tr.events_sha256, t.caller_conversation_id
          FROM task_runs tr
          JOIN tasks t ON t.task_id = tr.task_id
          WHERE tr.run_id = ?
        `)
        .get(String(source_run_id));
      if (!r) {
        throw Object.assign(new Error(`UNTRUSTED_MEMORY_SOURCE: source_run_id not found: ${source_run_id}`), {
          code: 'UNTRUSTED_MEMORY_SOURCE',
        });
      }
      if (source_task_id && r.task_id !== String(source_task_id)) {
        throw Object.assign(new Error('UNTRUSTED_MEMORY_SOURCE: source_run_id does not belong to source_task_id'), {
          code: 'UNTRUSTED_MEMORY_SOURCE',
        });
      }
      if (ctx.callerRole !== 'local_admin') {
        if (!r.caller_conversation_id || r.caller_conversation_id !== ctx.conversationId) {
          throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED: source_run_id belongs to a different conversation'), {
            code: 'RESOURCE_OWNERSHIP_DENIED',
          });
        }
      }
      if (r.status !== 'SUCCEEDED' || !/^[0-9a-f]{64}$/.test(r.events_sha256 || '')) {
        throw Object.assign(
          new Error(`UNTRUSTED_MEMORY_SOURCE: refusing to ingest memory from run ${r.run_id} (status=${r.status}, verified_sha=${Boolean(r.events_sha256)})`),
          { code: 'UNTRUSTED_MEMORY_SOURCE' }
        );
      }
      return { sourceTaskId: r.task_id, sourceRunId: r.run_id, provenance: `verified_run:${r.run_id}` };
    }

    if (source_task_id) {
      const t = this.db
        .prepare('SELECT task_id, status, caller_conversation_id FROM tasks WHERE task_id = ?')
        .get(String(source_task_id));
      if (!t) {
        throw Object.assign(new Error(`UNTRUSTED_MEMORY_SOURCE: source_task_id not found: ${source_task_id}`), {
          code: 'UNTRUSTED_MEMORY_SOURCE',
        });
      }
      if (ctx.callerRole !== 'local_admin') {
        if (!t.caller_conversation_id || t.caller_conversation_id !== ctx.conversationId) {
          throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED: source_task_id belongs to a different conversation'), {
            code: 'RESOURCE_OWNERSHIP_DENIED',
          });
        }
      }
      if (t.status !== 'SUCCEEDED') {
        throw Object.assign(
          new Error(`UNTRUSTED_MEMORY_SOURCE: refusing to ingest memory from non-SUCCEEDED task ${t.task_id} (status=${t.status})`),
          { code: 'UNTRUSTED_MEMORY_SOURCE' }
        );
      }
      const runs = this.db
        .prepare('SELECT run_id, status, events_sha256 FROM task_runs WHERE task_id = ?')
        .all(t.task_id);
      if (
        runs.length === 0 ||
        runs.some((r) => r.status !== 'SUCCEEDED' || !/^[0-9a-f]{64}$/.test(r.events_sha256 || ''))
      ) {
        throw Object.assign(
          new Error(`UNTRUSTED_MEMORY_SOURCE: task ${t.task_id} has missing or unverified run digests`),
          { code: 'UNTRUSTED_MEMORY_SOURCE' }
        );
      }
      return { sourceTaskId: t.task_id, sourceRunId: null, provenance: `verified_task:${t.task_id}` };
    }

    return {
      sourceTaskId: null,
      sourceRunId: null,
      provenance: ctx.origin === 'local_admin' ? 'local_admin' : 'user_direct',
    };
  }

  #commitConflictRecord({ botRow, prevContent, prevSha, proposedContent, conflictPath, ctx, summary }) {
    const now = Date.now();
    const revId = `rev_${randomUUID().slice(0, 12)}`;
    const inboxId = `inb_${randomUUID().slice(0, 12)}`;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          INSERT INTO memory_revisions
            (revision_id, bot_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, summary, created_at)
          VALUES (?, ?, 'MEMORY', 'conflict', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          revId,
          botRow.bot_id,
          prevSha,
          sha256Hex(proposedContent),
          prevContent,
          proposedContent,
          ctx.callerRole,
          ctx.origin,
          ctx.conversationId,
          `${summary} -> saved to ${conflictPath}`,
          now
        );
      this.db
        .prepare(`
          INSERT INTO bot_inbox
            (inbox_id, bot_slug, owner_conversation_id, severity, unread, title, summary, detail_markdown, created_at)
          VALUES (?, ?, ?, 'action_required', 1, ?, ?, ?, ?)
        `)
        .run(
          inboxId,
          botRow.slug,
          ctx.conversationId || botRow.owner_conversation_id || null,
          `${botRow.slug} 记忆写入冲突（已保护手工编辑）`,
          `检测到 MEMORY.md 已被外部修改，本次更新未覆盖原文件，已另存冲突副本。`,
          `Conflict artifact: ${conflictPath}\nExpected SHA-256 mismatch against current disk SHA-256 ${prevSha}.`,
          now
        );
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
    return {
      ok: false,
      status: 'CONFLICT_PRESERVED',
      bot_id: botRow.bot_id,
      slug: botRow.slug,
      revision_id: revId,
      inbox_id: inboxId,
      conflict_path: conflictPath,
      current_sha256: prevSha,
      message: 'MEMORY.md changed on disk since baseline/expected_sha256; original file untouched and proposed update saved to conflict file.',
    };
  }

  mutateBotMemory({ bot_id, slug, operation, fact, fact_id, expected_sha256 = null, source_task_id = null, source_run_id = null }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`UNAUTHORIZED_MEMORY_WRITE: origin "${ctx.origin}" cannot mutate Bot memory`), {
        code: 'UNAUTHORIZED_MEMORY_WRITE',
      });
    }

    const botRow = this.resolveBotRow(bot_id || slug);
    this.#assertBotNotQuarantined(botRow.bot_id, botRow.slug);
    this.assertBotWriteAccess(botRow, ctx);

    const sourceInfo = operation === 'append'
      ? this.#verifyTrustedMemorySource({ source_task_id, source_run_id }, ctx)
      : { sourceTaskId: null, sourceRunId: null, provenance: ctx.origin };

    const files = resolveBotFiles(this.paths, botRow.slug);
    const currentDisk = readFileSafeUtf8(files.memoryPath, this.paths.botsDir) ??
      renderInitialMemoryMarkdown({ displayName: botRow.display_name, slug: botRow.slug });

    const mutation = computeMemoryMutation({
      currentContent: currentDisk,
      operation,
      factText: fact,
      factId: fact_id,
      provenance: sourceInfo.provenance,
      expectedSha256: expected_sha256,
    });

    if (mutation.conflict) {
      const { conflictPath } = writeMemoryConflictArtifact({
        dataPaths: this.paths,
        botDir: files.botDir,
        proposedContent: mutation.nextContent,
      });
      return this.#commitConflictRecord({
        botRow,
        prevContent: mutation.prevContent,
        prevSha: mutation.prevSha256,
        proposedContent: mutation.nextContent,
        conflictPath,
        ctx,
        summary: `Conflict during memory_${operation}`,
      });
    }

    const now = Date.now();
    const revId = `rev_${randomUUID().slice(0, 12)}`;
    const summaryText = operation === 'append'
      ? `Append learned fact ${mutation.createdFactId}`
      : `Forget learned fact ${mutation.removedFact?.fact_id}`;

    let journalPath = null;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const latestBot = this.db.prepare('SELECT revision FROM bots WHERE bot_id = ?').get(botRow.bot_id);
      const nextRev = Number(latestBot.revision) + 1;

      const freshDisk = readFileSafeUtf8(files.memoryPath, this.paths.botsDir) ?? '';
      const freshSha = sha256Hex(freshDisk);
      if (freshSha !== mutation.prevSha256) {
        this.db.exec('ROLLBACK;');
        const { conflictPath } = writeMemoryConflictArtifact({
          dataPaths: this.paths,
          botDir: files.botDir,
          proposedContent: mutation.nextContent,
        });
        return this.#commitConflictRecord({
          botRow,
          prevContent: freshDisk,
          prevSha: freshSha,
          proposedContent: mutation.nextContent,
          conflictPath,
          ctx,
          summary: `Race conflict during memory_${operation}`,
        });
      }

      const txId = `fstx_${now}_${randomUUID().slice(0, 8)}`;
      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'memory_mutate',
        bot_id: botRow.bot_id,
        base_revision: Number(latestBot.revision),
        committed_revision: nextRev,
        old_slug: botRow.slug,
        new_slug: botRow.slug,
        is_rename: false,
        files: [{ rel_name: 'MEMORY.md', prev_content: mutation.prevContent, next_content: mutation.nextContent }],
        created_at: now,
      });

      writeFileAtomicSecure(files.memoryPath, mutation.nextContent, this.paths.botsDir);
      this.db
        .prepare(`
          INSERT INTO memory_revisions
            (revision_id, bot_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, source_task_id, source_run_id, summary, created_at)
          VALUES (?, ?, 'MEMORY', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          revId,
          botRow.bot_id,
          operation,
          mutation.prevSha256,
          mutation.nextSha256,
          mutation.prevContent,
          mutation.nextContent,
          ctx.callerRole,
          ctx.origin,
          ctx.conversationId,
          sourceInfo.sourceTaskId,
          sourceInfo.sourceRunId,
          summaryText,
          now
        );
      this.db.prepare('UPDATE bots SET revision = ? WHERE bot_id = ?').run(nextRev, botRow.bot_id);
      this.#invalidateMemorySessions(botRow.bot_id, now);
      this.#recordCommittedFsTxnInTx(txId, botRow.bot_id, 'memory_mutate', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, botRow.bot_id, botRow.slug, err);
    }

    return {
      ok: true,
      status: 'COMMITTED',
      bot_id: botRow.bot_id,
      slug: botRow.slug,
      revision_id: revId,
      fact_id: mutation.createdFactId || mutation.removedFact?.fact_id || null,
      prev_sha256: mutation.prevSha256,
      memory_sha256: mutation.nextSha256,
    };
  }

  listMemoryRevisions({ bot_id, slug, limit = 20 }, ctx) {
    const botRow = this.resolveBotRow(bot_id || slug);
    if (!this.isBotOwnerOrAdmin(botRow, ctx)) {
      throw Object.assign(
        new Error(`RESOURCE_OWNERSHIP_DENIED: Only owner or local_admin may read memory revisions of ${botRow.slug}`),
        { code: 'RESOURCE_OWNERSHIP_DENIED' }
      );
    }
    const cap = Math.min(Math.max(1, Number(limit) || 20), 50);
    const rows = this.db
      .prepare(`
        SELECT revision_id, file_kind, operation, prev_sha256, next_sha256, actor_role, actor_origin, source_task_id, source_run_id, summary, created_at
        FROM memory_revisions
        WHERE bot_id = ?
        ORDER BY rowid DESC
        LIMIT ?
      `)
      .all(botRow.bot_id, cap);
    return { bot_id: botRow.bot_id, slug: botRow.slug, revisions: rows };
  }

  undoBotMemory({ bot_id, slug, revision_id = null, expected_sha256 = null }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`UNAUTHORIZED_MEMORY_WRITE: origin "${ctx.origin}" cannot undo memory`), {
        code: 'UNAUTHORIZED_MEMORY_WRITE',
      });
    }
    const botRow = this.resolveBotRow(bot_id || slug);
    this.#assertBotNotQuarantined(botRow.bot_id, botRow.slug);
    this.assertBotWriteAccess(botRow, ctx);

    const latestReversible = this.db
      .prepare("SELECT * FROM memory_revisions WHERE bot_id = ? AND file_kind = 'MEMORY' AND operation IN ('append', 'forget', 'undo') ORDER BY rowid DESC LIMIT 1")
      .get(botRow.bot_id);

    if (!latestReversible) {
      throw Object.assign(new Error('NO_REVERSIBLE_REVISION: no reversible MEMORY.md revision found'), {
        code: 'REVISION_NOT_FOUND',
      });
    }

    let targetRev = latestReversible;
    if (revision_id) {
      const requested = this.db
        .prepare("SELECT * FROM memory_revisions WHERE bot_id = ? AND revision_id = ? AND file_kind = 'MEMORY'")
        .get(botRow.bot_id, String(revision_id));
      if (!requested) {
        throw Object.assign(new Error(`REVISION_NOT_FOUND: ${revision_id}`), { code: 'REVISION_NOT_FOUND' });
      }
      if (!['append', 'forget', 'undo'].includes(requested.operation)) {
        throw Object.assign(
          new Error(`REVISION_NOT_REVERSIBLE: operation "${requested.operation}" cannot be undone`),
          { code: 'REVISION_NOT_REVERSIBLE' }
        );
      }
      if (requested.revision_id !== latestReversible.revision_id) {
        throw Object.assign(
          new Error(
            `NON_LATEST_REVISION_UNDO_DENIED: only the latest managed revision (${latestReversible.revision_id}) can be undone safely`
          ),
          { code: 'NON_LATEST_REVISION_UNDO_DENIED' }
        );
      }
      targetRev = requested;
    }

    const files = resolveBotFiles(this.paths, botRow.slug);
    const currentDisk = readFileSafeUtf8(files.memoryPath, this.paths.botsDir) || '';
    const currentSha = sha256Hex(currentDisk);

    const restoreContent = computeLearnedFactsUndo({
      currentDiskContent: currentDisk,
      targetPrevContent: targetRev.prev_content,
    });

    const latestApplied = this.db
      .prepare("SELECT next_sha256 FROM memory_revisions WHERE bot_id = ? AND file_kind = 'MEMORY' AND operation != 'conflict' ORDER BY rowid DESC LIMIT 1")
      .get(botRow.bot_id);

    const callerShaMismatch = Boolean(expected_sha256 && currentSha !== expected_sha256);
    const managedBaselineMismatch = Boolean(latestApplied?.next_sha256 && currentSha !== latestApplied.next_sha256);

    if (callerShaMismatch || managedBaselineMismatch) {
      const { conflictPath } = writeMemoryConflictArtifact({
        dataPaths: this.paths,
        botDir: files.botDir,
        proposedContent: restoreContent,
      });
      return this.#commitConflictRecord({
        botRow,
        prevContent: currentDisk,
        prevSha: currentSha,
        proposedContent: restoreContent,
        conflictPath,
        ctx,
        summary: `Conflict during memory_undo of ${targetRev.revision_id}`,
      });
    }

    const restoreSha = sha256Hex(restoreContent);
    const undoRevId = `rev_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    let journalPath = null;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const latestBot = this.db.prepare('SELECT revision FROM bots WHERE bot_id = ?').get(botRow.bot_id);
      const nextRev = Number(latestBot.revision) + 1;

      const freshDisk = readFileSafeUtf8(files.memoryPath, this.paths.botsDir) || '';
      const freshSha = sha256Hex(freshDisk);
      if (freshSha !== currentSha) {
        this.db.exec('ROLLBACK;');
        const { conflictPath } = writeMemoryConflictArtifact({
          dataPaths: this.paths,
          botDir: files.botDir,
          proposedContent: restoreContent,
        });
        return this.#commitConflictRecord({
          botRow,
          prevContent: freshDisk,
          prevSha: freshSha,
          proposedContent: restoreContent,
          conflictPath,
          ctx,
          summary: `Race conflict during memory_undo of ${targetRev.revision_id}`,
        });
      }

      const txId = `fstx_${now}_${randomUUID().slice(0, 8)}`;
      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'memory_undo',
        bot_id: botRow.bot_id,
        base_revision: Number(latestBot.revision),
        committed_revision: nextRev,
        old_slug: botRow.slug,
        new_slug: botRow.slug,
        is_rename: false,
        files: [{ rel_name: 'MEMORY.md', prev_content: currentDisk, next_content: restoreContent }],
        created_at: now,
      });

      writeFileAtomicSecure(files.memoryPath, restoreContent, this.paths.botsDir);
      this.db
        .prepare(`
          INSERT INTO memory_revisions
            (revision_id, bot_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, summary, created_at)
          VALUES (?, ?, 'MEMORY', 'undo', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          undoRevId,
          botRow.bot_id,
          currentSha,
          restoreSha,
          currentDisk,
          restoreContent,
          ctx.callerRole,
          ctx.origin,
          ctx.conversationId,
          `Undo revision ${targetRev.revision_id}`,
          now
        );
      this.db.prepare('UPDATE bots SET revision = ? WHERE bot_id = ?').run(nextRev, botRow.bot_id);
      this.#invalidateMemorySessions(botRow.bot_id, now);
      this.#recordCommittedFsTxnInTx(txId, botRow.bot_id, 'memory_undo', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, botRow.bot_id, botRow.slug, err);
    }

    return {
      ok: true,
      status: 'UNDONE',
      bot_id: botRow.bot_id,
      slug: botRow.slug,
      reverted_revision_id: targetRev.revision_id,
      undo_revision_id: undoRevId,
      memory_sha256: restoreSha,
    };
  }

  // --- Admin-Only USER.md Management ---

  #invalidateMemorySessions(botId, now) {
    this.db.prepare('UPDATE bots SET session_generation = session_generation + 1, updated_at = ? WHERE bot_id = ?')
      .run(now, botId);
    this.db.prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE member_key = ? AND status = 'ACTIVE'")
      .run(now, botId);
  }

  getUserMdAdmin() {
    const userMdPath = join(this.paths.dataRoot, 'USER.md');
    const content = readFileSafeUtf8(userMdPath, this.paths.dataRoot) || '';
    const sections = [...parseUserMdSections(content).values()].map((s) => s.title);
    return {
      path: userMdPath,
      sha256: sha256Hex(content),
      sections,
      content,
    };
  }

  setUserMdSectionAdmin({ section, content }) {
    const title = String(section || '').trim();
    if (!title || title === '*' || /[\r\n]/.test(title) || title.length > 80) {
      throw Object.assign(new Error('Invalid USER.md section title'), { code: 'INVALID_PARAMS' });
    }
    const body = String(content || '').trim();
    const userMdPath = join(this.paths.dataRoot, 'USER.md');
    const existing = readFileSafeUtf8(userMdPath, this.paths.dataRoot) || '# User Profile\n';
    const parsed = parseUserMdSections(existing);
    parsed.set(title.toLowerCase(), { title, body });

    const outLines = ['# User Profile', ''];
    for (const sec of parsed.values()) {
      outLines.push(`## ${sec.title}`, '', sec.body, '');
    }
    const nextContent = outLines.join('\n').trimEnd() + '\n';
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const bot of this.db.prepare("SELECT * FROM bots WHERE status = 'ACTIVE'").all()) {
        const sections = this.formatBotSummary(bot).effective_user_sections;
        if (sections.some(name => name.toLowerCase() === title.toLowerCase())) {
          this.#invalidateMemorySessions(bot.bot_id, now);
        }
      }
      writeFileAtomicSecure(userMdPath, nextContent, this.paths.dataRoot);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getUserMdAdmin();
  }

  // --- Conversation-Scoped Pinned Items (Personal TODOs / Watchlist) ---

  listPinnedItems({ bot_slug = null, status = 'OPEN', limit = 50 } = {}, ctx) {
    const cap = Math.min(Math.max(1, Number(limit) || 50), 100);
    const filters = [];
    const vals = [];

    if (ctx.callerRole !== 'local_admin') {
      if (!ctx.conversationId) {
        throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED'), { code: 'RESOURCE_OWNERSHIP_DENIED' });
      }
      filters.push('owner_conversation_id = ?');
      vals.push(ctx.conversationId);
    }
    if (status && status !== 'ALL') {
      filters.push('status = ?');
      vals.push(String(status));
    }
    if (bot_slug) {
      filters.push('bot_slug = ?');
      vals.push(normalizeBotSlug(bot_slug));
    }

    const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM pinned_items ${where} ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, updated_at DESC LIMIT ?`)
      .all(...vals, cap);
    return { items: rows };
  }

  addPinnedItem({ bot_slug = '@owner', title, detail_markdown = '', priority = 'normal', due_at = null, source_task_id = null }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot add pinned items`), { code: 'UNAUTHORIZED_ORIGIN' });
    }
    const cleanTitle = String(title || '').trim().slice(0, 200);
    if (!cleanTitle) {
      throw Object.assign(new Error('Pinned item title is required'), { code: 'INVALID_PARAMS' });
    }
    if (!['low', 'normal', 'high', 'urgent'].includes(priority)) {
      throw Object.assign(new Error(`Invalid priority: ${priority}`), { code: 'INVALID_PARAMS' });
    }

    let botId = null;
    let normalizedSlug = '@owner';
    if (bot_slug && bot_slug !== '@owner') {
      normalizedSlug = normalizeBotSlug(bot_slug);
      const botRow = this.db.prepare('SELECT * FROM bots WHERE slug = ?').get(normalizedSlug);
      if (botRow) {
        this.assertBotReadAccess(botRow, ctx);
        botId = botRow.bot_id;
      }
    }

    const ownerConvId = ctx.callerRole === 'local_admin' ? (ctx.conversationId || null) : ctx.conversationId;
    if (ownerConvId) {
      const cnt = this.db.prepare('SELECT COUNT(*) as c FROM pinned_items WHERE owner_conversation_id = ?').get(ownerConvId);
      if ((cnt?.c || 0) >= MAX_PINNED_ITEMS_PER_CONV) {
        throw Object.assign(new Error(`MAX_PINNED_ITEMS_EXCEEDED: limit ${MAX_PINNED_ITEMS_PER_CONV}`), {
          code: 'MAX_PINNED_ITEMS_EXCEEDED',
        });
      }
    }

    const itemId = `itm_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO pinned_items
          (item_id, bot_id, bot_slug, owner_conversation_id, title, detail_markdown, priority, status, due_at, source_task_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?)
      `)
      .run(
        itemId,
        botId,
        normalizedSlug,
        ownerConvId,
        cleanTitle,
        String(detail_markdown || '').slice(0, 8000),
        priority,
        due_at ? Number(due_at) : null,
        source_task_id ? String(source_task_id) : null,
        now,
        now
      );
    return { item: this.db.prepare('SELECT * FROM pinned_items WHERE item_id = ?').get(itemId) };
  }

  #getOwnedItem(itemId, ctx) {
    if (!itemId || typeof itemId !== 'string') {
      throw Object.assign(new Error('item_id is required'), { code: 'INVALID_PARAMS' });
    }
    const row = this.db.prepare('SELECT * FROM pinned_items WHERE item_id = ?').get(itemId);
    if (!row) {
      throw Object.assign(new Error(`Pinned item not found: ${itemId}`), { code: 'ITEM_NOT_FOUND' });
    }
    if (ctx.callerRole !== 'local_admin') {
      if (!ctx.conversationId || !row.owner_conversation_id || row.owner_conversation_id !== ctx.conversationId) {
        throw Object.assign(new Error(`RESOURCE_OWNERSHIP_DENIED: Pinned item ${itemId}`), {
          code: 'RESOURCE_OWNERSHIP_DENIED',
        });
      }
    }
    return row;
  }

  updatePinnedItem({ action, item_id, title, detail_markdown, priority, status, due_at }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot update pinned items`), { code: 'UNAUTHORIZED_ORIGIN' });
    }
    const row = this.#getOwnedItem(item_id, ctx);
    const nextTitle = title !== undefined ? String(title).trim().slice(0, 200) : row.title;
    if (!nextTitle) throw Object.assign(new Error('title cannot be empty'), { code: 'INVALID_PARAMS' });
    const nextDetail = detail_markdown !== undefined ? String(detail_markdown).slice(0, 8000) : row.detail_markdown;
    const nextPriority = priority !== undefined ? String(priority) : row.priority;
    if (!['low', 'normal', 'high', 'urgent'].includes(nextPriority)) {
      throw Object.assign(new Error(`Invalid priority: ${nextPriority}`), { code: 'INVALID_PARAMS' });
    }
    const nextStatus = status !== undefined
      ? String(status)
      : (action === 'item_complete' ? 'DONE' : row.status);
    if (!['OPEN', 'DONE', 'ARCHIVED'].includes(nextStatus)) {
      throw Object.assign(new Error(`Invalid status: ${nextStatus}`), { code: 'INVALID_PARAMS' });
    }
    const nextDueAt = due_at !== undefined ? (due_at === null ? null : Number(due_at)) : row.due_at;
    const now = Date.now();
    const completedAt = nextStatus === 'DONE' ? (row.completed_at || now) : null;

    this.db
      .prepare(`
        UPDATE pinned_items
        SET title = ?, detail_markdown = ?, priority = ?, status = ?, due_at = ?, completed_at = ?, updated_at = ?
        WHERE item_id = ?
      `)
      .run(nextTitle, nextDetail, nextPriority, nextStatus, nextDueAt, completedAt, now, row.item_id);
    return { item: this.db.prepare('SELECT * FROM pinned_items WHERE item_id = ?').get(row.item_id) };
  }

  deletePinnedItem({ item_id }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot delete pinned items`), { code: 'UNAUTHORIZED_ORIGIN' });
    }
    const row = this.#getOwnedItem(item_id, ctx);
    this.db.prepare('DELETE FROM pinned_items WHERE item_id = ?').run(row.item_id);
    return { deleted: true, item_id: row.item_id };
  }

  // --- Conversation-Scoped Bot Inbox Queries & Mark-Read ---

  listInbox({ unread_only = false, notifications_only = false, limit = 30 } = {}, ctx) {
    const cap = Math.min(Math.max(1, Number(limit) || 30), 100);
    const filters = [];
    const vals = [];
    if (ctx.callerRole !== 'local_admin') {
      if (!ctx.conversationId) {
        throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED'), { code: 'RESOURCE_OWNERSHIP_DENIED' });
      }
      filters.push('owner_conversation_id = ?');
      vals.push(ctx.conversationId);
    }
    if (unread_only) {
      filters.push('unread = 1');
    } else if (notifications_only) {
      // Exclude read interactive archives before LIMIT. Scheduled reports share their title prefix.
      filters.push(`NOT EXISTS (
        SELECT 1 FROM tasks t WHERE t.task_id = bot_inbox.task_id AND bot_inbox.unread = 0
          AND bot_inbox.inbox_id = 'ibx_' || t.task_id AND t.origin IN ('user_request', 'local_admin')
          AND t.status IN ('SUCCEEDED', 'CANCELLED')
      )`);
    }
    const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
    const items = this.db
      .prepare(`SELECT inbox_id, bot_slug, task_id, thread_id, severity, unread, title, summary, detail_markdown, created_at FROM bot_inbox ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...vals, cap);
    return { inbox: items };
  }

  markInboxRead({ action, inbox_id = null, all = false }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot mutate inbox state`), { code: 'UNAUTHORIZED_ORIGIN' });
    }
    const markAll = Boolean(all) || action === 'inbox_ack_all';
    if (markAll) {
      if (ctx.callerRole === 'local_admin') {
        const r = this.db.prepare('UPDATE bot_inbox SET unread = 0 WHERE unread = 1').run();
        return { updated_count: r.changes };
      }
      if (!ctx.conversationId) {
        throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED'), { code: 'RESOURCE_OWNERSHIP_DENIED' });
      }
      const r = this.db
        .prepare('UPDATE bot_inbox SET unread = 0 WHERE owner_conversation_id = ? AND unread = 1')
        .run(ctx.conversationId);
      return { updated_count: r.changes };
    }

    if (!inbox_id || typeof inbox_id !== 'string') {
      throw Object.assign(new Error('inbox_id is required when all is not true'), { code: 'INVALID_PARAMS' });
    }
    const row = this.db.prepare('SELECT inbox_id, owner_conversation_id FROM bot_inbox WHERE inbox_id = ?').get(inbox_id);
    if (!row) {
      throw Object.assign(new Error(`Inbox entry not found: ${inbox_id}`), { code: 'INBOX_NOT_FOUND' });
    }
    if (ctx.callerRole !== 'local_admin') {
      if (!ctx.conversationId || !row.owner_conversation_id || row.owner_conversation_id !== ctx.conversationId) {
        throw Object.assign(new Error(`RESOURCE_OWNERSHIP_DENIED: Inbox item ${inbox_id}`), {
          code: 'RESOURCE_OWNERSHIP_DENIED',
        });
      }
    }
    this.db.prepare('UPDATE bot_inbox SET unread = 0 WHERE inbox_id = ?').run(inbox_id);
    return { ok: true, inbox_id };
  }
}
