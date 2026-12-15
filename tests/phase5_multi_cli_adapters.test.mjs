import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityAdapter } from '../src/core/adapters/antigravity.mjs';
import { BUILTIN_RESERVED_SLUGS, normalizeGroupSlug } from '../src/core/memory.mjs';
import { AgentPodHub } from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';

const providers = ['omp', 'qoder', 'codebuddy', 'opencode'];
const members = providers.map(p => '@' + p);
const session = p => p === 'opencode' ? 'ses_P5OpenCode42' : 'session-' + p;

function events(p) {
  const id = session(p);
  const text = { type: 'text', text: p + ' reply' };
  const error = { type: 'error', error: { message: 'fixture failure' } };
  if (p === 'omp') {
    const message = { role: 'assistant', content: [text], stopReason: 'stop' };
    return { start: { type: 'session', id }, error, success: [
      { type: 'turn_start' }, { type: 'tool_execution_start', toolName: 'read' },
      { type: 'message_end', message }, { type: 'turn_end', message },
      { type: 'agent_end', messages: [message] },
    ] };
  }
  if (p === 'opencode') return { start: { type: 'step_start', sessionID: id }, error, success: [
    { type: 'tool_use', part: { tool: 'read', sessionID: id } },
    ...['opencode ', 'reply'].map(text => ({ type: 'text', part: { text, sessionID: id } })),
    { type: 'step_finish', sessionID: id },
  ] };
  return {
    start: { type: 'system', subtype: 'init', session_id: id },
    error: { type: 'result', is_error: true, result: 'fixture failure' },
    success: [
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
      { type: 'assistant', message: { content: [text] } },
      { type: 'result', is_error: false, result: text.text },
    ],
  };
}

function stub(root, p) {
  const binaryOverride = join(root, p + '.mjs');
  writeFileSync(binaryOverride, `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('${p} 5.0.0');
  process.exit(0);
}
const stdin = readFileSync(0, 'utf8');
writeFileSync(process.argv[1] + '.json', JSON.stringify({ argv, stdin }));
// Only a concurrent council can reach this barrier.
if (stdin.trimEnd().endsWith('Audit architecture')) {
  const logs = ${JSON.stringify(providers.map(name => join(root, name + '.mjs.json')))};
  const deadline = Date.now() + 10000;
  while (!logs.every(existsSync)) {
    if (Date.now() > deadline) throw Error('Council did not start concurrently');
    await sleep(20);
  }
}
const { start, error, success } = ${JSON.stringify(events(p))};
for (const event of [start, ...(stdin.includes('FAIL_P5') ? [error] : success)]) {
  console.log(JSON.stringify(event));
}
`, { mode: 0o755 });
  return { binaryOverride };
}

async function fixture(t, setup) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pod-p5-')));
  const cwd = join(root, 'work');
  const dataDir = join(root, 'data');
  mkdirSync(cwd);
  const hub = new AgentPodHub({ dataDir, schedulerTickMs: 0, ...setup?.(root) });
  t.after(async () => {
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await hub.start();
  const client = new HubRpcClient({ dataDir, role: 'admin' });
  const call = client.call.bind(client);
  const { agents } = await call('list_agents');
  return {
    hub, cwd, call, caps: p => agents.find(a => a.agent_id === p),
    log: p => JSON.parse(readFileSync(join(root, p + '.mjs.json'), 'utf8')),
    submit: params => call('submit_task', {
      cwd, mode: 'independent', write_policy: 'readonly', wait_seconds: 20, ...params,
    }),
  };
}

function succeeded(task, count = 1) {
  assert.equal(task.status, 'SUCCEEDED', JSON.stringify(task.runs));
  assert.equal(task.runs.length, count);
  for (const run of task.runs) assert.equal(run.status, 'SUCCEEDED', run.error_message);
}

test('P5-1: offline read-only council, session resume, errors and persistent Group', async t => {
  const f = await fixture(t, root => ({
    enableTestMock: true, adapterOverrides: Object.fromEntries(providers.map(p => [p, stub(root, p)])),
  }));
  const model = process.env.AGENT_POD_OPENCODE_MODEL?.trim();
  const flags = {
    omp: ['-p', '--mode=json', '--cwd', f.cwd, '--no-tools', '--tools=read,grep,glob',
      '--no-extensions', '--no-skills', '--no-rules', '--no-lsp', '--no-pty'],
    qoder: ['-p', '-o', 'stream-json', '--cwd', f.cwd, '--permission-mode', 'default',
      '--mcp-config', '{"mcpServers":{}}', '--tools', 'Read', 'Glob', 'Grep'],
    codebuddy: ['-p', '--output-format', 'stream-json', '--permission-mode', 'default',
      '--tools', 'Read,Glob,Grep', '--disallowedTools',
      'Write,Edit,Bash,PowerShell,NotebookEdit,EnterWorktree,CronCreate,CronDelete',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'],
    opencode: ['run', '--format', 'json', '--agent', 'plan', ...(model ? ['-m', model] : [])],
  };
  for (const provider of providers) {
    const caps = f.caps(provider);
    assert.equal(caps.available, true);
    assert.equal(caps.version, provider + ' 5.0.0');
    assert.deepEqual(caps.supported_write_policies, ['readonly']);
    assert.equal(caps.seatbelt_read_isolation_verified, false);
    assert.equal(caps.isolation_mode, 'cli_readonly_tools');
    const slug = '@' + provider;
    await assert.rejects(f.submit({ members: [slug], mode: 'single', prompt: 'Edit', write_policy: 'workspace_write' }),
      { code: 'FORBIDDEN_WRITE_POLICY' });
    await assert.rejects(f.call('bot_create', { slug: slug + '_writer', provider, write_policy_max: 'workspace_write' }),
      { code: 'FORBIDDEN_WRITE_POLICY' });
    await assert.rejects(f.call('bot_create', { slug, provider: 'mock' }), { code: 'RESERVED_BOT_SLUG' });
  }

  const council = await f.submit({ members, prompt: 'Audit architecture' });
  succeeded(council, 4);
  for (const p of providers) {
    const run = council.runs.find(r => r.bot_slug === '@' + p);
    assert.equal(run.result_preview, p + ' reply');
    assert.equal(run.tool_call_count, 1);
    const ephemeral = { omp: '--no-session', opencode: '--archived' }[p] ?? '--no-session-persistence';
    const { argv, stdin } = f.log(p);
    assert.deepEqual(argv, [...flags[p], ephemeral]);
    assert.match(stdin, /read-only advisor/i);
    assert.ok(stdin.trimEnd().endsWith('Audit architecture'));

    const first = await f.submit({ members: ['@' + p], mode: 'single', prompt: 'First turn' });
    succeeded(first);
    assert.equal(first.runs[0].provider_session_id, session(p));
    assert.deepEqual(f.log(p).argv, flags[p]);
    const next = await f.call('followup_task', { task_id: first.task_id, prompt: 'Continue review', wait_seconds: 20 });
    succeeded(next);
    assert.equal(next.thread_id, first.thread_id);
    assert.equal(next.runs[0].provider_session_id, session(p));
    const resume = p === 'omp' ? ['--resume=' + session(p)] : [p === 'opencode' ? '--session' : '-r', session(p)];
    assert.deepEqual(f.log(p).argv, [...flags[p], ...resume]);
    assert.match(f.log(p).stdin, /Continue review/);
  }

  const failed = await f.submit({ members, prompt: 'FAIL_P5' });
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.runs.length, 4);
  for (const run of failed.runs) {
    assert.equal(run.status, 'FAILED', run.provider);
    assert.equal(run.error_message, 'fixture failure', run.provider);
    const parsed = f.hub.adapters.get(run.provider).parseEventLine(JSON.stringify(events(run.provider).error));
    assert.equal(parsed.turnFailed, true);
    assert.equal(parsed.errorText, 'fixture failure');
  }

  // Persistent Groups require a Bot identity even for the mock engine.
  for (const provider of ['qoder', 'mock']) {
    const { bot } = await f.call('bot_create', { slug: '@' + provider + '_bot', provider, soul: 'Review architecture.' });
    assert.equal(bot.write_policy_max, 'readonly');
  }
  const groupMembers = ['@qoder_bot', '@mock_bot'];
  await assert.rejects(f.call('group_create', { slug: '@qoder', members: groupMembers }),
    { code: 'RESERVED_GROUP_SLUG' });
  const { group } = await f.call('group_create', { slug: '@panel', members: groupMembers });
  const panel = await f.submit({ group_id: group.group_id, prompt: 'Review the design' });
  succeeded(panel, 2);
  assert.deepEqual(panel.runs.map(r => r.provider).sort(), ['mock', 'qoder']);

  const missing = await fixture(t, root => ({
    adapterOverrides: Object.fromEntries(providers.map(p => [p, { binaryOverride: join(root, 'missing-' + p) }])),
  }));
  for (const p of providers) assert.equal(missing.caps(p).available, false);
});

test('P5-2: live local read-only advisors', async t => {
  const f = await fixture(t);
  const installed = ['qoder', 'codebuddy'].filter(p => f.caps(p).available);
  if (!installed.length) return t.skip('Neither Qoder nor CodeBuddy is available');
  for (const p of installed) {
    await t.test(p, async sub => {
      const token = 'P5_LIVE_OK_' + p;
      const task = await f.submit({
        members: ['@' + p], prompt: 'Reply ONLY with the exact token ' + token,
        timeout_ms: 45000, wait_seconds: 55,
      });
      const [run] = task.runs;
      if (run?.status === 'FAILED') {
        // Some CLIs exit zero and report authentication failures only in JSON.
        const { events_path } = f.hub.db.prepare('SELECT events_path FROM task_runs WHERE run_id = ?').get(run.run_id);
        const errors = readFileSync(events_path, 'utf8').trim().split('\n').filter(Boolean)
          .map(line => f.hub.adapters.get(p).parseEventLine(JSON.parse(line).raw)?.errorText);
        const reason = [run.error_message, ...errors].join(' ');
        if (/unauthenticated|unauthorized|authentication failed|not logged in|please (?:log|sign) in|invalid api key|\b401\b|登录/i.test(reason))
          return sub.skip(p + ' needs authentication');
        if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network error|fetch failed|offline|网络错误/i.test(reason))
          return sub.skip(p + ' network unavailable');
      }
      succeeded(task);
      assert.equal(run.result_preview.trim(), token);
    });
  }
});

test('P6.1: Antigravity plan invocation, session continuity and streaming results', () => {
  // Node stands in for agy for the local --version probe only.
  const adapter = new AntigravityAdapter({ binaryOverride: process.execPath });
  const caps = adapter.getCapabilities();
  assert.deepEqual(caps.supported_write_policies, ['readonly']);
  assert.equal(caps.supports_resume, true);
  assert.equal(caps.supports_ephemeral, false);
  assert.equal(caps.supports_tool_allowlist, false);
  assert.equal(caps.isolation_mode, 'cli_plan_sandbox');
  assert.ok(BUILTIN_RESERVED_SLUGS.has('@antigravity'));
  assert.throws(() => normalizeGroupSlug('@antigravity'), { code: 'RESERVED_GROUP_SLUG' });

  const id = 'a6f2c578-bff9-497e-8e74-a91f6f85b838';
  const params = { cwd: process.cwd(), prompt: 'Review this', systemPreamble: 'Be concise.' };
  const invoke = extra => adapter.buildInvocation({ ...params, ...extra });
  assert.throws(() => invoke({ writePolicy: 'workspace_write' }), { code: 'FORBIDDEN_WRITE_POLICY' });
  assert.throws(() => invoke({ resumeSessionId: '--bad' }), { code: 'INVALID_PARAMS' });
  const base = ['--output-format', 'stream-json', '--mode', 'plan', '--sandbox'];
  const model = process.env.AGENT_POD_ANTIGRAVITY_MODEL?.trim();
  if (model) base.push('--model', model);
  const first = invoke({ ephemeral: true });
  assert.equal(first.stdinPrompt, '');
  assert.equal(first.includeProxyEnv, true);
  assert.deepEqual(first.args.slice(0, -1), [...base, '-p']);
  assert.match(first.args.at(-1), /Do not call agent-pod tools\.[\s\S]*Be concise\.[\s\S]*Review this$/);
  assert.deepEqual(invoke({ resumeSessionId: id }).args, [...base, '--resume', id, '-p', first.args.at(-1)]);

  const parse = event => adapter.parseEventLine(JSON.stringify(event));
  const init = parse({ event: 'init', conversation_id: id });
  assert.equal(init.providerSessionId, id);
  assert.equal(init.stage, 'session_initialized');
  const step = step_type => parse({ event: 'step_update', step_update: { step_type, state: 'ACTIVE', text_delta: 'Part' } });
  assert.equal(step('agent_response').agentMessageAppend, 'Part');
  assert.equal(step('read_file').isToolCall, true);
  assert.ok(!step('user_input').isToolCall && !step('system_message').isToolCall);
  const done = parse({ event: 'result', result: { status: 'SUCCESS', conversation_id: id, response: 'Full reply' } });
  assert.equal(done.providerSessionId, id);
  assert.equal(done.turnCompleted, true);
  assert.equal(done.agentMessage, 'Full reply');
  const failed = parse({ event: 'result', result: { status: 'FAILED', error: 'Unavailable' } });
  assert.equal(failed.turnFailed, true);
  assert.equal(failed.errorText, 'Unavailable');
});
