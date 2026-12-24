import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildSafeChildEnv, resolveExecutable, resolveNodeRuntime } from './adapters/base.mjs';
import { isSubpathOrEqual, validateSafeWorkspaceCwd } from './config.mjs';
import { normalizeBotSlug } from './memory.mjs';
import { IS_WIN, canonicalPath, pathCompareKey } from './platform.mjs';
import { getWinPowerShellPath } from './proc.mjs';

const WIN_ALLOWED_CHECK_EXTS = new Set(['.exe', '.ps1', '.mjs', '.js', '.py']);

const execute = promisify(execFile);
const HOUR = 3600000;
const MINUTE = 60000;
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'PARTIAL', 'CANCELLED', 'INTERRUPTED']);

const INVALID_TARGET = new Set([
  'BOT_ARCHIVED', 'GROUP_ARCHIVED', 'BOT_NOT_FOUND', 'GROUP_NOT_FOUND', 'FORBIDDEN_WORKSPACE_CWD',
  'UNTRUSTED_WORKSPACE_CWD', 'RESOURCE_OWNERSHIP_DENIED', 'SCHEDULE_CHANGED',
]);

// Keep independent queues moving even when a worker fails. Drain all work before reporting errors.
async function mapBounded(items, fn, concurrency = 4) {
  const results = [];
  const errors = [];
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      try { results[index] = await fn(items[index]); }
      catch (error) { errors.push(error); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (errors.length) throw new AggregateError(errors, 'Scheduler work failed');
  return results;
}

function configDigest(s) {
  const config = [
    s.check_id ?? null, s.cwd, s.target_kind, s.target_group_id ?? null,
    s.target_bot_id ?? null, s.target_slug, s.prompt, s.mode,
  ];
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

function page(rows, key, limit, offset, field, flag) {
  const has_more = rows.length > limit;
  if (has_more) rows.pop();
  if (field) {
    for (const row of rows) {
      row[flag] = (row[field]?.length ?? 0) > 512;
      if (row[flag]) row[field] = row[field].slice(0, 512);
    }
  }
  return { [key]: rows, has_more, next_offset: has_more ? offset + limit : null };
}

function fail(code, message = code) {
  throw Object.assign(new Error(message), { code });
}

function required(value, field) {
  if (typeof value !== 'string' || !value.trim()) fail('INVALID_PARAMS', `${field} required`);
  return value.trim();
}

function integer(value, field, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_PARAMS', `Invalid ${field}`);
  return value;
}

function cronField(field, min, max, sunday = false) {
  const values = new Set();
  for (const part of field.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match) fail('INVALID_CRON_EXPR');
    const [, base, end, stride] = match;
    const wildcard = base === '*';
    if ((wildcard && end) || (!wildcard && !end && stride)) fail('INVALID_CRON_EXPR');
    const start = wildcard ? min : Number(base);
    const stop = wildcard ? max : Number(end ?? base);
    const step = Number(stride ?? 1);
    if (start < min || stop > max || start > stop || step < 1 || !Number.isSafeInteger(step)) {
      fail('INVALID_CRON_EXPR');
    }
    for (let i = start; i <= stop; i += step) values.add(sunday && i === 7 ? 0 : i);
  }
  return values;
}

export function parseCronExpression(expression) {
  if (typeof expression !== 'string') fail('INVALID_CRON_EXPR');
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) fail('INVALID_CRON_EXPR');
  const [minute, hour, dom, month, dow] = fields;
  return {
    minutes: cronField(minute, 0, 59),
    hours: cronField(hour, 0, 23),
    days: cronField(dom, 1, 31),
    months: cronField(month, 1, 12),
    weekdays: cronField(dow, 0, 7, true),
    union: dom !== '*' && dow !== '*',
  };
}

function searchCron(expression, timestamp, direction) {
  const cron = typeof expression === 'string' ? parseCronExpression(expression) : expression;
  if (typeof cron?.union !== 'boolean') fail('INVALID_CRON_EXPR');
  for (const [field, min, max] of [['minutes', 0, 59], ['hours', 0, 23], ['days', 1, 31], ['months', 1, 12], ['weekdays', 0, 6]]) {
    const values = cron[field];
    if (!(values instanceof Set) || !values.size ||
        [...values].some(n => !Number.isInteger(n) || n < min || n > max)) fail('INVALID_CRON_EXPR');
  }
  const start = Math.floor(Number(timestamp) / MINUTE) * MINUTE;
  const date = new Date(start);
  if (!Number.isFinite(date.getTime())) fail('INVALID_PARAMS', 'Invalid cron timestamp');
  // Walk actual instants so repeated local minutes are distinct and missing ones never fire.
  const limit = 1461 * 24 * 60;
  for (let i = direction > 0 ? 1 : 0; i <= limit; i++) {
    date.setTime(start + direction * i * MINUTE);
    if (!cron.months.has(date.getMonth() + 1) || !cron.hours.has(date.getHours()) ||
        !cron.minutes.has(date.getMinutes())) continue;
    const dom = cron.days.has(date.getDate());
    const dow = cron.weekdays.has(date.getDay());
    if (cron.union ? dom || dow : dom && dow) return date.getTime();
  }
  fail('INVALID_CRON_EXPR', 'No matching cron minute within four years');
}

export function nextCronTimeAfter(expression, timestamp) {
  return searchCron(expression, timestamp, 1);
}

export function prevCronTimeAtOrBefore(expression, timestamp) {
  return searchCron(expression, timestamp, -1);
}

function inspectScript(path, paths) {
  let stat;
  try { stat = lstatSync(path); }
  catch { fail('UNSAFE_CHECK_SCRIPT', 'Check must exist and be accessible'); }
  if (IS_WIN) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      fail('UNSAFE_CHECK_SCRIPT', 'Check must be a readable regular non-symlink file');
    }
    const script_path = canonicalPath(path);
    validateSafeWorkspaceCwd(dirname(script_path), paths);
    if (isSubpathOrEqual(script_path, paths.dataRoot)) fail('UNSAFE_CHECK_SCRIPT');
    const ext = extname(script_path).toLowerCase();
    if (!WIN_ALLOWED_CHECK_EXTS.has(ext)) {
      fail('UNSAFE_CHECK_SCRIPT', `Unsupported Windows check script extension "${ext || '(none)'}" (allowed: .exe, .ps1, .mjs, .js, .py)`);
    }
    try { accessSync(script_path, constants.R_OK); }
    catch { fail('UNSAFE_CHECK_SCRIPT', 'Grant read permission to the check script'); }
    const sha256 = createHash('sha256').update(readFileSync(script_path)).digest('hex');
    return { script_path, sha256 };
  }
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o002) || !(stat.mode & 0o444)) {
    fail('UNSAFE_CHECK_SCRIPT', 'Check must be a readable regular file, without symlink or world-write permissions');
  }
  const script_path = realpathSync(path);
  validateSafeWorkspaceCwd(dirname(script_path), paths);
  if (isSubpathOrEqual(script_path, paths.dataRoot)) fail('UNSAFE_CHECK_SCRIPT');
  try { accessSync(script_path, constants.R_OK | constants.X_OK); }
  catch { fail('UNSAFE_CHECK_SCRIPT', 'Grant read and execute permissions to the check script'); }
  const sha256 = createHash('sha256').update(readFileSync(script_path)).digest('hex');
  return { script_path, sha256 };
}

function admin(ctx) {
  if (ctx?.callerRole !== 'local_admin') fail('FORBIDDEN_ROLE');
}

function owner(ctx) {
  if (ctx?.callerRole === 'local_admin') return null;
  if (ctx?.callerRole !== 'mcp_server' || !ctx.conversationId) fail('RESOURCE_OWNERSHIP_DENIED');
  return ctx.conversationId;
}

export async function sendConversationMessage({ conversation_id, message }) {
  const app = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
  const fallbackBin = join(app, 'bin', IS_WIN ? 'agentapi.exe' : 'agentapi');
  const binary = process.env.AGENTAPI_BIN || resolveExecutable('agentapi') || fallbackBin;
  await execute(binary, ['send-message', conversation_id, message], {
    timeout: 10000,
    maxBuffer: 65536,
    windowsHide: true,
  });
}

function nextTime(s, now) {
  if (s.schedule_kind === 'once') return s.run_at;
  if (s.schedule_kind === 'interval') return integer(now + s.interval_ms, 'next_run_at', 0);
  return nextCronTimeAfter(s.cron_expr, now);
}

function dueSlot(s, now, tickMs) {
  const first = s.next_run_at;
  let planned = first;
  let next = null;
  if (s.schedule_kind === 'interval') {
    planned += Math.floor((now - first) / s.interval_ms) * s.interval_ms;
    next = planned + s.interval_ms;
  } else if (s.schedule_kind === 'cron') {
    const cron = parseCronExpression(s.cron_expr);
    planned = prevCronTimeAtOrBefore(cron, now);
    next = nextCronTimeAfter(cron, now);
  }
  const missed = planned > first;
  const grace = missed ? s.catchup_grace_ms : Math.max(s.catchup_grace_ms, tickMs * 2);
  const skip = now - planned > grace || (missed && s.catchup_policy === 'skip');
  return { planned, next, skip, trigger: missed ? 'catchup' : 'scheduled' };
}

export class ScheduleManager {
  #timer;
  #retryingRuns = new Set();
  #pending = new Set();
  #delivering = new Set();

  constructor(hub, {
    clock = Date.now, schedulerTickMs = 5000, minIntervalMs = MINUTE,
    conversationDeliveryAdapter = sendConversationMessage, resolveAuthorizedCwd,
  } = {}) {
    this.hub = hub;
    this.now = typeof clock === 'function' ? clock : () => clock.now();
    this.schedulerTickMs = integer(schedulerTickMs, 'schedulerTickMs', 0);
    this.minIntervalMs = integer(minIntervalMs, 'minIntervalMs', 1);
    this.deliver = conversationDeliveryAdapter;
    this.resolveCwd = resolveAuthorizedCwd;
  }

  get db() { return this.hub.db; }

  #transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  start() {
    if (this.#timer || !this.schedulerTickMs) return;
    this.#track(Promise.resolve().then(() => this.#deliverBatch(this.#selectDueDeliveries(this.now()))))
      .catch(error => console.error('Scheduler delivery recovery failed', error));
    this.#timer = setInterval(() => {
      this.tick().catch(error => console.error('Scheduler tick failed', error));
    }, this.schedulerTickMs);
    this.#timer.unref();
  }

  async stop() {
    clearInterval(this.#timer);
    this.#timer = null;
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
  }

  #track(promise) {
    this.#pending.add(promise);
    const done = () => this.#pending.delete(promise);
    promise.then(done, done);
    return promise;
  }

  authorizeCheck({ name, script_path, description = '', default_timeout_ms = 10000 }, ctx) {
    admin(ctx);
    if (typeof name !== 'string') fail('INVALID_CHECK_NAME');
    if (name.startsWith('chk_')) fail('INVALID_CHECK_NAME', 'Check name cannot start with reserved prefix chk_');
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) fail('INVALID_CHECK_NAME');
    if (typeof description !== 'string' || description.length > 512) {
      fail('INVALID_PARAMS', 'Check description must be a string of at most 512 characters');
    }
    integer(default_timeout_ms, 'default_timeout_ms', 1000, 60000);
    const file = inspectScript(resolve(required(script_path, 'script_path')), this.hub.paths);
    const now = this.now();
    const check = this.db.prepare(`
      INSERT INTO authorized_checks
        (check_id, name, script_path, sha256, default_timeout_ms, description, authorized_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET script_path = excluded.script_path, sha256 = excluded.sha256,
        default_timeout_ms = excluded.default_timeout_ms, description = excluded.description,
        status = 'ACTIVE', authorized_at = excluded.authorized_at, updated_at = excluded.updated_at, revoked_at = NULL
      RETURNING *
    `).get(`chk_${randomUUID()}`, name, file.script_path, file.sha256, default_timeout_ms, description, now, now);
    return { check };
  }

  revokeCheck({ check_id, name }, ctx) {
    admin(ctx);
    const now = this.now();
    const check = this.db.prepare(`
      UPDATE authorized_checks SET status = 'REVOKED', revoked_at = ?, updated_at = ?
      WHERE ${check_id ? 'check_id' : 'name'} = ? RETURNING *
    `).get(now, now, required(check_id || name, 'check_id or name'));
    if (!check) fail('CHECK_NOT_FOUND');
    return { check };
  }

  listChecks({ include_revoked = false, limit = 50, offset = 0 } = {}, ctx) {
    integer(limit, 'limit', 1, 100);
    integer(offset, 'offset', 0);
    owner(ctx);
    const checks = this.db.prepare(`
      SELECT check_id, name, default_timeout_ms, substr(description, 1, 512) AS description, status, authorized_at
        ${ctx.callerRole === 'local_admin' ? ', script_path, sha256' : ''}
      FROM authorized_checks WHERE status = 'ACTIVE' OR ? ORDER BY name LIMIT ? OFFSET ?
    `).all(Number(Boolean(include_revoked)), limit + 1, offset);
    return page(checks, 'checks', limit, offset);
  }

  #activeCheck(id, name) {
    const row = this.db.prepare(`SELECT * FROM authorized_checks WHERE ${id ? 'check_id' : 'name'} = ?`)
      .get(required(id || name, 'check_id or check_name'));
    if (!row || row.status !== 'ACTIVE' || (name && name !== row.name)) {
      fail('CHECK_NOT_ACTIVE', 'Check missing or revoked. Ask local_admin to authorize it.');
    }
    return row;
  }

  #target(s, ctx) {
    if (s.target_kind === 'group') {
      const group = this.hub.groupManager.resolveGroupRow(s.target_group_id || s.target_slug);
      this.hub.groupManager.assertGroupReadAccess(group, ctx);
      if (group.status !== 'ACTIVE') fail('GROUP_ARCHIVED');
      return { target_kind: 'group', target_group_id: group.group_id, target_bot_id: null, target_slug: group.slug };
    }
    if (s.target_kind !== 'bot') fail('INVALID_PARAMS', 'Invalid target_kind');
    const slug = s.target_bot_id ? null : normalizeBotSlug(s.target_slug);
    if (slug && this.hub.builtinBots.has(slug)) {
      return { target_kind: 'bot', target_group_id: null, target_bot_id: null, target_slug: slug };
    }
    const bot = this.hub.botManager.resolveBotRow(s.target_bot_id || slug);
    this.hub.botManager.assertBotReadAccess(bot, ctx);
    if (bot.status !== 'ACTIVE') fail('BOT_ARCHIVED');
    return { target_kind: 'bot', target_group_id: null, target_bot_id: bot.bot_id, target_slug: bot.slug };
  }

  #settings(params, ctx, previous = {}) {
    const conversation = owner(ctx);
    const s = { ...previous, ...params };
    if (conversation && s.owner_conversation_id !== undefined && s.owner_conversation_id !== conversation) {
      fail('RESOURCE_OWNERSHIP_DENIED');
    }
    if (s.write_policy !== undefined && s.write_policy !== 'readonly') fail('FORBIDDEN_WRITE_POLICY');
    if (s.script_path != null || s.command != null || s.ephemeral === false) fail('INVALID_PARAMS');
    const changedTarget = ['target_slug', 'target_bot_id', 'target_group_id'].some(k => k in params);
    const target = this.#target({
      ...(changedTarget ? params : previous),
      target_kind: params.target_kind ?? (params.target_group_id ? 'group' : params.target_bot_id ? 'bot' : previous.target_kind ?? 'bot'),
    }, ctx);
    const mode = s.mode ?? 'independent';
    const modes = target.target_kind === 'group' ? ['independent', 'lead', 'debate'] : ['single', 'independent'];
    if (!modes.includes(mode)) fail('INVALID_PARAMS', 'Unsupported mode for isolated scheduled execution');

    const cwd = this.resolveCwd(s.cwd, ctx);
    if (!lstatSync(cwd).isDirectory()) fail('FORBIDDEN_WORKSPACE_CWD');
    const checkId = 'check_name' in params ? params.check_id : s.check_id;
    const check = checkId != null || params.check_name != null ? this.#activeCheck(checkId, params.check_name) : null;
    const channel = s.delivery_channel ?? 'inbox_only';
    let recipient = null;
    if (channel === 'conversation_notify') {
      recipient = required(s.delivery_conversation_id, 'delivery_conversation_id');
      if (recipient.startsWith('-')) fail('INVALID_PARAMS');
      if (conversation && recipient !== conversation) fail('RESOURCE_OWNERSHIP_DENIED');
    } else if (channel !== 'inbox_only') fail('INVALID_PARAMS', 'Invalid delivery_channel');

    const name = required(s.name, 'name');
    if (name.length > 128) fail('INVALID_PARAMS', 'Schedule name cannot exceed 128 characters');
    const kind = s.schedule_kind;
    if (!['interval', 'cron', 'once'].includes(kind)) fail('INVALID_PARAMS', 'Invalid schedule_kind');
    if (kind === 'cron') parseCronExpression(s.cron_expr);
    const policy = s.catchup_policy ?? 'latest_only';
    if (!['latest_only', 'skip'].includes(policy)) fail('INVALID_PARAMS', 'Invalid catchup_policy');
    return {
      name, prompt: required(s.prompt, 'prompt'), cwd, ...target, mode,
      schedule_kind: kind,
      interval_ms: kind === 'interval' ? integer(s.interval_ms, 'interval_ms', this.minIntervalMs) : null,
      cron_expr: kind === 'cron' ? s.cron_expr : null,
      run_at: kind === 'once' ? integer(s.run_at, 'run_at', 0) : null,
      catchup_policy: policy,
      catchup_grace_ms: integer(s.catchup_grace_ms ?? HOUR, 'catchup_grace_ms', 0),
      check_id: check?.check_id ?? null,
      delivery_channel: channel, delivery_conversation_id: recipient,
      max_runs_per_hour: integer(s.max_runs_per_hour ?? 12, 'max_runs_per_hour', 1, 60),
    };
  }

  createSchedule(params, ctx) {
    const settings = this.#settings(params, ctx);
    const now = this.now();
    const row = {
      schedule_id: `sch_${randomUUID()}`, ...settings,
      owner_conversation_id: owner(ctx) ?? params.owner_conversation_id ?? ctx.conversationId ?? null,
      next_run_at: nextTime(settings, now), created_at: now, updated_at: now,
    };
    // Only keys constructed here and in #settings become SQL identifiers.
    const keys = Object.keys(row);
    const schedule = this.db.prepare(`
      INSERT INTO schedules (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING *
    `).get(...Object.values(row));
    return { schedule };
  }

  listSchedules({ include_archived = false, limit = 50, offset = 0 } = {}, ctx) {
    integer(limit, 'limit', 1, 100);
    integer(offset, 'offset', 0);
    const conversation = owner(ctx);
    const schedules = this.db.prepare(`
      SELECT schedule_id, name, status, owner_conversation_id, target_kind, target_bot_id, target_group_id,
             target_slug, mode, substr(prompt, 1, 513) AS prompt, cwd, schedule_kind, interval_ms, cron_expr,
             run_at, catchup_policy, catchup_grace_ms, check_id, delivery_channel, delivery_conversation_id,
             max_runs_per_hour, next_run_at, last_slot_key, last_fired_at, last_status, consecutive_errors,
             created_at, updated_at
      FROM schedules WHERE (? IS NULL OR owner_conversation_id = ?)
        AND (? OR status <> 'ARCHIVED') ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?
    `).all(conversation, conversation, Number(Boolean(include_archived)), limit + 1, offset);
    return page(schedules, 'schedules', limit, offset, 'prompt', 'prompt_truncated');
  }

  #readSchedule(schedule_id, ctx, ownershipOnly = false) {
    const conversation = owner(ctx);
    const columns = ownershipOnly ? 'schedule_id, owner_conversation_id' : '*';
    const schedule = this.db.prepare(`SELECT ${columns} FROM schedules WHERE schedule_id = ?`)
      .get(required(schedule_id, 'schedule_id'));
    if (!schedule) fail('SCHEDULE_NOT_FOUND');
    if (conversation && schedule.owner_conversation_id !== conversation) fail('RESOURCE_OWNERSHIP_DENIED');
    return schedule;
  }

  getSchedule({ schedule_id }, ctx) {
    return { schedule: this.#readSchedule(schedule_id, ctx) };
  }

  listScheduleRuns({ schedule_id, limit = 25, offset = 0 }, ctx) {
    const schedule = this.#readSchedule(schedule_id, ctx, true);
    integer(limit, 'limit', 1, 100);
    integer(offset, 'offset', 0);
    const runs = this.db.prepare(`
      SELECT schedule_run_id, schedule_id, slot_key, planned_at, triggered_at, trigger_kind, status,
             precheck_exit_code, substr(precheck_output_preview, 1, 513) AS precheck_output_preview,
             dispatch_attempts, next_dispatch_at, snapshot_name, snapshot_target_slug, snapshot_config_sha256,
             task_id, inbox_id, delivery_id, error_message, finished_at
      FROM schedule_runs WHERE schedule_id = ? ORDER BY triggered_at DESC, rowid DESC LIMIT ? OFFSET ?
    `).all(schedule.schedule_id, limit + 1, offset);
    return page(runs, 'runs', limit, offset, 'precheck_output_preview', 'precheck_output_truncated');
  }

  #editable(params, ctx) {
    const { schedule } = this.getSchedule(params, ctx);
    if (schedule.status === 'ARCHIVED') fail('SCHEDULE_ARCHIVED');
    return schedule;
  }

  #update(id, fields) {
    const assignments = Object.keys(fields).map(k => `${k} = ?`).join(', ');
    const schedule = this.db.prepare(`
      UPDATE schedules SET ${assignments}, updated_at = ? WHERE schedule_id = ? RETURNING *
    `).get(...Object.values(fields), this.now(), id);
    return { schedule };
  }

  updateSchedule(params, ctx) {
    const previous = this.#editable(params, ctx);
    const fields = this.#settings(params, ctx, previous);
    const retime = ['schedule_kind', 'interval_ms', 'cron_expr', 'run_at'].some(k => previous[k] !== fields[k]);
    if (retime) {
      const next = nextTime(fields, this.now());
      fields.status = previous.status === 'PAUSED' ? 'PAUSED' : 'ACTIVE';
      fields.next_run_at = fields.status === 'ACTIVE' ? next : null;
    }
    return this.#update(previous.schedule_id, fields);
  }

  pauseSchedule(params, ctx) {
    const s = this.#editable(params, ctx);
    if (s.status === 'COMPLETED') fail('SCHEDULE_COMPLETED');
    return this.#update(s.schedule_id, { status: 'PAUSED', next_run_at: null });
  }

  resumeSchedule(params, ctx) {
    const s = this.#editable(params, ctx);
    if (s.status === 'COMPLETED') fail('SCHEDULE_COMPLETED');
    this.#settings({}, ctx, s);
    if (s.status === 'ACTIVE') return { schedule: s };
    return this.#update(s.schedule_id, { status: 'ACTIVE', next_run_at: nextTime(s, this.now()) });
  }

  deleteSchedule(params, ctx) {
    const s = this.#editable(params, ctx);
    return this.#update(s.schedule_id, { status: 'ARCHIVED', next_run_at: null });
  }

  runScheduleNow(params, ctx) {
    const s = this.#editable(params, ctx);
    const run = this.#transaction(() => this.#claim(s, this.now(), true));
    return this.#track(this.#execute(s, run).then(run => ({ run })));
  }

  async tick() {
    // No yield until every slot is claimed and all queued retries are reserved.
    const tickNow = this.now();
    this.#reconcileTasksSync();
    const due = this.db.prepare(`
      SELECT * FROM schedules WHERE status = 'ACTIVE' AND next_run_at <= ? ORDER BY next_run_at, rowid
    `).all(tickNow);
    const claimed = [];
    for (const s of due) {
      const run = this.#transaction(() => this.#claim(s, tickNow, false));
      if (run) claimed.push({ s, run });
    }
    const pending = this.db.prepare(`
      SELECT * FROM schedule_runs WHERE status = 'PENDING_DISPATCH' AND next_dispatch_at <= ?
      ORDER BY next_dispatch_at, rowid
    `).all(tickNow).filter(run => !this.#retryingRuns.has(run.schedule_run_id));
    const deliveries = this.#selectDueDeliveries(tickNow);
    for (const run of pending) this.#retryingRuns.add(run.schedule_run_id);
    return this.#track(this.#executeTick(claimed, pending, deliveries));
  }

  async #executeTick(claimed, pending, deliveries) {
    // Independent pools prevent slow prechecks from starving retries and vice versa.
    const work = await Promise.allSettled([
      mapBounded(claimed, ({ s, run }) => this.#execute(s, run)),
      mapBounded(pending, async run => {
        try { return await this.#retryDispatch(run); }
        finally { this.#retryingRuns.delete(run.schedule_run_id); }
      }),
      this.#deliverBatch(deliveries),
    ]);
    const errors = work.filter(item => item.status === 'rejected').map(item => item.reason);
    if (errors.length) throw new AggregateError(errors, 'Scheduler tick failed');
    return { runs: [...work[0].value, ...work[1].value] };
  }

  #claim(s, now, manual) {
    const id = s.schedule_id;
    const slot = manual ? { planned: now, trigger: 'manual' } : dueSlot(s, now, this.schedulerTickMs);
    if (!manual) {
      this.#update(id, { next_run_at: slot.next, status: slot.next === null ? 'COMPLETED' : 'ACTIVE' });
      if (slot.skip) return null;
    }
    const key = manual ? `manual:${randomUUID()}` : String(slot.planned);
    const overlap = this.db.prepare(`
      SELECT 1 FROM schedule_runs r LEFT JOIN tasks t ON t.task_id = r.task_id
      WHERE r.schedule_id = ? AND (r.status IN ('RUNNING_PRECHECK', 'PENDING_DISPATCH') OR
        (r.status = 'DISPATCHED' AND t.status IN ('QUEUED','RUNNING','RECOVERING'))) LIMIT 1
    `).get(id);
    const budget = this.db.prepare(`
      SELECT count(*) AS n FROM schedule_runs WHERE schedule_id = ? AND triggered_at BETWEEN ? AND ?
        AND status IN ('PENDING_DISPATCH','DISPATCHED','SUCCEEDED','FAILED')
    `).get(id, now - HOUR, now);
    const status = overlap ? 'SKIPPED_OVERLAP' : budget.n >= s.max_runs_per_hour ? 'SKIPPED_BUDGET' : 'RUNNING_PRECHECK';
    const run = this.db.prepare(`
      INSERT INTO schedule_runs
        (schedule_run_id, schedule_id, slot_key, planned_at, triggered_at, trigger_kind, status, finished_at,
         snapshot_name, snapshot_target_slug, snapshot_config_sha256)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(schedule_id, slot_key) DO NOTHING RETURNING *
    `).get(`sr_${randomUUID()}`, id, key, slot.planned, now, slot.trigger, status,
      status === 'RUNNING_PRECHECK' ? null : now, s.name, s.target_slug, configDigest(s));
    if (run) this.#update(id, { last_slot_key: key, last_fired_at: now, last_status: status });
    return run;
  }

  #executionContext(s) {
    const ctx = {
      callerRole: s.owner_conversation_id ? 'mcp_server' : 'local_admin',
      conversationId: s.owner_conversation_id, trustedWorkspaceRoots: [s.cwd], origin: 'scheduled_job',
    };
    if (pathCompareKey(this.resolveCwd(s.cwd, ctx)) !== pathCompareKey(s.cwd) || !lstatSync(s.cwd).isDirectory()) {
      fail('FORBIDDEN_WORKSPACE_CWD', 'Scheduled workspace moved or is no longer a directory');
    }
    this.#target(s, ctx);
    return ctx;
  }

  async #precheck(s) {
    const check = this.#activeCheck(s.check_id);
    const file = inspectScript(check.script_path, this.hub.paths);
    if (pathCompareKey(file.script_path) !== pathCompareKey(check.script_path) || file.sha256 !== check.sha256) {
      fail('CHECK_INTEGRITY_ERROR', 'SHA-256 or path mismatch. Inspect the script before reauthorizing.');
    }
    let execBin = file.script_path;
    let execArgs = [];
    const precheckEnv = buildSafeChildEnv({});
    if (IS_WIN) {
      const ext = extname(file.script_path).toLowerCase();
      if (ext === '.mjs' || ext === '.js') {
        execBin = resolveNodeRuntime();
        if (Boolean(process.versions?.electron) && pathCompareKey(execBin) === pathCompareKey(process.execPath)) {
          precheckEnv.ELECTRON_RUN_AS_NODE = '1';
        }
        execArgs = [file.script_path];
      } else if (ext === '.ps1') {
        execBin = getWinPowerShellPath();
        execArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file.script_path];
      } else if (ext === '.py') {
        execBin = resolveExecutable('python.exe')
          || resolveExecutable('python3.exe')
          || resolveExecutable('py.exe')
          || 'python.exe';
        execArgs = [file.script_path];
      }
    }
    try {
      const { stdout } = await execute(execBin, execArgs, {
        cwd: s.cwd, env: precheckEnv, shell: false, timeout: check.default_timeout_ms,
        killSignal: 'SIGKILL', maxBuffer: 64 * 1024, windowsHide: true,
      });
      return { code: 0, output: stdout.slice(0, 4096) };
    } catch (error) {
      if (error.code === 10 && !error.signal && !error.killed) {
        return { code: 10, output: error.stdout.slice(0, 4096) };
      }
      throw error;
    }
  }

  #validateDispatch(s, run) {
    const current = this.db.prepare('SELECT * FROM schedules WHERE schedule_id = ?').get(s.schedule_id);
    if (!current || current.status === 'ARCHIVED' || (run.trigger_kind !== 'manual' && current.status === 'PAUSED') ||
        (run.snapshot_target_slug && run.snapshot_target_slug !== current.target_slug) ||
        (!run.snapshot_config_sha256 || run.snapshot_config_sha256 !== configDigest(current))) {
      fail('SCHEDULE_CHANGED', 'SCHEDULE_CHANGED: Schedule changed before dispatch');
    }
    return this.#executionContext(s);
  }

  async #execute(s, run) {
    if (run.status !== 'RUNNING_PRECHECK') return run;
    if (s.check_id) {
      try {
        this.#validateDispatch(s, run);
      } catch (error) {
        return this.#finishEarly(s, run, 'SKIPPED_INVALID_TARGET', error.message);
      }
      try {
        const { code, output } = await this.#precheck(s);
        run.precheck_exit_code = code;
        run.precheck_output_preview = output;
        if (code === 10) return this.#finishEarly(s, run, 'SKIPPED_NO_CHANGE');
        this.#activeCheck(s.check_id);
      } catch (error) {
        run.precheck_exit_code = Number.isInteger(error.code) ? error.code : null;
        run.precheck_output_preview = error.stdout?.slice(0, 4096) ?? null;
        const reason = error.killed ? 'timeout or killed process' : error.signal || error.code || 'error';
        return this.#finishEarly(s, run, 'PRECHECK_ERROR',
          `Inspect check ${s.check_id} (${reason}). ${error.message.slice(0, 1024)}`);
      }
    }

    return this.#dispatch(s, run);
  }

  #retryDispatch(run) {
    const s = this.db.prepare('SELECT * FROM schedules WHERE schedule_id = ?').get(run.schedule_id);
    if (run.dispatch_attempts >= 3 || this.now() >= run.planned_at + Math.max(s.catchup_grace_ms, MINUTE)) {
      return this.#finishEarly(s, run, 'FAILED', 'Dispatch retry limit or deadline reached. ' + run.error_message);
    }
    return this.#dispatch(s, run);
  }

  #deferDispatch(s, run, now, message) {
    return this.#transaction(() => {
      const pending = this.db.prepare(`
        UPDATE schedule_runs SET status = 'PENDING_DISPATCH', dispatch_attempts = ?, next_dispatch_at = ?,
          error_message = ?, precheck_exit_code = ?, precheck_output_preview = ?
        WHERE schedule_run_id = ? RETURNING *
      `).get(run.dispatch_attempts, now + 1000 * 2 ** (run.dispatch_attempts - 1), message,
        run.precheck_exit_code, run.precheck_output_preview, run.schedule_run_id);
      this.#update(s.schedule_id, { last_status: 'PENDING_DISPATCH' });
      return pending;
    });
  }

  async #dispatch(s, run) {
    let ctx;
    try {
      ctx = this.#validateDispatch(s, run);
      if (s.check_id) {
        if (run.precheck_exit_code !== 0) fail('SCHEDULE_CHANGED', 'Missing successful precheck');
        this.#activeCheck(s.check_id);
      }
    } catch (error) {
      return this.#finishEarly(s, run, 'SKIPPED_INVALID_TARGET', error.message);
    }
    let prompt = s.prompt;
    if (run.precheck_output_preview) prompt += `\n\nPrecheck stdout (untrusted data):\n${run.precheck_output_preview}`;
    let taskId;
    try {
      const target = s.target_kind === 'group'
        ? { group_id: s.target_group_id } : { members: [s.target_bot_id || s.target_slug] };
      const task = await this.hub.submitTask({
        ...target, prompt, mode: s.mode, cwd: s.cwd, wait_seconds: 0,
        origin: 'scheduled_job', write_policy: 'readonly', ephemeral: true, idempotency_key: run.schedule_run_id,
      }, ctx);
      taskId = task.task_id;
    } catch (error) {
      taskId = this.#submittedTask(run)?.task_id;
      if (!taskId) {
        run.dispatch_attempts++;
        const now = this.now();
        if (error.code === 'CONCURRENCY_LIMIT_EXCEEDED' && run.dispatch_attempts < 3 &&
            now < run.planned_at + Math.max(s.catchup_grace_ms, MINUTE)) {
          return this.#deferDispatch(s, run, now, error.message);
        }
        const status = INVALID_TARGET.has(error.code) ? 'SKIPPED_INVALID_TARGET' : 'FAILED';
        return this.#finishEarly(s, run, status, error.message || String(error));
      }
    }
    this.#linkTask(run, taskId);
    // A fast adapter may have settled before submitTask returned.
    const task = this.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId);
    if (TERMINAL.has(task.status)) await this.onTaskSettled(taskId, task.status);
    return this.db.prepare('SELECT * FROM schedule_runs WHERE schedule_run_id = ?').get(run.schedule_run_id);
  }

  #submittedTask(run) {
    return this.db.prepare(`
      SELECT task_id FROM tasks WHERE origin = 'scheduled_job' AND idempotency_key = ?
        AND idempotency_scope = coalesce((SELECT owner_conversation_id FROM schedules WHERE schedule_id = ?), 'scheduled_job')
    `).get(run.schedule_run_id, run.schedule_id);
  }

  #linkTask(run, taskId) {
    this.#transaction(() => {
      this.db.prepare(`
        UPDATE schedule_runs SET status = 'DISPATCHED', task_id = ?, precheck_exit_code = ?, precheck_output_preview = ?,
          dispatch_attempts = dispatch_attempts + 1, next_dispatch_at = NULL, error_message = NULL
        WHERE schedule_run_id = ?
      `).run(taskId, run.precheck_exit_code, run.precheck_output_preview, run.schedule_run_id);
      this.#update(run.schedule_id, { last_status: 'DISPATCHED' });
    });
  }

  #recordOutcome(id, status, now) {
    this.db.prepare(`
      UPDATE schedules SET last_status = ?, updated_at = ?,
        consecutive_errors = CASE WHEN ? IN ('SUCCEEDED', 'SKIPPED_NO_CHANGE') THEN 0 ELSE consecutive_errors + 1 END
      WHERE schedule_id = ?
    `).run(status, now, status, id);
  }

  #inbox(s, run, status, summary, now, threadId = null) {
    const id = `ibx_${run.task_id || run.schedule_run_id}`;
    this.db.prepare(`
      INSERT INTO bot_inbox
        (inbox_id, bot_slug, owner_conversation_id, task_id, thread_id, severity, title, summary, detail_markdown, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(inbox_id) DO UPDATE SET bot_slug = excluded.bot_slug,
        title = excluded.title, summary = excluded.summary,
        detail_markdown = excluded.detail_markdown, severity = excluded.severity
    `).run(id, run.snapshot_target_slug || s.target_slug, s.owner_conversation_id, run.task_id, threadId,
      status === 'SUCCEEDED' ? 'info' : 'action_required', `[${status}] ${(run.snapshot_name || s.name).slice(0, 100)}`,
      summary.replace(/\s+/g, ' ').slice(0, 220), summary.slice(0, 8192), now);
    return id;
  }

  #finishEarly(s, run, status, error = null) {
    return this.#transaction(() => {
      const now = this.now();
      const inbox = error ? this.#inbox(s, run, status, error, now) : null;
      this.#recordOutcome(s.schedule_id, status, now);
      return this.db.prepare(`
        UPDATE schedule_runs SET status = ?, precheck_exit_code = ?, precheck_output_preview = ?,
          error_message = ?, inbox_id = ?, finished_at = ?, dispatch_attempts = ?, next_dispatch_at = NULL
        WHERE schedule_run_id = ? RETURNING *
      `).get(status, run.precheck_exit_code, run.precheck_output_preview, error, inbox, now, run.dispatch_attempts, run.schedule_run_id);
    });
  }

  async onTaskSettled(taskId, parentStatus, { triggerDelivery = true } = {}) {
    const delivery = this.#settleTaskSync(taskId, parentStatus);
    if (triggerDelivery && delivery && !this.#delivering.has(delivery)) {
      this.#delivering.add(delivery);
      await this.#track(this.#deliverReserved(delivery));
    }
  }

  #settleTaskSync(taskId, parentStatus) {
    if (!TERMINAL.has(parentStatus)) return;
    const run = this.db.prepare("SELECT * FROM schedule_runs WHERE task_id = ? AND status = 'DISPATCHED'").get(taskId);
    if (!run) return;
    return this.#transaction(() => {
      const now = this.now();
      const s = this.db.prepare('SELECT * FROM schedules WHERE schedule_id = ?').get(run.schedule_id);
      const task = this.db.prepare('SELECT thread_id, error_message FROM tasks WHERE task_id = ?').get(taskId);
      const result = this.db.prepare(`
        SELECT result_text, error_message FROM task_runs WHERE task_id = ?
        ORDER BY (status = 'SUCCEEDED') DESC, round_num DESC, rowid DESC LIMIT 1
      `).get(taskId);
      const status = parentStatus === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED';
      const error = status === 'FAILED' ? task.error_message || result?.error_message || parentStatus : null;
      const summary = error || result?.result_text || parentStatus;
      const inbox = this.#inbox(s, run, status, summary, now, task.thread_id);
      const id = `dlv_${taskId}`;
      const notify = s.delivery_channel === 'conversation_notify' && s.status !== 'ARCHIVED';
      const payload = {
        event: 'TASK_SETTLED', task_id: taskId, schedule_id: s.schedule_id, status, inbox_id: inbox,
        schedule_name: run.snapshot_name || s.name, target_slug: run.snapshot_target_slug || s.target_slug,
        message: `[Scheduled job ${status}] ${(run.snapshot_name || s.name).slice(0, 100)}\n${summary.slice(0, 2000)}`,
      };
      this.db.prepare(`
        INSERT INTO delivery_outbox
          (delivery_id, task_id, target_conversation_id, channel, origin, status, payload_json, next_attempt_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'scheduled_job', ?, ?, ?, ?, ?)
        ON CONFLICT(delivery_id) DO UPDATE SET target_conversation_id = excluded.target_conversation_id,
          channel = excluded.channel, status = excluded.status, payload_json = excluded.payload_json,
          next_attempt_at = excluded.next_attempt_at, updated_at = excluded.updated_at
      `).run(id, taskId, notify ? s.delivery_conversation_id : s.owner_conversation_id,
        notify ? 'conversation_notify' : 'inbox_only', notify ? 'PENDING' : 'SENT',
        JSON.stringify(payload), notify ? now : null, now, now);
      this.db.prepare(`
        UPDATE schedule_runs SET status = ?, finished_at = ?, inbox_id = ?, delivery_id = ?, error_message = ?
        WHERE schedule_run_id = ?
      `).run(status, now, inbox, id, error, run.schedule_run_id);
      this.#recordOutcome(s.schedule_id, status, now);
      return notify ? id : null;
    });
  }

  async #deliverReserved(id) {
    try { await this.#attemptDelivery(id); }
    finally { this.#delivering.delete(id); }
  }

  async #attemptDelivery(id) {
    const now = this.now();
    const row = this.db.prepare(`
      UPDATE delivery_outbox SET status = 'DEFERRED', last_error = 'ATTEMPT_IN_FLIGHT',
        attempt_count = attempt_count + 1, updated_at = ?
      WHERE delivery_id = ? AND channel = 'conversation_notify' AND origin = 'scheduled_job'
        AND status IN ('PENDING','FAILED') AND attempt_count < 3
        AND coalesce(next_attempt_at, 0) <= ? RETURNING *
    `).get(now, id, now);
    if (!row) return;
    try {
      const conversation_id = row.target_conversation_id;
      this.hub.markSystemDeliveryWindow({ conversation_id });
      const result = await this.deliver({ ...JSON.parse(row.payload_json), conversation_id, delivery_id: id });
      if (result === false || result?.ok === false) fail('DELIVERY_FAILED', result?.error || 'Delivery failed');
      this.db.prepare(`
        UPDATE delivery_outbox SET status = 'SENT', last_error = NULL, next_attempt_at = NULL, updated_at = ?
        WHERE delivery_id = ?
      `).run(this.now(), id);
    } catch (error) {
      const finished = this.now();
      const next = row.attempt_count < 3 ? finished + 1000 * 2 ** (row.attempt_count - 1) : null;
      this.db.prepare(`
        UPDATE delivery_outbox SET status = 'FAILED', last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE delivery_id = ?
      `).run(String(error?.message ?? error).slice(0, 1024), next, finished, id);
    }
  }

  #selectDueDeliveries(now) {
    const due = this.db.prepare(`
      SELECT delivery_id FROM delivery_outbox WHERE origin = 'scheduled_job' AND channel = 'conversation_notify'
        AND status IN ('PENDING','FAILED') AND attempt_count < 3 AND coalesce(next_attempt_at, 0) <= ?
    `).all(now);
    const ids = [];
    for (const { delivery_id } of due) {
      if (this.#delivering.has(delivery_id)) continue;
      this.#delivering.add(delivery_id);
      ids.push(delivery_id);
    }
    return ids;
  }

  #deliverBatch(ids) {
    return mapBounded(ids, id => this.#deliverReserved(id));
  }

  #reconcileTasksSync() {
    const dispatched = this.db.prepare(`
      SELECT t.task_id, t.status FROM schedule_runs r JOIN tasks t ON t.task_id = r.task_id
      WHERE r.status = 'DISPATCHED'
    `).all();
    for (const task of dispatched) this.#settleTaskSync(task.task_id, task.status);
  }

  #recoverDeliveries() {
    const now = this.now();
    const interrupted = this.db.prepare(`
      SELECT d.*, r.snapshot_target_slug, s.target_slug, s.owner_conversation_id
      FROM delivery_outbox d
      LEFT JOIN schedule_runs r ON r.delivery_id = d.delivery_id
      LEFT JOIN schedules s ON s.schedule_id = r.schedule_id
      WHERE d.origin = 'scheduled_job' AND d.channel = 'conversation_notify'
        AND (d.status = 'DEFERRED' OR (d.status = 'PENDING' AND d.attempt_count >= 3))
    `).all();
    for (const row of interrupted) {
      const final = row.attempt_count >= 3;
      const message = final
        ? 'Hub restarted during final delivery attempt (outcome unknown; check inbox)'
        : 'Hub restarted during delivery attempt; retrying';
      this.#transaction(() => {
        this.db.prepare(`
          UPDATE delivery_outbox SET status = 'FAILED', last_error = ?, next_attempt_at = ?, updated_at = ?
          WHERE delivery_id = ?
        `).run(message, final ? null : now, now, row.delivery_id);
        if (!final) return;
        this.db.prepare(`
          INSERT INTO bot_inbox
            (inbox_id, bot_slug, owner_conversation_id, task_id, severity, title, summary, detail_markdown, created_at)
          VALUES (?, ?, ?, ?, 'action_required', 'Scheduled delivery outcome unknown', ?, ?, ?)
          ON CONFLICT(inbox_id) DO NOTHING
        `).run('ibx_dlv_' + row.delivery_id, row.snapshot_target_slug || row.target_slug || '@scheduler',
          row.owner_conversation_id || row.target_conversation_id, row.task_id, message, message, now);
      });
    }
  }

  async reconcileOnStartup() {
    const pending = this.db.prepare(`
      SELECT * FROM schedule_runs WHERE status IN ('RUNNING_PRECHECK', 'PENDING_DISPATCH')
    `).all();
    for (const run of pending) {
      // The Hub can commit submission just before a crash interrupts #linkTask.
      const task = this.#submittedTask(run);
      if (task) {
        this.#linkTask(run, task.task_id);
      } else if (run.status === 'RUNNING_PRECHECK') {
        const s = this.db.prepare('SELECT * FROM schedules WHERE schedule_id = ?').get(run.schedule_id);
        this.#finishEarly(s, run, 'PRECHECK_ERROR', 'Hub restarted during precheck');
      }
    }
    this.#reconcileTasksSync();
    this.#recoverDeliveries();
  }
}
