import {
  mkdirSync, renameSync, chmodSync, rmSync, readdirSync,
  openSync, fstatSync, readFileSync, closeSync, constants,
} from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './crypto.mjs';
import {
  normalizeGroupSlug,
  resolveGroupFiles,
  writeFileAtomicSecure,
  readFileSafeUtf8,
  renderInitialGroupRulesMarkdown,
  renderInitialGroupMemoryMarkdown,
  parseMemoryMarkdown,
  computeMemoryMutation,
  computeLearnedFactsUndo,
  writeGroupMemoryConflictArtifact,
  assertPathNoSymlink,
  assertContainedInDir,
  lstatOrNull,
  fsyncDirSafe,
} from './memory.mjs';

export const MAX_GROUPS_TOTAL = 64;
export const MAX_GROUP_MEMBERS = 6;
export const MAX_DEBATE_ROUNDS = 4;
export const MAX_AUTO_TURNS_CEILING = 6;
export const MAX_GROUP_TOTAL_RUNS = 16;

const VALID_GROUP_MODES = new Set(['independent', 'lead', 'debate', 'conversation']);
const VALID_ROUTING_POLICIES = new Set(['mention', 'lead', 'broadcast', 'passive']);
const VALID_MEMBER_ROLES = new Set(['lead', 'member']);
const VALID_MEMBER_POLICIES = new Set(['default', 'mention', 'passive']);

function renderGroupJsonContent(row, memberRows = []) {
  return (
    JSON.stringify(
      {
        group_id: row.group_id,
        slug: row.slug,
        display_name: row.display_name,
        status: row.status,
        owner_conversation_id: row.owner_conversation_id || null,
        visibility: row.visibility,
        default_mode: row.default_mode,
        routing_policy: row.routing_policy,
        lead_bot_id: row.lead_bot_id || null,
        max_rounds: Number(row.max_rounds ?? 2),
        max_auto_turns: Number(row.max_auto_turns ?? 3),
        revision: Number(row.revision || 1),
        rules_generation: Number(row.rules_generation || 1),
        members: memberRows.map((m) => ({
          bot_id: m.bot_id,
          role: m.role,
          response_policy: m.response_policy,
          sort_order: Number(m.sort_order || 0),
        })),
        created_at: row.created_at,
        updated_at: row.updated_at,
      },
      null,
      2
    ) + '\n'
  );
}

export class GroupManager {
  constructor(hub) {
    this.hub = hub;
    this.quarantinedGroups = new Set();
  }

  get db() {
    return this.hub.db;
  }

  get paths() {
    return this.hub.paths;
  }

  #assertGroupNotQuarantined(groupId, slug = '') {
    if (groupId && this.quarantinedGroups.has(groupId)) {
      throw Object.assign(
        new Error(
          `GROUP_RECOVERY_QUARANTINED: Group ${slug || groupId} suffered an earlier FS compensation failure and is quarantined until recovery is resolved.`
        ),
        { code: 'GROUP_RECOVERY_QUARANTINED' }
      );
    }
  }

  // --- Durable Atomic-Publish / Atomic-Retire Cross-SQLite/FS Transaction Journal (P1-04 & P1-05) ---

  #writeFsTxnJournal(journal) {
    assertPathNoSymlink(this.paths.groupFsTxnDir);
    const txDir = assertContainedInDir(join(this.paths.groupFsTxnDir, journal.tx_id), this.paths.groupFsTxnDir);
    const stagingDir = assertContainedInDir(
      join(this.paths.groupFsTxnDir, `.staging_${journal.tx_id}_${randomUUID().slice(0, 6)}`),
      this.paths.groupFsTxnDir
    );
    mkdirSync(stagingDir, { recursive: false, mode: 0o700 });
    chmodSync(stagingDir, 0o700);

    try {
      const fileEntries = [];
      for (let i = 0; i < (journal.files || []).length; i++) {
        const f = journal.files[i];
        let prevBlob = null;
        let prevSha = null;
        if (f.prev_content !== null && f.prev_content !== undefined) {
          prevBlob = `prev_${i}.blob`;
          prevSha = sha256Hex(f.prev_content);
          writeFileAtomicSecure(join(stagingDir, prevBlob), f.prev_content, this.paths.groupFsTxnDir);
        }
        const nextBlob = `next_${i}.blob`;
        const nextSha = sha256Hex(f.next_content);
        writeFileAtomicSecure(join(stagingDir, nextBlob), f.next_content, this.paths.groupFsTxnDir);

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
        group_id: journal.group_id,
        base_revision: journal.base_revision ?? null,
        committed_revision: journal.committed_revision,
        old_slug: journal.old_slug,
        new_slug: journal.new_slug || journal.old_slug,
        is_rename: Boolean(journal.is_rename),
        files: fileEntries,
        created_at: journal.created_at,
      };
      writeFileAtomicSecure(
        join(stagingDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n',
        this.paths.groupFsTxnDir
      );
      fsyncDirSafe(stagingDir);

      // Atomic publish: journal only becomes visible to startup recovery AFTER all blobs + manifest are synced!
      renameSync(stagingDir, txDir);
      fsyncDirSafe(this.paths.groupFsTxnDir);
      return txDir;
    } catch (err) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
  }

  #removeFsTxnJournal(txDir) {
    if (!txDir) return;
    assertContainedInDir(txDir, this.paths.groupFsTxnDir);
    if (lstatOrNull(txDir) === null) return;
    // Atomic retire: move out of active published recovery namespace FIRST, sync dir, then delete!
    const retiredDir = assertContainedInDir(
      join(this.paths.groupFsTxnDir, `.retired_${basename(txDir)}_${randomUUID().slice(0, 6)}`),
      this.paths.groupFsTxnDir
    );
    renameSync(txDir, retiredDir);
    fsyncDirSafe(this.paths.groupFsTxnDir);
    rmSync(retiredDir, { recursive: true, force: true });
    fsyncDirSafe(this.paths.groupFsTxnDir);
  }

  #recordCommittedFsTxnInTx(txId, groupId, kind, now) {
    this.db
      .prepare('INSERT INTO committed_group_fs_txns (tx_id, group_id, kind, created_at) VALUES (?, ?, ?, ?)')
      .run(txId, groupId, kind, now);
  }

  #recordRecoveryFailureAlert(txRef, groupSlug, detail) {
    try {
      this.db
        .prepare(`
          INSERT INTO bot_inbox
            (inbox_id, bot_slug, owner_conversation_id, severity, unread, title, summary, detail_markdown, created_at)
          VALUES (?, ?, NULL, 'action_required', 1, ?, ?, ?, ?)
        `)
        .run(
          `inb_gfs_${randomUUID().slice(0, 10)}`,
          groupSlug || '@system',
          `群组文件系统事务恢复异常 (${txRef})`,
          'Group 文件与 SQLite 状态恢复补偿失败，已阻断不一致状态并保留暂存日志。',
          String(detail || '').slice(0, 4000),
          Date.now()
        );
    } catch (alertErr) {
      process.stderr.write(
        `[agent-pod][CRITICAL] Failed writing bot_inbox group recovery alert for ${txRef}: ${String(alertErr?.message || alertErr)}; detail=${String(detail)}\n`
      );
    }
  }

  #validateFsTxnManifest(journal, txDir) {
    if (!journal || typeof journal !== 'object' || Array.isArray(journal)) {
      throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: manifest must be a JSON object in ${txDir}`);
    }
    const validKinds = new Set([
      'group_create',
      'group_update',
      'group_membership',
      'group_memory_mutate',
      'group_memory_undo',
    ]);
    if (
      typeof journal.tx_id !== 'string' || !journal.tx_id ||
      journal.tx_id !== basename(txDir) ||
      !validKinds.has(journal.kind) ||
      typeof journal.group_id !== 'string' || !journal.group_id.startsWith('grp_') ||
      typeof journal.old_slug !== 'string' || !journal.old_slug ||
      typeof journal.new_slug !== 'string' || !journal.new_slug ||
      typeof journal.is_rename !== 'boolean' ||
      (journal.old_slug !== journal.new_slug) !== journal.is_rename ||
      !Number.isInteger(journal.committed_revision) || journal.committed_revision < 1
    ) {
      throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: missing or invalid top-level fields in ${txDir}`);
    }
    if (journal.kind === 'group_create') {
      if (journal.base_revision !== 0 && journal.base_revision !== null && journal.base_revision !== undefined) {
        throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: group_create must have base_revision 0 or null in ${txDir}`);
      }
    } else if (!Number.isInteger(journal.base_revision) || journal.base_revision < 1) {
      throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: ${journal.kind} requires integer base_revision >= 1 in ${txDir}`);
    }
    if (!Array.isArray(journal.files) || journal.files.length === 0) {
      throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: manifest.files must be a non-empty array in ${txDir}`);
    }
    const allowedRelNames = new Set(['RULES.md', 'MEMORY.md', 'group.json']);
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
        throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: invalid file entry in ${txDir}`);
      }
      seenRel.add(f.rel_name);
      if (f.prev_blob !== null && f.prev_blob !== undefined) {
        if (
          !validBlobName(f.prev_blob) ||
          typeof f.prev_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.prev_sha256)
        ) {
          throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: invalid prev_blob metadata for ${f.rel_name} in ${txDir}`);
        }
      } else if (journal.kind !== 'group_create') {
        throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: ${journal.kind} requires prev_blob for ${f.rel_name} in ${txDir}`);
      }
    }
    const requiredByKind = {
      group_create: ['RULES.md', 'MEMORY.md', 'group.json'],
      group_update: ['group.json'],
      group_membership: ['group.json'],
      group_memory_mutate: ['MEMORY.md'],
      group_memory_undo: ['MEMORY.md'],
    };
    for (const reqFile of requiredByKind[journal.kind]) {
      if (!seenRel.has(reqFile)) {
        throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: kind=${journal.kind} missing required file "${reqFile}" in ${txDir}`);
      }
    }
  }

  reconcileSingleFsTransaction(txDir) {
    assertContainedInDir(txDir, this.paths.groupFsTxnDir);
    const manifestPath = join(txDir, 'manifest.json');
    const rawManifest = readFileSafeUtf8(manifestPath, this.paths.groupFsTxnDir);
    if (!rawManifest) {
      throw new Error(`CORRUPT_GROUP_FS_TXN_JOURNAL: missing manifest.json in ${txDir}`);
    }
    const journal = JSON.parse(rawManifest);
    this.#validateFsTxnManifest(journal, txDir);

    const commitReceipt = this.db
      .prepare('SELECT tx_id, group_id, kind FROM committed_group_fs_txns WHERE tx_id = ?')
      .get(journal.tx_id);
    const dbCommitted = Boolean(commitReceipt);

    const oldFiles = resolveGroupFiles(this.paths, journal.old_slug);
    const newFiles = resolveGroupFiles(this.paths, journal.new_slug);
    const currentGroupRow = this.db
      .prepare('SELECT group_id, slug, revision FROM groups WHERE group_id = ?')
      .get(journal.group_id);

    if (dbCommitted) {
      // P1-04: Verify receipt identity, DB revision & slug BEFORE touching live files!
      if (commitReceipt.group_id !== journal.group_id || commitReceipt.kind !== journal.kind) {
        throw new Error(
          `GROUP_FS_RECEIPT_MISMATCH: receipt (${commitReceipt.group_id}/${commitReceipt.kind}) != journal (${journal.group_id}/${journal.kind})`
        );
      }
      if (!currentGroupRow) {
        throw new Error(`GROUP_FS_ROLLFORWARD_MISSING_DB_ROW: committed ${journal.tx_id} has no matching group ${journal.group_id}`);
      }
      if (Number(currentGroupRow.revision) > Number(journal.committed_revision)) {
        // Stale committed journal: newer committed revision already exists in SQLite -> NEVER overwrite live disk!
        const curFiles = resolveGroupFiles(this.paths, currentGroupRow.slug);
        if (lstatOrNull(curFiles.groupDir) === null) {
          throw new Error(`GROUP_FS_STALE_COMMITTED_MISMATCH: current groupDir missing for newer rev ${currentGroupRow.revision}`);
        }
        const liveJsonRaw = readFileSafeUtf8(curFiles.groupJsonPath, this.paths.groupsDir);
        const liveRulesRaw = readFileSafeUtf8(curFiles.rulesPath, this.paths.groupsDir);
        const liveMemRaw = readFileSafeUtf8(curFiles.memoryPath, this.paths.groupsDir);
        if (liveJsonRaw === null || liveRulesRaw === null || liveMemRaw === null) {
          throw new Error(`GROUP_FS_STALE_COMMITTED_MISMATCH: live Group files incomplete while discarding stale ${journal.tx_id}`);
        }
        let parsedLive;
        try { parsedLive = JSON.parse(liveJsonRaw); } catch {
          throw new Error(`GROUP_FS_STALE_COMMITTED_MISMATCH: corrupt live group.json while checking stale ${journal.tx_id}`);
        }
        if (
          parsedLive.group_id !== currentGroupRow.group_id ||
          parsedLive.slug !== currentGroupRow.slug ||
          Number(parsedLive.revision) < Number(currentGroupRow.revision)
        ) {
          throw new Error(
            `GROUP_FS_STALE_COMMITTED_MISMATCH: live group.json (${parsedLive.group_id}/${parsedLive.slug}/rev=${parsedLive.revision}) disagrees with DB rev=${currentGroupRow.revision}`
          );
        }
        this.#removeFsTxnJournal(txDir);
        return { tx_id: journal.tx_id, action: 'DISCARDED_STALE_COMMITTED', group_id: journal.group_id };
      }
      if (Number(currentGroupRow.revision) < Number(journal.committed_revision)) {
        throw new Error(
          `GROUP_FS_ROLLFORWARD_REV_MISMATCH: DB revision ${currentGroupRow.revision} < journal committed_revision ${journal.committed_revision}`
        );
      }
      if (currentGroupRow.slug !== journal.new_slug) {
        throw new Error(
          `GROUP_FS_ROLLFORWARD_SLUG_MISMATCH: DB slug ${currentGroupRow.slug} != journal new_slug ${journal.new_slug}`
        );
      }

      if (journal.kind === 'group_create') {
        if (lstatOrNull(newFiles.groupDir) === null) {
          mkdirSync(newFiles.groupDir, { recursive: true, mode: 0o700 });
          chmodSync(newFiles.groupDir, 0o700);
          fsyncDirSafe(this.paths.groupsDir);
        }
      } else {
        if (journal.is_rename) {
          const oldExists = lstatOrNull(oldFiles.groupDir) !== null;
          const newExists = lstatOrNull(newFiles.groupDir) !== null;
          if (oldExists && newExists) {
            throw new Error(`GROUP_FS_ROLLFORWARD_AMBIGUOUS_DIR: both old and new groupDir exist for committed ${journal.tx_id}`);
          }
          if (oldExists && !newExists) {
            assertPathNoSymlink(oldFiles.groupDir);
            renameSync(oldFiles.groupDir, newFiles.groupDir);
            fsyncDirSafe(this.paths.groupsDir);
          }
        }
        if (lstatOrNull(newFiles.groupDir) === null) {
          throw new Error(`GROUP_FS_ROLLFORWARD_MISSING_DIR: target groupDir missing for committed ${journal.tx_id}`);
        }
      }

      for (const f of journal.files) {
        const nextContent = readFileSafeUtf8(join(txDir, f.next_blob), this.paths.groupFsTxnDir);
        if (nextContent === null || sha256Hex(nextContent) !== f.next_sha256) {
          throw new Error(`CORRUPT_GROUP_FS_TXN_BLOB: next blob integrity failed for ${f.rel_name}`);
        }
        const targetPath = assertContainedInDir(join(newFiles.groupDir, f.rel_name), this.paths.groupsDir);
        writeFileAtomicSecure(targetPath, nextContent, this.paths.groupsDir);
        const verify = readFileSafeUtf8(targetPath, this.paths.groupsDir);
        if (verify === null || sha256Hex(verify) !== f.next_sha256) {
          throw new Error(`GROUP_FS_ROLLFORWARD_SHA_MISMATCH: ${f.rel_name}`);
        }
      }

      this.#removeFsTxnJournal(txDir);
      return { tx_id: journal.tx_id, action: 'ROLLED_FORWARD', group_id: journal.group_id };
    }

    if (
      journal.kind !== 'group_create' &&
      currentGroupRow &&
      journal.base_revision !== null &&
      Number(currentGroupRow.revision) > Number(journal.base_revision)
    ) {
      const curFiles = resolveGroupFiles(this.paths, currentGroupRow.slug);
      if (lstatOrNull(curFiles.groupDir) === null) {
        throw new Error(`GROUP_FS_INTERLEAVED_MISSING_DIR: current groupDir missing while checking stale ${journal.tx_id}`);
      }
      for (const f of journal.files) {
        const livePath = assertContainedInDir(join(curFiles.groupDir, f.rel_name), this.paths.groupsDir);
        const liveContent = readFileSafeUtf8(livePath, this.paths.groupsDir);
        if (liveContent === null) {
          throw new Error(`GROUP_FS_INTERLEAVED_MISSING_FILE: ${f.rel_name} missing on disk while checking stale ${journal.tx_id}`);
        }
        if (sha256Hex(liveContent) === f.next_sha256 && f.next_sha256 !== f.prev_sha256) {
          throw new Error(
            `GROUP_FS_INTERLEAVED_CONFLICT: uncommitted ${journal.tx_id} payload still on disk while DB moved to rev ${currentGroupRow.revision}`
          );
        }
      }
      this.#removeFsTxnJournal(txDir);
      return { tx_id: journal.tx_id, action: 'DISCARDED_STALE_UNCOMMITTED', group_id: journal.group_id };
    }

    if (journal.kind === 'group_create') {
      // P1-04 / P1-04-R: NEVER blindly delete a directory unless EVERY entry in it is cryptographically proven
      // to belong to THIS exact uncommitted group_create journal!
      const slugOwner = this.db.prepare('SELECT group_id FROM groups WHERE slug = ?').get(journal.new_slug);
      if (slugOwner && slugOwner.group_id !== journal.group_id) {
        throw new Error(
          `GROUP_FS_ROLLBACK_FOREIGN_SLUG: slug ${journal.new_slug} is now owned by ${slugOwner.group_id}, refusing to delete dir for ${journal.group_id}`
        );
      }
      const dirSt = lstatOrNull(newFiles.groupDir);
      if (dirSt !== null) {
        if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
          throw new Error(
            `GROUP_FS_ROLLBACK_FOREIGN_FILE: target groupDir ${newFiles.groupDir} is not a regular directory`
          );
        }
        assertPathNoSymlink(newFiles.groupDir);

        // Load and verify expected next_blob payloads from the journal before inspecting disk contents
        const expectedBufByRel = new Map();
        for (const f of journal.files) {
          const nextContent = readFileSafeUtf8(join(txDir, f.next_blob), this.paths.groupFsTxnDir);
          if (nextContent === null || sha256Hex(nextContent) !== f.next_sha256) {
            throw new Error(`CORRUPT_GROUP_FS_TXN_BLOB: next blob integrity failed for ${f.rel_name}`);
          }
          expectedBufByRel.set(f.rel_name, {
            sha256: f.next_sha256,
            buf: Buffer.from(nextContent, 'utf8'),
          });
        }

        const existingJson = readFileSafeUtf8(newFiles.groupJsonPath, this.paths.groupsDir);
        if (existingJson !== null) {
          let parsedDirJson;
          try { parsedDirJson = JSON.parse(existingJson); } catch {
            throw new Error(`GROUP_FS_ROLLBACK_FOREIGN_DIR: unparseable group.json in ${newFiles.groupDir}`);
          }
          if (parsedDirJson.group_id !== journal.group_id) {
            throw new Error(
              `GROUP_FS_ROLLBACK_FOREIGN_DIR: directory ${newFiles.groupDir} belongs to ${parsedDirJson.group_id}, not ${journal.group_id}`
            );
          }
        }

        // Strict per-entry verification: EVERY file in groupDir must be a regular non-symlink file whose
        // bytes match either the exact journal next_sha256 or a strict atomic temp prefix of that journal file.
        const dirEntries = readdirSync(newFiles.groupDir);
        for (const name of dirEntries) {
          const entryPath = assertContainedInDir(join(newFiles.groupDir, name), this.paths.groupsDir);
          const est = lstatOrNull(entryPath);
          if (!est || est.isSymbolicLink() || !est.isFile()) {
            throw new Error(
              `GROUP_FS_ROLLBACK_FOREIGN_FILE: non-regular or symlink entry "${name}" in ${newFiles.groupDir}`
            );
          }

          let expected = expectedBufByRel.get(name) || null;
          let isStrictTemp = false;
          if (!expected) {
            const tmpMatch = /^(RULES\.md|MEMORY\.md|group\.json)\.tmp\.(\d+)\.([0-9a-f]{8})$/.exec(name);
            if (!tmpMatch || !expectedBufByRel.has(tmpMatch[1])) {
              throw new Error(
                `GROUP_FS_ROLLBACK_FOREIGN_FILE: unexpected file "${name}" in partial dir ${newFiles.groupDir}`
              );
            }
            expected = expectedBufByRel.get(tmpMatch[1]);
            isStrictTemp = true;
          }

          let fd = null;
          let rawBuf = null;
          try {
            fd = openSync(entryPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
            const fst = fstatSync(fd);
            if (!fst.isFile()) {
              throw new Error(`GROUP_FS_ROLLBACK_FOREIGN_FILE: "${name}" is not a regular file`);
            }
            if (fst.size > expected.buf.length) {
              throw new Error(
                `GROUP_FS_ROLLBACK_FOREIGN_FILE: "${name}" (${fst.size} bytes) exceeds journal payload (${expected.buf.length} bytes)`
              );
            }
            rawBuf = readFileSync(fd);
          } finally {
            if (fd !== null) {
              try { closeSync(fd); } catch {}
            }
          }

          if (isStrictTemp) {
            if (rawBuf.length > expected.buf.length || !expected.buf.subarray(0, rawBuf.length).equals(rawBuf)) {
              throw new Error(
                `GROUP_FS_ROLLBACK_FOREIGN_FILE: temp file "${name}" bytes do not match journal prefix for ${journal.tx_id}`
              );
            }
          } else {
            if (rawBuf.length !== expected.buf.length || sha256Hex(rawBuf) !== expected.sha256) {
              throw new Error(
                `GROUP_FS_ROLLBACK_FOREIGN_FILE: "${name}" content SHA-256 does not match group_create journal ${journal.tx_id}`
              );
            }
          }
        }

        rmSync(newFiles.groupDir, { recursive: true, force: true });
        fsyncDirSafe(this.paths.groupsDir);
      }
    } else {
      const oldExists = lstatOrNull(oldFiles.groupDir) !== null;
      const newExists = lstatOrNull(newFiles.groupDir) !== null;
      if (!oldExists && !newExists) {
        throw new Error(`GROUP_FS_ROLLBACK_MISSING_DIR: neither old nor new groupDir exists for uncommitted ${journal.tx_id}`);
      }
      if (journal.is_rename && oldExists && newExists) {
        throw new Error(`GROUP_FS_ROLLBACK_AMBIGUOUS_DIR: both old and new groupDir exist for uncommitted ${journal.tx_id}`);
      }
      const activeDir = (journal.is_rename && newExists && !oldExists) ? newFiles.groupDir : oldFiles.groupDir;

      for (const f of journal.files) {
        const filePath = assertContainedInDir(join(activeDir, f.rel_name), this.paths.groupsDir);
        if (f.prev_blob) {
          const prevContent = readFileSafeUtf8(join(txDir, f.prev_blob), this.paths.groupFsTxnDir);
          if (prevContent === null || sha256Hex(prevContent) !== f.prev_sha256) {
            throw new Error(`CORRUPT_GROUP_FS_TXN_BLOB: prev blob integrity failed for ${f.rel_name}`);
          }
          writeFileAtomicSecure(filePath, prevContent, this.paths.groupsDir);
          const verify = readFileSafeUtf8(filePath, this.paths.groupsDir);
          if (verify === null || sha256Hex(verify) !== f.prev_sha256) {
            throw new Error(`GROUP_FS_ROLLBACK_SHA_MISMATCH: ${f.rel_name}`);
          }
        }
      }

      if (journal.is_rename && newExists && !oldExists) {
        assertPathNoSymlink(newFiles.groupDir);
        renameSync(newFiles.groupDir, oldFiles.groupDir);
        fsyncDirSafe(this.paths.groupsDir);
      }
    }

    this.#removeFsTxnJournal(txDir);
    return { tx_id: journal.tx_id, action: 'ROLLED_BACK', group_id: journal.group_id };
  }

  reconcilePendingFsTransactions() {
    const recovered = [];
    const failed = [];
    assertPathNoSymlink(this.paths.groupFsTxnDir);
    const allEntries = readdirSync(this.paths.groupFsTxnDir).sort();

    // P1-05: Distinguish unpublished `.staging_*` and already-retired `.retired_*` dirs from formal published journals!
    for (const entryName of allEntries) {
      if (entryName.startsWith('.staging_') || entryName.startsWith('.retired_')) {
        const scratchPath = assertContainedInDir(join(this.paths.groupFsTxnDir, entryName), this.paths.groupFsTxnDir);
        const st = lstatOrNull(scratchPath);
        if (st && !st.isSymbolicLink() && st.isDirectory()) {
          rmSync(scratchPath, { recursive: true, force: true });
          fsyncDirSafe(this.paths.groupFsTxnDir);
          recovered.push({ tx_id: entryName, action: entryName.startsWith('.staging_') ? 'CLEANED_UNPUBLISHED_STAGING' : 'CLEANED_RETIRED_JOURNAL' });
        }
        continue;
      }
      if (entryName.startsWith('.')) continue;

      const txDir = assertContainedInDir(join(this.paths.groupFsTxnDir, entryName), this.paths.groupFsTxnDir);
      const st = lstatOrNull(txDir);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        const msg = `Invalid non-directory or symlink entry in .runtime/group_fs_txn/: ${entryName}`;
        failed.push({ entryName, error: msg });
        this.#recordRecoveryFailureAlert(entryName, '@system', msg);
        continue;
      }
      try {
        recovered.push(this.reconcileSingleFsTransaction(txDir));
      } catch (err) {
        const msg = `Failed reconciling ${entryName}: ${String(err?.message || err)}`;
        failed.push({ entryName, error: msg });
        this.#recordRecoveryFailureAlert(entryName, '@system', msg);
      }
    }

    if (failed.length > 0) {
      throw Object.assign(
        new Error(
          `GROUP_FS_TXN_RECOVERY_FAILED: ${failed.length} unresolved Group filesystem transaction(s): ${failed.map((f) => f.error).join('; ')}`
        ),
        { code: 'GROUP_FS_TXN_RECOVERY_FAILED', recovered, failed }
      );
    }
    return recovered;
  }

  #compensateOrThrow(journalPath, groupId, groupSlug, origErr) {
    if (!journalPath) throw origErr;
    try {
      this.reconcileSingleFsTransaction(journalPath);
    } catch (compErr) {
      if (groupId) this.quarantinedGroups.add(groupId);
      const detail = `Original error: ${String(origErr?.message || origErr)} | Compensation error: ${String(compErr?.message || compErr)}`;
      this.#recordRecoveryFailureAlert(groupId || 'unknown', groupSlug || '@system', detail);
      throw Object.assign(new Error(`GROUP_FS_COMPENSATION_FAILED: ${detail}`), {
        code: 'GROUP_FS_COMPENSATION_FAILED',
        cause: origErr,
      });
    }
    throw origErr;
  }

  // --- Access Control & Lookups ---

  isGroupOwnerOrAdmin(groupRow, ctx) {
    if (!groupRow) return false;
    if (ctx.callerRole === 'local_admin') return true;
    return Boolean(ctx.conversationId && groupRow.owner_conversation_id && groupRow.owner_conversation_id === ctx.conversationId);
  }

  assertGroupReadAccess(groupRow, ctx) {
    if (!groupRow) {
      throw Object.assign(new Error('Group not found'), { code: 'GROUP_NOT_FOUND' });
    }
    if (this.isGroupOwnerOrAdmin(groupRow, ctx)) return;
    if (groupRow.visibility === 'personal_global') return;
    throw Object.assign(
      new Error(`RESOURCE_OWNERSHIP_DENIED: Group ${groupRow.slug} belongs to another conversation`),
      { code: 'RESOURCE_OWNERSHIP_DENIED' }
    );
  }

  assertGroupWriteAccess(groupRow, ctx) {
    if (!groupRow) {
      throw Object.assign(new Error('Group not found'), { code: 'GROUP_NOT_FOUND' });
    }
    if (this.isGroupOwnerOrAdmin(groupRow, ctx)) return;
    if (groupRow.visibility === 'personal_global') {
      throw Object.assign(
        new Error(`GROUP_WRITE_DENIED: Group ${groupRow.slug} is personal_global read-only outside its owner conversation`),
        { code: 'GROUP_WRITE_DENIED' }
      );
    }
    throw Object.assign(
      new Error(`RESOURCE_OWNERSHIP_DENIED: Group ${groupRow.slug} belongs to another conversation`),
      { code: 'RESOURCE_OWNERSHIP_DENIED' }
    );
  }

  resolveGroupRow(idOrSlug) {
    const raw = String(idOrSlug || '').trim();
    if (!raw) {
      throw Object.assign(new Error('Missing group_id or group slug'), { code: 'INVALID_PARAMS' });
    }
    if (raw.startsWith('grp_')) {
      const row = this.db.prepare('SELECT * FROM groups WHERE group_id = ?').get(raw);
      if (!row) {
        throw Object.assign(new Error(`Group not found: ${raw}`), { code: 'GROUP_NOT_FOUND' });
      }
      return row;
    }
    const normalized = normalizeGroupSlug(raw);
    const row = this.db.prepare('SELECT * FROM groups WHERE slug = ?').get(normalized);
    if (!row) {
      throw Object.assign(new Error(`Group not found: ${normalized}`), { code: 'GROUP_NOT_FOUND' });
    }
    return row;
  }

  listGroupMemberRows(groupId) {
    return this.db
      .prepare(`
        SELECT gm.group_id, gm.bot_id, gm.membership_id, gm.role, gm.response_policy, gm.sort_order, gm.added_at,
               b.slug, b.display_name, b.provider, b.status AS bot_status,
               b.owner_conversation_id AS bot_owner_conversation_id,
               b.visibility AS bot_visibility,
               b.session_generation AS bot_session_generation
        FROM group_members gm
        JOIN bots b ON b.bot_id = gm.bot_id
        WHERE gm.group_id = ?
        ORDER BY gm.sort_order ASC, gm.added_at ASC, gm.bot_id ASC
      `)
      .all(groupId);
  }

  #resolvePersistentMemberBot(ref, ctx) {
    const raw = String(ref || '').trim();
    if (!raw) {
      throw Object.assign(new Error('Missing member bot_id or bot_slug'), { code: 'INVALID_PARAMS' });
    }
    if (!raw.startsWith('bot_')) {
      const lower = raw.toLowerCase();
      const withAt = lower.startsWith('@') ? lower : `@${lower}`;
      if (this.hub.builtinBots?.has(withAt)) {
        throw Object.assign(
          new Error(`GROUP_MEMBER_MUST_BE_PERSISTENT_BOT: "${withAt}" is a built-in engine; create a persistent Bot first`),
          { code: 'GROUP_MEMBER_MUST_BE_PERSISTENT_BOT' }
        );
      }
    }
    const botRow = this.hub.botManager.resolveBotRow(raw);
    if (botRow.status !== 'ACTIVE') {
      throw Object.assign(new Error(`BOT_ARCHIVED: Bot "${botRow.slug}" is archived and cannot join a Group`), {
        code: 'BOT_ARCHIVED',
      });
    }
    this.hub.botManager.assertBotReadAccess(botRow, ctx);
    return botRow;
  }

  #summarizeGroupRow(row, memberRows, ctx) {
    const leadRow = row.lead_bot_id ? memberRows.find((m) => m.bot_id === row.lead_bot_id) : null;
    return {
      group_id: row.group_id,
      slug: row.slug,
      display_name: row.display_name,
      status: row.status,
      visibility: row.visibility,
      default_mode: row.default_mode,
      routing_policy: row.routing_policy,
      lead_bot_id: row.lead_bot_id || null,
      lead_bot_slug: leadRow?.slug || null,
      max_rounds: Number(row.max_rounds),
      max_auto_turns: Number(row.max_auto_turns),
      revision: Number(row.revision),
      rules_generation: Number(row.rules_generation || 1),
      member_count: memberRows.length,
      members: memberRows.map((m) => ({
        bot_id: m.bot_id,
        slug: m.slug,
        display_name: m.display_name,
        provider: m.provider,
        role: m.role,
        response_policy: m.response_policy,
        status: m.bot_status,
      })),
      can_write: this.isGroupOwnerOrAdmin(row, ctx),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // --- CRUD ---

  listGroups({ include_archived = false } = {}, ctx) {
    const statusFilter = include_archived ? '' : "AND status = 'ACTIVE'";
    let rows;
    if (ctx.callerRole === 'local_admin') {
      rows = this.db
        .prepare(`SELECT * FROM groups WHERE 1=1 ${statusFilter} ORDER BY updated_at DESC`)
        .all();
    } else {
      if (!ctx.conversationId) {
        throw Object.assign(new Error('RESOURCE_OWNERSHIP_DENIED'), { code: 'RESOURCE_OWNERSHIP_DENIED' });
      }
      rows = this.db
        .prepare(`
          SELECT * FROM groups
          WHERE (owner_conversation_id = ? OR visibility = 'personal_global') ${statusFilter}
          ORDER BY updated_at DESC
        `)
        .all(ctx.conversationId);
    }
    return {
      groups: rows.map((row) => this.#summarizeGroupRow(row, this.listGroupMemberRows(row.group_id), ctx)),
    };
  }

  getGroupDetail({ group_id, slug }, ctx) {
    const row = this.resolveGroupRow(group_id || slug);
    this.assertGroupReadAccess(row, ctx);
    const memberRows = this.listGroupMemberRows(row.group_id);
    const files = resolveGroupFiles(this.paths, row.slug);
    const rulesMarkdown = readFileSafeUtf8(files.rulesPath, this.paths.groupsDir) || '';
    const memoryMarkdown = readFileSafeUtf8(files.memoryPath, this.paths.groupsDir) || '';

    let learnedFacts = [];
    let userNotesPresent = false;
    let memoryMalformed = null;
    try {
      const parsed = parseMemoryMarkdown(memoryMarkdown);
      learnedFacts = parsed.facts;
      userNotesPresent = parsed.userNotesPresent;
    } catch (err) {
      memoryMalformed = String(err?.message || err);
    }

    return {
      group: this.#summarizeGroupRow(row, memberRows, ctx),
      rules_markdown: rulesMarkdown,
      rules_sha256: sha256Hex(rulesMarkdown),
      memory_markdown: memoryMarkdown,
      memory_sha256: sha256Hex(memoryMarkdown),
      learned_facts: learnedFacts,
      user_notes_present: userNotesPresent,
      memory_malformed: memoryMalformed,
    };
  }

  createGroup(params, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot create Groups`), {
        code: 'UNAUTHORIZED_ORIGIN',
      });
    }

    const slug = normalizeGroupSlug(params.slug);
    const displayName = String(params.display_name || slug.slice(1)).trim().slice(0, 80);
    if (!displayName) {
      throw Object.assign(new Error('display_name cannot be empty'), { code: 'INVALID_PARAMS' });
    }

    const visibility = params.visibility || 'owner_only';
    if (!['owner_only', 'personal_global'].includes(visibility)) {
      throw Object.assign(new Error(`Invalid Group visibility: ${visibility}`), { code: 'INVALID_PARAMS' });
    }
    const defaultMode = params.default_mode || 'independent';
    if (!VALID_GROUP_MODES.has(defaultMode)) {
      throw Object.assign(new Error(`Invalid Group default_mode: ${defaultMode}`), { code: 'INVALID_PARAMS' });
    }
    const routingPolicy = params.routing_policy || 'mention';
    if (!VALID_ROUTING_POLICIES.has(routingPolicy)) {
      throw Object.assign(new Error(`Invalid Group routing_policy: ${routingPolicy}`), { code: 'INVALID_PARAMS' });
    }
    const maxRounds = params.max_rounds !== undefined
      ? Math.min(Math.max(1, Math.floor(Number(params.max_rounds))), MAX_DEBATE_ROUNDS)
      : 2;
    const maxAutoTurns = params.max_auto_turns !== undefined
      ? Math.min(Math.max(0, Math.floor(Number(params.max_auto_turns))), MAX_AUTO_TURNS_CEILING)
      : 3;

    const rawInitialMembers = Array.isArray(params.members) ? params.members : [];
    const resolvedMembers = [];
    const seenBotIds = new Set();
    for (let i = 0; i < rawInitialMembers.length; i++) {
      const entry = rawInitialMembers[i];
      const ref = typeof entry === 'string' ? entry : (entry?.bot_id || entry?.bot_slug || entry?.slug);
      const role = typeof entry === 'object' && entry?.role ? String(entry.role) : 'member';
      const respPolicy = typeof entry === 'object' && entry?.response_policy ? String(entry.response_policy) : 'default';
      if (!VALID_MEMBER_ROLES.has(role)) {
        throw Object.assign(new Error(`Invalid member role: ${role}`), { code: 'INVALID_PARAMS' });
      }
      if (!VALID_MEMBER_POLICIES.has(respPolicy)) {
        throw Object.assign(new Error(`Invalid member response_policy: ${respPolicy}`), { code: 'INVALID_PARAMS' });
      }
      const botRow = this.#resolvePersistentMemberBot(ref, ctx);
      if (seenBotIds.has(botRow.bot_id)) {
        throw Object.assign(new Error(`DUPLICATE_GROUP_MEMBER: ${botRow.slug} (${botRow.bot_id}) listed twice`), {
          code: 'DUPLICATE_GROUP_MEMBER',
        });
      }
      seenBotIds.add(botRow.bot_id);
      resolvedMembers.push({ botRow, role, response_policy: respPolicy, sort_order: i });
    }
    if (resolvedMembers.length > MAX_GROUP_MEMBERS) {
      throw Object.assign(new Error(`GROUP_MEMBER_LIMIT_EXCEEDED: max ${MAX_GROUP_MEMBERS} members per Group`), {
        code: 'GROUP_MEMBER_LIMIT_EXCEEDED',
      });
    }

    let leadBotId = null;
    if (params.lead_bot) {
      const leadRow = this.#resolvePersistentMemberBot(params.lead_bot, ctx);
      const existingMember = resolvedMembers.find((m) => m.botRow.bot_id === leadRow.bot_id);
      if (existingMember) {
        existingMember.role = 'lead';
      } else {
        if (resolvedMembers.length + 1 > MAX_GROUP_MEMBERS) {
          throw Object.assign(new Error(`GROUP_MEMBER_LIMIT_EXCEEDED: max ${MAX_GROUP_MEMBERS} members per Group`), {
            code: 'GROUP_MEMBER_LIMIT_EXCEEDED',
          });
        }
        resolvedMembers.unshift({ botRow: leadRow, role: 'lead', response_policy: 'default', sort_order: 0 });
        resolvedMembers.forEach((m, idx) => { m.sort_order = idx; });
      }
      leadBotId = leadRow.bot_id;
    } else {
      const leadEntries = resolvedMembers.filter((m) => m.role === 'lead');
      if (leadEntries.length > 1) {
        throw Object.assign(new Error('INVALID_PARAMS: Group can have at most one lead member'), {
          code: 'INVALID_PARAMS',
        });
      }
      if (leadEntries.length === 1) leadBotId = leadEntries[0].botRow.bot_id;
    }

    // Ensure non-lead members keep role='member'
    for (const m of resolvedMembers) {
      m.role = m.botRow.bot_id === leadBotId ? 'lead' : 'member';
    }

    const totalCount = this.db.prepare('SELECT COUNT(*) as c FROM groups').get()?.c || 0;
    if (totalCount >= MAX_GROUPS_TOTAL) {
      throw Object.assign(new Error(`GROUP_LIMIT_EXCEEDED: max ${MAX_GROUPS_TOTAL} Groups allowed`), {
        code: 'GROUP_LIMIT_EXCEEDED',
      });
    }

    const now = Date.now();
    const groupId = `grp_${randomUUID().slice(0, 12)}`;
    const ownerConvId = ctx.callerRole === 'local_admin' ? (params.owner_conversation_id || null) : ctx.conversationId;
    const files = resolveGroupFiles(this.paths, slug);

    const rulesContent = renderInitialGroupRulesMarkdown({ displayName, slug, rules: params.rules || '' });
    const memoryContent = renderInitialGroupMemoryMarkdown({ displayName, slug });
    const syntheticRow = {
      group_id: groupId,
      slug,
      display_name: displayName,
      status: 'ACTIVE',
      owner_conversation_id: ownerConvId,
      visibility,
      default_mode: defaultMode,
      routing_policy: routingPolicy,
      lead_bot_id: leadBotId,
      max_rounds: maxRounds,
      max_auto_turns: maxAutoTurns,
      revision: 1,
      rules_generation: 1,
      created_at: now,
      updated_at: now,
    };
    const memberJsonPreview = resolvedMembers.map((m) => ({
      bot_id: m.botRow.bot_id,
      role: m.role,
      response_policy: m.response_policy,
      sort_order: m.sort_order,
    }));
    const groupJsonContent = renderGroupJsonContent(syntheticRow, memberJsonPreview);

    let journalPath = null;
    const txId = `gfstx_${now}_${randomUUID().slice(0, 8)}`;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const existingRow = this.db.prepare('SELECT 1 FROM groups WHERE slug = ?').get(slug);
      assertPathNoSymlink(files.groupDir);
      if (existingRow || lstatOrNull(files.groupDir) !== null) {
        throw Object.assign(new Error(`GROUP_ALREADY_EXISTS: ${slug} already exists`), {
          code: 'GROUP_ALREADY_EXISTS',
        });
      }

      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'group_create',
        group_id: groupId,
        base_revision: 0,
        committed_revision: 1,
        old_slug: slug,
        new_slug: slug,
        is_rename: false,
        files: [
          { rel_name: 'RULES.md', prev_content: null, next_content: rulesContent },
          { rel_name: 'MEMORY.md', prev_content: null, next_content: memoryContent },
          { rel_name: 'group.json', prev_content: null, next_content: groupJsonContent },
        ],
        created_at: now,
      });

      this.db
        .prepare(`
          INSERT INTO groups
            (group_id, slug, display_name, status, owner_conversation_id, visibility, default_mode, routing_policy, lead_bot_id, max_rounds, max_auto_turns, revision, rules_generation, created_at, updated_at)
          VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
        `)
        .run(
          groupId,
          slug,
          displayName,
          ownerConvId,
          visibility,
          defaultMode,
          routingPolicy,
          leadBotId,
          maxRounds,
          maxAutoTurns,
          now,
          now
        );

      for (const m of resolvedMembers) {
        const membershipId = `mem_1_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        this.db
          .prepare(`
            INSERT INTO group_members (group_id, bot_id, membership_id, role, response_policy, sort_order, added_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(groupId, m.botRow.bot_id, membershipId, m.role, m.response_policy, m.sort_order, now);
      }

      mkdirSync(files.groupDir, { recursive: false, mode: 0o700 });
      chmodSync(files.groupDir, 0o700);
      fsyncDirSafe(this.paths.groupsDir);
      writeFileAtomicSecure(files.rulesPath, rulesContent, this.paths.groupsDir);
      writeFileAtomicSecure(files.memoryPath, memoryContent, this.paths.groupsDir);
      writeFileAtomicSecure(files.groupJsonPath, groupJsonContent, this.paths.groupsDir);

      this.db
        .prepare(`
          INSERT INTO group_memory_revisions
            (revision_id, group_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, summary, created_at)
          VALUES (?, ?, 'RULES', 'init', NULL, ?, '', ?, ?, ?, ?, 'Initial RULES.md', ?),
                 (?, ?, 'MEMORY', 'init', NULL, ?, '', ?, ?, ?, ?, 'Initial Group MEMORY.md', ?)
        `)
        .run(
          `grev_${randomUUID().slice(0, 12)}`, groupId, sha256Hex(rulesContent), rulesContent, ctx.callerRole, ctx.origin, ctx.conversationId, now,
          `grev_${randomUUID().slice(0, 12)}`, groupId, sha256Hex(memoryContent), memoryContent, ctx.callerRole, ctx.origin, ctx.conversationId, now
        );

      this.#recordCommittedFsTxnInTx(txId, groupId, 'group_create', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, groupId, slug, err);
    }

    return this.getGroupDetail({ group_id: groupId }, ctx);
  }

  updateGroup(params, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot update Groups`), {
        code: 'UNAUTHORIZED_ORIGIN',
      });
    }

    let journalPath = null;
    let targetGroupId = null;
    let targetGroupSlug = null;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.resolveGroupRow(params.group_id || params.slug);
      targetGroupId = row.group_id;
      targetGroupSlug = row.slug;
      this.#assertGroupNotQuarantined(row.group_id, row.slug);
      this.assertGroupWriteAccess(row, ctx);

      const nextSlug = params.rename_slug ? normalizeGroupSlug(params.rename_slug) : row.slug;
      const isRenaming = nextSlug !== row.slug;
      if (isRenaming) {
        const collision = this.db.prepare('SELECT 1 FROM groups WHERE slug = ? AND group_id != ?').get(nextSlug, row.group_id);
        const targetFilesCheck = resolveGroupFiles(this.paths, nextSlug);
        assertPathNoSymlink(targetFilesCheck.groupDir);
        if (collision || lstatOrNull(targetFilesCheck.groupDir) !== null) {
          throw Object.assign(new Error(`GROUP_ALREADY_EXISTS: target slug ${nextSlug} already exists`), {
            code: 'GROUP_ALREADY_EXISTS',
          });
        }
      }

      const nextDisplayName = params.display_name !== undefined
        ? String(params.display_name).trim().slice(0, 80)
        : row.display_name;
      if (!nextDisplayName) {
        throw Object.assign(new Error('display_name cannot be empty'), { code: 'INVALID_PARAMS' });
      }

      const nextStatus = params.status !== undefined ? String(params.status) : row.status;
      if (!['ACTIVE', 'ARCHIVED'].includes(nextStatus)) {
        throw Object.assign(new Error(`Invalid Group status: ${nextStatus}`), { code: 'INVALID_PARAMS' });
      }

      const nextVisibility = params.visibility !== undefined ? String(params.visibility) : row.visibility;
      if (!['owner_only', 'personal_global'].includes(nextVisibility)) {
        throw Object.assign(new Error(`Invalid Group visibility: ${nextVisibility}`), { code: 'INVALID_PARAMS' });
      }

      const nextDefaultMode = params.default_mode !== undefined ? String(params.default_mode) : row.default_mode;
      if (!VALID_GROUP_MODES.has(nextDefaultMode)) {
        throw Object.assign(new Error(`Invalid Group default_mode: ${nextDefaultMode}`), { code: 'INVALID_PARAMS' });
      }

      const nextRoutingPolicy = params.routing_policy !== undefined ? String(params.routing_policy) : row.routing_policy;
      if (!VALID_ROUTING_POLICIES.has(nextRoutingPolicy)) {
        throw Object.assign(new Error(`Invalid Group routing_policy: ${nextRoutingPolicy}`), { code: 'INVALID_PARAMS' });
      }

      const nextMaxRounds = params.max_rounds !== undefined
        ? Math.min(Math.max(1, Math.floor(Number(params.max_rounds))), MAX_DEBATE_ROUNDS)
        : Number(row.max_rounds);
      const nextMaxAutoTurns = params.max_auto_turns !== undefined
        ? Math.min(Math.max(0, Math.floor(Number(params.max_auto_turns))), MAX_AUTO_TURNS_CEILING)
        : Number(row.max_auto_turns);

      const memberRows = this.listGroupMemberRows(row.group_id);
      let nextLeadBotId = row.lead_bot_id || null;
      if (params.lead_bot !== undefined) {
        if (params.lead_bot === null || String(params.lead_bot).trim() === '') {
          nextLeadBotId = null;
        } else {
          const leadBot = this.#resolvePersistentMemberBot(params.lead_bot, ctx);
          const isMember = memberRows.some((m) => m.bot_id === leadBot.bot_id);
          if (!isMember) {
            throw Object.assign(
              new Error(`GROUP_MEMBER_NOT_FOUND: ${leadBot.slug} must be a member of ${row.slug} before becoming lead`),
              { code: 'GROUP_MEMBER_NOT_FOUND' }
            );
          }
          nextLeadBotId = leadBot.bot_id;
        }
      }

      const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
      const oldFiles = resolveGroupFiles(this.paths, row.slug);
      const targetFiles = resolveGroupFiles(this.paths, nextSlug);
      const prevGroupJson = readFileSafeUtf8(oldFiles.groupJsonPath, this.paths.groupsDir);
      if (prevGroupJson === null) {
        throw Object.assign(new Error(`GROUP_FILE_MISSING: group.json missing on disk for ${row.slug}`), {
          code: 'GROUP_FILE_MISSING',
        });
      }

      let rulesUpdate = null;
      if (params.rules !== undefined) {
        const prevRules = readFileSafeUtf8(oldFiles.rulesPath, this.paths.groupsDir);
        if (prevRules === null) {
          throw Object.assign(new Error(`GROUP_FILE_MISSING: RULES.md missing on disk for ${row.slug}`), {
            code: 'GROUP_FILE_MISSING',
          });
        }
        const prevRulesSha = sha256Hex(prevRules);
        if (params.expected_rules_sha256 && params.expected_rules_sha256 !== prevRulesSha) {
          throw Object.assign(
            new Error(`RULES_CONFLICT: RULES.md changed on disk (expected ${params.expected_rules_sha256}, current ${prevRulesSha})`),
            { code: 'RULES_CONFLICT' }
          );
        }
        const nextRules = renderInitialGroupRulesMarkdown({ displayName: nextDisplayName, slug: nextSlug, rules: params.rules });
        rulesUpdate = { prevRules, prevRulesSha, nextRules, nextRulesSha: sha256Hex(nextRules) };
      }

      const nextRev = Number(row.revision) + 1;
      const nextRulesGen = Number(row.rules_generation || 1) + (rulesUpdate ? 1 : 0);
      const updatedMembersPreview = memberRows.map((m) => ({
        ...m,
        role: m.bot_id === nextLeadBotId ? 'lead' : 'member',
      }));
      const nextRowPreview = {
        ...row,
        slug: nextSlug,
        display_name: nextDisplayName,
        status: nextStatus,
        visibility: nextVisibility,
        default_mode: nextDefaultMode,
        routing_policy: nextRoutingPolicy,
        lead_bot_id: nextLeadBotId,
        max_rounds: nextMaxRounds,
        max_auto_turns: nextMaxAutoTurns,
        revision: nextRev,
        rules_generation: nextRulesGen,
        updated_at: now,
      };
      const nextGroupJson = renderGroupJsonContent(nextRowPreview, updatedMembersPreview);

      const journalFiles = [{ rel_name: 'group.json', prev_content: prevGroupJson, next_content: nextGroupJson }];
      if (rulesUpdate) {
        journalFiles.unshift({ rel_name: 'RULES.md', prev_content: rulesUpdate.prevRules, next_content: rulesUpdate.nextRules });
      }

      const txId = `gfstx_${now}_${randomUUID().slice(0, 8)}`;
      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'group_update',
        group_id: row.group_id,
        base_revision: Number(row.revision),
        committed_revision: nextRev,
        old_slug: row.slug,
        new_slug: nextSlug,
        is_rename: isRenaming,
        files: journalFiles,
        created_at: now,
      });

      if (isRenaming) {
        assertPathNoSymlink(oldFiles.groupDir);
        renameSync(oldFiles.groupDir, targetFiles.groupDir);
        fsyncDirSafe(this.paths.groupsDir);
        this.db.prepare("UPDATE threads SET owner_slug = ? WHERE group_id = ? AND owner_type = 'group'").run(nextSlug, row.group_id);
      }

      this.db
        .prepare(`
          UPDATE groups
          SET slug = ?, display_name = ?, status = ?, visibility = ?,
              default_mode = ?, routing_policy = ?, lead_bot_id = ?,
              max_rounds = ?, max_auto_turns = ?,
              revision = ?, rules_generation = ?, updated_at = ?
          WHERE group_id = ?
        `)
        .run(
          nextSlug,
          nextDisplayName,
          nextStatus,
          nextVisibility,
          nextDefaultMode,
          nextRoutingPolicy,
          nextLeadBotId,
          nextMaxRounds,
          nextMaxAutoTurns,
          nextRev,
          nextRulesGen,
          now,
          row.group_id
        );

      if (params.lead_bot !== undefined) {
        this.db.prepare("UPDATE group_members SET role = 'member' WHERE group_id = ?").run(row.group_id);
        if (nextLeadBotId) {
          this.db.prepare("UPDATE group_members SET role = 'lead' WHERE group_id = ? AND bot_id = ?").run(row.group_id, nextLeadBotId);
        }
      }

      if (rulesUpdate || nextStatus !== row.status) {
        this.db
          .prepare(`
            UPDATE provider_sessions
            SET status = 'INVALIDATED', updated_at = ?
            WHERE status = 'ACTIVE'
              AND thread_id IN (SELECT thread_id FROM threads WHERE group_id = ?)
          `)
          .run(now, row.group_id);
        this.db
          .prepare(`
            DELETE FROM thread_member_cursors
            WHERE thread_id IN (SELECT thread_id FROM threads WHERE group_id = ?)
          `)
          .run(row.group_id);
      }

      if (rulesUpdate) {
        writeFileAtomicSecure(targetFiles.rulesPath, rulesUpdate.nextRules, this.paths.groupsDir);
        this.db
          .prepare(`
            INSERT INTO group_memory_revisions
              (revision_id, group_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, summary, created_at)
            VALUES (?, ?, 'RULES', 'update', ?, ?, ?, ?, ?, ?, ?, 'Updated RULES.md', ?)
          `)
          .run(
            `grev_${randomUUID().slice(0, 12)}`,
            row.group_id,
            rulesUpdate.prevRulesSha,
            rulesUpdate.nextRulesSha,
            rulesUpdate.prevRules,
            rulesUpdate.nextRules,
            ctx.callerRole,
            ctx.origin,
            ctx.conversationId,
            now
          );
      }

      writeFileAtomicSecure(targetFiles.groupJsonPath, nextGroupJson, this.paths.groupsDir);
      this.#recordCommittedFsTxnInTx(txId, row.group_id, 'group_update', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, targetGroupId, targetGroupSlug, err);
    }

    return this.getGroupDetail({ group_id: targetGroupId }, ctx);
  }

  addMember(params, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot modify Group members`), {
        code: 'UNAUTHORIZED_ORIGIN',
      });
    }
    const role = params.role ? String(params.role) : 'member';
    const responsePolicy = params.response_policy ? String(params.response_policy) : 'default';
    if (!VALID_MEMBER_ROLES.has(role)) {
      throw Object.assign(new Error(`Invalid member role: ${role}`), { code: 'INVALID_PARAMS' });
    }
    if (!VALID_MEMBER_POLICIES.has(responsePolicy)) {
      throw Object.assign(new Error(`Invalid member response_policy: ${responsePolicy}`), { code: 'INVALID_PARAMS' });
    }

    let journalPath = null;
    let targetGroupId = null;
    let targetGroupSlug = null;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.resolveGroupRow(params.group_id || params.slug);
      targetGroupId = row.group_id;
      targetGroupSlug = row.slug;
      this.#assertGroupNotQuarantined(row.group_id, row.slug);
      this.assertGroupWriteAccess(row, ctx);

      const botRow = this.#resolvePersistentMemberBot(params.bot_id || params.bot_slug, ctx);
      const currentMembers = this.listGroupMemberRows(row.group_id);
      if (currentMembers.some((m) => m.bot_id === botRow.bot_id)) {
        throw Object.assign(new Error(`GROUP_MEMBER_ALREADY_EXISTS: ${botRow.slug} is already in ${row.slug}`), {
          code: 'GROUP_MEMBER_ALREADY_EXISTS',
        });
      }
      if (currentMembers.length >= MAX_GROUP_MEMBERS) {
        throw Object.assign(new Error(`GROUP_MEMBER_LIMIT_EXCEEDED: max ${MAX_GROUP_MEMBERS} members per Group`), {
          code: 'GROUP_MEMBER_LIMIT_EXCEEDED',
        });
      }

      const files = resolveGroupFiles(this.paths, row.slug);
      const prevGroupJson = readFileSafeUtf8(files.groupJsonPath, this.paths.groupsDir);
      if (prevGroupJson === null) {
        throw Object.assign(new Error(`GROUP_FILE_MISSING: group.json missing on disk for ${row.slug}`), {
          code: 'GROUP_FILE_MISSING',
        });
      }

      const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
      const nextRev = Number(row.revision) + 1;
      const nextLeadBotId = role === 'lead' ? botRow.bot_id : (row.lead_bot_id || null);
      const maxSort = currentMembers.reduce((acc, m) => Math.max(acc, Number(m.sort_order || 0)), -1);
      const nextMembersPreview = [
        ...currentMembers.map((m) => ({
          ...m,
          role: role === 'lead' ? 'member' : m.role,
        })),
        {
          bot_id: botRow.bot_id,
          role,
          response_policy: responsePolicy,
          sort_order: maxSort + 1,
        },
      ];
      const nextRowPreview = {
        ...row,
        lead_bot_id: nextLeadBotId,
        revision: nextRev,
        updated_at: now,
      };
      const nextGroupJson = renderGroupJsonContent(nextRowPreview, nextMembersPreview);

      const txId = `gfstx_${now}_${randomUUID().slice(0, 8)}`;
      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'group_membership',
        group_id: row.group_id,
        base_revision: Number(row.revision),
        committed_revision: nextRev,
        old_slug: row.slug,
        new_slug: row.slug,
        is_rename: false,
        files: [{ rel_name: 'group.json', prev_content: prevGroupJson, next_content: nextGroupJson }],
        created_at: now,
      });

      if (role === 'lead') {
        this.db.prepare("UPDATE group_members SET role = 'member' WHERE group_id = ?").run(row.group_id);
      }
      const membershipId = `mem_${nextRev}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      this.db
        .prepare('INSERT INTO group_members (group_id, bot_id, membership_id, role, response_policy, sort_order, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(row.group_id, botRow.bot_id, membershipId, role, responsePolicy, maxSort + 1, now);
      this.db
        .prepare('UPDATE groups SET lead_bot_id = ?, revision = ?, updated_at = ? WHERE group_id = ?')
        .run(nextLeadBotId, nextRev, now, row.group_id);

      writeFileAtomicSecure(files.groupJsonPath, nextGroupJson, this.paths.groupsDir);
      this.#recordCommittedFsTxnInTx(txId, row.group_id, 'group_membership', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, targetGroupId, targetGroupSlug, err);
    }

    return this.getGroupDetail({ group_id: targetGroupId }, ctx);
  }

  removeMember(params, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot modify Group members`), {
        code: 'UNAUTHORIZED_ORIGIN',
      });
    }

    let journalPath = null;
    let targetGroupId = null;
    let targetGroupSlug = null;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.resolveGroupRow(params.group_id || params.slug);
      targetGroupId = row.group_id;
      targetGroupSlug = row.slug;
      this.#assertGroupNotQuarantined(row.group_id, row.slug);
      this.assertGroupWriteAccess(row, ctx);

      const botRef = params.bot_id || params.bot_slug;
      const botRow = this.hub.botManager.resolveBotRow(botRef);
      const currentMembers = this.listGroupMemberRows(row.group_id);
      if (!currentMembers.some((m) => m.bot_id === botRow.bot_id)) {
        throw Object.assign(new Error(`GROUP_MEMBER_NOT_FOUND: ${botRow.slug} is not in ${row.slug}`), {
          code: 'GROUP_MEMBER_NOT_FOUND',
        });
      }

      const files = resolveGroupFiles(this.paths, row.slug);
      const prevGroupJson = readFileSafeUtf8(files.groupJsonPath, this.paths.groupsDir);
      if (prevGroupJson === null) {
        throw Object.assign(new Error(`GROUP_FILE_MISSING: group.json missing on disk for ${row.slug}`), {
          code: 'GROUP_FILE_MISSING',
        });
      }

      const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
      const nextRev = Number(row.revision) + 1;
      const removedWasLead = row.lead_bot_id === botRow.bot_id;
      const nextLeadBotId = removedWasLead ? null : (row.lead_bot_id || null);
      // P2-04: If lead is removed and routing_policy was 'lead', fall back to 'mention' cleanly!
      const nextRoutingPolicy = (removedWasLead && row.routing_policy === 'lead') ? 'mention' : row.routing_policy;
      const remainingMembers = currentMembers.filter((m) => m.bot_id !== botRow.bot_id);
      const nextRowPreview = {
        ...row,
        lead_bot_id: nextLeadBotId,
        routing_policy: nextRoutingPolicy,
        revision: nextRev,
        updated_at: now,
      };
      const nextGroupJson = renderGroupJsonContent(nextRowPreview, remainingMembers);

      const txId = `gfstx_${now}_${randomUUID().slice(0, 8)}`;
      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'group_membership',
        group_id: row.group_id,
        base_revision: Number(row.revision),
        committed_revision: nextRev,
        old_slug: row.slug,
        new_slug: row.slug,
        is_rename: false,
        files: [{ rel_name: 'group.json', prev_content: prevGroupJson, next_content: nextGroupJson }],
        created_at: now,
      });

      this.db.prepare('DELETE FROM group_members WHERE group_id = ? AND bot_id = ?').run(row.group_id, botRow.bot_id);
      this.db
        .prepare('UPDATE groups SET lead_bot_id = ?, routing_policy = ?, revision = ?, updated_at = ? WHERE group_id = ?')
        .run(nextLeadBotId, nextRoutingPolicy, nextRev, now, row.group_id);
      this.db
        .prepare(`
          UPDATE provider_sessions
          SET status = 'INVALIDATED', updated_at = ?
          WHERE member_key = ? AND status = 'ACTIVE'
            AND thread_id IN (SELECT thread_id FROM threads WHERE group_id = ?)
        `)
        .run(now, botRow.bot_id, row.group_id);
      this.db
        .prepare(`
          DELETE FROM thread_member_cursors
          WHERE member_key = ?
            AND thread_id IN (SELECT thread_id FROM threads WHERE group_id = ?)
        `)
        .run(botRow.bot_id, row.group_id);

      writeFileAtomicSecure(files.groupJsonPath, nextGroupJson, this.paths.groupsDir);
      this.#recordCommittedFsTxnInTx(txId, row.group_id, 'group_membership', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, targetGroupId, targetGroupSlug, err);
    }

    return this.getGroupDetail({ group_id: targetGroupId }, ctx);
  }

  // --- Group Shared MEMORY.md (3-Layer Protected, Reuse Exact Bot Memory Guarantees) ---

  #verifyTrustedMemorySource({ source_task_id = null, source_run_id = null }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`UNTRUSTED_MEMORY_SOURCE: origin "${ctx.origin}" cannot write Group memory`), {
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
          new Error(`UNTRUSTED_MEMORY_SOURCE: refusing to ingest Group memory from run ${r.run_id}`),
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
          new Error(`UNTRUSTED_MEMORY_SOURCE: refusing to ingest Group memory from non-SUCCEEDED task ${t.task_id}`),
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

  #commitConflictRecord({ groupRow, prevContent, prevSha, proposedContent, conflictPath, ctx, summary }) {
    const now = Date.now();
    const revId = `grev_${randomUUID().slice(0, 12)}`;
    const inboxId = `inb_gmem_${randomUUID().slice(0, 10)}`;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          INSERT INTO group_memory_revisions
            (revision_id, group_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, summary, created_at)
          VALUES (?, ?, 'MEMORY', 'conflict', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          revId,
          groupRow.group_id,
          prevSha,
          sha256Hex(proposedContent),
          prevContent,
          proposedContent,
          ctx.callerRole,
          ctx.origin,
          ctx.conversationId,
          `${summary} -> ${conflictPath}`,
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
          groupRow.slug,
          groupRow.owner_conversation_id || ctx.conversationId || null,
          `群组记忆冲突保护 (${groupRow.slug})`,
          '检测到 Group MEMORY.md 被外部修改，未覆盖手工内容，已生成冲突副本。',
          `Conflict artifact saved to: \`${conflictPath}\`\n\nRevision ID: \`${revId}\``,
          now
        );
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
    return {
      status: 'CONFLICT_PRESERVED',
      group_id: groupRow.group_id,
      slug: groupRow.slug,
      conflict_path: conflictPath,
      revision_id: revId,
      inbox_id: inboxId,
      current_sha256: prevSha,
    };
  }

  mutateGroupMemory(
    { group_id, slug, operation, fact = '', fact_id = '', expected_sha256 = null, source_task_id = null, source_run_id = null },
    ctx
  ) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot mutate Group MEMORY.md`), {
        code: 'UNAUTHORIZED_MEMORY_WRITE',
      });
    }

    const groupRow = this.resolveGroupRow(group_id || slug);
    this.#assertGroupNotQuarantined(groupRow.group_id, groupRow.slug);
    this.assertGroupWriteAccess(groupRow, ctx);

    const sourceInfo = operation === 'append'
      ? this.#verifyTrustedMemorySource({ source_task_id, source_run_id }, ctx)
      : { sourceTaskId: null, sourceRunId: null, provenance: ctx.origin };

    const files = resolveGroupFiles(this.paths, groupRow.slug);
    const currentDisk = readFileSafeUtf8(files.memoryPath, this.paths.groupsDir) ??
      renderInitialGroupMemoryMarkdown({ displayName: groupRow.display_name, slug: groupRow.slug });

    const mutation = computeMemoryMutation({
      currentContent: currentDisk,
      operation,
      factText: fact,
      factId: fact_id,
      provenance: sourceInfo.provenance,
      expectedSha256: expected_sha256,
    });

    if (mutation.conflict) {
      const { conflictPath } = writeGroupMemoryConflictArtifact({
        dataPaths: this.paths,
        groupDir: files.groupDir,
        proposedContent: mutation.nextContent,
      });
      return this.#commitConflictRecord({
        groupRow,
        prevContent: mutation.prevContent,
        prevSha: mutation.prevSha256,
        proposedContent: mutation.nextContent,
        conflictPath,
        ctx,
        summary: `Conflict during group memory_${operation}`,
      });
    }

    const now = Date.now();
    const revId = `grev_${randomUUID().slice(0, 12)}`;
    const summaryText = operation === 'append'
      ? `Append group learned fact ${mutation.createdFactId}`
      : `Forget group learned fact ${mutation.removedFact?.fact_id}`;

    let journalPath = null;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const latestGroup = this.db.prepare('SELECT * FROM groups WHERE group_id = ?').get(groupRow.group_id);
      const nextRev = Number(latestGroup.revision) + 1;
      const monoNow = Math.max(now, Number(latestGroup.updated_at || 0) + 1);

      const freshDisk = readFileSafeUtf8(files.memoryPath, this.paths.groupsDir) ?? '';
      const freshSha = sha256Hex(freshDisk);
      if (freshSha !== mutation.prevSha256) {
        this.db.exec('ROLLBACK;');
        const { conflictPath } = writeGroupMemoryConflictArtifact({
          dataPaths: this.paths,
          groupDir: files.groupDir,
          proposedContent: mutation.nextContent,
        });
        return this.#commitConflictRecord({
          groupRow,
          prevContent: freshDisk,
          prevSha: freshSha,
          proposedContent: mutation.nextContent,
          conflictPath,
          ctx,
          summary: `Race conflict during group memory_${operation}`,
        });
      }

      // P2-05: Keep group.json revision & updated_at strictly synchronized with SQLite inside the SAME FS txn!
      const prevGroupJson = readFileSafeUtf8(files.groupJsonPath, this.paths.groupsDir);
      if (prevGroupJson === null) {
        throw Object.assign(new Error(`GROUP_FILE_MISSING: group.json missing on disk for ${groupRow.slug}`), {
          code: 'GROUP_FILE_MISSING',
        });
      }
      const memberRows = this.listGroupMemberRows(groupRow.group_id);
      const nextGroupJson = renderGroupJsonContent({ ...latestGroup, revision: nextRev, updated_at: monoNow }, memberRows);

      const txId = `gfstx_${now}_${randomUUID().slice(0, 8)}`;
      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'group_memory_mutate',
        group_id: groupRow.group_id,
        base_revision: Number(latestGroup.revision),
        committed_revision: nextRev,
        old_slug: latestGroup.slug,
        new_slug: latestGroup.slug,
        is_rename: false,
        files: [
          { rel_name: 'MEMORY.md', prev_content: mutation.prevContent, next_content: mutation.nextContent },
          { rel_name: 'group.json', prev_content: prevGroupJson, next_content: nextGroupJson },
        ],
        created_at: now,
      });

      writeFileAtomicSecure(files.memoryPath, mutation.nextContent, this.paths.groupsDir);
      writeFileAtomicSecure(files.groupJsonPath, nextGroupJson, this.paths.groupsDir);
      this.db
        .prepare(`
          INSERT INTO group_memory_revisions
            (revision_id, group_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, source_task_id, source_run_id, summary, created_at)
          VALUES (?, ?, 'MEMORY', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          revId,
          groupRow.group_id,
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
      this.db.prepare('UPDATE groups SET revision = ?, updated_at = ? WHERE group_id = ?').run(nextRev, monoNow, groupRow.group_id);
      this.#recordCommittedFsTxnInTx(txId, groupRow.group_id, 'group_memory_mutate', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, groupRow.group_id, groupRow.slug, err);
    }

    return {
      status: 'COMMITTED',
      group_id: groupRow.group_id,
      slug: groupRow.slug,
      operation,
      revision_id: revId,
      fact_id: mutation.createdFactId || mutation.removedFact?.fact_id || null,
      prev_sha256: mutation.prevSha256,
      next_sha256: mutation.nextSha256,
    };
  }

  listGroupMemoryRevisions({ group_id, slug, limit = 20 }, ctx) {
    const groupRow = this.resolveGroupRow(group_id || slug);
    this.assertGroupReadAccess(groupRow, ctx);
    const cap = Math.min(Math.max(1, Number(limit) || 20), 50);
    const rows = this.db
      .prepare(`
        SELECT revision_id, group_id, file_kind, operation, prev_sha256, next_sha256,
               actor_role, actor_origin, source_task_id, source_run_id, summary, created_at
        FROM group_memory_revisions
        WHERE group_id = ?
        ORDER BY rowid DESC
        LIMIT ?
      `)
      .all(groupRow.group_id, cap);
    return { group_id: groupRow.group_id, slug: groupRow.slug, revisions: rows };
  }

  undoGroupMemory({ group_id, slug, revision_id = null, expected_sha256 = null }, ctx) {
    if (!['user_request', 'local_admin'].includes(ctx.origin)) {
      throw Object.assign(new Error(`Origin "${ctx.origin}" cannot undo Group MEMORY.md`), {
        code: 'UNAUTHORIZED_MEMORY_WRITE',
      });
    }
    const groupRow = this.resolveGroupRow(group_id || slug);
    this.#assertGroupNotQuarantined(groupRow.group_id, groupRow.slug);
    this.assertGroupWriteAccess(groupRow, ctx);

    const latestUndoable = this.db
      .prepare(`
        SELECT * FROM group_memory_revisions
        WHERE group_id = ? AND file_kind = 'MEMORY' AND operation NOT IN ('init', 'conflict')
        ORDER BY rowid DESC
        LIMIT 1
      `)
      .get(groupRow.group_id);

    let targetRev;
    if (revision_id) {
      targetRev = this.db
        .prepare("SELECT * FROM group_memory_revisions WHERE revision_id = ? AND group_id = ? AND file_kind = 'MEMORY'")
        .get(revision_id, groupRow.group_id);
      if (!targetRev) {
        throw Object.assign(new Error(`REVISION_NOT_FOUND: ${revision_id}`), { code: 'REVISION_NOT_FOUND' });
      }
      if (targetRev.operation === 'init' || targetRev.operation === 'conflict') {
        throw Object.assign(
          new Error(`UNDO_FORBIDDEN_OPERATION: cannot undo "${targetRev.operation}" revision ${targetRev.revision_id}`),
          { code: 'UNDO_FORBIDDEN_OPERATION' }
        );
      }
      if (!latestUndoable || targetRev.revision_id !== latestUndoable.revision_id) {
        throw Object.assign(
          new Error(`UNDO_NON_LATEST_REVISION: only latest managed revision (${latestUndoable?.revision_id || 'none'}) may be undone`),
          { code: 'UNDO_NON_LATEST_REVISION' }
        );
      }
    } else {
      targetRev = latestUndoable;
      if (!targetRev) {
        throw Object.assign(new Error('REVISION_NOT_FOUND: no undoable Group MEMORY revision available'), {
          code: 'REVISION_NOT_FOUND',
        });
      }
    }

    const files = resolveGroupFiles(this.paths, groupRow.slug);
    const currentDisk = readFileSafeUtf8(files.memoryPath, this.paths.groupsDir) || '';
    const currentSha = sha256Hex(currentDisk);

    const restoreContent = computeLearnedFactsUndo({
      currentDiskContent: currentDisk,
      targetPrevContent: targetRev.prev_content,
    });

    const latestApplied = this.db
      .prepare("SELECT next_sha256 FROM group_memory_revisions WHERE group_id = ? AND file_kind = 'MEMORY' AND operation != 'conflict' ORDER BY rowid DESC LIMIT 1")
      .get(groupRow.group_id);

    const callerShaMismatch = Boolean(expected_sha256 && currentSha !== expected_sha256);
    const managedBaselineMismatch = Boolean(latestApplied?.next_sha256 && currentSha !== latestApplied.next_sha256);

    if (callerShaMismatch || managedBaselineMismatch) {
      const { conflictPath } = writeGroupMemoryConflictArtifact({
        dataPaths: this.paths,
        groupDir: files.groupDir,
        proposedContent: restoreContent,
      });
      return this.#commitConflictRecord({
        groupRow,
        prevContent: currentDisk,
        prevSha: currentSha,
        proposedContent: restoreContent,
        conflictPath,
        ctx,
        summary: `Conflict during group memory_undo of ${targetRev.revision_id}`,
      });
    }

    const restoreSha = sha256Hex(restoreContent);
    const undoRevId = `grev_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    let journalPath = null;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const latestGroup = this.db.prepare('SELECT * FROM groups WHERE group_id = ?').get(groupRow.group_id);
      const nextRev = Number(latestGroup.revision) + 1;
      const monoNow = Math.max(now, Number(latestGroup.updated_at || 0) + 1);

      const freshDisk = readFileSafeUtf8(files.memoryPath, this.paths.groupsDir) || '';
      const freshSha = sha256Hex(freshDisk);
      if (freshSha !== currentSha) {
        this.db.exec('ROLLBACK;');
        const { conflictPath } = writeGroupMemoryConflictArtifact({
          dataPaths: this.paths,
          groupDir: files.groupDir,
          proposedContent: restoreContent,
        });
        return this.#commitConflictRecord({
          groupRow,
          prevContent: freshDisk,
          prevSha: freshSha,
          proposedContent: restoreContent,
          conflictPath,
          ctx,
          summary: `Race conflict during group memory_undo of ${targetRev.revision_id}`,
        });
      }

      // P2-05: Keep group.json revision & updated_at strictly synchronized on undo too!
      const prevGroupJson = readFileSafeUtf8(files.groupJsonPath, this.paths.groupsDir);
      if (prevGroupJson === null) {
        throw Object.assign(new Error(`GROUP_FILE_MISSING: group.json missing on disk for ${groupRow.slug}`), {
          code: 'GROUP_FILE_MISSING',
        });
      }
      const memberRows = this.listGroupMemberRows(groupRow.group_id);
      const nextGroupJson = renderGroupJsonContent({ ...latestGroup, revision: nextRev, updated_at: monoNow }, memberRows);

      const txId = `gfstx_${now}_${randomUUID().slice(0, 8)}`;
      journalPath = this.#writeFsTxnJournal({
        tx_id: txId,
        kind: 'group_memory_undo',
        group_id: groupRow.group_id,
        base_revision: Number(latestGroup.revision),
        committed_revision: nextRev,
        old_slug: latestGroup.slug,
        new_slug: latestGroup.slug,
        is_rename: false,
        files: [
          { rel_name: 'MEMORY.md', prev_content: currentDisk, next_content: restoreContent },
          { rel_name: 'group.json', prev_content: prevGroupJson, next_content: nextGroupJson },
        ],
        created_at: now,
      });

      writeFileAtomicSecure(files.memoryPath, restoreContent, this.paths.groupsDir);
      writeFileAtomicSecure(files.groupJsonPath, nextGroupJson, this.paths.groupsDir);
      this.db
        .prepare(`
          INSERT INTO group_memory_revisions
            (revision_id, group_id, file_kind, operation, prev_sha256, next_sha256, prev_content, next_content, actor_role, actor_origin, actor_conversation_id, summary, created_at)
          VALUES (?, ?, 'MEMORY', 'undo', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          undoRevId,
          groupRow.group_id,
          currentSha,
          restoreSha,
          currentDisk,
          restoreContent,
          ctx.callerRole,
          ctx.origin,
          ctx.conversationId,
          `Undo group revision ${targetRev.revision_id}`,
          now
        );
      this.db.prepare('UPDATE groups SET revision = ?, updated_at = ? WHERE group_id = ?').run(nextRev, monoNow, groupRow.group_id);
      this.#recordCommittedFsTxnInTx(txId, groupRow.group_id, 'group_memory_undo', now);
      this.db.exec('COMMIT;');
      this.#removeFsTxnJournal(journalPath);
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      this.#compensateOrThrow(journalPath, groupRow.group_id, groupRow.slug, err);
    }

    return {
      status: 'UNDONE',
      group_id: groupRow.group_id,
      slug: groupRow.slug,
      undone_revision_id: targetRev.revision_id,
      undo_revision_id: undoRevId,
      restored_sha256: restoreSha,
    };
  }
}
