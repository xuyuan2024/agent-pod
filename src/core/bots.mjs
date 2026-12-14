import { mkdirSync, renameSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './crypto.mjs';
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

function writeBotJson(dataPaths, botRow) {
  const files = resolveBotFiles(dataPaths, botRow.slug);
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
    created_at: botRow.created_at,
    updated_at: botRow.updated_at,
  };
  writeFileAtomicSecure(files.botJsonPath, JSON.stringify(manifest, null, 2) + '\n', dataPaths.botsDir);
}

export class BotManager {
  constructor(hub) {
    this.hub = hub;
  }

  get db() {
    return this.hub.db;
  }

  get paths() {
    return this.hub.paths;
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

    // P2-01: Non-owner conversations viewing a `personal_global` Bot ONLY receive metadata & public_summary —
    // NEVER raw SOUL.md, MEMORY.md, learned_facts, or memory_revisions!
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
    if (!['readonly', 'scoped_write', 'workspace_write'].includes(writePolicyMax)) {
      throw Object.assign(new Error(`Invalid write_policy_max: ${writePolicyMax}`), { code: 'INVALID_PARAMS' });
    }
    if (writePolicyMax !== 'readonly' && ctx.callerRole !== 'local_admin') {
      throw Object.assign(
        new Error('FORBIDDEN_WRITE_POLICY: Phase 2 MCP Bot creation enforces write_policy_max="readonly"'),
        { code: 'FORBIDDEN_WRITE_POLICY' }
      );
    }

    // P0-02: Only local_admin may grant USER.md sections! MCP callers CANNOT self-grant USER.md access.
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

    let createdBotDir = false;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const existingRow = this.db.prepare('SELECT 1 FROM bots WHERE slug = ?').get(slug);
      assertPathNoSymlink(files.botDir);
      if (existingRow || lstatOrNull(files.botDir) !== null) {
        throw Object.assign(new Error(`BOT_ALREADY_EXISTS: ${slug} already exists`), {
          code: 'BOT_ALREADY_EXISTS',
        });
      }

      this.db
        .prepare(`
          INSERT INTO bots
            (bot_id, slug, display_name, provider, status, owner_conversation_id, visibility, write_policy_max, granted_user_sections_json, allowed_user_sections_json, public_summary_markdown, allow_cross_bot_ask, revision, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `)
        .run(
          botId,
          slug,
          displayName,
          provider,
          ownerConvId,
          visibility,
          writePolicyMax,
          JSON.stringify(grantedUserSections),
          JSON.stringify(allowedUserSections),
          publicSummary,
          allowCrossBotAsk,
          now,
          now
        );

      mkdirSync(files.botDir, { recursive: false, mode: 0o700 });
      createdBotDir = true;
      try { chmodSync(files.botDir, 0o700); } catch {}
      mkdirSync(files.checksDir, { recursive: true, mode: 0o700 });
      mkdirSync(files.skillsDir, { recursive: true, mode: 0o700 });

      writeFileAtomicSecure(files.soulPath, soulContent, this.paths.botsDir);
      writeFileAtomicSecure(files.memoryPath, memoryContent, this.paths.botsDir);
      const createdRow = this.db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
      writeBotJson(this.paths, createdRow);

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

      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      if (createdBotDir) {
        try { rmSync(files.botDir, { recursive: true, force: true }); } catch {}
      }
      throw err;
    }

    return this.getBotDetail({ bot_id: botId }, ctx);
  }

  /**
   * P0-02 & P1-01: Strictly `local_admin`-only USER.md section grant/revocation.
   * Automatically narrows `allowed_user_sections` to remain a subset of `granted_user_sections`
   * and invalidates ALL `ACTIVE` provider_sessions for this Bot whenever grants change!
   */
  grantUserSections({ bot_id, slug, sections = [] }, ctx) {
    if (ctx.callerRole !== 'local_admin') {
      throw Object.assign(new Error('FORBIDDEN_ROLE: only local_admin may grant or revoke USER.md sections'), {
        code: 'FORBIDDEN_ROLE',
      });
    }
    const granted = sanitizeUserSectionList(sections);
    const now = Date.now();
    let botRowId;
    let prevBotJson = null;
    let botFiles = null;
    let wroteBotJson = false;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.resolveBotRow(bot_id || slug);
      botRowId = row.bot_id;
      botFiles = resolveBotFiles(this.paths, row.slug);
      prevBotJson = readFileSafeUtf8(botFiles.botJsonPath, this.paths.botsDir);

      const prevAllowed = parseJsonArraySafe(row.allowed_user_sections_json);
      const nextAllowed = intersectUserSections(prevAllowed, granted);

      this.db
        .prepare(`
          UPDATE bots
          SET granted_user_sections_json = ?,
              allowed_user_sections_json = ?,
              revision = revision + 1,
              updated_at = ?
          WHERE bot_id = ?
        `)
        .run(JSON.stringify(granted), JSON.stringify(nextAllowed), now, row.bot_id);

      // P1-01: Invalidate all ACTIVE sessions bound to this Bot so revoked/changed USER.md sections cannot linger in resumed context!
      this.db
        .prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE member_key = ? AND status = 'ACTIVE'")
        .run(now, row.bot_id);

      const updatedRow = this.db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(row.bot_id);
      writeBotJson(this.paths, updatedRow);
      wroteBotJson = true;

      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      if (wroteBotJson && prevBotJson !== null && botFiles) {
        try { writeFileAtomicSecure(botFiles.botJsonPath, prevBotJson, this.paths.botsDir); } catch {}
      }
      throw err;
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

    let didRenameDir = false;
    let wroteSoul = false;
    let wroteBotJson = false;
    let oldFiles = null;
    let targetFiles = null;
    let prevSoulContent = null;
    let prevBotJsonContent = null;
    let targetBotId = null;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.resolveBotRow(params.bot_id || params.slug);
      targetBotId = row.bot_id;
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
      oldFiles = resolveBotFiles(this.paths, row.slug);
      targetFiles = resolveBotFiles(this.paths, nextSlug);
      prevBotJsonContent = readFileSafeUtf8(oldFiles.botJsonPath, this.paths.botsDir);

      // P1-05: Read & verify SOUL.md SHA-256 INSIDE the BEGIN IMMEDIATE transaction!
      let soulUpdate = null;
      if (params.soul !== undefined) {
        if (ctx.callerRole !== 'local_admin' && ctx.origin !== 'user_request') {
          throw Object.assign(new Error('SOUL_WRITE_FORBIDDEN: only user_request or local_admin may update SOUL.md'), {
            code: 'SOUL_WRITE_FORBIDDEN',
          });
        }
        prevSoulContent = readFileSafeUtf8(oldFiles.soulPath, this.paths.botsDir) || '';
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

      const shouldInvalidateSessions =
        nextProvider !== row.provider ||
        Boolean(soulUpdate) ||
        JSON.stringify(nextAllowedSections) !== row.allowed_user_sections_json ||
        JSON.stringify(nextGrantedSections) !== row.granted_user_sections_json;

      if (isRenaming) {
        assertPathNoSymlink(oldFiles.botDir);
        renameSync(oldFiles.botDir, targetFiles.botDir);
        didRenameDir = true;
        this.db.prepare('UPDATE pinned_items SET bot_slug = ? WHERE bot_id = ?').run(nextSlug, row.bot_id);
        this.db.prepare('UPDATE threads SET owner_slug = ? WHERE bot_id = ?').run(nextSlug, row.bot_id);
        this.db.prepare('UPDATE task_runs SET bot_slug = ? WHERE bot_id = ?').run(nextSlug, row.bot_id);
        // P1-01: Update ALL provider_sessions bound to immutable member_key = bot_id (including multi-member threads!)
        this.db
          .prepare('UPDATE provider_sessions SET bot_slug = ?, updated_at = ? WHERE member_key = ?')
          .run(nextSlug, now, row.bot_id);
      }

      this.db
        .prepare(`
          UPDATE bots
          SET slug = ?, display_name = ?, provider = ?, status = ?, visibility = ?,
              granted_user_sections_json = ?, allowed_user_sections_json = ?,
              public_summary_markdown = ?, allow_cross_bot_ask = ?,
              revision = revision + 1, updated_at = ?
          WHERE bot_id = ?
        `)
        .run(
          nextSlug,
          nextDisplayName,
          nextProvider,
          nextStatus,
          nextVisibility,
          JSON.stringify(nextGrantedSections),
          JSON.stringify(nextAllowedSections),
          nextPublicSummary,
          nextAllowCrossBotAsk,
          now,
          row.bot_id
        );

      if (shouldInvalidateSessions) {
        this.db
          .prepare("UPDATE provider_sessions SET status = 'INVALIDATED', updated_at = ? WHERE member_key = ? AND status = 'ACTIVE'")
          .run(now, row.bot_id);
      }

      if (soulUpdate) {
        writeFileAtomicSecure(targetFiles.soulPath, soulUpdate.nextSoul, this.paths.botsDir);
        wroteSoul = true;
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

      const updatedRow = this.db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(row.bot_id);
      writeBotJson(this.paths, updatedRow);
      wroteBotJson = true;
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      // P1-05: Reverse-order disk rollback compensation so SQLite rollback NEVER leaves disk diverged!
      if (wroteBotJson && prevBotJsonContent !== null && targetFiles) {
        try { writeFileAtomicSecure(targetFiles.botJsonPath, prevBotJsonContent, this.paths.botsDir); } catch {}
      }
      if (wroteSoul && prevSoulContent !== null && targetFiles) {
        try { writeFileAtomicSecure(targetFiles.soulPath, prevSoulContent, this.paths.botsDir); } catch {}
      }
      if (didRenameDir && oldFiles && targetFiles) {
        try { renameSync(targetFiles.botDir, oldFiles.botDir); } catch {}
      }
      throw err;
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
      // P1-06: Task-only source MUST also verify EVERY child run is SUCCEEDED with a valid 64-hex events_sha256!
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

    let wroteDisk = false;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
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

      writeFileAtomicSecure(files.memoryPath, mutation.nextContent, this.paths.botsDir);
      wroteDisk = true;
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
      this.db.prepare('UPDATE bots SET revision = revision + 1, updated_at = ? WHERE bot_id = ?').run(now, botRow.bot_id);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      // P1-05: Rollback disk file if SQLite write/commit failed!
      if (wroteDisk) {
        try { writeFileAtomicSecure(files.memoryPath, mutation.prevContent, this.paths.botsDir); } catch {}
      }
      throw err;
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
    // P2-01: Memory revision history is private to owner or local_admin (NOT readable by non-owner conversations)!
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
    this.assertBotWriteAccess(botRow, ctx);

    // P0-03: STRICTLY allow undoing ONLY managed revisions ('append', 'forget', 'undo') — NEVER 'init' or 'conflict'!
    // And only allow undoing the LATEST managed revision so intermediate managed/human changes cannot be silently bypassed.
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

    // Learned-Facts-only restore content (guarantees ## User Notes byte-for-byte safety even in proposed conflict artifacts!)
    const restoreContent = computeLearnedFactsUndo({
      currentDiskContent: currentDisk,
      targetPrevContent: targetRev.prev_content,
    });

    // P0-03: INDEPENDENTLY enforce BOTH caller `expected_sha256` AND latest managed baseline `latestApplied.next_sha256`!
    // Passing current human-edited disk SHA-256 in `expected_sha256` CANNOT bypass the managed baseline check!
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
    let wroteDisk = false;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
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

      writeFileAtomicSecure(files.memoryPath, restoreContent, this.paths.botsDir);
      wroteDisk = true;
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
      this.db.prepare('UPDATE bots SET revision = revision + 1, updated_at = ? WHERE bot_id = ?').run(now, botRow.bot_id);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      if (wroteDisk) {
        try { writeFileAtomicSecure(files.memoryPath, currentDisk, this.paths.botsDir); } catch {}
      }
      throw err;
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
    writeFileAtomicSecure(userMdPath, nextContent, this.paths.dataRoot);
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

  listInbox({ unread_only = false, limit = 30 } = {}, ctx) {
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
