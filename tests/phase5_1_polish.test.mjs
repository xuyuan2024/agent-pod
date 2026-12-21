import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { buildSafeChildEnv } from '../src/core/adapters/base.mjs';
import { QoderAdapter } from '../src/core/adapters/qoder.mjs';
import {
  AgentPodHub,
  DEFAULT_BOT_ASK_TIMEOUT_MS,
  DEFAULT_TASK_TIMEOUT_MS,
  MAX_BOT_ASK_TIMEOUT_MS,
  MAX_TASK_TIMEOUT_MS,
  MIN_TASK_TIMEOUT_MS,
  normalizeTaskTimeoutMs,
  wakeConversation,
} from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';
import { TOOLS } from '../src/mcp/server.mjs';
import { renderTaskCardHtml } from '../src/mcp/ui/task_card.mjs';
import { renderWorkbenchHtml } from '../src/mcp/ui/workbench.mjs';

function temp(t, cleanup) {
  const root = mkdtempSync(join(tmpdir(), 'pod-p51-'));
  t.after(async () => {
    try { await cleanup?.(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  return root;
}

async function fixture(t, options = {}) {
  let hub;
  const root = temp(t, () => hub?.stop());
  const dataDir = join(root, 'data');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  async function start() {
    hub = new AgentPodHub({ dataDir, enableTestMock: true, schedulerTickMs: 0, ...options });
    // Startup prewarms every registered adapter. Keep only the offline engines.
    for (const id of hub.adapters.keys()) if (!id.startsWith('mock')) hub.adapters.delete(id);
    await hub.start();
  }
  await start();
  const client = new HubRpcClient({ dataDir, role: 'admin' });
  const call = client.call.bind(client);
  const one = (sql, ...args) => hub.db.prepare(sql).get(...args);
  const task = id => one('SELECT * FROM tasks WHERE task_id = ?', id);
  async function drain() {
    while (hub.pendingWakeups.size) await Promise.all([...hub.pendingWakeups]);
  }
  async function finish(id) {
    await hub.waitForTask(id, 10000);
    await drain();
    const row = task(id);
    assert.equal(row.status, 'SUCCEEDED', row.error_message);
    return row;
  }
  return {
    cwd, call, one, task, drain, finish, get hub() { return hub; },
    async restart() { await hub.stop(); await start(); },
    submit: params => call('submit_task', { cwd, members: ['@mock'], mode: 'single', prompt: 'Review', wait_seconds: 10, ...params }),
    follow: (task_id, prompt) => call('followup_task', { task_id, prompt, wait_seconds: 10 }),
  };
}

test('P5.1-1: stale capabilities return immediately and share one background refresh at ten minutes', async t => {
  const bin = join(temp(t), 'probe');
  writeFileSync(bin, `#!/bin/sh
echo probe >> "$0.calls"
if [ -f "$0.cold" ]; then
  while [ ! -f "$0.release" ]; do sleep 0.02; done
  echo v2
else
  touch "$0.cold"
  echo v1
fi
`, { mode: 0o755 });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const adapter = new QoderAdapter({ binaryOverride: bin });
  const refresh = t.mock.method(adapter, 'refreshCapabilities');
  assert.equal(adapter.getCapabilities().version, 'v1');
  now += 599999;
  assert.equal(adapter.getCapabilities().version, 'v1');
  assert.equal(refresh.mock.callCount(), 0);
  now++;
  // The new probe cannot finish until both synchronous reads have returned.
  assert.equal(adapter.getCapabilities().version, 'v1');
  assert.equal(adapter.getCapabilities().version, 'v1');
  assert.ok(refresh.mock.callCount() > 0);
  writeFileSync(bin + '.release', '');
  await Promise.all(refresh.mock.calls.map(c => c.result));
  assert.equal(adapter.getCapabilities().version, 'v2');
  assert.equal(readFileSync(bin + '.calls', 'utf8'), 'probe\nprobe\n');
});

test('P5.1-2: restart drains queued turns and unconsumed notifications, retrying transient failures', async t => {
  const attempts = [];
  const f = await fixture(t, { taskWakeupAdapter: async ({ task_id }) => {
    attempts.push(task_id);
    if (task_id === notify.task_id && attempts.filter(id => id === task_id).length === 1) throw Error('offline');
    return { ok: true };
  } });
  const params = { caller_conversation_id: 'p51', origin: 'user_request', notify_on_complete: false };
  // Keep independent retry counts separate from the same-conversation batch test.
  const notify = await f.submit({ ...params, caller_conversation_id: 'p51-notify' });
  const parent = await f.submit(params);
  const retry = await f.submit({ ...params, caller_conversation_id: 'p51-retry' });
  await f.drain();
  const outbox = id => f.one('SELECT * FROM delivery_outbox WHERE task_id = ?', id);
  assert.equal(outbox(parent.task_id).channel, 'inbox_only');
  assert.equal(outbox(parent.task_id).status, 'SENT');
  const queue = { prompts: ['Continue after restart'], caller_role: 'local_admin', conversation_id: 'p51', write_policy: 'readonly' };
  f.hub.db.prepare('UPDATE tasks SET notify_on_complete = 1 WHERE task_id = ?').run(notify.task_id);
  f.hub.db.prepare('UPDATE tasks SET notify_on_complete = 1, queued_followup_json = ? WHERE task_id = ?')
    .run(JSON.stringify(queue), parent.task_id);
  f.hub.db.prepare("UPDATE delivery_outbox SET channel='conversation_notify', status='FAILED', attempt_count=1 WHERE task_id=?")
    .run(retry.task_id);
  await f.restart();
  await f.drain();
  const children = f.hub.db.prepare('SELECT * FROM tasks WHERE thread_id = ? AND task_id <> ?').all(parent.thread_id, parent.task_id);
  assert.equal(children.length, 1);
  const [child] = children;
  assert.equal(child.prompt, queue.prompts[0]);
  await f.finish(child.task_id);
  assert.equal(f.task(parent.task_id).queued_followup_json, null);
  assert.equal(f.task(notify.task_id).notify_on_complete, 0);
  assert.deepEqual(attempts.sort(), [notify.task_id, notify.task_id, retry.task_id, child.task_id].sort());
  for (const id of [notify.task_id, retry.task_id]) {
    assert.equal(outbox(id).status, 'SENT');
    assert.equal(outbox(id).attempt_count, 2);
  }
});

test('P5.1-3: plain follow-ups carry independent context and Group turns respect each new mention', async t => {
  const wakes = [];
  const f = await fixture(t, { taskWakeupAdapter: async event => { wakes.push(event); } });
  const first = await f.submit({ mode: 'independent', prompt: 'Compare designs' });
  const request = { task_id: first.task_id, prompt: 'Summarize', idempotency_key: 'summary', wait_seconds: 10 };
  const next = await f.call('followup_task', request);
  assert.equal(next.status, 'SUCCEEDED');
  assert.ok(next.runs[0].provider_session_id);
  const replay = await f.call('followup_task', request);
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.task_id, next.task_id);
  await assert.rejects(f.call('followup_task', { ...request, prompt: 'Different', idempotencyPrompt: request.prompt }),
    { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(f.task(next.task_id).prompt, '[Context from previous turn]\nOriginal request: Compare designs\n' +
    'Previous result: ' + first.runs[0].result_preview + '\n\n[User follow-up]\nSummarize');

  for (const slug of ['@alpha', '@beta']) await f.call('bot_create', { slug, provider: 'mock' });
  const { group } = await f.call('group_create', {
    slug: '@panel', members: ['@alpha', '@beta'], routing_policy: 'mention', max_auto_turns: 0,
  });
  const panel = await f.call('submit_task', {
    group_id: group.group_id, mode: 'independent', cwd: f.cwd, prompt: 'Review', wait_seconds: 10,
  });
  assert.equal(panel.status, 'SUCCEEDED');
  const ctx = { callerRole: 'local_admin', conversationId: null, origin: 'local_admin' };
  // Queue in the same event-loop turn, before the supervisor can settle.
  const turn = await f.hub.followupTask({ task_id: panel.task_id, prompt: '@alpha investigate', wait_seconds: 0 }, ctx);
  assert.equal(turn.routing_applied, 'explicit_mention');
  assert.deepEqual(turn.runs.map(r => r.bot_slug), ['@alpha']);
  const queued = await f.hub.queueFollowupTask({ task_id: turn.task_id, prompt: '@beta verify' }, ctx);
  assert.equal(queued.queued, true);
  await f.finish(turn.task_id);
  const child = f.one('SELECT * FROM tasks WHERE thread_id = ? AND prompt = ?', panel.thread_id, '@beta verify');
  assert.ok(child, 'Queued Group turn was not dispatched');
  assert.equal(child.mode, 'conversation');
  assert.equal(child.group_id, group.group_id);
  await f.finish(child.task_id);
  const result = await f.call('get_task', { task_id: child.task_id });
  assert.deepEqual(result.runs.map(r => r.bot_slug), ['@beta']);

  const owner = { ...ctx, conversationId: 'p51-group', origin: 'user_request' };
  const parent = await f.hub.sendGroupMessage({
    group_id: group.group_id, message: '@alpha review', cwd: f.cwd, wait_seconds: 0,
  }, owner);
  const unmatched = await f.hub.queueFollowupTask({ task_id: parent.task_id, prompt: '@unknown verify' }, owner);
  assert.equal(unmatched.queued, true);
  assert.equal((await f.finish(parent.task_id)).queued_followup_json, null);
  assert.deepEqual(wakes.map(w => w.task_id), [parent.task_id]);
  assert.match(wakes[0].message, /追加群消息已记录，但未命中成员触发条件（未派发）。/);
});

test('P5.1-4: memory edits and effective USER.md changes invalidate active Bot sessions', async t => {
  const f = await fixture(t);
  const slug = '@reader';
  const sections = ['Style'];
  await f.call('bot_create', { slug, provider: 'mock', granted_user_sections: sections, allowed_user_sections: sections });
  let turn = await f.submit({ members: [slug] });
  const session = id => f.one('SELECT status FROM provider_sessions WHERE provider_session_id = ?', id).status;
  const generation = () => f.one('SELECT session_generation FROM bots WHERE slug = ?', slug).session_generation;
  async function edit(method, params) {
    const id = turn.runs[0].provider_session_id;
    assert.equal(session(id), 'ACTIVE');
    const before = generation();
    const result = await f.call(method, params);
    assert.equal(session(id), 'INVALIDATED');
    assert.equal(generation(), before + 1);
    turn = await f.follow(turn.task_id, 'Continue');
    assert.equal(turn.status, 'SUCCEEDED');
    assert.notEqual(turn.runs[0].provider_session_id, id);
    assert.equal(session(turn.runs[0].provider_session_id), 'ACTIVE');
    return result;
  }
  const { fact_id } = await edit('bot_memory_append', { slug, fact: 'Prefer short paragraphs' });
  const { revision_id } = await edit('bot_memory_forget', { slug, fact_id });
  await edit('bot_memory_undo', { slug, revision_id });
  await f.call('user_md_set_section', { section: 'Unrelated', content: 'No effect' });
  assert.equal(session(turn.runs[0].provider_session_id), 'ACTIVE');
  await edit('user_md_set_section', { section: 'Style', content: 'Use plain language' });
});

test('P5.1-5: proxy forwarding is opt-in and a normal poll tolerates three seconds of jitter', async t => {
  const old = process.env.HTTPS_PROXY;
  try {
    process.env.HTTPS_PROXY = 'http://localhost:1234';
    assert.equal(buildSafeChildEnv().HTTPS_PROXY, undefined);
    assert.equal(buildSafeChildEnv({ includeProxyEnv: true }).HTTPS_PROXY, process.env.HTTPS_PROXY);
  } finally {
    if (old === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = old;
  }
  let now = Date.now();
  const f = await fixture(t, { schedulerTickMs: 5000, clock: () => now });
  await f.hub.scheduleManager.stop(); // Drive the configured poll interval manually.
  const { schedule } = await f.call('schedule_create', {
    name: 'Once', target_slug: '@mock', cwd: f.cwd, prompt: 'Review',
    schedule_kind: 'once', run_at: now + 1000, catchup_grace_ms: 0,
  });
  now += 4000;
  const { runs } = await f.call('scheduler_tick');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].schedule_id, schedule.schedule_id);
  await f.finish(runs[0].task_id);
  assert.equal(f.one('SELECT status FROM schedule_runs WHERE schedule_id = ?', schedule.schedule_id).status, 'SUCCEEDED');
});

test('P5.1-5: Workbench reports refresh errors, polls active tasks and stops when idle', async () => {
  function element() {
    return {
      style: {}, children: [], text: '',
      set textContent(s) { this.text = s; this.children = []; },
      get textContent() { return this.text + this.children.map(c => c.textContent).join(''); },
      appendChild(c) { this.children.push(c); },
      addEventListener(name, fn) { this[name] = fn; },
    };
  }
  const view = element(), button = element();
  const timers = new Map();
  const posted = [];
  const parent = { postMessage: msg => posted.push(msg) };
  let message;
  vm.runInNewContext(renderWorkbenchHtml().match(/<script>([\s\S]*?)<\/script>/)[1], {
    window: { parent, addEventListener(name, fn) { if (name === 'message') message = fn; } },
    document: {
      createElement: element, querySelectorAll: () => [],
      getElementById: id => id === 'view' ? view : id === 'refresh-btn' ? button : element(),
    },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const send = data => message({ source: parent, origin: 'https://host.local', data: { jsonrpc: '2.0', ...data } });
  const overview = status => ({ ui_read_token: 'fixture', recent_tasks: [{ task_id: 'p51', status }] });
  const polls = () => [...timers.keys()].filter(fn => timers.get(fn) === 5000);
  send({ id: 1, result: {} });
  send({ method: 'ui/notifications/tool-result', params: { structuredContent: overview('RUNNING') } });
  assert.equal(polls().length, 1);
  const manual = button.click();
  assert.equal(polls().length, 0);
  send({ id: posted.at(-1).id, error: { message: 'Unavailable' } });
  await manual;
  assert.match(view.textContent, /刷新失败/);
  assert.equal(polls().length, 1);
  const automatic = polls()[0]();
  assert.equal(posted.at(-1).params.name, 'pod_app_overview');
  const olderId = posted.at(-1).id;
  const newer = button.click();
  send({ id: posted.at(-1).id, result: { structuredContent: overview('SUCCEEDED') } });
  await newer;
  send({ id: olderId, result: { structuredContent: overview('RUNNING') } });
  await automatic;
  assert.match(view.textContent, /SUCCEEDED/);
  assert.doesNotMatch(view.textContent, /刷新失败/);
  assert.equal(polls().length, 0);
});

test('P5.1-6: busy conversations defer without consuming attempts and drain one FIFO batch', { timeout: 15000 }, async t => {
  const conversation_id = 'p51-busy';
  const env = { ANTIGRAVITY_LS_ADDRESS: 'localhost:1234', ANTIGRAVITY_CSRF_TOKEN: 'fixture' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, json: async () => ({ conversation: { state: { runState: 'RUN_STATE_RUNNING' } } }),
  }));
  try {
    Object.assign(process.env, env);
    assert.deepEqual(await wakeConversation({ conversation_id, message: 'Hold' }), { deferred: true });
    assert.equal(fetch.mock.callCount(), 1);
    assert.match(fetch.mock.calls[0].arguments[0], /GetConversation$/);
  } finally {
    fetch.mock.restore();
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }

  let busy = true;
  const single = Promise.withResolvers(), batch = Promise.withResolvers();
  const delivered = [];
  const f = await fixture(t, { wakeupPollMs: 10, taskWakeupAdapter: async event => {
    if (busy) {
      (event.task_ids ? batch : single).resolve(event);
      return { deferred: true };
    }
    delivered.push(event);
    return { ok: true };
  } });
  const submit = prompt => f.submit({
    caller_conversation_id: conversation_id, origin: 'user_request', prompt, notify_on_complete: true, wait_seconds: 0,
  });
  const first = await submit('__MOCK_EMIT:first result__');
  assert.equal((await single.promise).task_id, first.task_id);
  const second = await submit('__MOCK_EMIT:second result__');
  const ids = [first.task_id, second.task_id];
  assert.deepEqual((await batch.promise).task_ids, ids);
  const states = () => ids.map(id => {
    const row = f.one('SELECT status, attempt_count FROM delivery_outbox WHERE task_id = ?', id);
    return [row.status, row.attempt_count];
  });
  assert.deepEqual(states(), [['PENDING', 0], ['PENDING', 0]]);
  assert.equal(f.hub.activeWakeupDrains.size, 1);
  assert.equal(delivered.length, 0);
  busy = false;
  await f.drain();
  assert.equal(f.hub.activeWakeupDrains.size, 0);
  assert.equal(delivered.length, 1);
  const { message, ...payload } = delivered[0];
  assert.deepEqual(payload, { conversation_id, task_id: ids[0], task_ids: ids, mode: 'batch', status: 'BATCH' });
  assert.match(message, /^\[Agent Pod 批量任务完成\] 共 2 个任务已完成/);
  assert.ok(message.includes(ids[0]) && message.indexOf(ids[0]) < message.indexOf(ids[1]));
  assert.match(message, /first result[\s\S]*second result[\s\S]*pod_task\(action="result"/);
  assert.deepEqual(states(), [['SENT', 1], ['SENT', 1]]);
});

test('P5.1-7: task timeout defaults to 10m, clamps up to 30m, forwards on followups, and preserves partial preview', { timeout: 20000 }, async t => {
  assert.equal(DEFAULT_TASK_TIMEOUT_MS, 600_000);
  assert.equal(MAX_TASK_TIMEOUT_MS, 1_800_000);
  assert.equal(normalizeTaskTimeoutMs(undefined), 600_000);
  assert.equal(normalizeTaskTimeoutMs(null), 600_000);
  assert.equal(normalizeTaskTimeoutMs(''), 600_000);
  assert.equal(normalizeTaskTimeoutMs(true), 600_000);
  assert.equal(normalizeTaskTimeoutMs(0), 600_000);
  assert.equal(normalizeTaskTimeoutMs(-50), 600_000);
  assert.equal(normalizeTaskTimeoutMs(1000), MIN_TASK_TIMEOUT_MS);
  assert.equal(normalizeTaskTimeoutMs('900000.9'), 900_000);
  assert.equal(normalizeTaskTimeoutMs(9_999_999), MAX_TASK_TIMEOUT_MS);
  assert.equal(normalizeTaskTimeoutMs(undefined, DEFAULT_BOT_ASK_TIMEOUT_MS, MAX_BOT_ASK_TIMEOUT_MS), 180_000);
  assert.equal(normalizeTaskTimeoutMs(999_999, DEFAULT_BOT_ASK_TIMEOUT_MS, MAX_BOT_ASK_TIMEOUT_MS), 600_000);

  for (const name of ['pod_submit', 'pod_task', 'pod_send', 'pod_bot_ask']) {
    const tool = TOOLS.find(t => t.name === name);
    assert.ok(tool?.inputSchema?.properties?.timeout_ms, `${name} should expose timeout_ms`);
  }

  // Verify task card appends Chinese partial-output hint when timed out with preview text.
  const cardHtml = renderTaskCardHtml();
  assert.match(cardHtml, /已达超时上限被中止，以下为超时前已输出内容/);

  const f = await fixture(t);
  const receiptOf = taskId => {
    const run = f.one('SELECT receipt_path FROM task_runs WHERE task_id = ?', taskId);
    return JSON.parse(readFileSync(run.receipt_path, 'utf8'));
  };

  // Default timeout on normal submit is 600000ms (10 min).
  const base = await f.submit({ prompt: 'Quick check' });
  assert.equal(base.status, 'SUCCEEDED');
  assert.equal(receiptOf(base.task_id).timeout_ms, 600_000);

  // followup_task forwards explicit timeout_ms.
  const followed = await f.call('followup_task', {
    task_id: base.task_id, prompt: 'Follow up', timeout_ms: 900_000, wait_seconds: 10,
  });
  assert.equal(followed.status, 'SUCCEEDED');
  assert.equal(receiptOf(followed.task_id).timeout_ms, 900_000);

  // queue_followup_task preserves the max timeout_ms across queued turns.
  const ctx = { callerRole: 'local_admin', conversationId: null, origin: 'local_admin' };
  const parent = await f.hub.submitTask({
    cwd: f.cwd, members: ['@mock'], mode: 'single', prompt: '__SLEEP_MS=250__', wait_seconds: 0,
  }, ctx);
  const q1 = await f.hub.queueFollowupTask({ task_id: parent.task_id, prompt: 'First add-on', timeout_ms: 720_000 }, ctx);
  const q2 = await f.hub.queueFollowupTask({ task_id: parent.task_id, prompt: 'Second add-on', timeout_ms: 1_200_000 }, ctx);
  assert.equal(q1.queued, true);
  assert.equal(q2.queued, true);
  await f.finish(parent.task_id);
  const child = f.one('SELECT task_id FROM tasks WHERE thread_id = ? AND task_id <> ?', parent.thread_id, parent.task_id);
  assert.ok(child, 'Queued follow-up task was not dispatched');
  await f.finish(child.task_id);
  assert.equal(receiptOf(child.task_id).timeout_ms, 1_200_000);

  // A run that emits output before exceeding timeout_ms fails with limit info and preserves preview.
  const slow = await f.submit({
    mode: 'independent',
    prompt: '__FORGE_SUCCESS__ __SLEEP_MS=8000__',
    timeout_ms: 5_000,
    wait_seconds: 10,
  });
  assert.equal(slow.status, 'FAILED');
  assert.equal(slow.runs[0].error_message, 'Execution timed out (limit 5s)');
  assert.match(slow.runs[0].result_preview, /__COMPLETED_OK__/);
  assert.equal(receiptOf(slow.task_id).timeout_ms, 5_000);
});
