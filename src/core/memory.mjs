import {
  constants,
  openSync,
  fstatSync,
  readSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  unlinkSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import { join, resolve, relative, dirname, sep, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './crypto.mjs';
import {
  IS_WIN,
  canonicalPath,
  isSubpathOrEqual,
  fchmodSafe,
  renameSyncWithRetry,
  isWindowsReservedBasename,
} from './platform.mjs';

export const BOT_SLUG_RE = /^@[a-z][a-z0-9_-]{1,31}$/;
export const BUILTIN_RESERVED_SLUGS = new Set([
  '@antigravity',
  '@codex',
  '@omp',
  '@qoder',
  '@codebuddy',
  '@opencode',
  '@mock',
  '@mock2',
  '@mock_fail',
  '@mock_rw',
  '@all',
  '@owner',
  '@system',
  '@user',
  '@coordinator',
]);

const MAX_FACT_BYTES = 512;
const MAX_LEARNED_FACTS_COUNT = 200;
const MAX_LEARNED_FACTS_BYTES = 64 * 1024;
const MAX_USER_SECTIONS_BYTES = 16 * 1024;
const MAX_SOUL_BYTES = 24 * 1024;
const MAX_PUBLIC_SUMMARY_BYTES = 8 * 1024;
const MAX_PREAMBLE_BYTES = 48 * 1024;
const MAX_READ_FILE_BYTES = 1024 * 1024;

const FACT_LINE_RE = /^- \[fact:([a-zA-Z0-9_-]{4,32})\s*\|\s*([^\]]+)\]\s*(.+)$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;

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
  if (IS_WIN && isWindowsReservedBasename(normalized.slice(1))) {
    throw Object.assign(
      new Error(`INVALID_BOT_SLUG: "${normalized}" uses a reserved Windows device name`),
      { code: 'INVALID_BOT_SLUG' }
    );
  }
  return normalized;
}

export function lstatOrNull(filePath) {
  try {
    return lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function assertPathNoSymlink(filePath) {
  const st = lstatOrNull(filePath);
  if (st && st.isSymbolicLink()) {
    throw Object.assign(new Error(`SYMLINK_FORBIDDEN: refusing symlink at ${filePath}`), {
      code: 'SYMLINK_FORBIDDEN',
    });
  }
}

/**
 * Strict segment-by-segment containment & symlink verification (P1-04):
 * - Uses `lstatSync` (NEVER `existsSync`) so live AND dangling symlinks at any intermediate or leaf segment are caught!
 * - Canonicalizes `baseDir` via `realpathSync`, verifies every path component below `realBase` is non-symlink.
 */
export function assertContainedInDir(candidatePath, baseDir) {
  const rawBase = resolve(baseDir);
  realpathSync(rawBase);
  const realBase = canonicalPath(rawBase);
  const baseSt = lstatSync(realBase);
  if (!baseSt.isDirectory() || baseSt.isSymbolicLink()) {
    throw Object.assign(new Error(`PATH_TRAVERSAL_DENIED: invalid baseDir ${baseDir}`), {
      code: 'PATH_TRAVERSAL_DENIED',
    });
  }

  const resolvedCandidate = resolve(candidatePath);
  let rel;
  if (isSubpathOrEqual(resolvedCandidate, realBase)) {
    rel = relative(realBase, resolvedCandidate);
  } else if (isSubpathOrEqual(resolvedCandidate, rawBase)) {
    rel = relative(rawBase, resolvedCandidate);
  } else {
    throw Object.assign(new Error(`PATH_TRAVERSAL_DENIED: ${candidatePath} escapes ${realBase}`), {
      code: 'PATH_TRAVERSAL_DENIED',
    });
  }

  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw Object.assign(new Error(`PATH_TRAVERSAL_DENIED: ${candidatePath} escapes ${realBase}`), {
      code: 'PATH_TRAVERSAL_DENIED',
    });
  }

  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  let cur = realBase;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '.' || seg === '..') {
      throw Object.assign(new Error(`PATH_TRAVERSAL_DENIED: invalid path segment in ${candidatePath}`), {
        code: 'PATH_TRAVERSAL_DENIED',
      });
    }
    cur = join(cur, seg);
    const st = lstatOrNull(cur);
    if (st) {
      if (st.isSymbolicLink()) {
        throw Object.assign(new Error(`SYMLINK_FORBIDDEN: refusing symlink at ${cur}`), {
          code: 'SYMLINK_FORBIDDEN',
        });
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw Object.assign(new Error(`PATH_TRAVERSAL_DENIED: non-directory ancestor ${cur}`), {
          code: 'PATH_TRAVERSAL_DENIED',
        });
      }
    }
  }

  if (!isSubpathOrEqual(cur, realBase)) {
    throw Object.assign(new Error(`PATH_TRAVERSAL_DENIED: ${candidatePath} escapes ${realBase}`), {
      code: 'PATH_TRAVERSAL_DENIED',
    });
  }

  const leafSt = lstatOrNull(cur);
  if (leafSt) {
    const realLeaf = canonicalPath(cur);
    if (!isSubpathOrEqual(realLeaf, realBase)) {
      throw Object.assign(new Error(`PATH_TRAVERSAL_DENIED: resolved path ${realLeaf} escapes ${realBase}`), {
        code: 'PATH_TRAVERSAL_DENIED',
      });
    }
  }

  return cur;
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

export function fsyncDirSafe(dirPath) {
  if (IS_WIN) return;
  let dfd = null;
  try {
    const dirFlags = constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0);
    dfd = openSync(dirPath, dirFlags);
    fsyncSync(dfd);
  } catch (err) {
    if (!['EINVAL', 'EBADF', 'ENOTSUP', 'EROFS', 'EACCES', 'EISDIR', 'EPERM'].includes(err?.code)) {
      throw err;
    }
  } finally {
    if (dfd !== null) {
      try { closeSync(dfd); } catch {}
    }
  }
}

/**
 * Atomic file replacement using O_CREAT | O_EXCL | O_NOFOLLOW temp descriptor + fchmodSync + fsyncSync + parent-dir fsyncSync.
 * Zero post-rename path-based chmodSync!
 */
export function writeFileAtomicSecure(filePath, content, baseDir) {
  const safePath = assertContainedInDir(filePath, baseDir);
  const parentDir = assertContainedInDir(dirname(safePath), baseDir);
  assertPathNoSymlink(safePath);

  const tmp = `${safePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  assertContainedInDir(tmp, baseDir);
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW || 0);

  let fd = null;
  try {
    fd = openSync(tmp, flags, 0o600);
    const buf = Buffer.from(String(content), 'utf8');
    writeFileSync(fd, buf);
    fchmodSafe(fd, 0o600);
    try {
      fsyncSync(fd);
    } catch (syncErr) {
      // Only ignore non-fsyncable virtual FS errors; propagate real I/O or ENOSPC durability failures!
      if (!['EINVAL', 'ENOTSUP', 'EROFS'].includes(syncErr?.code)) {
        throw syncErr;
      }
    }
    closeSync(fd);
    fd = null;

    assertPathNoSymlink(safePath);
    renameSyncWithRetry(tmp, safePath);
    fsyncDirSafe(parentDir);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmp); } catch {}
    if (err?.code === 'ELOOP') {
      throw Object.assign(new Error(`SYMLINK_FORBIDDEN: O_NOFOLLOW blocked ${safePath}`), {
        code: 'SYMLINK_FORBIDDEN',
      });
    }
    throw err;
  }
}

/**
 * Safe O_NOFOLLOW + fstatSync regular-file read eliminating lstat-to-open TOCTOU.
 */
export function readFileSafeUtf8(filePath, baseDir) {
  const safePath = assertContainedInDir(filePath, baseDir);
  let fd = null;
  try {
    fd = openSync(safePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw Object.assign(new Error(`INVALID_FILE_TYPE: ${safePath} is not a regular file`), {
        code: 'INVALID_FILE_TYPE',
      });
    }
    if (st.size > MAX_READ_FILE_BYTES) {
      throw Object.assign(new Error(`FILE_TOO_LARGE: ${safePath} exceeds ${MAX_READ_FILE_BYTES} bytes`), {
        code: 'FILE_TOO_LARGE',
      });
    }
    const buf = Buffer.allocUnsafe(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString('utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ELOOP') {
      throw Object.assign(new Error(`SYMLINK_FORBIDDEN: O_NOFOLLOW blocked symlink at ${safePath}`), {
        code: 'SYMLINK_FORBIDDEN',
      });
    }
    throw err;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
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

export function sanitizePublicSummary(rawSummary) {
  const body = String(rawSummary || '').trim();
  if (Buffer.byteLength(body, 'utf8') > MAX_PUBLIC_SUMMARY_BYTES) {
    throw Object.assign(new Error(`public_summary exceeds ${MAX_PUBLIC_SUMMARY_BYTES} bytes ceiling`), {
      code: 'INVALID_PARAMS',
    });
  }
  return body;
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
  const seenLower = new Set();
  for (const raw of sections) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed === '*' || trimmed.toLowerCase() === 'all') {
      throw Object.assign(
        new Error('FORBIDDEN_WILDCARD_USER_SECTION: USER.md section lists must use explicit names (wildcards forbidden)'),
        { code: 'INVALID_PARAMS' }
      );
    }
    if (trimmed.length > 80 || /[\r\n]/.test(trimmed)) {
      throw Object.assign(new Error(`Invalid USER.md section name: "${trimmed.slice(0, 40)}"`), {
        code: 'INVALID_PARAMS',
      });
    }
    const lower = trimmed.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      out.push(trimmed);
    }
  }
  return out.slice(0, 20);
}

export function intersectUserSections(allowedSections = [], grantedSections = []) {
  const grantedMap = new Map();
  for (const g of grantedSections) {
    if (typeof g === 'string' && g.trim()) {
      grantedMap.set(g.trim().toLowerCase(), g.trim());
    }
  }
  const effective = [];
  const seen = new Set();
  for (const a of allowedSections) {
    if (typeof a !== 'string' || !a.trim()) continue;
    const lower = a.trim().toLowerCase();
    if (grantedMap.has(lower) && !seen.has(lower)) {
      seen.add(lower);
      effective.push(grantedMap.get(lower));
    }
  }
  return effective;
}

function updateFenceState(line, activeFence) {
  if (!activeFence) {
    const m = line.match(FENCE_OPEN_RE);
    if (m) {
      const marker = m[1];
      return { char: marker[0], len: marker.length };
    }
    return null;
  }
  const closeRe = new RegExp(`^[ ]{0,3}${activeFence.char}{${activeFence.len},}[ \\t]*$`);
  if (closeRe.test(line)) {
    return null;
  }
  return activeFence;
}

/**
 * Fail-closed `USER.md` parser (P0-02):
 * - Ignores `##` lines inside fenced code blocks.
 * - Rejects ambiguous indented `##` headings, empty `##` headings, or duplicate section titles (`MALFORMED_USER_MD`).
 */
export function parseUserMdSections(content) {
  const sections = new Map(); // normalizedLower -> { title, body }
  if (!content || typeof content !== 'string') return sections;

  const lines = content.split(/\r?\n/);
  let currentTitle = null;
  let currentLines = [];
  let activeFence = null;

  const flush = () => {
    if (currentTitle !== null) {
      sections.set(currentTitle.toLowerCase(), {
        title: currentTitle,
        body: currentLines.join('\n').trim(),
      });
    }
  };

  for (const line of lines) {
    const nextFence = updateFenceState(line, activeFence);
    if (activeFence !== null || nextFence !== null) {
      if (currentTitle !== null) currentLines.push(line);
      activeFence = nextFence;
      continue;
    }

    if (/^[ \t]+##(?:\s+|$)/.test(line)) {
      throw Object.assign(
        new Error(`MALFORMED_USER_MD: ambiguous indented level-2 heading "${line.trim().slice(0, 60)}"`),
        { code: 'MALFORMED_USER_MD' }
      );
    }
    if (/^##\s*$/.test(line)) {
      throw Object.assign(new Error('MALFORMED_USER_MD: empty ## section heading'), {
        code: 'MALFORMED_USER_MD',
      });
    }

    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      flush();
      const title = m[1].trim();
      const key = title.toLowerCase();
      if (sections.has(key)) {
        throw Object.assign(new Error(`MALFORMED_USER_MD: duplicate ## section heading "${title}"`), {
          code: 'MALFORMED_USER_MD',
        });
      }
      currentTitle = title;
      currentLines = [];
    } else if (currentTitle !== null) {
      currentLines.push(line);
    }
  }
  flush();
  return sections;
}

export function extractAllowedUserSections(dataPaths, allowedSections = [], grantedSections = []) {
  const effectiveSections = intersectUserSections(allowedSections, grantedSections);
  if (effectiveSections.length === 0) {
    return { text: '', matchedSections: [] };
  }
  const userMdPath = join(dataPaths.dataRoot, 'USER.md');
  const raw = readFileSafeUtf8(userMdPath, dataPaths.dataRoot);
  if (!raw) {
    return { text: '', matchedSections: [] };
  }
  // Fail-closed: malformed/ambiguous USER.md throws MALFORMED_USER_MD instead of risking section bleed!
  const parsed = parseUserMdSections(raw);
  const blocks = [];
  const matchedSections = [];
  let usedBytes = 0;

  for (const name of effectiveSections) {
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
 * Single-pass fence-aware `MEMORY.md` parser (F-04 / P2-02):
 * - Tracks Markdown fenced code blocks (``` / ~~~) continuously across BOTH headings AND learned-fact lines!
 * - Fake `- [fact:...]` or `## Learned Facts` lines inside fenced code blocks stay verbatim `{ kind: 'raw' }`
 *   in their exact original positions and NEVER get parsed, deleted, or moved outside the code fence!
 * - Rejects duplicate or indented `## Learned Facts` headings outside fences (`MALFORMED_MEMORY_STRUCTURE`).
 * - Slices `protectedPrefix` and `trailingAfterLearned` directly from original bytes (`## User Notes` byte-for-byte!).
 */
export function parseMemoryMarkdown(content) {
  const text = String(content || '');
  const defaultEol = text.includes('\r\n') ? '\r\n' : '\n';
  const linesMeta = [];
  const headings = [];
  let activeFence = null;
  let pos = 0;

  while (pos < text.length || (pos === 0 && text.length === 0)) {
    const nl = text.indexOf('\n', pos);
    const hasNl = nl !== -1;
    const hasCr = hasNl && nl > pos && text[nl - 1] === '\r';
    const contentEnd = hasNl ? (hasCr ? nl - 1 : nl) : text.length;
    const lineNoCr = text.slice(pos, contentEnd);
    const lineEol = hasNl ? (hasCr ? '\r\n' : '\n') : '';

    const wasInFence = activeFence !== null;
    const nextFence = updateFenceState(lineNoCr, activeFence);
    const isFenceBoundary = (!wasInFence && nextFence !== null) || (wasInFence && nextFence === null);
    const inFenceOrBoundary = wasInFence || isFenceBoundary;

    if (!inFenceOrBoundary) {
      if (/^[ \t]+##\s+Learned Facts\s*$/i.test(lineNoCr)) {
        throw Object.assign(
          new Error('MALFORMED_MEMORY_STRUCTURE: ambiguous indented ## Learned Facts heading'),
          { code: 'MALFORMED_MEMORY_STRUCTURE' }
        );
      }
      const m = lineNoCr.match(/^##\s+(.+?)\s*$/);
      if (m) {
        headings.push({
          title: m[1].trim(),
          rawLine: lineNoCr,
          lineEol,
          start: pos,
          afterLine: hasNl ? nl + 1 : text.length,
          lineIndex: linesMeta.length,
        });
      }
    }

    linesMeta.push({
      text: lineNoCr,
      lineEol,
      start: pos,
      inFenceOrBoundary,
    });
    activeFence = nextFence;

    if (!hasNl) break;
    pos = nl + 1;
  }

  const learnedMatches = headings.filter((h) => h.title.toLowerCase() === 'learned facts');
  if (learnedMatches.length > 1) {
    throw Object.assign(
      new Error(`MALFORMED_MEMORY_STRUCTURE: found ${learnedMatches.length} "## Learned Facts" headings outside code fences`),
      { code: 'MALFORMED_MEMORY_STRUCTURE' }
    );
  }

  if (learnedMatches.length === 0) {
    const cleanPrefix = text.endsWith('\n') ? text : (text ? text + defaultEol : '');
    return {
      eol: defaultEol,
      hasLearnedHeader: false,
      protectedPrefix: cleanPrefix,
      learnedStart: text.length,
      learnedEnd: text.length,
      learnedRawSlice: '',
      learnedHeader: '## Learned Facts',
      learnedHeaderEol: defaultEol,
      learnedTokens: [
        {
          kind: 'raw',
          line: '<!-- Managed append/forget entries with provenance and revision snapshots. -->',
          lineEol: defaultEol,
        },
      ],
      facts: [],
      trailingAfterLearned: '',
    };
  }

  const lh = learnedMatches[0];
  const lhIdx = headings.indexOf(lh);
  const nextHeading = lhIdx + 1 < headings.length ? headings[lhIdx + 1] : null;

  const protectedPrefix = text.slice(0, lh.start);
  const learnedEnd = nextHeading ? nextHeading.start : text.length;
  const learnedRawSlice = text.slice(lh.start, learnedEnd);
  const trailingAfterLearned = nextHeading ? text.slice(nextHeading.start) : '';
  const bodyStartIdx = lh.lineIndex + 1;
  const bodyEndIdx = nextHeading ? nextHeading.lineIndex : linesMeta.length;

  const learnedTokens = [];
  const facts = [];
  for (let i = bodyStartIdx; i < bodyEndIdx; i++) {
    const entry = linesMeta[i];
    if (!entry.inFenceOrBoundary) {
      const m = entry.text.match(FACT_LINE_RE);
      if (m) {
        const factObj = {
          fact_id: m[1],
          meta: m[2].trim(),
          text: m[3].trim(),
          rawLine: entry.text,
          lineEol: entry.lineEol,
        };
        facts.push(factObj);
        learnedTokens.push({ kind: 'fact', fact: factObj, lineEol: entry.lineEol });
        continue;
      }
    }
    learnedTokens.push({ kind: 'raw', line: entry.text, lineEol: entry.lineEol });
  }

  return {
    eol: defaultEol,
    hasLearnedHeader: true,
    protectedPrefix,
    learnedStart: lh.start,
    learnedEnd,
    learnedRawSlice,
    learnedHeader: lh.rawLine,
    learnedHeaderEol: lh.lineEol,
    learnedTokens,
    facts,
    trailingAfterLearned,
  };
}

function formatFactLine(f) {
  return f.rawLine ?? `- [fact:${f.fact_id} | ${f.meta}] ${f.text}`;
}

/**
 * Reconstructs `## Learned Facts` preserving EXACT per-line line endings (LF, CRLF, mixed, or no EOF newline!),
 * exact raw whitespace on existing facts, AND exact positions of all raw lines & fenced code blocks!
 */
function reconstructMemoryMarkdown(parsed, nextFacts) {
  const defaultEol = parsed.eol || '\n';
  const prefix = parsed.hasLearnedHeader
    ? parsed.protectedPrefix
    : (parsed.protectedPrefix ? `${parsed.protectedPrefix}${defaultEol}` : '');

  const nextById = new Map(nextFacts.map((f) => [f.fact_id, f]));
  const emittedIds = new Set();
  const pieces = [
    { text: parsed.learnedHeader, eol: parsed.learnedHeaderEol },
  ];

  for (const tok of parsed.learnedTokens) {
    if (tok.kind === 'raw') {
      pieces.push({ text: tok.line, eol: tok.lineEol });
    } else if (tok.kind === 'fact') {
      const kept = nextById.get(tok.fact.fact_id);
      if (kept && !emittedIds.has(kept.fact_id)) {
        pieces.push({ text: formatFactLine(kept), eol: tok.lineEol });
        emittedIds.add(kept.fact_id);
      }
    }
  }

  const remaining = nextFacts.filter((f) => !emittedIds.has(f.fact_id));
  if (remaining.length > 0) {
    let insertAt = pieces.length;
    if (parsed.trailingAfterLearned) {
      while (insertAt > 1 && pieces[insertAt - 1].text === '') {
        insertAt -= 1;
      }
    }
    // Ensure line preceding newly inserted facts terminates with a newline
    if (insertAt > 0 && pieces[insertAt - 1].eol === '') {
      pieces[insertAt - 1] = { ...pieces[insertAt - 1], eol: defaultEol };
    }
    const newPieces = remaining.map((f) => ({ text: formatFactLine(f), eol: defaultEol }));
    pieces.splice(insertAt, 0, ...newPieces);
  }

  const learnedSection = pieces.map((p) => p.text + p.eol).join('');
  return prefix + learnedSection + parsed.trailingAfterLearned;
}

export function sanitizeFactText(rawFact) {
  if (typeof rawFact !== 'string') {
    throw Object.assign(new Error('Fact text must be a non-empty string'), { code: 'INVALID_PARAMS' });
  }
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

  // Mathematical invariant: protected prefix (## User Notes) and trailing sections are BYTE-FOR-BYTE UNCHANGED!
  if (parsed.hasLearnedHeader && !nextContent.startsWith(parsed.protectedPrefix)) {
    throw new Error('INTERNAL_MEMORY_INVARIANT_VIOLATION: protected User Notes prefix altered');
  }
  if (parsed.trailingAfterLearned && !nextContent.endsWith(parsed.trailingAfterLearned)) {
    throw new Error('INTERNAL_MEMORY_INVARIANT_VIOLATION: trailing manual section altered');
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

/**
 * Exact byte-for-byte Learned-Facts-only Undo (P0-03 & F-04):
 * Restores the EXACT raw `## Learned Facts` byte slice from `targetPrevContent` (preserving mixed LF/CRLF,
 * presence/absence of trailing EOF newline, non-canonical fact whitespace, and exact fact positions before/after
 * fenced code blocks!) while preserving current disk `## User Notes` and trailing sections BYTE-FOR-BYTE!
 */
export function computeLearnedFactsUndo({ currentDiskContent, targetPrevContent }) {
  const currentParsed = parseMemoryMarkdown(String(currentDiskContent || ''));
  const targetParsed = parseMemoryMarkdown(String(targetPrevContent || ''));

  let restored;
  if (targetParsed.hasLearnedHeader) {
    const prefix = currentParsed.hasLearnedHeader
      ? currentParsed.protectedPrefix
      : (currentParsed.protectedPrefix ? `${currentParsed.protectedPrefix}${currentParsed.eol}` : '');
    restored = prefix + targetParsed.learnedRawSlice + currentParsed.trailingAfterLearned;
  } else {
    // Target prior state had no `## Learned Facts` section yet -> restore current disk protected prefix + trailing sections verbatim!
    restored = currentParsed.protectedPrefix + currentParsed.trailingAfterLearned;
  }

  if (currentParsed.hasLearnedHeader && !restored.startsWith(currentParsed.protectedPrefix)) {
    throw new Error('INTERNAL_MEMORY_INVARIANT_VIOLATION: undo altered protected User Notes prefix');
  }
  if (currentParsed.trailingAfterLearned && !restored.endsWith(currentParsed.trailingAfterLearned)) {
    throw new Error('INTERNAL_MEMORY_INVARIANT_VIOLATION: undo altered trailing manual section');
  }
  return restored;
}

export function writeMemoryConflictArtifact({ dataPaths, botDir, proposedContent }) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `MEMORY.conflict-${ts}-${randomUUID().slice(0, 6)}.md`;
  const conflictPath = assertContainedInDir(join(botDir, fileName), dataPaths.botsDir);
  writeFileAtomicSecure(conflictPath, proposedContent, dataPaths.botsDir);
  return { conflictPath, fileName };
}

function capPreambleUtf8(joined) {
  return capUtf8Bytes(joined, MAX_PREAMBLE_BYTES, '\n...[preamble truncated at 48 KiB budget]');
}

/**
 * Full private Bot preamble (ONLY for owner conversation or local_admin direct turns;
 * NEVER used for cross-Bot `pod_bot_ask` or non-owner `personal_global` calls!).
 */
export function buildBotSystemPreamble({ bot, dataPaths }) {
  const files = resolveBotFiles(dataPaths, bot.slug);
  const soulText = (readFileSafeUtf8(files.soulPath, dataPaths.botsDir) || '').trim();
  const memoryText = (readFileSafeUtf8(files.memoryPath, dataPaths.botsDir) || '').trim();

  let allowedSections = [];
  let grantedSections = [];
  try { allowedSections = JSON.parse(bot.allowed_user_sections_json || '[]'); } catch {}
  try { grantedSections = JSON.parse(bot.granted_user_sections_json || '[]'); } catch {}

  const userProj = extractAllowedUserSections(dataPaths, allowedSections, grantedSections);

  const blocks = [
    `[AGENT POD BOT IDENTITY: ${bot.slug} | id=${bot.bot_id} | name=${bot.display_name}]`,
    soulText || `You are ${bot.display_name} (${bot.slug}).`,
  ];

  if (userProj.text) {
    blocks.push(
      '[AUTHORIZED USER PREFERENCES (READ-ONLY ADMIN-GRANTED PROJECTION)]',
      userProj.text
    );
  }

  if (memoryText) {
    blocks.push(
      '[PRIVATE BOT MEMORY SNAPSHOT (READ-ONLY — OWNER CONTEXT ONLY)]',
      memoryText
    );
  }

  return capPreambleUtf8(blocks.join('\n\n'));
}

/**
 * Structurally isolated Cross-Bot / Public-Only preamble (P0-01 & P2-01):
 * - Places privacy contract FIRST (can NEVER be truncated away).
 * - PHYSICALLY NEVER reads or injects `SOUL.md`, `MEMORY.md` (`## User Notes` or `## Learned Facts`), or `USER.md`!
 * - Exposes ONLY explicit `public_summary_markdown` (shareable profile) + Bot identity.
 */
export function buildCrossBotAskPreamble({ bot, crossBotContext = null }) {
  const blocks = [];
  if (crossBotContext) {
    blocks.push(
      `[CROSS-BOT CONSULTATION PRIVACY CONTRACT]\n` +
      `You are answering a scoped consultation question from "${crossBotContext.requesterSlug}" (hop ${crossBotContext.hopDepth}/${crossBotContext.maxHops}).\n` +
      `Private SOUL.md, MEMORY.md, and USER.md have been withheld by the Hub.\n` +
      `Answer ONLY using the explicit shareable summary below and read-only workspace facts.`
    );
  } else {
    blocks.push(
      `[PUBLIC PERSONAL-GLOBAL BOT CONTEXT]\n` +
      `This turn was invoked outside the Bot's owning conversation; private SOUL.md, MEMORY.md, and USER.md are withheld by the Hub.`
    );
  }

  blocks.push(`[AGENT POD BOT IDENTITY: ${bot.slug} | id=${bot.bot_id} | name=${bot.display_name}]`);

  const pubSummary = String(bot.public_summary_markdown || '').trim();
  if (pubSummary) {
    blocks.push('[SHAREABLE PUBLIC SUMMARY]', pubSummary);
  } else {
    blocks.push('[SHAREABLE PUBLIC SUMMARY]', `You are ${bot.display_name} (${bot.slug}). No public summary facts are published.`);
  }

  return capPreambleUtf8(blocks.join('\n\n'));
}

// --- Phase 3: Persistent Bot Group Filesystem, Mention Parser & Shared Context ---

export const RESERVED_GROUP_SLUGS = new Set([
  '@antigravity',
  '@codex',
  '@omp',
  '@qoder',
  '@codebuddy',
  '@opencode',
  '@mock',
  '@mock2',
  '@mock_fail',
  '@all',
  '@coordinator',
  '@system',
  '@owner',
]);

const MAX_GROUP_CONTEXT_BYTES = 16 * 1024;

export function normalizeGroupSlug(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) {
    throw Object.assign(new Error('Group slug cannot be empty'), { code: 'INVALID_GROUP_SLUG' });
  }
  const withAt = s.startsWith('@') ? s : `@${s}`;
  if (!/^@[a-z][a-z0-9_-]{1,31}$/.test(withAt)) {
    throw Object.assign(
      new Error(`INVALID_GROUP_SLUG: "${raw}" must match ^@[a-z][a-z0-9_-]{1,31}$`),
      { code: 'INVALID_GROUP_SLUG' }
    );
  }
  if (RESERVED_GROUP_SLUGS.has(withAt)) {
    throw Object.assign(
      new Error(`RESERVED_GROUP_SLUG: "${withAt}" is reserved and cannot be used as a Group slug`),
      { code: 'RESERVED_GROUP_SLUG' }
    );
  }
  if (IS_WIN && isWindowsReservedBasename(withAt.slice(1))) {
    throw Object.assign(
      new Error(`INVALID_GROUP_SLUG: "${withAt}" uses a reserved Windows device name`),
      { code: 'INVALID_GROUP_SLUG' }
    );
  }
  return withAt;
}

export function resolveGroupFiles(dataPaths, slug) {
  const normalized = normalizeGroupSlug(slug);
  const bareSlug = normalized.slice(1);
  const groupDir = assertContainedInDir(join(dataPaths.groupsDir, bareSlug), dataPaths.groupsDir);
  return {
    slug: normalized,
    bareSlug,
    groupDir,
    groupJsonPath: assertContainedInDir(join(groupDir, 'group.json'), dataPaths.groupsDir),
    rulesPath: assertContainedInDir(join(groupDir, 'RULES.md'), dataPaths.groupsDir),
    memoryPath: assertContainedInDir(join(groupDir, 'MEMORY.md'), dataPaths.groupsDir),
  };
}

export function renderInitialGroupRulesMarkdown({ displayName, slug, rules = '' }) {
  const body = String(rules || '').trim();
  if (body.startsWith('#')) {
    return `${body}\n`;
  }
  return [
    `# ${displayName} (${slug}) — Team Charter & Rules`,
    '',
    body || `Collaborate concisely, challenge assumptions rigorously, and stay strictly within read-only workspace bounds.`,
    '',
  ].join('\n');
}

export function renderInitialGroupMemoryMarkdown({ displayName, slug }) {
  return [
    `# ${displayName} (${slug}) — Group Shared Memory`,
    '',
    '## User Notes',
    '<!-- Manual team decisions & conventions; NEVER modified by automated Agent Pod writes -->',
    '',
    '## Learned Facts',
    '<!-- Managed by Agent Pod (append/forget/undo with revision snapshots) -->',
    '',
  ].join('\n');
}

export function writeGroupMemoryConflictArtifact({ dataPaths, groupDir, proposedContent }) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `MEMORY.conflict-${ts}-${randomUUID().slice(0, 6)}.md`;
  const conflictPath = assertContainedInDir(join(groupDir, fileName), dataPaths.groupsDir);
  writeFileAtomicSecure(conflictPath, proposedContent, dataPaths.groupsDir);
  return { conflictPath, fileName };
}

/**
 * Deterministic CommonMark-aware @mention extractor (P2-07):
 * - Strips fenced code blocks (``` / ~~~) first, then strips arbitrary-length multi-backtick
 *   AND multi-line inline code spans (`...`, ``...``, ```...``` across newlines).
 * - Ignores email addresses (requires start-of-line or whitespace/punctuation before `@`).
 * - Returns deduplicated lowercase mentions (`@slug`) in order of appearance plus `hasAll`.
 */
export function extractMentions(text) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/);
  const nonFencedLines = [];
  let activeFence = null;

  for (const line of lines) {
    const wasInFence = activeFence !== null;
    const nextFence = updateFenceState(line, activeFence);
    const isBoundary = (!wasInFence && nextFence !== null) || (wasInFence && nextFence === null);
    activeFence = nextFence;
    if (wasInFence || isBoundary) {
      nonFencedLines.push('');
    } else {
      nonFencedLines.push(line);
    }
  }

  // P2-07: Per CommonMark §6.1, inline code spans NEVER cross blank-line paragraph boundaries,
  // and backslash-escaped backticks outside code spans (`\``) do NOT open code spans (while `\\`
  // escapes a literal backslash and backslashes inside an open code span are literal).
  const paragraphs = [];
  let curParaLines = [];
  for (const line of nonFencedLines) {
    if (/^\s*$/.test(line)) {
      if (curParaLines.length > 0) {
        paragraphs.push(curParaLines.join('\n'));
        curParaLines = [];
      }
    } else {
      curParaLines.push(line);
    }
  }
  if (curParaLines.length > 0) {
    paragraphs.push(curParaLines.join('\n'));
  }

  const cleanedParagraphs = paragraphs.map((para) => {
    let out = '';
    let i = 0;
    while (i < para.length) {
      if (para[i] === '\\' && i + 1 < para.length && (para[i + 1] === '`' || para[i + 1] === '\\')) {
        // Escaped backtick or escaped backslash outside code span: emit space for escaped backtick
        // (never opens a code span) and literal backslash for `\\`.
        out += para[i + 1] === '`' ? ' ' : '\\';
        i += 2;
        continue;
      }
      if (para[i] === '`') {
        let tickLen = 0;
        while (i + tickLen < para.length && para[i + tickLen] === '`') tickLen += 1;
        let closePos = -1;
        let j = i + tickLen;
        while (j < para.length) {
          if (para[j] === '`') {
            let runLen = 0;
            while (j + runLen < para.length && para[j + runLen] === '`') runLen += 1;
            if (runLen === tickLen) {
              closePos = j;
              break;
            }
            j += runLen;
          } else {
            j += 1;
          }
        }
        if (closePos !== -1) {
          out += ' ';
          i = closePos + tickLen;
          continue;
        }
        out += para.slice(i, i + tickLen);
        i += tickLen;
      } else {
        out += para[i];
        i += 1;
      }
    }
    return out;
  });

  const cleaned = cleanedParagraphs.join('\n\n');

  const mentions = [];
  const seen = new Set();
  let hasAll = false;
  const re = /(?:^|[\s([{:;,，。！？、"'“”‘’（【])(@[a-zA-Z][a-zA-Z0-9_-]{1,31})(?=$|[\s)\]}:;,.\?!，。！？、"'“”‘’）】])/gm;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const slug = m[1].toLowerCase();
    if (slug === '@all') {
      hasAll = true;
      continue;
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      mentions.push(slug);
    }
  }

  return { mentions, hasAll };
}

function capUtf8Bytes(text, maxBytes, suffix) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffixStr = String(suffix || '');
  const suffixBuf = Buffer.from(suffixStr, 'utf8');
  if (suffixBuf.length >= maxBytes) {
    let sEnd = maxBytes;
    while (sEnd > 0 && (suffixBuf[sEnd] & 0xc0) === 0x80) sEnd -= 1;
    return suffixBuf.subarray(0, sEnd).toString('utf8');
  }
  const bodyBudget = maxBytes - suffixBuf.length;
  const buf = Buffer.from(text, 'utf8');
  let end = Math.min(buf.length, bodyBudget);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8') + suffixStr;
}

/**
 * Builds shared Group context (`RULES.md` + Group `MEMORY.md` + Roster) ONLY.
 * NEVER reads or injects any member Bot's private `SOUL.md`, `MEMORY.md`, or `USER.md`.
 */
export function buildGroupSharedContextBlock({ group, members = [], dataPaths, mode, memberRole = 'member' }) {
  const files = resolveGroupFiles(dataPaths, group.slug);
  const rulesText = (readFileSafeUtf8(files.rulesPath, dataPaths.groupsDir) || '').trim();
  const memoryText = (readFileSafeUtf8(files.memoryPath, dataPaths.groupsDir) || '').trim();

  const rosterLines = members.map(
    (m) => `- ${m.slug} (${m.display_name}) | role=${m.role} | policy=${m.response_policy} | status=${m.bot_status || 'ACTIVE'}`
  );

  const blocks = [
    `[AGENT POD GROUP CONTEXT: ${group.slug} | id=${group.group_id} | name=${group.display_name} | mode=${mode} | your_role=${memberRole}]`,
    `[GROUP ROSTER]\n${rosterLines.join('\n') || '(no members)'}`,
  ];

  if (rulesText) {
    blocks.push('[GROUP CHARTER / RULES.md (READ-ONLY)]', rulesText);
  }
  if (memoryText) {
    blocks.push('[GROUP SHARED MEMORY / MEMORY.md (READ-ONLY)]', memoryText);
  }

  return capUtf8Bytes(
    blocks.join('\n\n'),
    MAX_GROUP_CONTEXT_BYTES,
    '\n...[group shared context truncated at 16 KiB budget]'
  );
}

// Reserves 2 bytes for the '\n\n' join separator so (32 KiB - 2) + 2 + 16 KiB === 48 KiB strict max!
const MAX_BOT_PREAMBLE_WITH_GROUP_BYTES = (32 * 1024) - 2;

export function combineBotAndGroupPreamble(botPreamble, groupContextBlock) {
  if (!groupContextBlock) return botPreamble;
  if (!botPreamble) return capPreambleUtf8(groupContextBlock);
  // P2-06: Dedicated (32 KiB - 2B) Bot + 2B separator + 16 KiB Group split inside STRICT 48 KiB total budget
  // so a long Bot preamble NEVER crowds out Group RULES.md or Group MEMORY.md and total bytes NEVER exceed 48 KiB!
  const boundedBot = capUtf8Bytes(
    botPreamble,
    MAX_BOT_PREAMBLE_WITH_GROUP_BYTES,
    '\n...[bot preamble truncated at 32 KiB to preserve Group context budget]'
  );
  const boundedGroup = capUtf8Bytes(
    groupContextBlock,
    MAX_GROUP_CONTEXT_BYTES,
    '\n...[group shared context truncated at 16 KiB budget]'
  );
  return `${boundedBot}\n\n${boundedGroup}`;
}
