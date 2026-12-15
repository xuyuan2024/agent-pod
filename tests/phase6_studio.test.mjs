import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentPodHub } from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';
import { createStandaloneServer } from '../sidecars/studio/main.mjs';

test('Phase 6 Studio over loopback HTTP and Hub RPC', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pod-studio-')));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'my workspace');
  mkdirSync(cwd);
  const hub = new AgentPodHub({ dataDir, enableTestMock: true, schedulerTickMs: 0 });
  for (const id of hub.adapters.keys()) if (!id.startsWith('mock')) hub.adapters.delete(id);
  const server = createStandaloneServer({ dataDir });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await hub.start();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const admin = new HubRpcClient({ dataDir, role: 'admin' });
  async function request(path, body) {
    const response = await fetch(base + path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  }
  async function api(path, body) {
    const result = await request('/api/' + path, body);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
  }
  async function finish(id) {
    assert.ok(id);
    await hub.waitForTask(id, 10000);
    while (hub.pendingWakeups.size) await Promise.all([...hub.pendingWakeups]);
    const task = hub.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(id);
    assert.equal(task.status, 'SUCCEEDED', task.error_message);
    assert.equal(task.notify_on_complete, 0);
    assert.equal(task.write_policy, 'readonly');
  }
  const bot = { target_kind: 'bot', target_slug: '@reader' };

  await t.test('1. State, safe scratch and host workspace selection', async () => {
    const state = await api('state');
    assert.ok(state.agents.some(a => a.agent_id === 'mock' && a.available));
    for (const key of ['bots', 'groups', 'items', 'inbox', 'schedules', 'running_tasks']) assert.deepEqual(state[key], []);
    assert.equal(state.default_cwd, join(realpathSync(tmpdir()), 'agent-pod-studio-workspace'));
    assert.ok(statSync(state.default_cwd).isDirectory());
    assert.ok(!state.default_cwd.startsWith(join(homedir(), '.gemini')));
    assert.ok(!state.default_cwd.startsWith(dataDir));
    const host = path => 'state?host_workspace_uri=' + encodeURIComponent(pathToFileURL(path).href);
    assert.equal((await api(host(cwd))).default_cwd, cwd);
    assert.equal((await api(host(dataDir))).default_cwd, state.default_cwd);
    await admin.call('add_trusted_workspace', { path: cwd });
    assert.equal((await api('state?cwd=' + encodeURIComponent(dataDir))).default_cwd, cwd);
  });

  await t.test('2. Persistent Bot profile, memory append and forget', async () => {
    const slug = bot.target_slug;
    const created = await api('bot/save', { action: 'create', slug, provider: 'mock', soul: 'Read carefully.' });
    assert.equal(created.bot.visibility, 'personal_global');
    const detail = await api('bot?bot_id=' + created.bot.bot_id);
    assert.match(detail.soul_markdown, /Read carefully/);
    assert.match(detail.memory_markdown, /Learned Facts/);
    const fact = await api('bot/memory', { action: 'append', slug, fact: 'Prefer summaries' });
    assert.equal((await api('bot?slug=@reader')).learned_facts[0].fact_id, fact.fact_id);
    await api('bot/memory', { action: 'forget', slug, fact_id: fact.fact_id });
    assert.deepEqual((await api('bot?slug=@reader')).learned_facts, []);
  });

  await t.test('3. Non-blocking Bot chat queues a supplement on the same thread', async () => {
    const first = await api('chat/send', { ...bot, message: '__SLEEP_MS=600__ Review' });
    assert.equal(first.status, 'RUNNING');
    assert.equal(first.cwd, cwd);
    const path = 'thread?thread_id=' + first.thread_id;
    const queued = await api('chat/send', { ...bot, thread_id: first.thread_id, message: 'Summarize' });
    assert.equal(queued.queued, true);
    assert.equal(queued.task_id, first.task_id);
    const live = await api(path);
    assert.equal(live.tasks[0].status, 'RUNNING');
    assert.equal(typeof live.tasks[0].runs[0].elapsed_ms, 'number');
    assert.equal(typeof live.tasks[0].runs[0].tool_call_count, 'number');
    await finish(first.task_id);
    const child = (await api(path)).tasks.find(task => task.task_id !== first.task_id);
    await finish(child.task_id);
    const done = await api(path);
    assert.equal(done.thread.thread_id, first.thread_id);
    assert.equal(done.tasks.length, 2);
    assert.ok(done.tasks.every(task => task.status === 'SUCCEEDED'));
    assert.deepEqual(done.messages.filter(m => m.role === 'user').map(m => m.content), ['__SLEEP_MS=600__ Review', 'Summarize']);
    assert.equal(done.messages.filter(m => m.role === 'bot').length, 2);
    assert.equal(done.provider_sessions.length, 1);
  });

  await t.test('4. Group membership, shared memory, mentions and independent council', async () => {
    await api('bot/save', { action: 'create', slug: '@editor', provider: 'mock2' });
    const members = ['@reader', '@editor'];
    const { group } = await api('group/save', {
      action: 'create', slug: '@team', members, rules: 'Cite evidence.', max_auto_turns: 0,
    });
    assert.equal(group.visibility, 'personal_global');
    const target = { target_kind: 'group', group_id: group.group_id };
    await api('group/memory', { action: 'append', group_id: group.group_id, fact: 'Keep replies short' });
    const detail = await api('group?slug=@team');
    assert.deepEqual(detail.members.map(m => m.slug).sort(), [...members].sort());
    assert.match(detail.rules_markdown, /Cite evidence/);
    assert.match(detail.memory_markdown, /Keep replies short/);
    const mention = await api('chat/send', { ...target, message: '@editor revise' });
    assert.deepEqual(mention.runs.map(r => r.bot_slug), ['@editor']);
    await finish(mention.task_id);
    const council = await api('chat/send', { ...target, mode: 'independent', message: 'Compare options' });
    assert.deepEqual(council.runs.map(r => r.bot_slug).sort(), [...members].sort());
    await finish(council.task_id);
  });

  await t.test('5. Populated state, TODO, inbox, schedules, cancellation and error handling', async () => {
    const { schedule } = await admin.call('schedule_create', {
      name: 'Digest', target_slug: '@reader', cwd, prompt: 'Review', schedule_kind: 'interval', interval_ms: 3600000,
    });
    const schedule_id = schedule.schedule_id;
    const { item } = await api('item', { action: 'add', title: 'Review results' });
    const state = await api('state');
    assert.equal(state.bots.length, 2);
    assert.equal(state.groups.length, 1);
    assert.equal(state.schedules[0].schedule_id, schedule_id);
    assert.equal(state.open_items_count, 1);
    assert.equal(state.items[0].item_id, item.item_id);
    assert.equal(state.unread_inbox_count, 0);
    assert.deepEqual(state.inbox, []);
    assert.ok((await admin.call('inbox_list')).inbox.some(i => i.task_id && !i.unread));
    await api('item', { action: 'update', item_id: item.item_id, status: 'DONE' });
    assert.equal((await api('state')).open_items_count, 0);
    await api('item', { action: 'delete', item_id: item.item_id });
    assert.deepEqual((await api('state')).items, []);
    for (const [action, expected] of [['pause', 'PAUSED'], ['resume', 'ACTIVE']]) {
      assert.equal((await api('schedule/action', { action, schedule_id })).schedule.status, expected);
    }
    const { run } = await api('schedule/action', { action: 'run_now', schedule_id });
    await finish(run.task_id);
    const reports = await api('state');
    assert.ok(reports.unread_inbox_count > 0);
    const report = reports.inbox.find(i => i.task_id === run.task_id);
    assert.equal(report.unread, 1);
    await api('inbox/read', { inbox_id: report.inbox_id });
    assert.equal((await api('state')).inbox.find(i => i.task_id === run.task_id).unread, 0);
    await finish((await api('schedule/action', { action: 'run_now', schedule_id })).run.task_id);
    await api('inbox/read', { ack_all: true });
    assert.equal((await api('state')).unread_inbox_count, 0);
    const slow = await api('chat/send', { ...bot, message: '__SLEEP_MS=10000__ Cancel me' });
    assert.ok((await api('state')).running_tasks.some(task => task.task_id === slow.task_id));
    assert.equal((await api('task/cancel', { task_id: slow.task_id })).status, 'CANCELLED');
    assert.ok(!(await api('state')).inbox.some(i => i.task_id === slow.task_id));
    const missing = await request('/api/thread?thread_id=missing');
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'THREAD_NOT_FOUND');
    assert.ok(missing.error);
    assert.equal((await request('/api/item', { action: 'invalid' })).code, 'INVALID_PARAMS');
    for (const [body, status] of [['{', 400], ['x'.repeat(1048577), 413]]) {
      const res = await fetch(base + '/api/item', { method: 'POST', body });
      assert.equal(res.status, status);
      assert.equal((await res.json()).ok, false);
    }
    assert.ok((await api('state')).ok);
  });

  await t.test('6. Static assets use the live UI version and no-store headers', async () => {
    const { ui_version } = await api('state');
    assert.ok(ui_version);
    const html = await (await fetch(base + '/')).text();
    for (const asset of ['/styles.css', '/app.js']) assert.ok(html.includes(asset + '?v=' + ui_version));
    for (const [path, marker] of [['/', 'Agent Pod Studio'], ['/styles.css', ':root'], ['/app.js', '/api/state'], ['/preload.js', 'preload']]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.ok((await response.text()).includes(marker));
    }
  });
});
