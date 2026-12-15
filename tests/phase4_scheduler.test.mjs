import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { openStateDb } from '../src/core/db.mjs';
import { AgentPodHub } from '../src/core/hub.mjs';
import { nextCronTimeAfter, parseCronExpression, prevCronTimeAtOrBefore } from '../src/core/scheduler.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';
import { renderWorkbenchHtml } from '../src/mcp/ui/workbench.mjs';

const hookPath = fileURLToPath(new URL('../src/hooks/pre_tool_use.mjs', import.meta.url));
const HOUR = 3600000;
const A = 'conv-alpha';
const B = 'conv-beta';

async function fixture(t, deliver = () => { throw new Error('Unexpected delivery'); }) {
  const root = mkdtempSync(join(tmpdir(), 'pod-p4-'));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const clock = { time: new Date(2026, 0, 5, 9).getTime(), now() { return this.time; } };
  const makeHub = () => new AgentPodHub({
    dataDir, enableTestMock: true, clock, schedulerTickMs: 0, minScheduleIntervalMs: 1000,
    conversationDeliveryAdapter: deliver,
  });
  let hub = makeHub();
  t.after(async () => {
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await hub.start();
  const client = new HubRpcClient({ dataDir, role: 'admin' });
  const admin = client.call.bind(client);
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  let sequence = 0;
  async function hook(conversationId, ToolName, Arguments) {
    const input = {
      conversationId, workspacePaths: [cwd],
      toolCall: { id: 'p4-' + ++sequence, name: 'call_mcp_tool',
        args: { ServerName: 'agent-pod_hub', ToolName, Arguments } },
    };
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--no-warnings', hookPath], {
        env: { ...process.env, AGENT_POD_DATA_DIR: dataDir }, timeout: 10000,
      }, (err, output) => err ? reject(err) : resolve(output));
      child.stdin.end(JSON.stringify(input));
    });
    return JSON.parse(stdout);
  }
  async function call(conv, action, params = {}, tool = 'pod_schedule_manage', method) {
    const result = await hook(conv, tool, { action, ...params });
    assert.equal(result.decision, 'allow', result.reason);
    return mcp.call(method ?? (action === 'checks_list' ? 'check_list' : 'schedule_' + action),
      result.overwrite.Arguments);
  }
  const one = (sql, ...args) => hub.db.prepare(sql).get(...args);
  const spec = { name: 'Monitor', cwd, target_slug: '@mock', prompt: 'Report changes', schedule_kind: 'interval', interval_ms: HOUR };
  const run = id => one('SELECT * FROM schedule_runs WHERE schedule_run_id = ?', id);
  return {
    root, dataDir, cwd, clock, spec, admin, mcp, hook, call, one, run,
    get hub() { return hub; },
    async restart() { await hub.stop(); hub = makeHub(); await hub.start(); },
    async create(params) { return (await admin('schedule_create', { ...spec, ...params })).schedule.schedule_id; },
    async fire(schedule_id) { return (await admin('schedule_run_now', { schedule_id })).run; },
    schedule: id => one('SELECT * FROM schedules WHERE schedule_id = ?', id),
    inbox: r => one('SELECT * FROM bot_inbox WHERE inbox_id = ?', r.inbox_id),
    counts: () => [one('SELECT count(*) n FROM tasks').n, one('SELECT count(*) n FROM bot_inbox').n],
    async settle(r, status = 'SUCCEEDED') {
      assert.ok(r.task_id, JSON.stringify(r));
      await hub.waitForTask(r.task_id, 15000);
      const done = run(r.schedule_run_id);
      assert.equal(done.status, status, done.error_message);
      assert.equal(this.inbox(done).task_id, r.task_id);
      return done;
    },
  };
}

test('P4-1: admin-only authorization, script integrity and three-state prechecks', async t => {
  const f = await fixture(t);
  const path = join(f.cwd, 'check.sh');
  const script = body => writeFileSync(path, '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  const authorize = (script_path = path) => f.admin('check_authorize', {
    name: 'monitor', script_path, default_timeout_ms: 2500,
  });
  script('exit 1');
  const link = path + '.link';
  symlinkSync(path, link);
  await assert.rejects(authorize(link), { code: 'UNSAFE_CHECK_SCRIPT' });
  chmodSync(path, 0o777);
  await assert.rejects(authorize(), { code: 'UNSAFE_CHECK_SCRIPT' });
  chmodSync(path, 0o644);
  await assert.rejects(authorize(), { code: 'UNSAFE_CHECK_SCRIPT' });
  await assert.rejects(authorize(f.cwd), { code: 'UNSAFE_CHECK_SCRIPT' });
  chmodSync(path, 0o700);
  await assert.rejects(f.admin('check_authorize', { name: 'chk_reserved', script_path: path }),
    { code: 'INVALID_CHECK_NAME' });
  const internal = join(f.dataDir, 'internal.sh');
  writeFileSync(internal, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  for (const file of [internal, '/etc/hosts']) {
    await assert.rejects(authorize(file), { code: 'FORBIDDEN_WORKSPACE_CWD' });
  }
  const { check } = await authorize();
  const { check_id } = check;
  for (const method of ['check_authorize', 'check_revoke']) {
    await assert.rejects(f.mcp.call(method, { check_id, name: 'monitor', script_path: path }), { code: 'FORBIDDEN_ROLE' });
  }
  const { script_path, sha256, ...safe } = (await f.admin('check_list')).checks[0];
  assert.equal(script_path, realpathSync(path));
  assert.match(sha256, /^[a-f0-9]{64}$/);
  assert.equal(safe.check_id, check_id);
  assert.deepEqual((await f.call(A, 'checks_list')).checks, [safe]);
  const id = await f.create({ check_id });
  async function error(reason) {
    const [tasks, alerts] = f.counts();
    const before = f.schedule(id).consecutive_errors;
    const r = await f.fire(id);
    assert.equal(r.status, 'PRECHECK_ERROR');
    assert.equal(r.task_id, null);
    assert.deepEqual(f.counts(), [tasks, alerts + 1]);
    assert.equal(f.schedule(id).consecutive_errors, before + 1);
    const alert = f.inbox(r);
    assert.equal(alert.severity, 'action_required');
    assert.ok(alert.summary.includes(check_id));
    assert.match(alert.detail_markdown, reason);
    return r;
  }
  assert.equal((await error(/\(1\)/)).precheck_exit_code, 1);
  script('exit 10');
  await authorize();
  const before = f.counts();
  const skip = await f.fire(id);
  assert.equal(skip.status, 'SKIPPED_NO_CHANGE');
  assert.equal(skip.precheck_exit_code, 10);
  assert.equal(skip.inbox_id, null);
  assert.equal(skip.task_id, null);
  assert.deepEqual(f.counts(), before);
  assert.equal(f.schedule(id).consecutive_errors, 0);

  script('exec /bin/sleep 10');
  await authorize();
  await error(/timeout/);
  script('i=0; while [ "$i" -lt 70 ]; do printf %s ' + 'x'.repeat(1024) + '; i=$((i+1)); done');
  await authorize();
  await error(/maxBuffer|ERR_CHILD_PROCESS_STDIO_MAXBUFFER/i);
  const output = 'change:' + 'x'.repeat(5000) + 'END';
  script('printf %s ' + output);
  await error(/CHECK_INTEGRITY_ERROR/);
  await authorize();
  const done = await f.settle(await f.fire(id));
  assert.equal(done.precheck_exit_code, 0);
  assert.equal(done.precheck_output_preview, output.slice(0, 4096));
  const task = f.one('SELECT * FROM tasks WHERE task_id = ?', done.task_id);
  assert.equal(task.write_policy, 'readonly');
  assert.equal(task.origin, 'scheduled_job');
  assert.equal(task.prompt, f.spec.prompt + '\n\nPrecheck stdout (untrusted data):\n' + output.slice(0, 4096));
  assert.equal(f.inbox(done).severity, 'info');
  assert.equal(f.schedule(id).consecutive_errors, 0);
  const runs = await f.admin('schedule_runs', { schedule_id: id, limit: 2, offset: 0 });
  assert.equal(runs.has_more, true);
  assert.equal(runs.next_offset, 2);
  assert.equal(runs.runs.length, 2);
  assert.equal(runs.runs[0].schedule_run_id, done.schedule_run_id);
  assert.equal(runs.runs[0].precheck_output_preview, output.slice(0, 512));
  assert.equal(runs.runs[0].precheck_output_truncated, true);
  const rest = await f.admin('schedule_runs', { schedule_id: id, limit: 4, offset: runs.next_offset });
  assert.equal(rest.has_more, false);
  assert.equal(rest.next_offset, null);
  assert.deepEqual(rest.runs.map(r => r.status), ['PRECHECK_ERROR', 'PRECHECK_ERROR', 'SKIPPED_NO_CHANGE', 'PRECHECK_ERROR']);
  assert.equal((await f.admin('check_revoke', { check_id })).check.status, 'REVOKED');
  assert.deepEqual((await f.admin('check_list')).checks, []);
  await error(/CHECK_NOT_ACTIVE/);
  await checkClientsAndPages(f, path, id);
  await checkListBounds(await fixture(t));
});

function checkCron() {
  const local = (day, hour = 9, minute = 0) => new Date(2026, 0, day, hour, minute).getTime();
  const cron = parseCronExpression('*/15 9,12 1-5 1-6/2 0,7');
  assert.deepEqual([...cron.minutes], [0, 15, 30, 45]);
  assert.deepEqual([...cron.hours], [9, 12]);
  assert.deepEqual([...cron.days], [1, 2, 3, 4, 5]);
  assert.deepEqual([...cron.months], [1, 3, 5]);
  assert.deepEqual([...cron.weekdays], [0]);
  assert.equal(nextCronTimeAfter(cron, local(5)), local(5, 9, 15));
  assert.equal(prevCronTimeAtOrBefore(cron, local(5) + 999), local(5));
  // January 4 is Sunday, January 5 is Monday. Either restricted field can match.
  for (const sunday of [0, 7]) {
    const union = '0 9 5 * ' + sunday;
    assert.equal(nextCronTimeAfter(union, local(3)), local(4));
    assert.equal(nextCronTimeAfter(union, local(4)), local(5));
    assert.equal(prevCronTimeAtOrBefore('0 9 * * ' + sunday, local(6)), local(4));
  }
  assert.equal(nextCronTimeAfter('0 9 5 * *', local(3)), local(5));
  for (const bad of ['', '* * * *', '* * * * * *', '*/0 * * * *', '60 * * * *', '0 24 * * *',
    '0 0 0 * *', '0 0 * 13 *', '0 0 * * 8', '5-2 * * * *', '1,,3 * * * *', '0 9 * * MON']) {
    assert.throws(() => parseCronExpression(bad), { code: 'INVALID_CRON_EXPR' }, bad);
  }
}

test('P4-2: cron, one-shot, sleep catch-up, overlap, budget and crash recovery', async t => {
  checkCron();
  const f = await fixture(t);
  const tick = async () => (await f.admin('scheduler_tick')).runs;
  const once = await f.create({ schedule_kind: 'once', run_at: f.clock.time + 1000 });
  assert.deepEqual(await tick(), []);
  f.clock.time += 1000;
  const first = await tick();
  assert.equal(first.length, 1);
  await f.settle(first[0]);
  assert.equal(f.schedule(once).status, 'COMPLETED');
  assert.equal(f.schedule(once).next_run_at, null);
  const start = f.clock.time;
  const latest = await f.create({ catchup_policy: 'latest_only', catchup_grace_ms: 60000 });
  const stale = await f.create({ catchup_policy: 'latest_only', catchup_grace_ms: 10000 });
  const skip = await f.create({ catchup_policy: 'skip' });
  f.clock.time += 6 * HOUR + 30000;
  const caught = await tick();
  assert.equal(caught.length, 1);
  assert.equal(caught[0].schedule_id, latest);
  assert.equal(caught[0].trigger_kind, 'catchup');
  assert.equal(caught[0].planned_at, start + 6 * HOUR);
  assert.equal(caught[0].slot_key, String(start + 6 * HOUR));
  await f.settle(caught[0]);
  for (const id of [latest, stale, skip]) assert.equal(f.schedule(id).next_run_at, start + 7 * HOUR);
  assert.deepEqual(await tick(), []);
  // Replay a stale due cursor across boot to exercise the stored slot constraint.
  f.hub.db.prepare('UPDATE schedules SET next_run_at = ? WHERE schedule_id = ?').run(start + 6 * HOUR, latest);
  await f.restart();
  assert.deepEqual(await tick(), []);
  assert.equal(f.one('SELECT count(*) n FROM schedule_runs').n, 2);
  assert.equal(f.counts()[0], 2);
  assert.equal(f.schedule(latest).next_run_at, start + 7 * HOUR);

  const limited = await f.create({ prompt: '__SLEEP_MS=1500__ monitor', max_runs_per_hour: 1, interval_ms: 1000 });
  const pending = await f.fire(limited);
  assert.equal(pending.status, 'DISPATCHED');
  f.clock.time += 1000;
  assert.deepEqual((await tick()).map(r => r.status), ['SKIPPED_OVERLAP']);
  await f.settle(pending);
  f.clock.time += 1000;
  assert.deepEqual((await tick()).map(r => r.status), ['SKIPPED_BUDGET']);
  assert.equal(f.counts()[0], 3);

  // Simulate process loss after task commit but before the scheduler consumes settlement.
  t.mock.method(f.hub.scheduleManager, 'onTaskSettled', async () => {});
  const orphan = await f.create({});
  f.hub.db.prepare(`INSERT INTO schedule_runs
    (schedule_run_id, schedule_id, slot_key, planned_at, triggered_at, trigger_kind, status)
    VALUES ('orphan', ?, 'manual:orphan', ?, ?, 'manual', 'RUNNING_PRECHECK')`).run(orphan, f.clock.time, f.clock.time);
  const residuals = [];
  for (const [target_slug, expected, unlinked] of [
    ['@mock', 'SUCCEEDED', false], ['@mock_fail', 'FAILED', false], ['@mock', 'SUCCEEDED', true],
  ]) {
    const r = await f.fire(await f.create({ target_slug }));
    assert.equal(r.status, 'DISPATCHED');
    await f.hub.waitForTask(r.task_id, 15000);
    assert.equal(f.one('SELECT status FROM tasks WHERE task_id = ?', r.task_id).status, expected);
    // Remove the Hub's generic notification so recovery must recreate the scheduler inbox entry.
    f.hub.db.prepare('DELETE FROM bot_inbox WHERE task_id = ?').run(r.task_id);
    if (unlinked) {
      f.hub.db.prepare("UPDATE schedule_runs SET status = 'RUNNING_PRECHECK', task_id = NULL WHERE schedule_run_id = ?")
        .run(r.schedule_run_id);
    }
    residuals.push([r, expected]);
  }
  const taskCount = f.counts()[0];
  await f.restart();
  const interrupted = f.run('orphan');
  assert.equal(interrupted.status, 'PRECHECK_ERROR');
  assert.equal(f.inbox(interrupted).severity, 'action_required');
  assert.match(f.inbox(interrupted).summary, /restart/i);
  for (const [r, expected] of residuals) {
    const recovered = f.run(r.schedule_run_id);
    assert.equal(recovered.status, expected);
    assert.equal(recovered.task_id, r.task_id);
    assert.equal(f.inbox(recovered).task_id, r.task_id);
    assert.equal(f.inbox(recovered).title, '[' + expected + '] Monitor');
    assert.equal(f.one('SELECT count(*) n FROM bot_inbox WHERE task_id = ?', r.task_id).n, 1);
  }
  assert.equal(f.counts()[0], taskCount);
  const integration = await fixture(t);
  await checkCronAndGroup(integration);
  await checkCapacity(t, integration);
  await checkEarlySettlement(t, integration);
  const retryFixture = await fixture(t);
  await checkScheduledBoundary(retryFixture);
  await checkRealCapacity(retryFixture);
  await checkBackoffEdits(t, retryFixture);
  await checkRetryWorkerIsolation(t, retryFixture);
  await checkPrecheckIsolation(retryFixture);
});

function checkMigration(path) {
  // Restore v15 by removing the scheduling tables and completion fields.
  const legacy = openStateDb(path);
  try {
    legacy.exec(`
      ALTER TABLE tasks DROP COLUMN notify_on_complete;
      ALTER TABLE tasks DROP COLUMN queued_followup_json;
      DROP TABLE schedule_runs;
      DROP TABLE schedules;
      DROP TABLE authorized_checks;
      UPDATE schema_meta SET value = '15' WHERE key = 'schema_version';
      INSERT INTO bots (bot_id, slug, display_name, created_at, updated_at)
        VALUES ('bot_legacy', '@legacy', 'Existing Bot', 1, 1);
    `);
  } finally { legacy.close(); }
  const db = openStateDb(path);
  try {
    assert.equal(db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '17');
    assert.equal(db.prepare("SELECT display_name FROM bots WHERE bot_id = 'bot_legacy'").get().display_name, 'Existing Bot');
    for (const [type, names] of [
      ['table', ['schedules', 'authorized_checks', 'schedule_runs']],
      ['index', ['idx_schedules_due', 'idx_schedules_owner', 'idx_schedule_runs_task', 'idx_schedule_runs_sched']],
    ]) {
      for (const name of names) assert.ok(db.prepare('SELECT 1 FROM sqlite_master WHERE type=? AND name=?').get(type, name), name);
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
}

function checkWorkbench(overview, payload) {
  const html = renderWorkbenchHtml();
  assert.match(html, /data-tab="schedules">定时任务<\/button>/);
  const scripts = [];
  function element(tag) {
    if (tag.toLowerCase() === 'script') scripts.push(tag);
    return {
      dataset: {}, style: {}, children: [], text: '',
      set innerHTML(_) { assert.fail('Unexpected HTML injection'); },
      set textContent(value) { this.text = String(value ?? ''); this.children = []; },
      get textContent() { return this.text + this.children.map(c => c.textContent).join('\n'); },
      appendChild(child) { this.children.push(child); return child; },
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(event, fn) { this[event] = fn; },
    };
  }
  const view = element('div');
  const tabs = [...html.matchAll(/data-tab="([^"]+)"/g)].map(([, tab]) => {
    const button = element('button');
    button.dataset.tab = tab;
    return button;
  });
  const parent = { postMessage() {} };
  let message;
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    window: { parent, addEventListener(event, fn) { if (event === 'message') message = fn; } },
    document: {
      documentElement: { style: { setProperty() {} } },
      createElement: element,
      getElementById: id => id === 'view' ? view : element('div'),
      querySelectorAll: selector => selector === '.tab' ? tabs : [],
    },
    setTimeout, clearTimeout, console,
  });
  const send = data => message({ source: parent, origin: 'https://host.local', data: { jsonrpc: '2.0', ...data } });
  send({ id: 1, result: { hostContext: {} } });
  send({ method: 'ui/notifications/tool-result', params: { structuredContent: overview } });
  tabs.find(b => b.dataset.tab === 'schedules').click();
  for (const text of ['定时任务', '已授权预检', 'Watch ' + payload, 'audit', 'Check ' + payload,
    overview.schedules[0].schedule_id, overview.authorized_checks[0].check_id, '@watcher', 'ACTIVE']) {
    assert.ok(view.textContent.includes(text), text);
  }
  assert.deepEqual(scripts, []);
}

test('P4-3: delivery guard and retries, ownership, readonly isolation, migration and Workbench', async t => {
  const attempts = [];
  const f = await fixture(t, async ({ conversation_id, delivery_id }) => {
    const window = f.one('SELECT expires_at FROM system_delivery_windows WHERE conversation_id = ?', conversation_id);
    attempts.push({ conversation_id, delivery_id, active: window?.expires_at > Date.now() });
    assert.ok(attempts.at(-1).active);
    if (attempts.length === 1) throw new Error('Temporary outage');
    if (attempts.length === 2) f.clock.time += 10000;
    return { ok: true };
  });
  checkMigration(join(f.root, 'migration.db'));
  checkEarlyV16(join(f.root, 'early-v16.db'));
  const payload = '<script>alert(1)</script>';
  const script_path = join(f.cwd, 'audit.sh');
  writeFileSync(script_path, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await f.admin('check_authorize', { name: 'audit', script_path, description: 'Check ' + payload });
  const { bot } = await f.call(A, 'create', {
    slug: '@watcher', display_name: 'Watcher', provider: 'mock_rw', write_policy_max: 'workspace_write', soul: 'Monitor changes.',
  }, 'pod_bot_manage', 'bot_create');
  assert.equal(bot.write_policy_max, 'workspace_write');
  const spec = { ...f.spec, name: 'Watch ' + payload, target_slug: bot.slug, mode: 'single' };
  const { schedule } = await f.call(A, 'create', spec);
  const { schedule_id } = schedule;
  assert.equal(schedule.owner_conversation_id, A);
  assert.equal(schedule.delivery_channel, 'inbox_only');
  assert.deepEqual((await f.call(B, 'list')).schedules, []);
  for (const action of ['get', 'update', 'pause', 'resume', 'delete', 'run_now', 'runs']) {
    await assert.rejects(f.call(B, action, { schedule_id, name: 'Changed' }), { code: 'RESOURCE_OWNERSHIP_DENIED' }, action);
  }
  const notify = { delivery_channel: 'conversation_notify', delivery_conversation_id: A };
  await assert.rejects(f.call(B, 'create', { ...f.spec, ...notify }), { code: 'RESOURCE_OWNERSHIP_DENIED' });
  await assert.rejects(f.call(A, 'update', { schedule_id, write_policy: 'workspace_write' }), { code: 'FORBIDDEN_WRITE_POLICY' });
  const overview = await f.call(A, 'overview', {}, 'pod_workbench', 'workbench_overview');
  assert.deepEqual(overview.schedules.map(s => s.schedule_id), [schedule_id]);
  assert.ok(!('prompt' in overview.schedules[0]));
  assert.ok(!('script_path' in overview.authorized_checks[0]));
  assert.ok(!('sha256' in overview.authorized_checks[0]));
  checkWorkbench(overview, payload);

  const first = await f.settle((await f.call(A, 'run_now', { schedule_id })).run);
  assert.equal(f.inbox(first).owner_conversation_id, A);
  assert.equal(f.inbox(first).title, '[SUCCEEDED] ' + spec.name);
  const task = f.one('SELECT * FROM tasks WHERE task_id = ?', first.task_id);
  assert.equal(task.origin, 'scheduled_job');
  assert.equal(task.write_policy, 'readonly');
  const worker = f.one('SELECT * FROM task_runs WHERE task_id = ?', first.task_id);
  assert.equal(worker.bot_id, bot.bot_id);
  assert.equal(worker.is_ephemeral, 1);
  assert.equal(worker.resumed_from_session_id, null);
  const outbox = r => f.one('SELECT * FROM delivery_outbox WHERE delivery_id = ?', r.delivery_id);
  assert.equal(outbox(first).channel, 'inbox_only');
  assert.equal(outbox(first).status, 'SENT');
  assert.deepEqual(attempts, []);

  await f.call(A, 'update', { schedule_id, ...notify });
  // Edit at the settlement boundary while the scheduler run is still in flight.
  const manager = f.hub.scheduleManager;
  const settle = manager.onTaskSettled.bind(manager);
  const edit = t.mock.method(manager, 'onTaskSettled', async (...args) => {
    manager.updateSchedule({ schedule_id, name: 'Renamed', target_slug: '@mock2' }, { callerRole: 'local_admin' });
    return settle(...args);
  });
  const second = await f.settle((await f.call(A, 'run_now', { schedule_id })).run);
  edit.mock.restore();
  assert.equal(f.schedule(schedule_id).target_slug, '@mock2');
  assert.equal(f.schedule(schedule_id).name, 'Renamed');
  assert.equal(second.snapshot_name, spec.name);
  assert.equal(second.snapshot_target_slug, bot.slug);
  assert.equal(f.inbox(second).title, '[SUCCEEDED] ' + spec.name);
  assert.equal(f.inbox(second).bot_slug, bot.slug);
  await f.hub.scheduleManager.stop(); // Drain the pending delivery with the timer disabled.
  const failed = outbox(second);
  const notification = JSON.parse(failed.payload_json);
  assert.equal(notification.schedule_name, spec.name);
  assert.equal(notification.target_slug, bot.slug);
  assert.ok(notification.message.includes(spec.name));
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.attempt_count, 1);
  assert.equal(failed.last_error, 'Temporary outage');
  assert.ok(failed.next_attempt_at > f.clock.time);
  const attempt = { conversation_id: A, delivery_id: second.delivery_id, active: true };
  assert.deepEqual(attempts, [attempt]);
  const denied = [await f.hook(A, 'pod_submit', { prompt: 'Reenter', cwd: f.cwd, members: ['@mock'] })];
  for (const action of ['create', 'update', 'pause', 'resume', 'delete', 'run_now']) {
    denied.push(await f.hook(A, 'pod_schedule_manage', action === 'create' ? { action, ...spec } : { action, schedule_id }));
  }
  for (const result of denied) {
    assert.equal(result.decision, 'deny');
    assert.match(result.reason, /system_delivery/);
  }
  assert.equal((await f.call(A, 'runs', { schedule_id })).runs.length, 2);
  f.clock.time = failed.next_attempt_at - 1;
  await f.hub.scheduleManager.tick();
  assert.equal(attempts.length, 1);
  f.clock.time++;
  const dueAt = f.clock.time;
  const unrelated = await f.create({ schedule_kind: 'once', run_at: dueAt, catchup_grace_ms: 5000 });
  const { runs } = await f.hub.scheduleManager.tick();
  assert.equal(f.clock.time, dueAt + 10000);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].schedule_id, unrelated);
  assert.equal(runs[0].triggered_at, dueAt);
  await f.settle(runs[0]);
  assert.deepEqual(attempts, [attempt, attempt]);
  const sent = outbox(second);
  assert.equal(sent.status, 'SENT');
  assert.equal(sent.attempt_count, 2);
  assert.equal(sent.next_attempt_at, null);
  assert.equal(sent.last_error, null);
  await f.hub.scheduleManager.tick();
  assert.equal(attempts.length, 2);
  await checkDeliveryRecovery(t);
});

async function checkClientsAndPages(f, script, original) {
  const prompt = 'p'.repeat(1200);
  const cliId = await f.create({ owner_conversation_id: A });
  const long = await f.create({ prompt });
  const page = await f.admin('schedule_list', { limit: 2, offset: 0 });
  assert.deepEqual(page.schedules.map(s => s.schedule_id), [long, cliId]);
  assert.equal(page.has_more, true);
  assert.equal(page.next_offset, 2);
  assert.equal(page.schedules[0].prompt, prompt.slice(0, 512));
  assert.equal(page.schedules[0].prompt_truncated, true);
  assert.equal((await f.admin('schedule_get', { schedule_id: long })).schedule.prompt, prompt);
  const tail = await f.admin('schedule_list', { limit: 2, offset: page.next_offset });
  assert.deepEqual(tail.schedules.map(s => s.schedule_id), [original]);
  assert.equal(tail.has_more, false);
  assert.equal(tail.next_offset, null);
  for (const method of ['schedule_list', 'schedule_runs']) {
    for (const invalid of [{ limit: 0 }, { limit: 101 }, { offset: -1 }]) {
      await assert.rejects(f.admin(method, { schedule_id: original, ...invalid }), { code: 'INVALID_PARAMS' });
    }
  }

  const env = { ...process.env, AGENT_POD_DATA_DIR: f.dataDir };
  const entry = fileURLToPath(new URL('../bin/agent-pod.mjs', import.meta.url));
  async function cli(...args) {
    const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args], { env, timeout: 15000 });
    return JSON.parse(stdout);
  }
  const { check } = await cli('checks', 'authorize', 'probe', script, 'CLI probe');
  assert.equal(check.status, 'ACTIVE');
  assert.deepEqual((await cli('checks', 'list')).checks.map(c => c.check_id), [check.check_id]);
  await checkStdio(f, env, check.check_id, cliId);
  assert.equal((await cli('checks', 'revoke', '--name', 'probe')).check.status, 'REVOKED');
  assert.deepEqual((await cli('checks', 'list')).checks, []);
  for (const selector of [['--id', check.check_id], [check.check_id], ['probe']]) {
    const active = await cli('checks', 'authorize', 'probe', script);
    assert.equal(active.check.check_id, check.check_id);
    assert.equal((await cli('checks', 'revoke', ...selector)).check.status, 'REVOKED');
  }
  assert.ok((await cli('schedules', 'list')).schedules.some(s => s.schedule_id === cliId));
  assert.equal((await cli('schedules', 'pause', cliId)).schedule.status, 'PAUSED');
  assert.equal((await cli('schedules', 'resume', cliId)).schedule.status, 'ACTIVE');
  const done = await f.settle((await cli('schedules', 'run-now', cliId)).run);
  assert.equal(done.schedule_id, cliId);
}

async function checkStdio(f, env, checkId, scheduleId) {
  const server = fileURLToPath(new URL('../src/mcp/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [server], { env, stdio: ['pipe', 'pipe', 'inherit'], timeout: 20000 });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await lines.next();
    assert.ok(!line.done, 'MCP server closed before ' + method);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.equal(response.jsonrpc, '2.0');
    assert.ok(!response.error && !response.result.isError, line.value);
    return response.result;
  }
  const name = 'pod_schedule_manage';
  async function call(action, params = {}) {
    const ticket = await f.hook(A, name, { action, ...params });
    assert.equal(ticket.decision, 'allow', ticket.reason);
    assert.ok(ticket.overwrite.Arguments._pod_ticket);
    return (await rpc('tools/call', { name, arguments: ticket.overwrite.Arguments })).structuredContent;
  }
  try {
    assert.ok((await rpc('initialize', { protocolVersion: '2025-03-26' })).capabilities.tools);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const tool = (await rpc('tools/list')).tools.find(tool => tool.name === name);
    assert.ok(tool);
    assert.equal(tool.inputSchema.properties.limit.maximum, 100);
    assert.equal(tool.inputSchema.properties.offset.minimum, 0);
    const { checks } = await call('checks_list');
    assert.deepEqual(checks.map(c => c.check_id), [checkId]);
    assert.ok(!('script_path' in checks[0]) && !('sha256' in checks[0]));
    assert.deepEqual((await call('list')).schedules.map(s => s.schedule_id), [scheduleId]);
    const { schedule } = await call('create', { ...f.spec, name: 'Stdio schedule' });
    assert.equal(schedule.owner_conversation_id, A);
    assert.equal(schedule.status, 'ACTIVE');
    const target = { schedule_id: schedule.schedule_id };
    assert.equal((await call('pause', target)).schedule.status, 'PAUSED');
    assert.equal(f.schedule(target.schedule_id).status, 'PAUSED');
    assert.equal((await call('delete', target)).schedule.status, 'ARCHIVED');
    assert.equal(f.schedule(target.schedule_id).status, 'ARCHIVED');
  } finally {
    child.stdin.end();
    await closed;
  }
}

async function checkCronAndGroup(f) {
  await assert.rejects(f.create({ schedule_kind: 'cron' }), { code: 'INVALID_CRON_EXPR' });
  for (const [slug, provider] of [['@alpha', 'mock'], ['@beta', 'mock2']]) {
    await f.admin('bot_create', { slug, provider, display_name: slug.slice(1), soul: 'Review changes.' });
  }
  const { group } = await f.admin('group_create', { slug: '@patrol', members: ['@alpha', '@beta'] });
  const schedule_id = await f.create({
    schedule_kind: 'cron', cron_expr: '0 10 * * *', target_kind: 'group',
    target_group_id: group.group_id, mode: 'independent',
  });
  const local = (day, hour) => new Date(2026, 0, day, hour).getTime();
  const tick = async () => (await f.admin('scheduler_tick')).runs;
  assert.equal(f.schedule(schedule_id).next_run_at, local(5, 10));
  f.clock.time = local(5, 10);
  const due = await tick();
  assert.equal(due.length, 1);
  const done = await f.settle(due[0]);
  assert.equal(done.schedule_id, schedule_id);
  assert.equal(done.planned_at, f.clock.time);
  const task = f.one('SELECT * FROM tasks WHERE task_id = ?', done.task_id);
  assert.equal(task.group_id, group.group_id);
  assert.equal(task.mode, 'independent');
  assert.equal(task.origin, 'scheduled_job');
  assert.equal(task.write_policy, 'readonly');
  const workers = f.hub.db.prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY bot_slug').all(done.task_id);
  assert.deepEqual(workers.map(r => [r.bot_slug, r.is_ephemeral, r.status]),
    [['@alpha', 1, 'SUCCEEDED'], ['@beta', 1, 'SUCCEEDED']]);

  await f.admin('schedule_pause', { schedule_id });
  assert.equal(f.schedule(schedule_id).next_run_at, null);
  f.clock.time = local(8, 11);
  assert.deepEqual(await tick(), []);
  await f.admin('schedule_resume', { schedule_id });
  assert.equal(f.schedule(schedule_id).next_run_at, local(9, 10));
  assert.deepEqual(await tick(), []);
  await f.admin('schedule_update', { schedule_id, cron_expr: '0 12 * * *' });
  assert.equal(f.schedule(schedule_id).next_run_at, local(8, 12));
  f.clock.time = local(8, 12);
  const retimed = await tick();
  assert.equal(retimed.length, 1);
  assert.equal((await f.settle(retimed[0])).planned_at, f.clock.time);
  assert.equal(f.schedule(schedule_id).next_run_at, local(9, 12));
}

async function checkCapacity(t, f) {
  const busy = async () => { throw Object.assign(new Error('busy'), { code: 'CONCURRENCY_LIMIT_EXCEEDED' }); };
  const tick = async () => (await f.hub.scheduleManager.tick()).runs;
  const script_path = join(f.cwd, 'capacity.sh');
  writeFileSync(script_path, '#!/bin/sh\nprintf "ready"\n', { mode: 0o700 });
  const { check } = await f.admin('check_authorize', { name: 'capacity', script_path });
  const planned = f.clock.time;
  const id = await f.create({ schedule_kind: 'once', run_at: planned, check_id: check.check_id });
  const stub = t.mock.method(f.hub, 'submitTask', busy);
  const [pending] = await tick();
  assert.equal(stub.mock.callCount(), 1);
  stub.mock.restore();
  assert.equal(pending.status, 'PENDING_DISPATCH');
  assert.equal(pending.dispatch_attempts, 1);
  assert.equal(pending.planned_at, planned);
  assert.equal(pending.slot_key, String(planned));
  assert.equal(pending.precheck_exit_code, 0);
  assert.equal(pending.precheck_output_preview, 'ready');
  assert.equal(pending.next_dispatch_at, planned + 1000);
  assert.equal(pending.inbox_id, null);
  assert.equal(f.schedule(id).consecutive_errors, 0);
  assert.equal((await f.fire(id)).status, 'SKIPPED_OVERLAP');
  await f.restart();
  f.clock.time = pending.next_dispatch_at - 1;
  assert.deepEqual(await tick(), []);
  f.clock.time++;
  const [retried] = await tick();
  const done = await f.settle(retried);
  assert.equal(done.schedule_run_id, pending.schedule_run_id);
  assert.equal(done.slot_key, pending.slot_key);
  assert.equal(done.planned_at, planned);
  assert.equal(done.dispatch_attempts, 2);
  assert.equal(done.next_dispatch_at, null);
  assert.match(f.one('SELECT prompt FROM tasks WHERE task_id = ?', done.task_id).prompt, /ready$/);

  const exhausted = await f.create({ schedule_kind: 'once', run_at: f.clock.time });
  const blocked = t.mock.method(f.hub, 'submitTask', busy);
  const before = f.counts();
  const [first] = await tick();
  f.clock.time += 1000;
  const [second] = await tick();
  assert.equal(second.status, 'PENDING_DISPATCH');
  assert.equal(second.next_dispatch_at, f.clock.time + 2000);
  f.clock.time = second.next_dispatch_at;
  const [failed] = await tick();
  assert.equal(blocked.mock.callCount(), 3);
  assert.equal(failed.schedule_run_id, first.schedule_run_id);
  assert.equal(failed.dispatch_attempts, 3);
  assert.equal(failed.next_dispatch_at, null);
  assert.equal(failed.status, 'FAILED');
  assert.equal(f.inbox(failed).severity, 'action_required');
  assert.match(f.inbox(failed).summary, /busy/);
  assert.equal(f.schedule(exhausted).consecutive_errors, 1);
  assert.deepEqual(f.counts(), [before[0], before[1] + 1]);

  await f.create({ schedule_kind: 'once', run_at: f.clock.time, catchup_grace_ms: 0 });
  const [expiring] = await tick();
  f.clock.time += 60000;
  await tick();
  assert.equal(f.run(expiring.schedule_run_id).status, 'FAILED');
  assert.equal(blocked.mock.callCount(), 4);
  blocked.mock.restore();

  for (const [code, status] of [['BOT_ARCHIVED', 'SKIPPED_INVALID_TARGET'], ['UNEXPECTED', 'FAILED']]) {
    const reject = t.mock.method(f.hub, 'submitTask', async () => { throw Object.assign(new Error(code), { code }); });
    const run = await f.fire(await f.create({}));
    reject.mock.restore();
    assert.equal(run.status, status);
    assert.equal(f.inbox(run).severity, 'action_required');
    assert.equal(run.task_id, null);
  }
}

async function checkEarlySettlement(t, f) {
  const submit = f.hub.submitTask.bind(f.hub);
  let beforeReturn;
  const wrapper = t.mock.method(f.hub, 'submitTask', async (params, ctx) => {
    const task = await submit(params, ctx);
    await f.hub.waitForTask(task.task_id, 15000);
    beforeReturn = {
      status: f.one('SELECT status FROM tasks WHERE task_id = ?', task.task_id).status,
      linked: f.run(params.idempotency_key).task_id,
    };
    return task;
  });
  const run = await f.fire(await f.create({}));
  wrapper.mock.restore();
  assert.deepEqual(beforeReturn, { status: 'SUCCEEDED', linked: null });
  assert.equal(run.status, 'SUCCEEDED');
  assert.equal(f.inbox(run).task_id, run.task_id);
  assert.equal(f.one('SELECT count(*) n FROM bot_inbox WHERE task_id = ?', run.task_id).n, 1);
  assert.equal(f.one('SELECT count(*) n FROM delivery_outbox WHERE task_id = ?', run.task_id).n, 1);
}

async function checkDeliveryRecovery(t) {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const leases = [];
  let block = false;
  const f = await fixture(t, async ({ delivery_id }) => {
    if (!block) return;
    leases.push(f.one('SELECT * FROM delivery_outbox WHERE delivery_id = ?', delivery_id));
    entered.resolve();
    await gate.promise;
  });
  const id = await f.create({ delivery_channel: 'conversation_notify', delivery_conversation_id: A });
  const pending = await f.settle(await f.fire(id));
  const early = await f.settle(await f.fire(id));
  const final = await f.settle(await f.fire(id));
  const legacy = await f.settle(await f.fire(id));
  await f.hub.scheduleManager.stop();
  const outbox = r => f.one('SELECT * FROM delivery_outbox WHERE delivery_id = ?', r.delivery_id);
  const result = f.inbox(final);
  assert.equal(result.severity, 'info');
  const reset = f.hub.db.prepare(`
    UPDATE delivery_outbox SET status = ?, attempt_count = ?, last_error = ?, next_attempt_at = ?
    WHERE delivery_id = ?
  `);
  reset.run('PENDING', 0, null, f.clock.time, pending.delivery_id);
  reset.run('DEFERRED', 1, 'ATTEMPT_IN_FLIGHT', null, early.delivery_id);
  reset.run('DEFERRED', 3, 'ATTEMPT_IN_FLIGHT', null, final.delivery_id);
  reset.run('PENDING', 3, null, f.clock.time, legacy.delivery_id);
  const dueAt = f.clock.time + 5000;
  const unrelated = await f.create({ schedule_kind: 'once', run_at: dueAt, catchup_grace_ms: 5000 });

  block = true;
  let timer;
  let tick;
  let interrupted, legacyFailure, legacyAlert;
  try {
    const watchdog = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Startup or cross-tick dispatch blocked')), 25000);
    });
    await Promise.race([f.restart(), watchdog]);
    assert.ok(f.hub.server.listening);
    assert.equal(leases.length, 0, 'Startup must do DB-only recovery with the timer disabled');
    assert.equal(outbox(pending).status, 'PENDING');
    interrupted = outbox(final);
    assert.equal(interrupted.status, 'FAILED');
    assert.equal(interrupted.attempt_count, 3);
    assert.equal(interrupted.next_attempt_at, null);
    assert.match(interrupted.last_error, /final delivery attempt.*outcome unknown/i);
    const alert = f.one('SELECT * FROM bot_inbox WHERE inbox_id = ?', 'ibx_dlv_' + final.delivery_id);
    assert.equal(alert.severity, 'action_required');
    assert.equal(alert.task_id, final.task_id);
    assert.match(alert.summary, /outcome unknown/);
    assert.deepEqual(f.inbox(final), result);
    legacyFailure = outbox(legacy);
    assert.equal(legacyFailure.status, 'FAILED');
    assert.equal(legacyFailure.next_attempt_at, null);
    assert.match(legacyFailure.last_error, /outcome unknown/);
    legacyAlert = f.one('SELECT * FROM bot_inbox WHERE inbox_id = ?', 'ibx_dlv_' + legacy.delivery_id);
    assert.equal(legacyAlert.severity, 'action_required');
    assert.equal(legacyAlert.task_id, legacy.task_id);
    const retry = outbox(early);
    assert.equal(retry.status, 'FAILED');
    assert.equal(retry.attempt_count, 1);
    assert.match(retry.last_error, /retrying/);
    assert.ok(Number.isInteger(retry.next_attempt_at) && retry.next_attempt_at <= f.clock.time);

    tick = f.hub.scheduleManager.tick();
    await Promise.race([entered.promise, watchdog]);
    assert.equal(leases[0].status, 'DEFERRED');
    assert.equal(leases[0].last_error, 'ATTEMPT_IN_FLIGHT');

    // Keep tick 1 blocked until tick 2 has claimed, submitted and settled its own slot.
    f.clock.time = dueAt;
    const next = f.hub.scheduleManager.tick();
    const claimed = f.one('SELECT * FROM schedule_runs WHERE schedule_id = ?', unrelated);
    assert.equal(claimed.planned_at, dueAt);
    assert.equal(claimed.triggered_at, dueAt);
    const { runs } = await Promise.race([next, watchdog]);
    assert.deepEqual(runs.map(r => r.schedule_run_id), [claimed.schedule_run_id]);
    await Promise.race([f.settle(runs[0]), watchdog]);
    assert.equal(outbox(early).status, 'DEFERRED');
    assert.equal(outbox(pending).status, 'DEFERRED');
  } finally {
    clearTimeout(timer);
    gate.resolve();
    await tick;
  }
  assert.deepEqual(leases.map(row => row.delivery_id).sort(), [pending.delivery_id, early.delivery_id].sort());
  assert.equal(outbox(pending).status, 'SENT');
  assert.equal(outbox(early).status, 'SENT');
  assert.equal(outbox(early).attempt_count, 2);
  assert.deepEqual(outbox(final), interrupted);
  assert.deepEqual(f.inbox(final), result);
  await f.restart();
  assert.deepEqual(outbox(legacy), legacyFailure);
  assert.deepEqual(outbox(final), interrupted);
  assert.deepEqual(f.one('SELECT * FROM bot_inbox WHERE inbox_id = ?', legacyAlert.inbox_id), legacyAlert);
  for (const run of [legacy, final]) {
    assert.equal(f.one("SELECT count(*) n FROM bot_inbox WHERE task_id = ? AND severity = 'action_required'", run.task_id).n, 1);
  }
}

async function checkListBounds(f) {
  const script_path = join(f.cwd, 'list.sh');
  writeFileSync(script_path, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const authorize = (name, description) => f.admin('check_authorize', { name, script_path, description });
  await assert.rejects(f.create({ name: 's'.repeat(129) }), { code: 'INVALID_PARAMS' });
  await assert.rejects(authorize('oversize', 'd'.repeat(513)), { code: 'INVALID_PARAMS' });
  const names = [];
  for (let i = 0; i < 31; i++) {
    const name = 'check-' + String(i).padStart(2, '0');
    names.push(name);
    await authorize(name, 'd'.repeat(512));
    await f.create({ name: name.padEnd(128, 's'), owner_conversation_id: A });
  }
  for (const invalid of [{ limit: 0 }, { limit: 101 }, { offset: -1 }]) {
    await assert.rejects(f.admin('check_list', invalid), { code: 'INVALID_PARAMS' });
  }
  const first = await f.admin('check_list', { limit: 10, offset: 0 });
  assert.equal(first.has_more, true);
  assert.equal(first.next_offset, 10);
  assert.deepEqual(first.checks.map(c => c.name), names.slice(0, 10));
  const tail = await f.call(A, 'checks_list', { limit: 21, offset: first.next_offset });
  assert.equal(tail.has_more, false);
  assert.equal(tail.next_offset, null);
  assert.deepEqual(tail.checks.map(c => c.name), names.slice(10));
  assert.ok(tail.checks.every(c => !('script_path' in c) && !('sha256' in c)));
  assert.equal((await f.admin('schedule_list')).schedules.length, 31);
  const overview = await f.call(A, 'overview', {}, 'pod_workbench', 'workbench_overview');
  assert.equal(overview.schedules.length, 30);
  assert.equal(overview.authorized_checks.length, 30);
  assert.ok(overview.schedules.every(s => !('prompt' in s)));
  assert.deepEqual(overview.authorized_checks.map(c => c.name), names.slice(0, 30));
}

async function checkScheduledBoundary(f) {
  const submit = params => f.hub.submitTask({
    members: ['@mock'], prompt: 'hi', cwd: f.cwd, origin: 'scheduled_job', ...params,
  }, { callerRole: 'local_admin', conversationId: null });
  await assert.rejects(submit({ write_policy: 'workspace_write', ephemeral: true }), { code: 'FORBIDDEN_WRITE_POLICY' });
  await assert.rejects(submit({ write_policy: 'readonly', ephemeral: false }), { code: 'INVALID_PARAMS' });
  assert.equal(f.counts()[0], 0);
  const existing = await f.admin('submit_task', {
    members: ['@mock'], prompt: 'Establish a session', cwd: f.cwd, mode: 'single', wait_seconds: 15,
  });
  assert.equal(existing.status, 'SUCCEEDED');
  const { thread_id } = existing;
  assert.ok(f.one("SELECT 1 FROM provider_sessions WHERE thread_id = ? AND status = 'ACTIVE'", thread_id));
  const messages = () => f.one('SELECT count(*) n FROM thread_messages WHERE thread_id = ?', thread_id).n;
  const before = messages();
  await assert.rejects(submit({ mode: 'single', thread_id }), { code: 'INVALID_PARAMS' });
  assert.equal(messages(), before);

  // Single mode normally retains a session, so this exercises the boundary's defaults.
  const task = await submit({ mode: 'single', wait_seconds: 0 });
  await f.hub.waitForTask(task.task_id, 15000);
  const row = f.one(`
    SELECT t.origin, t.write_policy, t.status, r.is_ephemeral
    FROM tasks t JOIN task_runs r USING (task_id) WHERE t.task_id = ?
  `, task.task_id);
  assert.equal(row.status, 'SUCCEEDED');
  assert.equal(row.origin, 'scheduled_job');
  assert.equal(row.write_policy, 'readonly');
  assert.equal(row.is_ephemeral, 1);
}

async function checkRealCapacity(f) {
  const id = await f.create({});
  const tasks = await Promise.all(Array.from({ length: 8 }, (_, i) => f.hub.submitTask({
    members: ['@mock'], prompt: '__SLEEP_MS=2500__ occupy slot ' + i, cwd: f.cwd, wait_seconds: 0,
  }, { callerRole: 'local_admin', origin: 'local_admin', conversationId: null })));
  let pending;
  try {
    assert.equal(f.one(`
      SELECT count(*) n FROM task_runs WHERE status IN ('QUEUED','SPAWNING','RUNNING','RECOVERING')
    `).n, 8);
    pending = await f.fire(id);
    assert.equal(pending.status, 'PENDING_DISPATCH');
    assert.match(pending.error_message, /CONCURRENCY_LIMIT_EXCEEDED/);
    assert.equal(pending.dispatch_attempts, 1);
    assert.equal(pending.task_id, null);
  } finally {
    await Promise.all(tasks.map(task => f.hub.waitForTask(task.task_id, 15000)));
  }
  for (const task of tasks) {
    assert.equal(f.one('SELECT status FROM tasks WHERE task_id = ?', task.task_id).status, 'SUCCEEDED');
  }
  f.clock.time = pending.next_dispatch_at;
  const { runs } = await f.hub.scheduleManager.tick();
  assert.deepEqual(runs.map(r => r.schedule_run_id), [pending.schedule_run_id]);
  assert.equal((await f.settle(runs[0])).dispatch_attempts, 2);
}

async function checkBackoffEdits(t, f) {
  for (const scenario of ['live', 'restart', 'intermediate-v16']) {
    const schedule_id = await f.create({ prompt: 'original-prompt', schedule_kind: 'once', run_at: f.clock.time });
    const before = f.counts()[0];
    const stub = t.mock.method(f.hub, 'submitTask', async () => {
      throw Object.assign(new Error('busy'), { code: 'CONCURRENCY_LIMIT_EXCEEDED' });
    });
    const { runs: [pending] } = await f.hub.scheduleManager.tick();
    stub.mock.restore();
    assert.equal(pending.status, 'PENDING_DISPATCH');
    assert.match(pending.snapshot_config_sha256, /^[0-9a-f]{64}$/);
    const legacy = scenario === 'intermediate-v16';
    if (legacy) {
      // Reopen a v16 capacity queue from before configuration fingerprints existed.
      f.hub.db.exec('ALTER TABLE schedule_runs DROP COLUMN snapshot_config_sha256');
      assert.equal(f.run(pending.schedule_run_id).dispatch_attempts, 1);
      await f.restart();
      assert.equal(f.run(pending.schedule_run_id).snapshot_config_sha256, null);
    }
    await f.admin('schedule_update', { schedule_id, prompt: 'changed-prompt' });
    assert.equal(f.schedule(schedule_id).prompt, 'changed-prompt');
    if (scenario === 'restart') await f.restart();
    f.clock.time = pending.next_dispatch_at;
    const { runs } = await f.hub.scheduleManager.tick();
    assert.deepEqual(runs.map(r => r.schedule_run_id), [pending.schedule_run_id]);
    const skipped = f.run(pending.schedule_run_id);
    assert.equal(skipped.snapshot_config_sha256, legacy ? null : pending.snapshot_config_sha256);
    assert.equal(skipped.status, 'SKIPPED_INVALID_TARGET');
    assert.match(skipped.error_message, /SCHEDULE_CHANGED/);
    assert.equal(skipped.task_id, null);
    assert.equal(f.inbox(skipped).severity, 'action_required');
    assert.equal(f.counts()[0], before);
    assert.equal(f.one("SELECT count(*) n FROM tasks WHERE prompt = 'changed-prompt'").n, 0);
  }
}

async function checkRetryWorkerIsolation(t, f) {
  const busy = t.mock.method(f.hub, 'submitTask', async () => {
    throw Object.assign(new Error('busy'), { code: 'CONCURRENCY_LIMIT_EXCEEDED' });
  });
  const pending = [];
  try {
    for (let i = 0; i < 5; i++) {
      const run = await f.fire(await f.create({}));
      assert.equal(run.status, 'PENDING_DISPATCH');
      pending.push(run);
    }
  } finally {
    busy.mock.restore();
  }
  f.clock.time = Math.max(...pending.map(r => r.next_dispatch_at));

  // All four workers fail their first lookup. A worker must loop to reach item five.
  const faults = Array.from({ length: 4 }, (_, i) => new Error('injected retry lookup failure ' + i));
  const db = f.hub.db;
  const prepare = db.prepare.bind(db);
  let injected = 0;
  const lookup = t.mock.method(db, 'prepare', sql => {
    if (injected < faults.length && sql === 'SELECT * FROM schedules WHERE schedule_id = ?') {
      throw faults[injected++];
    }
    return prepare(sql);
  });
  try {
    await assert.rejects(f.hub.scheduleManager.tick(), error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 1);
      const [pool] = error.errors;
      assert.ok(pool instanceof AggregateError);
      assert.equal(pool.errors.length, faults.length);
      for (const fault of faults) assert.ok(pool.errors.includes(fault));
      return true;
    });
    await f.settle(f.run(pending[4].schedule_run_id));
  } finally {
    lookup.mock.restore();
  }
  const failedIds = pending.slice(0, 4).map(r => r.schedule_run_id);
  for (const id of failedIds) assert.equal(f.run(id).status, 'PENDING_DISPATCH');
  const { runs } = await f.hub.scheduleManager.tick();
  assert.deepEqual(runs.map(r => r.schedule_run_id), failedIds);
  await Promise.all(runs.map(run => f.settle(run)));
}

async function checkPrecheckIsolation(f) {
  const script_path = join(f.cwd, 'gated.sh');
  const release = join(f.cwd, 'release');
  writeFileSync(script_path, `#!/bin/sh
: > entered
while [ ! -f release ]; do /bin/sleep 0.05; done
exit 1
`, { mode: 0o700 });
  const { check } = await f.admin('check_authorize', { name: 'gated', script_path, default_timeout_ms: 20000 });
  const once = { schedule_kind: 'once', run_at: f.clock.time };
  const slow = await f.create({ ...once, check_id: check.check_id });
  const fast = await f.create(once);
  const tick = f.hub.scheduleManager.tick();
  const read = id => f.one('SELECT * FROM schedule_runs WHERE schedule_id = ?', id);
  try {
    const deadline = Date.now() + 10000;
    while ((!existsSync(join(f.cwd, 'entered')) || !read(fast)?.task_id) && Date.now() < deadline) await delay(20);
    assert.ok(existsSync(join(f.cwd, 'entered')));
    await f.settle(read(fast));
    assert.equal(read(slow).status, 'RUNNING_PRECHECK');
  } finally {
    writeFileSync(release, '');
    await tick;
  }
  const failed = read(slow);
  assert.equal(failed.status, 'PRECHECK_ERROR');
  assert.equal(failed.precheck_exit_code, 1);
  assert.equal(failed.task_id, null);
  assert.equal(f.inbox(failed).severity, 'action_required');
  assert.equal(read(fast).status, 'SUCCEEDED');
}

function checkEarlyV16(path) {
  const legacy = openStateDb(path);
  const version = db => db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value;
  const read = db => db.prepare("SELECT * FROM schedule_runs WHERE schedule_run_id = 'r'").get();
  let original;
  try {
    legacy.exec("UPDATE schema_meta SET value = '16' WHERE key = 'schema_version'");
    assert.equal(version(legacy), '16');
    legacy.exec(`
      ALTER TABLE tasks DROP COLUMN notify_on_complete;
      ALTER TABLE tasks DROP COLUMN queued_followup_json;
      DROP TABLE schedule_runs;
      CREATE TABLE schedule_runs (
        schedule_run_id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(schedule_id) ON DELETE CASCADE,
        slot_key TEXT NOT NULL, planned_at INTEGER NOT NULL, triggered_at INTEGER NOT NULL,
        trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'catchup', 'manual')),
        status TEXT NOT NULL CHECK (status IN ('RUNNING_PRECHECK','SKIPPED_NO_CHANGE','PRECHECK_ERROR',
          'DISPATCHED','SUCCEEDED','FAILED','SKIPPED_BUDGET','SKIPPED_OVERLAP','SKIPPED_INVALID_TARGET')),
        precheck_exit_code INTEGER, precheck_output_preview TEXT,
        task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
        inbox_id TEXT, delivery_id TEXT, error_message TEXT, finished_at INTEGER,
        UNIQUE (schedule_id, slot_key)
      );
      INSERT INTO threads (thread_id, title, owner_type, owner_slug, created_at, updated_at)
        VALUES ('th', 'Legacy', 'adhoc', '@mock', 1, 1);
      INSERT INTO tasks (task_id, thread_id, mode, origin, request_hash, prompt, cwd, status, created_at, updated_at)
        VALUES ('task', 'th', 'independent', 'scheduled_job', 'hash', 'monitor', '/tmp', 'SUCCEEDED', 1, 2);
      INSERT INTO schedules (schedule_id, name, target_kind, target_slug, prompt, cwd, schedule_kind, interval_ms, created_at, updated_at)
        VALUES ('s', 'Legacy', 'bot', '@mock', 'monitor', '/tmp', 'interval', 60000, 1, 2);
      INSERT INTO schedule_runs VALUES ('r', 's', '1', 1, 1, 'scheduled', 'SUCCEEDED',
        0, 'legacy output', 'task', 'inbox', 'delivery', NULL, 2);
    `);
    original = read(legacy);
    assert.ok(!('dispatch_attempts' in original) && !('snapshot_config_sha256' in original));
  } finally { legacy.close(); }

  const db = openStateDb(path);
  try {
    assert.equal(version(db), '17');
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'schedule_runs'").get().sql, /'PENDING_DISPATCH'/);
    const migrated = read(db);
    for (const [key, value] of Object.entries(original)) assert.equal(migrated[key], value, key);
    assert.equal(migrated.dispatch_attempts, 0);
    assert.equal(migrated.snapshot_config_sha256, null);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.exec("DELETE FROM tasks WHERE task_id = 'task'");
    assert.equal(read(db).task_id, null);
    db.exec("DELETE FROM schedules WHERE schedule_id = 's'");
    assert.equal(read(db), undefined);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
}
