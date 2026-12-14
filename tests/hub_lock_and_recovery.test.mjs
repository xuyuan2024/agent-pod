import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  mkdtempSync, rmSync, readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { AgentPodHub } from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const PRE_TOOL_HOOK = join(REPO_ROOT, 'src', 'hooks', 'pre_tool_use.mjs');

function isPgidAlive(pgid) {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function runHookSubprocess(payloadObj, envOverrides = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', PRE_TOOL_HOOK], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.stdin.end(JSON.stringify(payloadObj));
    child.on('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim()); } catch {}
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), parsed });
    });
  });
}

async function mintArgsViaHook({ dataDir, conversationId, toolCallId, toolName, args, wrapped = false }) {
  const toolCall = wrapped
    ? {
        id: toolCallId,
        name: 'call_mcp_tool',
        args: { ServerName: 'agent-pod_hub', ToolName: toolName, Arguments: args },
      }
    : {
        id: toolCallId,
        name: `mcp_agent-pod_hub_${toolName}`,
        args,
      };
  const hookRes = await runHookSubprocess(
    { conversationId, toolCall },
    { AGENT_POD_DATA_DIR: dataDir }
  );
  assert.equal(hookRes.parsed?.decision, 'allow', `Hook unexpectedly denied ${toolName}: ${JSON.stringify(hookRes.parsed)}`);
  const injected = wrapped ? hookRes.parsed?.overwrite?.Arguments : hookRes.parsed?.overwrite;
  assert.ok(injected?._pod_ticket, 'Hook must inject _pod_ticket');
  assert.equal(injected?._pod_tool_call_id, toolCallId, 'Hook must inject exact _pod_tool_call_id');
  return injected;
}

test('T09-1: 8 simultaneous OS cold-start Hub processes obey kernel fcntl lock + SIGKILL instant takeover', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-pod-lock-test-'));
  const winners = [];
  try {
    const workerCode = `
      import { AgentPodHub } from ${JSON.stringify(join(REPO_ROOT, 'src/core/hub.mjs'))};
      const hub = new AgentPodHub({ dataDir: process.argv[1], enableTestMock: true });
      try {
        const info = await hub.start();
        console.log('WINNER:' + info.pid);
        setInterval(() => {}, 10000);
      } catch (e) {
        if (e.code === 'HUB_ALREADY_RUNNING') {
          console.log('STANDBY_BLOCKED');
          process.exit(0);
        }
        console.error(e);
        process.exit(2);
      }
    `;

    const procs = Array.from({ length: 8 }, () =>
      new Promise((resolve) => {
        const c = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', workerCode, dataDir], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        c.stdout.on('data', (d) => {
          out += d.toString();
          if (out.includes('WINNER:')) resolve({ outcome: 'WINNER', child: c, out: out.trim() });
          else if (out.includes('STANDBY_BLOCKED')) resolve({ outcome: 'BLOCKED', child: c, out: out.trim() });
        });
        c.on('exit', (code) => {
          if (!out.includes('WINNER:') && !out.includes('STANDBY_BLOCKED')) {
            resolve({ outcome: 'EXIT_' + code, child: c, out: out.trim() });
          }
        });
      })
    );

    const outcomes = await Promise.all(procs);
    for (const o of outcomes) {
      if (o.outcome === 'WINNER') winners.push(o.child);
    }
    const blockedCount = outcomes.filter((o) => o.outcome === 'BLOCKED').length;

    assert.equal(winners.length, 1, `Expected exactly 1 lock winner, got ${winners.length}`);
    assert.equal(blockedCount, 7, `Expected 7 standby processes blocked by kernel lock, got ${blockedCount}`);

    winners[0].kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 150));

    const hubTakeover = new AgentPodHub({ dataDir, enableTestMock: true });
    const takeoverInfo = await hubTakeover.start();
    assert.ok(takeoverInfo.pid === process.pid, 'Takeover Hub must acquire released kernel lock after SIGKILL');
    await hubTakeover.stop();
  } finally {
    for (const w of winners) { try { w.kill('SIGKILL'); } catch {} }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('T09-2 & T04 (P0-01 Phase 1.2): Role separation, unconditional read+write hook tickets, _pod_tool_call_id binding, cross-conversation & NULL-owner denial, and read-only ui_read_token', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-auth-test-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  // Prove legacy env bypass switch has ZERO effect (ticket enforcement is unconditional!)
  process.env.AGENT_POD_REQUIRE_TICKET = '0';
  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();

  try {
    // 1. Raw unauthenticated socket connection MUST be rejected
    const unauthRes = await new Promise((resolve) => {
      const c = net.createConnection(hub.paths.socketPath);
      let buf = '';
      c.on('connect', () => {
        c.write(JSON.stringify({ id: '1', auth_token: 'wrong_token', method: 'ping' }) + '\n');
      });
      c.on('data', (d) => { buf += d.toString(); });
      c.on('close', () => resolve(JSON.parse(buf.trim())));
    });
    assert.equal(unauthRes.error?.code, 'UNAUTHORIZED');

    const mcpClient = new HubRpcClient({ dataDir, role: 'mcp' });
    const hookClient = new HubRpcClient({ dataDir, role: 'hook' });
    const adminClient = new HubRpcClient({ dataDir, role: 'admin' });

    // 2. Role privilege separation: MCP cannot call admin/hook/removed methods; Hook cannot call anything except mint_ticket!
    for (const [method, params] of [
      ['mint_ticket', { conversation_id: 'c', tool_call_id: 't', expected_action: 'submit_task', args_sha256: 'a'.repeat(64) }],
      ['mark_system_delivery', { conversation_id: 'c' }],
      ['get_task', { task_id: 'tsk_any' }],
      ['get_thread', { thread_id: 'thr_any' }],
      ['list_tasks', {}],
      ['cancel_task_ui', { task_id: 'tsk_any', ui_cancel_token: 'forged' }],
    ]) {
      await assert.rejects(
        () => mcpClient.call(method, params),
        (err) => err.code === 'FORBIDDEN_ROLE',
        `Expected FORBIDDEN_ROLE for mcpClient.${method}`
      );
    }

    for (const [method, params] of [
      ['workbench_overview', {}],
      ['submit_task', { prompt: 'hi', members: ['@mock'], cwd: workspaceDir }],
      ['read_task', { action: 'status', task_id: 'tsk_any' }],
    ]) {
      await assert.rejects(
        () => hookClient.call(method, params),
        (err) => err.code === 'FORBIDDEN_ROLE',
        `Expected FORBIDDEN_ROLE for hookClient.${method}`
      );
    }

    // 3. MCP fails closed (MISSING_HOOK_TICKET) on BOTH mutating AND read LLM operations (even with AGENT_POD_REQUIRE_TICKET=0!)
    for (const [method, params] of [
      ['submit_task', { prompt: 'hi', members: ['@mock'], cwd: workspaceDir, origin: 'local_admin' }],
      ['create_thread', { action: 'create', title: 'unauth thread' }],
      ['cancel_task', { action: 'cancel', task_id: 'tsk_nonexistent' }],
      ['followup_task', { action: 'followup', task_id: 'tsk_nonexistent', prompt: 'hi' }],
      ['read_task', { action: 'status', task_id: 'tsk_nonexistent' }],
      ['list_threads', { action: 'list' }],
      ['read_thread', { action: 'get', thread_id: 'thr_nonexistent' }],
      ['workbench_overview', {}],
    ]) {
      await assert.rejects(
        () => mcpClient.call(method, params),
        (err) => err.code === 'MISSING_HOOK_TICKET',
        `Expected MISSING_HOOK_TICKET for mcpClient.${method}`
      );
    }

    // 4. Hook fails closed if conversationId OR toolCall.id is missing
    const missingToolIdHook = await runHookSubprocess(
      {
        conversationId: 'conv-alpha-111',
        toolCall: {
          name: 'mcp_agent-pod_hub_pod_submit',
          args: { prompt: 'no toolCall.id', members: ['@mock'], cwd: workspaceDir },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(missingToolIdHook.parsed?.decision, 'deny');

    // 5. Out-of-order concurrent correlation across Lazy & Eager MCP calls
    const argsCommon = { prompt: 'identical prompt', members: ['@mock'], mode: 'single', cwd: workspaceDir, wait_seconds: 5 };
    const [injA, injB] = await Promise.all([
      mintArgsViaHook({
        dataDir,
        conversationId: 'conv-alpha-111',
        toolCallId: 'tc_a',
        toolName: 'pod_submit',
        args: argsCommon,
        wrapped: true,
      }),
      mintArgsViaHook({
        dataDir,
        conversationId: 'conv-beta-222',
        toolCallId: 'tc_b',
        toolName: 'pod_submit',
        args: argsCommon,
        wrapped: false,
      }),
    ]);
    assert.notEqual(injA._pod_ticket, injB._pod_ticket);

    // Tampered or missing _pod_tool_call_id must fail BEFORE consuming the ticket!
    await assert.rejects(
      () => mcpClient.call('submit_task', { ...injA, _pod_tool_call_id: 'tc_forged' }),
      (err) => err.code === 'TICKET_TOOL_CALL_ID_MISMATCH'
    );

    // Submit B FIRST, then A
    const snapB = await mcpClient.call('submit_task', injB);
    const snapA = await mcpClient.call('submit_task', injA);
    assert.equal(snapA.status, 'SUCCEEDED');
    assert.equal(snapB.status, 'SUCCEEDED');
    assert.ok(snapA.ui_read_token, 'Hook-authenticated submit_task returns read-only ui_read_token');
    assert.equal(snapA.ui_cancel_token, undefined, 'Legacy ui_cancel_token must never be emitted');

    const rowB = hub.db.prepare('SELECT caller_conversation_id FROM tasks WHERE task_id = ?').get(snapB.task_id);
    const rowA = hub.db.prepare('SELECT caller_conversation_id FROM tasks WHERE task_id = ?').get(snapA.task_id);
    assert.equal(rowB.caller_conversation_id, 'conv-beta-222');
    assert.equal(rowA.caller_conversation_id, 'conv-alpha-111');

    // 6. Ticket replay rejection
    await assert.rejects(
      () => mcpClient.call('submit_task', injA),
      (err) => err.code === 'REPLAYED_HOOK_TICKET'
    );

    // 7. Ticket action mismatch & args tampering rejection + pod_thread(create)
    const injThread = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_thr_create',
      toolName: 'pod_thread',
      args: { action: 'create', title: 'Alpha Thread' },
    });

    await assert.rejects(
      () => mcpClient.call('submit_task', { ...argsCommon, _pod_ticket: injThread._pod_ticket, _pod_tool_call_id: injThread._pod_tool_call_id }),
      (err) => err.code === 'TICKET_ACTION_MISMATCH'
    );
    await assert.rejects(
      () => mcpClient.call('create_thread', { ...injThread, title: 'TAMPERED TITLE' }),
      (err) => err.code === 'TICKET_ARGS_MISMATCH'
    );

    const createdThread = await mcpClient.call('create_thread', injThread);
    assert.equal(createdThread.owner_conversation_id, 'conv-alpha-111');

    // 8. Cross-conversation WRITE ownership denial + resource mismatch
    const injBetaCancelAlpha = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-beta-222',
      toolCallId: 'tc_beta_cancel_alpha',
      toolName: 'pod_task',
      args: { action: 'cancel', task_id: snapA.task_id },
    });
    await assert.rejects(
      () => mcpClient.call('cancel_task', { ...injBetaCancelAlpha, task_id: snapB.task_id }),
      (err) => err.code === 'TICKET_RESOURCE_MISMATCH'
    );
    await assert.rejects(
      () => mcpClient.call('cancel_task', injBetaCancelAlpha),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    const injBetaFollowAlpha = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-beta-222',
      toolCallId: 'tc_beta_follow_alpha',
      toolName: 'pod_task',
      args: { action: 'followup', task_id: snapA.task_id, prompt: 'steal thread' },
    });
    await assert.rejects(
      () => mcpClient.call('followup_task', injBetaFollowAlpha),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    const injBetaHijackThread = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-beta-222',
      toolCallId: 'tc_beta_hijack_thread',
      toolName: 'pod_submit',
      args: { prompt: 'hijack', thread_id: createdThread.thread_id, members: ['@mock'], mode: 'single', cwd: workspaceDir },
    });
    await assert.rejects(
      () => mcpClient.call('submit_task', injBetaHijackThread),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    // 9. Cross-conversation READ isolation & unowned (NULL-owner) resource fail-closed denial!
    const adminUnownedThread = await adminClient.call('create_thread', { title: 'Admin Unowned Private Thread' });
    assert.equal(adminUnownedThread.owner_conversation_id, null);
    const adminUnownedTask = await adminClient.call('submit_task', {
      prompt: 'admin unowned job',
      thread_id: adminUnownedThread.thread_id,
      members: ['@mock'],
      mode: 'single',
      cwd: workspaceDir,
      wait_seconds: 5,
    });
    assert.equal(adminUnownedTask.status, 'SUCCEEDED');

    // Alpha reads its own task & thread -> OK
    const injAlphaReadOwnTask = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_alpha_read_own_task',
      toolName: 'pod_task',
      args: { action: 'result', task_id: snapA.task_id },
    });
    const readOwnTask = await mcpClient.call('read_task', injAlphaReadOwnTask);
    assert.equal(readOwnTask.task_id, snapA.task_id);

    const injAlphaReadOwnThread = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_alpha_read_own_thread',
      toolName: 'pod_thread',
      args: { action: 'get', thread_id: createdThread.thread_id },
    });
    const readOwnThread = await mcpClient.call('read_thread', injAlphaReadOwnThread);
    assert.equal(readOwnThread.thread.thread_id, createdThread.thread_id);

    // Beta tries reading Alpha's task, Alpha's thread, Admin's NULL-owner task, and Admin's NULL-owner thread -> ALL DENIED!
    for (const [id, toolName, rpcMethod, args] of [
      ['tc_beta_read_alpha_task', 'pod_task', 'read_task', { action: 'status', task_id: snapA.task_id }],
      ['tc_beta_read_alpha_thr', 'pod_thread', 'read_thread', { action: 'get', thread_id: createdThread.thread_id }],
      ['tc_beta_read_null_task', 'pod_task', 'read_task', { action: 'status', task_id: adminUnownedTask.task_id }],
      ['tc_beta_read_null_thr', 'pod_thread', 'read_thread', { action: 'get', thread_id: adminUnownedThread.thread_id }],
    ]) {
      const inj = await mintArgsViaHook({
        dataDir,
        conversationId: 'conv-beta-222',
        toolCallId: id,
        toolName,
        args,
      });
      await assert.rejects(
        () => mcpClient.call(rpcMethod, inj),
        (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED',
        `Expected RESOURCE_OWNERSHIP_DENIED for ${id}`
      );
    }

    // Alpha's list_threads & workbench_overview MUST return ONLY Alpha's resources (zero leak of Beta or NULL-owner admin items!)
    const injAlphaListThreads = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_alpha_list_threads',
      toolName: 'pod_thread',
      args: { action: 'list' },
    });
    const alphaThreads = await mcpClient.call('list_threads', injAlphaListThreads);
    const alphaThreadIds = new Set(alphaThreads.threads.map((t) => t.thread_id));
    assert.equal(alphaThreadIds.has(createdThread.thread_id), true);
    assert.equal(alphaThreadIds.has(snapA.thread_id), true);
    assert.equal(alphaThreadIds.has(snapB.thread_id), false, 'Beta thread must NEVER leak into Alpha list_threads');
    assert.equal(alphaThreadIds.has(adminUnownedThread.thread_id), false, 'NULL-owner thread must NEVER leak into Alpha list_threads');

    const injAlphaWorkbench = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_alpha_workbench',
      toolName: 'pod_workbench',
      args: {},
    });
    const alphaOverview = await mcpClient.call('workbench_overview', injAlphaWorkbench);
    assert.ok(alphaOverview.ui_read_token, 'Hook-authenticated workbench_overview must return overview ui_read_token');
    assert.equal(alphaOverview.recent_tasks.some((t) => t.task_id === snapA.task_id), true);
    assert.equal(alphaOverview.recent_tasks.some((t) => t.task_id === snapB.task_id), false);
    assert.equal(alphaOverview.recent_tasks.some((t) => t.task_id === adminUnownedTask.task_id), false);
    assert.equal(alphaOverview.inbox.some((i) => i.task_id === snapA.task_id), true);
    assert.equal(alphaOverview.inbox.some((i) => i.task_id === snapB.task_id), false);
    assert.equal(alphaOverview.inbox.some((i) => i.task_id === adminUnownedTask.task_id), false);

    // 10. Strictly Read-Only `ui_read_token` scope & cross-conversation verification
    const uiTaskSnap = await mcpClient.call('get_task_ui', {
      task_id: snapA.task_id,
      ui_read_token: snapA.ui_read_token,
    });
    assert.equal(uiTaskSnap.task_id, snapA.task_id);
    assert.equal(uiTaskSnap.ui_read_token, undefined, 'get_task_ui must not endlessly re-mint tokens');

    const uiRunPage = await mcpClient.call('get_run_page_ui', {
      run_id: snapA.runs[0].run_id,
      ui_read_token: snapA.ui_read_token,
      offset: 0,
      limit: 1000,
    });
    assert.equal(uiRunPage.task_id, snapA.task_id);
    assert.match(uiRunPage.chunk, /MOCK_OK/);

    // Task-scoped token CANNOT read another task, another run, or workbench_overview_ui!
    await assert.rejects(
      () => mcpClient.call('get_task_ui', { task_id: snapB.task_id, ui_read_token: snapA.ui_read_token }),
      (err) => err.code === 'INVALID_UI_READ_TOKEN'
    );
    await assert.rejects(
      () => mcpClient.call('get_run_page_ui', { run_id: snapB.runs[0].run_id, ui_read_token: snapA.ui_read_token }),
      (err) => err.code === 'INVALID_UI_READ_TOKEN'
    );
    await assert.rejects(
      () => mcpClient.call('workbench_overview_ui', { ui_read_token: snapA.ui_read_token }),
      (err) => err.code === 'INVALID_UI_READ_TOKEN'
    );
    await assert.rejects(
      () => mcpClient.call('get_task_ui', { task_id: snapA.task_id, ui_read_token: 'forged.token' }),
      (err) => err.code === 'INVALID_UI_READ_TOKEN'
    );

    // Overview-scoped token (`scopeTaskId: '*'`) works for workbench_overview_ui ONLY for Alpha's items,
    // and still CANNOT read Beta's task!
    const uiOverview = await mcpClient.call('workbench_overview_ui', {
      ui_read_token: alphaOverview.ui_read_token,
    });
    assert.equal(uiOverview.recent_tasks.some((t) => t.task_id === snapA.task_id), true);
    assert.equal(uiOverview.recent_tasks.some((t) => t.task_id === snapB.task_id), false);
    await assert.rejects(
      () => mcpClient.call('get_task_ui', { task_id: snapB.task_id, ui_read_token: alphaOverview.ui_read_token }),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    // 11. Ticket expiry verification
    process.env.AGENT_POD_TICKET_TTL_MS = '60';
    let injExpired;
    try {
      injExpired = await mintArgsViaHook({
        dataDir,
        conversationId: 'conv-alpha-111',
        toolCallId: 'tc_exp_1',
        toolName: 'pod_submit',
        args: argsCommon,
      });
    } finally {
      delete process.env.AGENT_POD_TICKET_TTL_MS;
    }
    await new Promise((r) => setTimeout(r, 110));
    await assert.rejects(
      () => mcpClient.call('submit_task', injExpired),
      (err) => err.code === 'EXPIRED_HOOK_TICKET'
    );

    // 12. system_delivery window blocks re-entrant mutating PreToolUse dispatches
    await adminClient.call('mark_system_delivery', { conversation_id: 'conv-delivery-999', duration_ms: 20000 });
    const hookDenied = await runHookSubprocess(
      {
        conversationId: 'conv-delivery-999',
        toolCall: {
          id: 'tc_reentrant',
          name: 'call_mcp_tool',
          args: { ServerName: 'agent-pod_hub', ToolName: 'pod_submit', Arguments: { prompt: 'loop!' } },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(hookDenied.parsed?.decision, 'deny');

    // 13. Forbidden workspace cwd boundary checks
    for (const badCwd of [dataDir, homedir(), join(homedir(), '.gemini', 'config')]) {
      await assert.rejects(
        () => adminClient.call('submit_task', { prompt: 'bad cwd', members: ['@mock'], cwd: badCwd }),
        (err) => err.code === 'FORBIDDEN_WORKSPACE_CWD'
      );
    }
  } finally {
    delete process.env.AGENT_POD_REQUIRE_TICKET;
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('T09-3 & T11 (P1-02..P1-07 Phase 1.2): Idempotency, 2-member PARTIAL, multi-member early-finish session commit, strict SUCCEEDED checks, events overflow, forged SIGKILL recovery, and receipt/events tamper rejection', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-recovery-test-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  let hubChild = null;

  const spawnDetachedHub = () =>
    new Promise((resolve, reject) => {
      const code = `
        import { AgentPodHub } from ${JSON.stringify(join(REPO_ROOT, 'src/core/hub.mjs'))};
        const hub = new AgentPodHub({ dataDir: process.argv[1], enableTestMock: true });
        const info = await hub.start();
        console.log('READY:' + info.pid);
        setInterval(() => {}, 10000);
      `;
      const c = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, dataDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      c.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('READY:')) resolve(c);
      });
      c.stderr.on('data', (d) => { out += d.toString(); });
      setTimeout(() => reject(new Error('Hub start timeout: ' + out)), 6000);
    });

  try {
    hubChild = await spawnDetachedHub();
    const admin = new HubRpcClient({ dataDir, role: 'admin' });

    // 1. Concurrent identical idempotency_key deduplication + execution-parameter conflict
    const dupCalls = await Promise.all(
      Array.from({ length: 6 }, () =>
        admin.call('submit_task', {
          prompt: 'same job',
          members: ['@mock'],
          cwd: workspaceDir,
          idempotency_key: 'k-100',
        })
      )
    );
    assert.equal(new Set(dupCalls.map((d) => d.task_id)).size, 1);

    await assert.rejects(
      () =>
        admin.call('submit_task', {
          prompt: 'same job',
          members: ['@mock'],
          cwd: workspaceDir,
          ephemeral: false,
          timeout_ms: 15000,
          idempotency_key: 'k-100',
        }),
      (err) => err.code === 'IDEMPOTENCY_CONFLICT'
    );

    // 2. Genuine 2-member PARTIAL aggregation (@mock succeeds, @mock_fail exits 2) + trusted message filtering
    const partialTask = await admin.call('submit_task', {
      prompt: 'multi-member council review',
      members: ['@mock', '@mock_fail'],
      mode: 'independent',
      cwd: workspaceDir,
      wait_seconds: 10,
    });
    assert.equal(partialTask.status, 'PARTIAL');
    const byBot = Object.fromEntries(partialTask.runs.map((r) => [r.bot_slug, r.status]));
    assert.equal(byBot['@mock'], 'SUCCEEDED');
    assert.equal(byBot['@mock_fail'], 'FAILED');

    const partialThread = await admin.call('get_thread', { thread_id: partialTask.thread_id });
    assert.deepEqual(
      partialThread.messages.filter((m) => m.role === 'bot').map((m) => m.author_slug),
      ['@mock']
    );

    // 3. Duplicate members rejection + concurrent first-turn (thread_id, bot_slug) mutex
    await assert.rejects(
      () => admin.call('submit_task', { prompt: 'dup', members: ['@mock', '@mock'], cwd: workspaceDir }),
      (err) => err.code === 'DUPLICATE_TASK_MEMBERS'
    );

    const freshThread = await admin.call('create_thread', { title: 'First Turn Race Test' });
    const raceResults = await Promise.allSettled([
      admin.call('submit_task', {
        prompt: '__SLEEP_MS=450__ first turn A',
        thread_id: freshThread.thread_id,
        mode: 'single',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      }),
      admin.call('submit_task', {
        prompt: '__SLEEP_MS=450__ first turn B',
        thread_id: freshThread.thread_id,
        mode: 'single',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      }),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason?.code, 'PROVIDER_SESSION_BUSY');

    // 4. P1-03: Multi-member stateful early-finish session binding BEFORE slower peer completes!
    const multiThread = await admin.call('create_thread', { title: 'Multi-Member Early Finish Binding Test' });
    const multiTask1 = await admin.call('submit_task', {
      prompt: '__SLEEP_MOCK_MS=30__ __SLEEP_MOCK2_MS=900__ multi stateful turn 1',
      thread_id: multiThread.thread_id,
      mode: 'single',
      members: ['@mock', '@mock2'],
      cwd: workspaceDir,
      wait_seconds: 0,
    });
    assert.equal(multiTask1.status, 'RUNNING');

    let sawEarlyBindingWhilePeerRunning = false;
    let mockTurn1Uuid = null;
    for (let i = 0; i < 40; i++) {
      const snap = await admin.call('get_task', { task_id: multiTask1.task_id });
      const rMock = snap.runs.find((r) => r.bot_slug === '@mock');
      const rMock2 = snap.runs.find((r) => r.bot_slug === '@mock2');
      if (rMock?.status === 'SUCCEEDED' && rMock2?.status === 'RUNNING') {
        const td = await admin.call('get_thread', { thread_id: multiThread.thread_id });
        const activeMockSess = td.provider_sessions.find((s) => s.bot_slug === '@mock' && s.status === 'ACTIVE');
        if (activeMockSess && activeMockSess.provider_session_id === rMock.provider_session_id) {
          sawEarlyBindingWhilePeerRunning = true;
          mockTurn1Uuid = activeMockSess.provider_session_id;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 35));
    }
    assert.equal(
      sawEarlyBindingWhilePeerRunning,
      true,
      'Early-finishing @mock MUST bind provider_sessions immediately while @mock2 is still RUNNING (P1-03)'
    );

    // Immediately launch Turn 2 for @mock while @mock2 is STILL running; it MUST reuse exact mockTurn1Uuid!
    const multiTask2 = await admin.call('submit_task', {
      prompt: 'turn 2 for mock immediately after early finish',
      thread_id: multiThread.thread_id,
      mode: 'single',
      members: ['@mock'],
      cwd: workspaceDir,
      wait_seconds: 5,
    });
    assert.equal(multiTask2.status, 'SUCCEEDED');
    assert.equal(
      multiTask2.runs[0].provider_session_id,
      mockTurn1Uuid,
      'Turn 2 on @mock must resume Turn 1 UUID immediately with zero session split!'
    );

    // Wait for slower peer @mock2 to finish Task 1 cleanly too
    const multiTask1Done = await admin.call('get_task', { task_id: multiTask1.task_id, wait_seconds: 5 });
    assert.equal(multiTask1Done.status, 'SUCCEEDED');
    const multiThreadFinal = await admin.call('get_thread', { thread_id: multiThread.thread_id });
    const mockSession = multiThreadFinal.provider_sessions.find((s) => s.bot_slug === '@mock' && s.status === 'ACTIVE');
    const mock2Session = multiThreadFinal.provider_sessions.find((s) => s.bot_slug === '@mock2' && s.status === 'ACTIVE');
    assert.equal(mockSession?.turn_count, 2);
    assert.equal(mock2Session?.turn_count, 1);

    // 5. Repeated cancelTask on already-SUCCEEDED stateful task MUST NOT inflate turn_count
    const winnerTask = fulfilled[0].value;
    assert.equal(winnerTask.status, 'SUCCEEDED');
    await admin.call('cancel_task', { task_id: winnerTask.task_id });
    await admin.call('cancel_task', { task_id: winnerTask.task_id });
    const threadDetailAfterCancel = await admin.call('get_thread', { thread_id: freshThread.thread_id });
    assert.equal(threadDetailAfterCancel.provider_sessions[0].turn_count, 1);

    // 6. P1-02 / P1-04 / P1-07: Startup failures, empty reply, missing turn.completed, events overflow, and mismatched resume UUID MUST ALL become FAILED!
    for (const [failPrompt, expectedPattern] of [
      ['__THROW_BUILD_INVOCATION__', /Supervisor startup error/],
      ['__BAD_BINARY__', /Provider exited with code -1/],
      ['__EMPTY_REPLY__', /empty final response/i],
      ['__OMIT_TURN_COMPLETED__', /turn\.completed/i],
      ['__OVERFLOW_EVENTS__', /exceeded/i],
    ]) {
      const snap = await admin.call('submit_task', {
        prompt: failPrompt,
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      assert.equal(snap.status, 'FAILED', `Prompt ${failPrompt} must converge to FAILED (got ${snap.status})`);
      assert.match(snap.runs[0].error_message || '', expectedPattern);
    }

    // Wrong resume UUID on Turn 2 must fail and NOT corrupt/advance Turn 1 provider_sessions binding!
    const wrongResumeTask = await admin.call('followup_task', {
      task_id: winnerTask.task_id,
      prompt: '__WRONG_RESUME_UUID__ corrupt resume',
      wait_seconds: 5,
    });
    assert.equal(wrongResumeTask.status, 'FAILED');
    assert.match(wrongResumeTask.runs[0].error_message || '', /UUID mismatch/);
    const afterWrongResume = await admin.call('get_thread', { thread_id: freshThread.thread_id });
    assert.equal(afterWrongResume.provider_sessions[0].turn_count, 1, 'Failed UUID-mismatch resume must NOT increment turn_count');

    // 7. Physical forged-output SIGKILL recovery
    const inFlight = await admin.call('submit_task', {
      prompt: '__SLEEP_MS=25000__ __SPAWN_GRANDCHILD__ __FORGE_SUCCESS__',
      members: ['@mock'],
      cwd: workspaceDir,
      wait_seconds: 0,
    });
    assert.equal(inFlight.status, 'RUNNING');
    const runId = inFlight.runs[0].run_id;
    const attemptId = inFlight.runs[0].attempt_id;
    const eventsPath = join(dataDir, '.runtime', 'runs', runId, `${attemptId}.events.jsonl`);
    const metaPath = join(dataDir, '.runtime', 'runs', runId, `${attemptId}.meta.json`);

    let forgedPhysicallyOnDisk = false;
    let metaReady = false;
    for (let i = 0; i < 40; i++) {
      if (existsSync(eventsPath) && readFileSync(eventsPath, 'utf8').includes('__COMPLETED_OK__ SUCCEEDED')) {
        forgedPhysicallyOnDisk = true;
      }
      if (existsSync(metaPath)) {
        try {
          const m = JSON.parse(readFileSync(metaPath, 'utf8'));
          if (m.worker_pgid > 0 && m.supervisor_lstart && m.worker_lstart) metaReady = true;
        } catch {}
      }
      if (forgedPhysicallyOnDisk && metaReady) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(forgedPhysicallyOnDisk, true, 'Forged success marker MUST be flushed to events.jsonl before SIGKILL');
    assert.equal(metaReady, true, 'Supervisor meta.json with worker_pgid + lstart MUST exist before SIGKILL');

    hubChild.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));

    const recoveryHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await recoveryHub.start();

    try {
      const runRow = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(runId);
      assert.ok(runRow.worker_pgid > 0);
      assert.equal(isPgidAlive(runRow.worker_pgid), false, 'Orphan worker process group MUST be dead after Hub recovery');
      assert.equal(runRow.status, 'INTERRUPTED');

      const outboxRow = recoveryHub.db.prepare('SELECT * FROM delivery_outbox WHERE task_id = ?').get(inFlight.task_id);
      assert.ok(outboxRow && outboxRow.channel === 'inbox_only');

      const inboxRow = recoveryHub.db.prepare('SELECT * FROM bot_inbox WHERE task_id = ?').get(inFlight.task_id);
      assert.ok(inboxRow);

      // 8. Events SHA-256 tamper check AND Receipt HMAC tamper check (P1-04)
      const recoveryAdmin = new HubRpcClient({ dataDir, role: 'admin' });
      const cleanTaskA = await recoveryAdmin.call('submit_task', {
        prompt: 'integrity baseline events tamper',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      const cleanTaskB = await recoveryAdmin.call('submit_task', {
        prompt: 'integrity baseline receipt hmac tamper',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      assert.equal(cleanTaskA.status, 'SUCCEEDED');
      assert.equal(cleanTaskB.status, 'SUCCEEDED');

      // 8a. Tamper events.jsonl after HMAC receipt was signed
      const rowA = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(cleanTaskA.runs[0].run_id);
      assert.equal(rowA.events_sha256.length, 64);
      appendFileSync(
        rowA.events_path,
        JSON.stringify({ ts: Date.now(), seq: 999, raw: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'TAMPERED_RESULT' } }) }) + '\n'
      );
      recoveryHub.db.prepare("UPDATE task_runs SET status = 'RECOVERING' WHERE run_id = ?").run(rowA.run_id);
      recoveryHub.db.prepare("UPDATE tasks SET status = 'RECOVERING' WHERE task_id = ?").run(cleanTaskA.task_id);

      // 8b. Tamper receipt.json HMAC signature
      const rowB = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(cleanTaskB.runs[0].run_id);
      const parsedReceiptB = JSON.parse(readFileSync(rowB.receipt_path, 'utf8'));
      parsedReceiptB.hmac = '00'.repeat(32);
      writeFileSync(rowB.receipt_path, JSON.stringify(parsedReceiptB) + '\n');
      recoveryHub.db.prepare("UPDATE task_runs SET status = 'RECOVERING' WHERE run_id = ?").run(rowB.run_id);
      recoveryHub.db.prepare("UPDATE tasks SET status = 'RECOVERING' WHERE task_id = ?").run(cleanTaskB.task_id);

      await recoveryHub.recoverInFlightTasks();

      const afterEventsTamper = recoveryHub.db.prepare('SELECT status, error_message FROM task_runs WHERE run_id = ?').get(rowA.run_id);
      assert.equal(afterEventsTamper.status, 'INTERRUPTED');
      assert.match(afterEventsTamper.error_message || '', /SHA-256\/byte mismatch/);

      const afterReceiptTamper = recoveryHub.db.prepare('SELECT status, error_message FROM task_runs WHERE run_id = ?').get(rowB.run_id);
      assert.equal(afterReceiptTamper.status, 'INTERRUPTED');
      assert.match(afterReceiptTamper.error_message || '', /HMAC/);
    } finally {
      await recoveryHub.stop();
    }
  } finally {
    if (hubChild) { try { hubChild.kill('SIGKILL'); } catch {} }
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('T12 (P1-08 Phase 1.2): Transactional legacy v1 SQLite DB migration rebuilds tasks CHECK, recomputes trusted messages, preserves child rows, and denies NULL-owner access', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-migration-test-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(join(dataDir, '.runtime'), { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const dbPath = join(dataDir, '.runtime', 'state.sqlite');
  const legacyDb = new DatabaseSync(dbPath);
  const now = Date.now();

  // Construct an authentic Phase 1 v1 schema DB (missing Phase 1.1/1.2 columns & 'local_admin' in tasks CHECK)
  legacyDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('adhoc', 'bot', 'group')),
      owner_slug TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
      summary_markdown TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      task_id TEXT,
      run_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('user', 'bot', 'system')),
      author_slug TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE provider_sessions (
      binding_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      bot_slug TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      storage_mode TEXT NOT NULL DEFAULT 'native',
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED', 'INVALIDATED')),
      turn_count INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (provider, provider_session_id)
    );
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
      origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'app_ui')),
      caller_conversation_id TEXT,
      idempotency_scope TEXT,
      idempotency_key TEXT,
      request_hash TEXT NOT NULL,
      prompt TEXT NOT NULL,
      cwd TEXT NOT NULL,
      write_policy TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy IN ('readonly', 'scoped_write', 'workspace_write')),
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER,
      UNIQUE (idempotency_scope, idempotency_key)
    );
    CREATE TABLE task_runs (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1,
      bot_slug TEXT NOT NULL,
      provider TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      stage TEXT NOT NULL DEFAULT 'queued',
      provider_session_id TEXT,
      resumed_from_session_id TEXT,
      supervisor_pid INTEGER,
      worker_pgid INTEGER,
      events_path TEXT,
      meta_path TEXT,
      receipt_path TEXT,
      result_text TEXT,
      error_message TEXT,
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE TABLE delivery_outbox (
      delivery_id TEXT PRIMARY KEY,
      task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
      target_conversation_id TEXT,
      channel TEXT NOT NULL CHECK (channel IN ('inbox_only', 'conversation_notify')),
      origin TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'DEFERRED', 'SENT', 'ACKNOWLEDGED', 'FAILED')),
      payload_json TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      acknowledged_at INTEGER
    );
    CREATE TABLE bot_inbox (
      inbox_id TEXT PRIMARY KEY,
      bot_slug TEXT NOT NULL,
      task_id TEXT,
      thread_id TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('info', 'action_required', 'urgent')),
      unread INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE hook_tickets (
      ticket_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL UNIQUE,
      origin TEXT NOT NULL DEFAULT 'user_request',
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL
    );
  `);

  legacyDb.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1')").run();
  legacyDb.prepare("INSERT INTO threads VALUES ('thr_leg_owned', 'Legacy Owned', 'adhoc', '@mock', 'ACTIVE', '', ?, ?)").run(now, now);
  legacyDb.prepare("INSERT INTO threads VALUES ('thr_leg_null', 'Legacy Unowned', 'adhoc', '@mock', 'ACTIVE', '', ?, ?)").run(now, now);

  // Legacy 'app_ui' task with unambiguous caller_conversation_id = 'conv-legacy-1'
  legacyDb.prepare(`
    INSERT INTO tasks VALUES (
      'tsk_leg_1', 'thr_leg_owned', 'independent', 'app_ui', 'conv-legacy-1', NULL, NULL,
      'hash1', 'legacy prompt', ?, 'readonly', 'PARTIAL', NULL, ?, ?, ?
    )
  `).run(workspaceDir, now, now, now);

  legacyDb.prepare(`
    INSERT INTO task_runs VALUES (
      'run_leg_ok', 'tsk_leg_1', 1, '@mock', 'mock', 'att_1', 'SUCCEEDED', 'done',
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'Trusted v1 reply', NULL, 0, ?, ?, ?
    )
  `).run(now, now, now);
  legacyDb.prepare(`
    INSERT INTO task_runs VALUES (
      'run_leg_fail', 'tsk_leg_1', 1, '@mock_fail', 'mock_fail', 'att_2', 'FAILED', 'failed',
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'Poisoned v1 failed output', 'exit 2', 0, ?, ?, ?
    )
  `).run(now, now, now);

  legacyDb.prepare("INSERT INTO thread_messages VALUES ('msg_u', 'thr_leg_owned', 'tsk_leg_1', NULL, 'user', 'user', 'legacy prompt', ?)").run(now);
  legacyDb.prepare("INSERT INTO thread_messages VALUES ('msg_ok', 'thr_leg_owned', 'tsk_leg_1', 'run_leg_ok', 'bot', '@mock', 'Trusted v1 reply', ?)").run(now + 1);
  legacyDb.prepare("INSERT INTO thread_messages VALUES ('msg_bad', 'thr_leg_owned', 'tsk_leg_1', 'run_leg_fail', 'bot', '@mock_fail', 'Poisoned v1 failed output', ?)").run(now + 2);
  legacyDb.prepare("INSERT INTO bot_inbox VALUES ('inb_leg_1', '@mock', 'tsk_leg_1', 'thr_leg_owned', 'info', 1, 'Legacy report', 'Summary', '', ?)").run(now);
  legacyDb.prepare("INSERT INTO delivery_outbox VALUES ('dlv_leg_1', 'tsk_leg_1', 'conv-legacy-1', 'inbox_only', 'app_ui', 'ACKNOWLEDGED', '{}', 0, NULL, NULL, ?, ?, ?)").run(now, now, now);
  legacyDb.close();

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();

  try {
    const ver = hub.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
    assert.equal(ver.value, '3', 'Legacy v1 DB must migrate cleanly to schema_version 3');

    // Child rows in task_runs and delivery_outbox MUST survive tasks table rebuild!
    const migratedTask = hub.db.prepare("SELECT * FROM tasks WHERE task_id = 'tsk_leg_1'").get();
    assert.equal(migratedTask.origin, 'local_admin', "Legacy 'app_ui' origin must map to 'local_admin'");
    const preservedRuns = hub.db.prepare("SELECT COUNT(*) as c FROM task_runs WHERE task_id = 'tsk_leg_1'").get();
    assert.equal(preservedRuns.c, 2, 'task_runs rows MUST NOT be cascade-deleted during tasks table rebuild');
    const preservedOutbox = hub.db.prepare("SELECT COUNT(*) as c FROM delivery_outbox WHERE task_id = 'tsk_leg_1'").get();
    assert.equal(preservedOutbox.c, 1, 'delivery_outbox rows MUST NOT be cascade-deleted during tasks table rebuild');

    // Historical is_trusted_result MUST be recomputed strictly from task_runs.status = 'SUCCEEDED'!
    const msgs = Object.fromEntries(
      hub.db.prepare("SELECT message_id, is_trusted_result FROM thread_messages WHERE thread_id = 'thr_leg_owned'").all()
        .map((m) => [m.message_id, m.is_trusted_result])
    );
    assert.equal(msgs.msg_u, 1);
    assert.equal(msgs.msg_ok, 1);
    assert.equal(msgs.msg_bad, 0, 'Historical bot message from FAILED run MUST be marked is_trusted_result = 0');

    // Ownership backfill verified
    const thrOwned = hub.db.prepare("SELECT owner_conversation_id FROM threads WHERE thread_id = 'thr_leg_owned'").get();
    const thrNull = hub.db.prepare("SELECT owner_conversation_id FROM threads WHERE thread_id = 'thr_leg_null'").get();
    const inbMigrated = hub.db.prepare("SELECT owner_conversation_id FROM bot_inbox WHERE inbox_id = 'inb_leg_1'").get();
    assert.equal(thrOwned.owner_conversation_id, 'conv-legacy-1');
    assert.equal(thrNull.owner_conversation_id, null);
    assert.equal(inbMigrated.owner_conversation_id, 'conv-legacy-1');

    // Inserting new local_admin task on migrated DB succeeds (proving CHECK constraint rebuilt!)
    const admin = new HubRpcClient({ dataDir, role: 'admin' });
    const newAdminTask = await admin.call('submit_task', {
      prompt: 'post-migration admin task',
      members: ['@mock'],
      cwd: workspaceDir,
      wait_seconds: 5,
    });
    assert.equal(newAdminTask.status, 'SUCCEEDED');
    assert.equal(newAdminTask.origin, 'local_admin');

    // Default read of migrated owned thread via MCP returns ONLY trusted messages; NULL-owner thread is DENIED!
    const mcpClient = new HubRpcClient({ dataDir, role: 'mcp' });
    const injReadOwned = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-legacy-1',
      toolCallId: 'tc_leg_read_owned',
      toolName: 'pod_thread',
      args: { action: 'get', thread_id: 'thr_leg_owned' },
    });
    const ownedDetail = await mcpClient.call('read_thread', injReadOwned);
    assert.deepEqual(ownedDetail.messages.map((m) => m.message_id), ['msg_u', 'msg_ok']);

    const injReadNull = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-legacy-1',
      toolCallId: 'tc_leg_read_null',
      toolName: 'pod_thread',
      args: { action: 'get', thread_id: 'thr_leg_null' },
    });
    await assert.rejects(
      () => mcpClient.call('read_thread', injReadNull),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED',
      'Legacy NULL-owner thread MUST fail closed on MCP access'
    );
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
