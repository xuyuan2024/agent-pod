import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentPodHub } from '../src/core/hub.mjs';
import { openStateDb } from '../src/core/db.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';

const hook = fileURLToPath(new URL('../src/hooks/pre_tool_use.mjs', import.meta.url));
const conversationId = 'orca-test';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pod-orca-'));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const wakes = [];
  const hub = new AgentPodHub({
    dataDir, enableTestMock: true, schedulerTickMs: 0,
    taskWakeupAdapter: async event => { wakes.push(event); },
  });
  t.after(async () => {
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await hub.start();
  const client = new HubRpcClient({ dataDir, role: 'mcp' });
  let seq = 0;
  async function call(method, args, tool = method === 'submit_task' ? 'pod_submit' : 'pod_task') {
    const payload = {
      conversationId, workspacePaths: [cwd],
      toolCall: { id: 'orca-' + ++seq, name: 'call_mcp_tool', args: {
        ServerName: 'agent-pod_hub', ToolName: tool, Arguments: args,
      } },
    };
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--no-warnings', hook], {
        env: { ...process.env, AGENT_POD_DATA_DIR: dataDir }, timeout: 10000,
      }, (err, output) => err ? reject(err) : resolve(output));
      child.stdin.end(JSON.stringify(payload));
    });
    const ticket = JSON.parse(stdout);
    assert.equal(ticket.decision, 'allow', ticket.reason);
    return client.call(method, ticket.overwrite.Arguments);
  }
  const one = (sql, ...args) => hub.db.prepare(sql).get(...args);
  async function finish(task_id) {
    await hub.waitForTask(task_id, 15000);
    while (hub.pendingWakeups.size) await Promise.all([...hub.pendingWakeups]);
    const task = one('SELECT * FROM tasks WHERE task_id = ?', task_id);
    assert.equal(task.status, 'SUCCEEDED', task.error_message);
    return task;
  }
  return {
    hub, root, wakes, one, call, finish,
    submit: (params = {}) => call('submit_task', { cwd, mode: 'single', members: ['@mock'], prompt: 'hello', wait_seconds: 0, ...params }),
    queue: (task_id, prompt) => call('queue_followup_task', { action: 'queue_followup', task_id, prompt }),
  };
}

test('Detached MCP dispatch wakes exactly once and permits immediate follow-up', async t => {
  const f = await fixture(t);
  const task = await f.submit({ prompt: '__SLEEP_MS=300__ __MOCK_EMIT:finished report__' });
  assert.equal(task.status, 'RUNNING');
  assert.equal(f.wakes.length, 0);
  assert.equal((await f.finish(task.task_id)).notify_on_complete, 0);
  assert.equal(f.wakes.length, 1);
  const [wake] = f.wakes;
  assert.equal(wake.conversation_id, conversationId);
  assert.equal(wake.task_id, task.task_id);
  assert.equal(wake.status, 'SUCCEEDED');
  assert.match(wake.message, /finished report/);
  const delivery = f.one('SELECT * FROM delivery_outbox WHERE task_id = ?', task.task_id);
  assert.equal(delivery.channel, 'conversation_notify');
  assert.equal(delivery.status, 'SENT');
  assert.equal(delivery.attempt_count, 1);
  assert.equal(f.one('SELECT count(*) n FROM system_delivery_windows').n, 0);
  const next = await f.call('followup_task', { action: 'followup', task_id: task.task_id, prompt: 'continue', wait_seconds: 10 });
  assert.equal(next.status, 'SUCCEEDED');
  assert.equal(f.wakes.length, 1);
});

test('Inline completion leaves wakeup disarmed', async t => {
  const f = await fixture(t);
  const task = await f.submit({ wait_seconds: 10 });
  assert.equal(task.status, 'SUCCEEDED');
  assert.equal((await f.finish(task.task_id)).notify_on_complete, 0);
  assert.deepEqual(f.wakes, []);
});

test('Passive group messages never arm a wakeup', async t => {
  const f = await fixture(t);
  const { group } = await f.call('group_create', {
    action: 'create', slug: '@notes', routing_policy: 'passive', members: [],
  }, 'pod_group_manage');
  const recorded = await f.call('group_send', {
    group_id: group.group_id, message: 'For the record', wait_seconds: 0,
  }, 'pod_send');
  assert.equal(recorded.status, 'RECORDED_NO_DISPATCH');
  assert.equal(recorded.dispatched, false);
  assert.equal((await f.finish(recorded.task_id)).notify_on_complete, 0);
  assert.deepEqual(f.wakes, []);
});

test('Independent follow-up carries context and rejects mixed write policies', async t => {
  const f = await fixture(t);
  const prompt = '__SLEEP_MS=800__ original request';
  const first = await f.submit({ mode: 'independent', prompt });
  assert.equal((await f.queue(first.task_id, 'expand the result')).queued, true);
  await assert.rejects(f.call('queue_followup_task', {
    action: 'queue_followup', task_id: first.task_id, prompt: 'edit files', write_policy: 'workspace_write',
  }), { code: 'CONFLICTING_WRITE_POLICY' });
  await f.finish(first.task_id);
  const previous = f.one('SELECT result_text FROM task_runs WHERE task_id = ?', first.task_id);
  const child = f.one('SELECT * FROM tasks WHERE task_id <> ?', first.task_id);
  assert.equal(child.thread_id, first.thread_id);
  assert.equal(child.write_policy, 'readonly');
  assert.equal(child.prompt, `[Context from previous turn]\nOriginal request: ${prompt}\n` +
    `Previous result: ${previous.result_text.slice(0, 1200)}\n\n[User follow-up]\nexpand the result`);
  await f.finish(child.task_id);
  assert.deepEqual(f.wakes.map(w => w.task_id), [child.task_id]);
});

test('Late independent follow-up includes the request and both advisor previews', async t => {
  const f = await fixture(t);
  const prompt = 'Compare options __MOCK_EMIT:' + 'x'.repeat(1300) + '__';
  const first = await f.submit({ mode: 'independent', members: ['@mock', '@mock2'], prompt, wait_seconds: 10 });
  assert.equal(first.status, 'SUCCEEDED');
  const next = await f.queue(first.task_id, 'Summarize');
  assert.equal(next.dispatched_immediately, true);
  const child = await f.finish(next.task.task_id);
  const prefix = `[Context from previous turn]\nOriginal request: ${prompt}\nPrevious result: `;
  const suffix = '\n\n[User follow-up]\nSummarize';
  assert.ok(child.prompt.startsWith(prefix) && child.prompt.endsWith(suffix));
  const preview = child.prompt.slice(prefix.length, -suffix.length);
  assert.ok(preview.length <= 1200);
  assert.match(preview, /^@mock: MOCK_OK/m);
  assert.match(preview, /^@mock2: MOCK_OK/m);
});

test('Two supplements chain once on the same thread and provider session', async t => {
  const f = await fixture(t);
  const first = await f.submit({ prompt: '__SLEEP_MS=800__ first' });
  for (const [i, prompt] of ['more context', 'also check this'].entries()) {
    const queued = await f.queue(first.task_id, prompt);
    assert.equal(queued.queued, true);
    assert.equal(queued.queued_count, i + 1);
    assert.equal(queued.status, 'RUNNING');
    assert.equal(queued.write_policy, 'readonly');
  }
  const parent = await f.finish(first.task_id);
  assert.equal(parent.queued_followup_json, null);
  const child = f.one('SELECT * FROM tasks WHERE task_id <> ?', first.task_id);
  assert.ok(child, JSON.stringify(f.wakes));
  assert.equal(child.thread_id, first.thread_id);
  assert.equal(child.prompt, 'more context\n\nalso check this');
  await f.finish(child.task_id);
  const session = f.one('SELECT provider_session_id FROM task_runs WHERE task_id = ?', first.task_id);
  assert.ok(session.provider_session_id);
  assert.equal(f.one('SELECT resumed_from_session_id FROM task_runs WHERE task_id = ?', child.task_id).resumed_from_session_id,
    session.provider_session_id);
  assert.equal(f.one('SELECT count(*) n FROM tasks').n, 2);
  assert.deepEqual(f.wakes.map(w => w.task_id), [child.task_id]);
});

test('Late queue dispatches immediately and cancellation drops pending supplements', async t => {
  const f = await fixture(t);
  const first = await f.submit({ wait_seconds: 10 });
  const next = await f.queue(first.task_id, '__SLEEP_MS=3000__ second');
  assert.equal(next.queued, false);
  assert.equal(next.dispatched_immediately, true);
  assert.equal(next.task.thread_id, first.thread_id);
  const { task_id } = next.task;
  assert.equal((await f.queue(task_id, 'discard me')).queued, true);
  const cancelled = await f.call('cancel_task', { action: 'cancel', task_id });
  assert.equal(cancelled.status, 'CANCELLED');
  await assert.rejects(f.queue(task_id, 'too late'), { code: 'TASK_CANCELLED' });
  await Promise.all([...f.hub.pendingWakeups]);
  const row = f.one('SELECT * FROM tasks WHERE task_id = ?', task_id);
  assert.equal(row.queued_followup_json, null);
  assert.equal(row.notify_on_complete, 0);
  assert.equal(f.one('SELECT count(*) n FROM tasks').n, 2);
  assert.deepEqual(f.wakes, []);
});

test('Explicit opt-out stays silent and v16 tasks migrate disarmed', async t => {
  const f = await fixture(t);
  const task = await f.submit({ notify_on_complete: false, prompt: '__SLEEP_MS=200__ silent' });
  assert.equal(task.status, 'RUNNING');
  const original = await f.finish(task.task_id);
  assert.deepEqual(f.wakes, []);

  const path = join(f.root, 'legacy.db');
  f.hub.db.prepare('VACUUM INTO ?').run(path);
  const legacy = openStateDb(path);
  try {
    legacy.exec(`
      ALTER TABLE tasks DROP COLUMN notify_on_complete;
      ALTER TABLE tasks DROP COLUMN queued_followup_json;
      UPDATE schema_meta SET value = '16' WHERE key = 'schema_version';
    `);
  } finally { legacy.close(); }
  const upgraded = openStateDb(path);
  try {
    assert.equal(upgraded.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '17');
    assert.deepEqual(upgraded.prepare('SELECT * FROM tasks WHERE task_id = ?').get(task.task_id), original);
    assert.equal(original.notify_on_complete, 0);
    assert.equal(original.queued_followup_json, null);
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { upgraded.close(); }
});
