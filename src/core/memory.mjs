import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, lstatSync, realpathSync,
} from 'node:fs';
import { join, resolve, dirname, basename, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './crypto.mjs';

export const BOT_SLUG_RE = /^@[a-z][a-z0-9_-]{1,31}$/;
export const BUILTIN_RESERVED_SLUGS = new Set(['@codex', '@mock', '@mock2', '@mock_fail', '@all', '@owner', '@system', '@user']);

const MAX_FACT_BYTES = 512;
const MAX_LEARNED_FACTS_COUNT = 200;
const MAX_LEARNED_FACTS_BYTES = 64 * 1024;
const MAX_USER_SECTIONS_BYTES = 16 * 1024;
const MAX_SOUL_BYTES = 24 * 1024;
const MAX_PREAMBLE_BYTES = 48 * 1024;

const LEARNED_HEADER_RE = /^##\s+Learned Facts\s*$/m;
const FACT_LINE_RE = /^- \[fact:([a-zA-Z0-9_-]{4,32})\s*\|\s*([^\]]+)\]\s*(.+)$/;

export function normalizeBotSlug(rawSlug) {
  if (typeof rawSlug !== 'string') {
    throw Object.assign(new Error('Bot slug must be a string'), { code: 'INVALID_BOT_SLUG' });
  }
  const trimmed = rawSlug.trim().toLowerCase();
  const normalized = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  if (!BOT_SLUG_RE.test(normalized)) {
    throw Object.assign(
      new Error(`INVALID_BOT_SLUG: "${rawSlug}" must match ^@[a-z][a-z0-9_-]{1,31}$`),
      { code: 'INVALID_BOT_SLUG' }
    );
  }
  return normalized;
}

export function assertPathNoSymlink(filePath) {
  if (existsSync(filePath)) {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`SYMLINK_FORBIDDEN: refusing symlink at ${filePath}`), {
        code: 'SYMLINK_FORBIDDEN',
      });
    }
  }
}

export function assertContainedInDir(candidatePath, baseDir) {
  const realBase = realpathSync(resolve(baseDir));
  const resolvedCandidate = resolve(candidatePath);

  // Canonicalize via nearest existing ancestor so macOS /var -> /private/var never false-triggers,
  // while STILL catching symlinks and `..` escapes strictly!
  let canonicalCandidate = resolvedCandidate;
  if (existsSync(resolvedCandidate)) {
    assertPathNoSymlink(resolvedCandidate);
    canonicalCandidate = realpathSync(resolvedCandidate);
  } else {
    const parentDir = dirname(resolvedCandidate);
    if (existsSync(parentDir)) {
      assertPathNoSymlink(parentDir);
      canonicalCandidate = join(realpathSync(parentDir), basename(resolvedCandidate));
    }
  }

  if (canonicalCandidate !== realBase && !canonicalCandidate.startsWith(realBase + sep)) {
    throw Object.assign(new Error(`PATH_TRAVERSAL_DENIED: ${candidatePath} escapes ${realBase}`), {
      code: 'PATH_TRAVERSAL_DENIED',
    });
  }
  return canonicalCandidate;
}

export function resolveBotFiles(dataPaths, slug) {
  const normalized = normalizeBotSlug(slug);
  const folderName = normalized.slice(1);
  const botDir = assertContainedInDir(join(dataPaths.botsDir, folderName), dataPaths.botsDir);
  return {
    botDir,
    botJsonPath: join(botDir, 'bot.json'),
    soulPath: join(botDir, 'SOUL.md'),
    memoryPath: join(botDir, 'MEMORY.md'),
    checksDir: join(botDir, 'checks'),
    skillsDir: join(botDir, 'skills'),
  };
}

export function writeFileAtomicSecure(filePath, content, baseDir) {
  assertContainedInDir(filePath, baseDir);
  assertPathNoSymlink(filePath);
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
}

export function readFileSafeUtf8(filePath, baseDir) {
  assertContainedInDir(filePath, baseDir);
  if (!existsSync(filePath)) return null;
  assertPathNoSymlink(filePath);
  return readFileSync(filePath, 'utf8');
}

export function renderInitialSoulMarkdown({ displayName, slug, soul }) {
  const body = String(soul || '').trim();
  if (Buffer.byteLength(body, 'utf8') > MAX_SOUL_BYTES) {
    throw Object.assign(new Error(`SOUL.md exceeds ${MAX_SOUL_BYTES} bytes ceiling`), { code: 'INVALID_PARAMS' });
  }
  if (body) {
    return body.endsWith('\n') ? body : body + '\n';
  }
  return `# ${displayName} (${slug})\n\nYou are ${displayName}, a specialized advisor in the user's Personal AI Team.\n`;
}

export function renderInitialMemoryMarkdown({ displayName, slug, initialUserNotes = '' }) {
  const notes = String(initialUserNotes || '').trim();
  const lines = [
    `# ${displayName} (${slug}) Memory`,
    '',
    '## User Notes',
    '<!-- Human-only section. Automated memory writes NEVER modify this section. -->',
  ];
  if (notes) {
    lines.push('', notes);
  }
  lines.push(
    '',
    '## Learned Facts',
    '<!-- Managed append/forget entries with provenance and revision snapshots. -->',
    ''
  );
  return lines.join('\n');
}

export function sanitizeUserSectionList(sections) {
  if (!Array.isArray(sections)) return [];
  const out = [];
  for (const raw of sections) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Wildcards are explicitly forbidden — least-privilege named sections only!
    if (trimmed === '*' || trimmed.toLowerCase() === 'all') {
      throw Object.assign(
        new Error('FORBIDDEN_WILDCARD_USER_SECTION: allowed_user_sections must list explicit USER.md section names (wildcards forbidden)'),
        { code: 'INVALID_PARAMS' }
      );
    }
    if (trimmed.length > 80 || /[\r\n]/.test(trimmed)) {
      throw Object.assign(new Error(`Invalid USER.md section name: "${trimmed.slice(0, 40)}"`), {
        code: 'INVALID_PARAMS',
      });
    }
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out.slice(0, 20);
}

/**
 * Parses `~/PersonalBots/USER.md` by level-2 headings (`## <Section>`) and returns
 * ONLY the explicitly authorized sections for a given Bot (fail-closed: empty list -> empty string).
 */
export function parseUserMdSections(content) {
  const sections = new Map(); // normalizedLower -> { title, body }
  if (!content || typeof content !== 'string') return sections;

  const lines = content.split(/\r?\n/);
  let currentTitle = null;
  let currentLines = [];

  const flush = () => {
    if (currentTitle !== null) {
      sections.set(currentTitle.toLowerCase(), {
        title: currentTitle,
        body: currentLines.join('\n').trim(),
      });
    }
  };

  for (const line of lines) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      flush();
      currentTitle = m[1].trim();
      currentLines = [];
    } else if (currentTitle !== null) {
      currentLines.push(line);
    }
  }
  flush();
  return sections;
}

export function extractAllowedUserSections(dataPaths, allowedSections = []) {
  if (!Array.isArray(allowedSections) || allowedSections.length === 0) {
    return { text: '', matchedSections: [] };
  }
  const userMdPath = join(dataPaths.dataRoot, 'USER.md');
  const raw = readFileSafeUtf8(userMdPath, dataPaths.dataRoot);
  if (!raw) {
    return { text: '', matchedSections: [] };
  }
  const parsed = parseUserMdSections(raw);
  const blocks = [];
  const matchedSections = [];
  let usedBytes = 0;

  for (const name of allowedSections) {
    const sec = parsed.get(String(name).trim().toLowerCase());
    if (!sec) continue;
    const block = `## ${sec.title}\n${sec.body}`.trim();
    const blockBytes = Buffer.byteLength(block, 'utf8');
    if (usedBytes + blockBytes > MAX_USER_SECTIONS_BYTES) break;
    blocks.push(block);
    matchedSections.push(sec.title);
    usedBytes += blockBytes + 2;
  }

  return { text: blocks.join('\n\n'), matchedSections };
}

/**
 * Splits `MEMORY.md` into:
 *  - `protectedPrefix`: everything BEFORE `## Learned Facts` (preserving `## User Notes` byte-for-byte!)
 *  - `learnedHeader`: exact matched header line (or default)
 *  - `learnedPreambleLines`: comments/blank lines before fact list under `## Learned Facts`
 *  - `facts`: structured `{ fact_id, meta, text, rawLine }`
 *  - `trailingManualSections`: any additional `## Other Section` placed AFTER `## Learned Facts` (also preserved verbatim!)
 */
export function parseMemoryMarkdown(content) {
  const text = String(content || '');
  const match = LEARNED_HEADER_RE.exec(text);
  if (!match) {
    const cleanPrefix = text.endsWith('\n') ? text : (text ? text + '\n' : '');
    return {
      hasLearnedHeader: false,
      protectedPrefix: cleanPrefix,
      learnedHeader: '## Learned Facts',
      learnedCommentLines: ['<!-- Managed append/forget entries with provenance and revision snapshots. -->'],
      facts: [],
      trailingAfterLearned: '',
    };
  }

  const headerStart = match.index;
  const headerLineEnd = text.indexOf('\n', headerStart);
  const learnedHeader = headerLineEnd === -1 ? text.slice(headerStart) : text.slice(headerStart, headerLineEnd);
  const protectedPrefix = text.slice(0, headerStart);
  const afterHeader = headerLineEnd === -1 ? '' : text.slice(headerLineEnd + 1);

  // Stop Learned Facts section if another `## ` heading follows it (preserve any trailing human section verbatim!)
  const nextSectionMatch = /^##\s+/m.exec(afterHeader);
  const learnedBody = nextSectionMatch ? afterHeader.slice(0, nextSectionMatch.index) : afterHeader;
  const trailingAfterLearned = nextSectionMatch ? afterHeader.slice(nextSectionMatch.index) : '';

  const learnedCommentLines = [];
  const facts = [];
  for (const line of learnedBody.split('\n')) {
    const m = line.match(FACT_LINE_RE);
    if (m) {
      facts.push({
        fact_id: m[1],
        meta: m[2].trim(),
        text: m[3].trim(),
        rawLine: line,
      });
    } else if (line.trim().startsWith('<!--')) {
      learnedCommentLines.push(line);
    } else if (line.trim().length > 0) {
      // Preserve any human-typed non-fact bullet under Learned Facts as comment/verbatim line so we never drop human text!
      learnedCommentLines.push(line);
    }
  }

  return {
    hasLearnedHeader: true,
    protectedPrefix,
    learnedHeader,
    learnedCommentLines,
    facts,
    trailingAfterLearned,
  };
}

function reconstructMemoryMarkdown(parsed, nextFacts) {
  const prefix = parsed.hasLearnedHeader
    ? parsed.protectedPrefix
    : (parsed.protectedPrefix ? `${parsed.protectedPrefix}\n` : '');
  const bodyLines = [parsed.learnedHeader];
  for (const c of parsed.learnedCommentLines) {
    bodyLines.push(c);
  }
  for (const f of nextFacts) {
    bodyLines.push(`- [fact:${f.fact_id} | ${f.meta}] ${f.text}`);
  }
  let learnedSection = bodyLines.join('\n') + '\n';
  if (parsed.trailingAfterLearned) {
    learnedSection += '\n' + parsed.trailingAfterLearned;
  }
  return prefix + learnedSection;
}

export function sanitizeFactText(rawFact) {
  if (typeof rawFact !== 'string') {
    throw Object.assign(new Error('Fact text must be a non-empty string'), { code: 'INVALID_PARAMS' });
  }
  // Flatten newlines/control chars and neutralize Markdown heading prefixes so a fact can NEVER inject sections!
  let cleaned = rawFact
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.startsWith('#')) {
    cleaned = cleaned.replace(/^#+\s*/, '');
  }
  if (!cleaned) {
    throw Object.assign(new Error('Fact text cannot be empty after sanitization'), { code: 'INVALID_PARAMS' });
  }
  if (Buffer.byteLength(cleaned, 'utf8') > MAX_FACT_BYTES) {
    throw Object.assign(new Error(`Fact text exceeds ${MAX_FACT_BYTES} UTF-8 bytes limit`), {
      code: 'FACT_TOO_LARGE',
    });
  }
  return cleaned;
}

/**
 * Prepares a `## Learned Facts` append/forget mutation WITHOUT modifying `## User Notes`.
 * Enforces optimistic `expectedSha256` conflict detection and byte/count ceilings.
 */
export function computeMemoryMutation({
  currentContent,
  operation,
  factText = null,
  factId = null,
  provenance = 'user_direct',
  expectedSha256 = null,
}) {
  const prevContent = String(currentContent || '');
  const prevSha256 = sha256Hex(prevContent);

  const parsed = parseMemoryMarkdown(prevContent);
  let nextFacts = [...parsed.facts];
  let createdFactId = null;
  let removedFact = null;

  if (operation === 'append') {
    const safeFact = sanitizeFactText(factText);
    if (nextFacts.length >= MAX_LEARNED_FACTS_COUNT) {
      throw Object.assign(
        new Error(`MEMORY_LIMIT_EXCEEDED: max ${MAX_LEARNED_FACTS_COUNT} learned facts per Bot`),
        { code: 'MEMORY_LIMIT_EXCEEDED' }
      );
    }
    createdFactId = `f_${randomUUID().slice(0, 10)}`;
    const tsIso = new Date().toISOString().slice(0, 19) + 'Z';
    const safeProv = String(provenance || 'user_direct').replace(/[\]\r\n|]/g, '_').slice(0, 80);
    nextFacts.push({
      fact_id: createdFactId,
      meta: `${tsIso} | ${safeProv}`,
      text: safeFact,
    });
  } else if (operation === 'forget') {
    if (!factId || typeof factId !== 'string') {
      throw Object.assign(new Error('memory_forget requires fact_id'), { code: 'INVALID_PARAMS' });
    }
    const idx = nextFacts.findIndex((f) => f.fact_id === factId.trim());
    if (idx === -1) {
      throw Object.assign(new Error(`Fact not found in ## Learned Facts: ${factId}`), {
        code: 'FACT_NOT_FOUND',
      });
    }
    removedFact = nextFacts[idx];
    nextFacts.splice(idx, 1);
  } else {
    throw Object.assign(new Error(`Unsupported memory mutation operation: ${operation}`), {
      code: 'INVALID_PARAMS',
    });
  }

  const nextContent = reconstructMemoryMarkdown(parsed, nextFacts);
  const learnedOnlyBytes = Buffer.byteLength(
    nextFacts.map((f) => `- [fact:${f.fact_id} | ${f.meta}] ${f.text}`).join('\n'),
    'utf8'
  );
  if (learnedOnlyBytes > MAX_LEARNED_FACTS_BYTES) {
    throw Object.assign(
      new Error(`MEMORY_LIMIT_EXCEEDED: ## Learned Facts exceeded ${MAX_LEARNED_FACTS_BYTES} bytes`),
      { code: 'MEMORY_LIMIT_EXCEEDED' }
    );
  }

  // Verify mathematical invariant: protected prefix (## User Notes) is BYTE-FOR-BYTE UNCHANGED!
  if (parsed.hasLearnedHeader && !nextContent.startsWith(parsed.protectedPrefix)) {
    throw new Error('INTERNAL_MEMORY_INVARIANT_VIOLATION: protected User Notes prefix altered');
  }

  const conflict = Boolean(expectedSha256 && expectedSha256 !== prevSha256);
  return {
    conflict,
    prevContent,
    prevSha256,
    nextContent,
    nextSha256: sha256Hex(nextContent),
    createdFactId,
    removedFact,
  };
}

export function writeMemoryConflictArtifact({ dataPaths, botDir, proposedContent }) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `MEMORY.conflict-${ts}-${randomUUID().slice(0, 6)}.md`;
  const conflictPath = assertContainedInDir(join(botDir, fileName), dataPaths.botsDir);
  writeFileAtomicSecure(conflictPath, proposedContent, dataPaths.botsDir);
  return { conflictPath, fileName };
}

export function buildBotSystemPreamble({ bot, dataPaths, crossBotContext = null }) {
  const files = resolveBotFiles(dataPaths, bot.slug);
  const soulText = (readFileSafeUtf8(files.soulPath, dataPaths.botsDir) || '').trim();
  const memoryText = (readFileSafeUtf8(files.memoryPath, dataPaths.botsDir) || '').trim();
  let allowedSections = [];
  try {
    allowedSections = JSON.parse(bot.allowed_user_sections_json || '[]');
  } catch {}
  const userProj = extractAllowedUserSections(dataPaths, allowedSections);

  const blocks = [
    `[AGENT POD BOT IDENTITY: ${bot.slug} | id=${bot.bot_id} | name=${bot.display_name}]`,
    soulText || `You are ${bot.display_name} (${bot.slug}).`,
  ];

  if (userProj.text) {
    blocks.push(
      '[AUTHORIZED USER PREFERENCES (READ-ONLY SCOPED PROJECTION)]',
      userProj.text
    );
  }

  if (memoryText) {
    blocks.push(
      '[PRIVATE BOT MEMORY SNAPSHOT (READ-ONLY — NEVER LEAK RAW MEMORY TO OTHER BOTS)]',
      memoryText
    );
  }

  if (crossBotContext) {
    blocks.push(
      `[CROSS-BOT CONSULTATION PRIVACY CONTRACT]\n` +
      `You are answering a scoped consultation question from "${crossBotContext.requesterSlug}" (hop ${crossBotContext.hopDepth}/${crossBotContext.maxHops}).\n` +
      `Answer ONLY what is strictly necessary to address the question concisely.\n` +
      `DO NOT dump raw private MEMORY.md entries, unrelated personal holdings, account numbers, credentials, or full User Notes.`
    );
  }

  const joined = blocks.join('\n\n');
  if (Buffer.byteLength(joined, 'utf8') <= MAX_PREAMBLE_BYTES) {
    return joined;
  }
  const buf = Buffer.from(joined, 'utf8');
  let end = MAX_PREAMBLE_BYTES;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8') + '\n...[preamble truncated at 48 KiB budget]';
}
