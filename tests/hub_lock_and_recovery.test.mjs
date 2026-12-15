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
import {
  serializeBoundedJsonRpc,
  sanitizeJsonRpcId,
  MAX_SERIALIZED_JSONRPC_BYTES,
} from '../src/mcp/server.mjs';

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

async function mintArgsViaHook({
  dataDir,
  conversationId,
  toolCallId,
  toolName,
  args,
  workspacePaths = [],
  wrapped = false,
}) {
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
    { conversationId, workspacePaths, cwd: workspacePaths[0] || undefined, toolCall },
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

    assert.equal(winners.length, 1);
    assert.equal(blockedCount, 7);

    winners[0].kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 150));

    const hubTakeover = new AgentPodHub({ dataDir, enableTestMock: true });
    const takeoverInfo = await hubTakeover.start();
    assert.ok(takeoverInfo.pid === process.pid);
    await hubTakeover.stop();
  } finally {
    for (const w of winners) { try { w.kill('SIGKILL'); } catch {} }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('T09-2 & T04 (P0-01 & P1-01 Phase 1.2.1): Role separation, read+write hook tickets, trusted workspace root enforcement, cross-conversation & NULL-owner denial, and read-only ui_read_token', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-auth-test-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  const untrustedDir = join(baseDir, 'untrusted_project');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(untrustedDir, { recursive: true });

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

    // 2. Role privilege separation (including admin trusted workspace endpoints!)
    for (const [method, params] of [
      ['mint_ticket', { conversation_id: 'c', tool_call_id: 't', expected_action: 'submit_task', args_sha256: 'a'.repeat(64) }],
      ['mark_system_delivery', { conversation_id: 'c' }],
      ['get_task', { task_id: 'tsk_any' }],
      ['get_thread', { thread_id: 'thr_any' }],
      ['list_tasks', {}],
      ['cancel_task_ui', { task_id: 'tsk_any', ui_cancel_token: 'forged' }],
      ['add_trusted_workspace', { path: untrustedDir }],
      ['remove_trusted_workspace', { path: untrustedDir }],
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
        (err) => err.code === 'FORBIDDEN_ROLE'
      );
    }

    // 3. MCP fails closed (MISSING_HOOK_TICKET) on BOTH mutating AND read LLM operations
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
        (err) => err.code === 'MISSING_HOOK_TICKET'
      );
    }

    // 4. Hook fails closed if conversationId OR toolCall.id is missing
    const missingToolIdHook = await runHookSubprocess(
      {
        conversationId: 'conv-alpha-111',
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'mcp_agent-pod_hub_pod_submit',
          args: { prompt: 'no toolCall.id', members: ['@mock'], cwd: workspaceDir },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(missingToolIdHook.parsed?.decision, 'deny');

    // 5. P1-01 Trusted Workspace Root Enforcement: MCP CANNOT choose arbitrary directory outside host workspacePaths!
    const injUntrustedCwd = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_untrusted_cwd_1',
      toolName: 'pod_submit',
      args: { prompt: 'escape to sibling dir', members: ['@mock'], mode: 'single', cwd: untrustedDir },
      workspacePaths: [workspaceDir],
    });
    await assert.rejects(
      () => mcpClient.call('submit_task', injUntrustedCwd),
      (err) => err.code === 'UNTRUSTED_WORKSPACE_CWD',
      'MCP must NOT expand readable workspace outside host workspacePaths / admin trusted workspaces'
    );

    // Once local_admin explicitly whitelists untrustedDir, MCP submit succeeds; after removal, followup is re-checked and denied!
    await adminClient.call('add_trusted_workspace', { path: untrustedDir });
    const injApprovedUntrusted = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_untrusted_cwd_2',
      toolName: 'pod_submit',
      args: { prompt: 'approved sibling dir', members: ['@mock'], mode: 'single', cwd: untrustedDir, wait_seconds: 5 },
      workspacePaths: [workspaceDir],
    });
    const approvedSnap = await mcpClient.call('submit_task', injApprovedUntrusted);
    assert.equal(approvedSnap.status, 'SUCCEEDED');

    await adminClient.call('remove_trusted_workspace', { path: untrustedDir });
    const injRevokedFollowup = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_revoked_followup',
      toolName: 'pod_task',
      args: { action: 'followup', task_id: approvedSnap.task_id, prompt: 'continue after revocation' },
      workspacePaths: [workspaceDir],
    });
    await assert.rejects(
      () => mcpClient.call('followup_task', injRevokedFollowup),
      (err) => err.code === 'UNTRUSTED_WORKSPACE_CWD',
      'followup_task must re-validate inherited cwd against current trusted workspaces'
    );

    // 6. Out-of-order concurrent correlation across Lazy & Eager MCP calls
    const argsCommon = { prompt: 'identical prompt', members: ['@mock'], mode: 'single', cwd: workspaceDir, wait_seconds: 5 };
    const [injA, injB] = await Promise.all([
      mintArgsViaHook({
        dataDir,
        conversationId: 'conv-alpha-111',
        toolCallId: 'tc_a',
        toolName: 'pod_submit',
        args: argsCommon,
        workspacePaths: [workspaceDir],
        wrapped: true,
      }),
      mintArgsViaHook({
        dataDir,
        conversationId: 'conv-beta-222',
        toolCallId: 'tc_b',
        toolName: 'pod_submit',
        args: argsCommon,
        workspacePaths: [workspaceDir],
        wrapped: false,
      }),
    ]);

    await assert.rejects(
      () => mcpClient.call('submit_task', { ...injA, _pod_tool_call_id: 'tc_forged' }),
      (err) => err.code === 'TICKET_TOOL_CALL_ID_MISMATCH'
    );

    const snapB = await mcpClient.call('submit_task', injB);
    const snapA = await mcpClient.call('submit_task', injA);
    assert.equal(snapA.status, 'SUCCEEDED');
    assert.equal(snapB.status, 'SUCCEEDED');
    assert.ok(snapA.ui_read_token);
    assert.equal(snapA.ui_cancel_token, undefined);

    // 7. Ticket replay, action mismatch, args tampering, and admin mixed-ownership guard
    await assert.rejects(() => mcpClient.call('submit_task', injA), (err) => err.code === 'REPLAYED_HOOK_TICKET');

    const injThread = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_thr_create',
      toolName: 'pod_thread',
      args: { action: 'create', title: 'Alpha Thread' },
      workspacePaths: [workspaceDir],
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

    // P0-01: local_admin MUST NOT mix an unowned task (caller_conversation_id=null) into conv-alpha's owned Thread!
    await assert.rejects(
      () =>
        adminClient.call('submit_task', {
          prompt: 'admin mix into alpha thread',
          thread_id: createdThread.thread_id,
          members: ['@mock'],
          mode: 'single',
          cwd: workspaceDir,
        }),
      (err) => err.code === 'THREAD_OWNERSHIP_MIX_DENIED'
    );

    // 8. Cross-conversation WRITE & READ + NULL-owner denial
    const adminUnownedThread = await adminClient.call('create_thread', { title: 'Admin Unowned Private Thread' });
    const adminUnownedTask = await adminClient.call('submit_task', {
      prompt: 'admin unowned job',
      thread_id: adminUnownedThread.thread_id,
      members: ['@mock'],
      mode: 'single',
      cwd: workspaceDir,
      wait_seconds: 5,
    });
    assert.equal(adminUnownedTask.status, 'SUCCEEDED');

    for (const [id, toolName, rpcMethod, args] of [
      ['tc_beta_cancel_alpha', 'pod_task', 'cancel_task', { action: 'cancel', task_id: snapA.task_id }],
      ['tc_beta_follow_alpha', 'pod_task', 'followup_task', { action: 'followup', task_id: snapA.task_id, prompt: 'steal' }],
      ['tc_beta_hijack_thr', 'pod_submit', 'submit_task', { prompt: 'hijack', thread_id: createdThread.thread_id, members: ['@mock'], mode: 'single', cwd: workspaceDir }],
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
        workspacePaths: [workspaceDir],
      });
      await assert.rejects(() => mcpClient.call(rpcMethod, inj), (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED');
    }

    // Alpha overview & strictly read-only ui_read_token scope checks
    const injAlphaWorkbench = await mintArgsViaHook({
      dataDir,
      conversationId: 'conv-alpha-111',
      toolCallId: 'tc_alpha_workbench',
      toolName: 'pod_workbench',
      args: {},
      workspacePaths: [workspaceDir],
    });
    const alphaOverview = await mcpClient.call('workbench_overview', injAlphaWorkbench);
    assert.ok(alphaOverview.ui_read_token);
    assert.equal(alphaOverview.recent_tasks.some((t) => t.task_id === snapA.task_id), true);
    assert.equal(alphaOverview.recent_tasks.some((t) => t.task_id === snapB.task_id), false);
    assert.equal(alphaOverview.recent_tasks.some((t) => t.task_id === adminUnownedTask.task_id), false);

    const uiTaskSnap = await mcpClient.call('get_task_ui', { task_id: snapA.task_id, ui_read_token: snapA.ui_read_token });
    assert.equal(uiTaskSnap.task_id, snapA.task_id);
    await assert.rejects(
      () => mcpClient.call('get_task_ui', { task_id: snapB.task_id, ui_read_token: snapA.ui_read_token }),
      (err) => err.code === 'INVALID_UI_READ_TOKEN'
    );
    await assert.rejects(
      () => mcpClient.call('workbench_overview_ui', { ui_read_token: snapA.ui_read_token }),
      (err) => err.code === 'INVALID_UI_READ_TOKEN'
    );
    await assert.rejects(
      () => mcpClient.call('get_task_ui', { task_id: snapB.task_id, ui_read_token: alphaOverview.ui_read_token }),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    // 9. Ticket expiry + system_delivery re-entrancy + protected cwd checks
    process.env.AGENT_POD_TICKET_TTL_MS = '60';
    let injExpired;
    try {
      injExpired = await mintArgsViaHook({
        dataDir,
        conversationId: 'conv-alpha-111',
        toolCallId: 'tc_exp_1',
        toolName: 'pod_submit',
        args: argsCommon,
        workspacePaths: [workspaceDir],
      });
    } finally {
      delete process.env.AGENT_POD_TICKET_TTL_MS;
    }
    await new Promise((r) => setTimeout(r, 110));
    await assert.rejects(() => mcpClient.call('submit_task', injExpired), (err) => err.code === 'EXPIRED_HOOK_TICKET');

    await adminClient.call('mark_system_delivery', { conversation_id: 'conv-delivery-999', duration_ms: 20000 });
    const hookDenied = await runHookSubprocess(
      {
        conversationId: 'conv-delivery-999',
        workspacePaths: [workspaceDir],
        toolCall: {
          id: 'tc_reentrant',
          name: 'call_mcp_tool',
          args: { ServerName: 'agent-pod_hub', ToolName: 'pod_submit', Arguments: { prompt: 'loop!' } },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(hookDenied.parsed?.decision, 'deny');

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

test('T09-3 & T11 (P1-02..P1-07 Phase 1.2.1): Idempotency, PARTIAL, early-finish session bind, 512 KiB & 8 MiB cumulative overflow, worker_gate abort barrier, unverified PGID fencing safety, forged SIGKILL recovery, and JSON-RPC wire cap', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-recovery-test-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  let hubChild = null;
  let dummySleeper = null;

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
    // 0. P1-07 Wire-level JSON-RPC hard cap & protocol error preservation unit checks
    assert.equal(sanitizeJsonRpcId('x'.repeat(200)).valid, false, 'Oversized JSON-RPC ID (>128 bytes) must be rejected');
    assert.equal(sanitizeJsonRpcId('ok_id_123').valid, true);

    const giantUnicode = '中"\\\n🚀'.repeat(180000);
    const wireRes = serializeBoundedJsonRpc({
      jsonrpc: '2.0',
      id: 'req_1',
      result: {
        content: [{ type: 'text', text: giantUnicode }],
        structuredContent: { task_id: 'tsk_big', status: 'SUCCEEDED', blob: giantUnicode },
      },
    });
    assert.ok(Buffer.byteLength(wireRes, 'utf8') <= MAX_SERIALIZED_JSONRPC_BYTES, 'Truncated result wire frame (incl. \\n) MUST be <= 900 KiB');
    const parsedWireRes = JSON.parse(wireRes);
    assert.equal(parsedWireRes.result?.structuredContent?.truncated_by_wire_cap, true);

    const wireErr = serializeBoundedJsonRpc({
      jsonrpc: '2.0',
      id: 'req_err',
      error: { code: -32602, message: 'E'.repeat(1_000_000) },
    });
    assert.ok(Buffer.byteLength(wireErr, 'utf8') <= MAX_SERIALIZED_JSONRPC_BYTES, 'Truncated protocol error frame (incl. \\n) MUST be <= 900 KiB');
    const parsedWireErr = JSON.parse(wireErr);
    assert.equal(parsedWireErr.error?.code, -32602, 'Protocol error MUST keep JSON-RPC error shape (never turned into result!)');
    assert.equal(parsedWireErr.result, undefined);

    const tinyFloor = serializeBoundedJsonRpc({ jsonrpc: '2.0', id: 'tiny', result: { content: [{ type: 'text', text: 'A'.repeat(2000) }] } }, 220);
    assert.ok(Buffer.byteLength(tinyFloor, 'utf8') <= 220, 'Degraded fallback MUST re-verify byte ceiling and hit tiny static floor');

    hubChild = await spawnDetachedHub();
    const admin = new HubRpcClient({ dataDir, role: 'admin' });

    // 1. Idempotency + conflict
    const dupCalls = await Promise.all(
      Array.from({ length: 6 }, () =>
        admin.call('submit_task', { prompt: 'same job', members: ['@mock'], cwd: workspaceDir, idempotency_key: 'k-100' })
      )
    );
    assert.equal(new Set(dupCalls.map((d) => d.task_id)).size, 1);
    await assert.rejects(
      () => admin.call('submit_task', { prompt: 'same job', members: ['@mock'], cwd: workspaceDir, ephemeral: false, timeout_ms: 15000, idempotency_key: 'k-100' }),
      (err) => err.code === 'IDEMPOTENCY_CONFLICT'
    );

    // 2. Genuine 2-member PARTIAL aggregation
    const partialTask = await admin.call('submit_task', {
      prompt: 'multi-member council review',
      members: ['@mock', '@mock_fail'],
      mode: 'independent',
      cwd: workspaceDir,
      wait_seconds: 10,
    });
    assert.equal(partialTask.status, 'PARTIAL');

    // 3. First-turn mutex + multi-member early-finish session commit (P1-03)
    const freshThread = await admin.call('create_thread', { title: 'First Turn Race Test' });
    const raceResults = await Promise.allSettled([
      admin.call('submit_task', { prompt: '__SLEEP_MS=450__ first turn A', thread_id: freshThread.thread_id, mode: 'single', members: ['@mock'], cwd: workspaceDir, wait_seconds: 5 }),
      admin.call('submit_task', { prompt: '__SLEEP_MS=450__ first turn B', thread_id: freshThread.thread_id, mode: 'single', members: ['@mock'], cwd: workspaceDir, wait_seconds: 5 }),
    ]);
    assert.equal(raceResults.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(raceResults.filter((r) => r.status === 'rejected')[0].reason?.code, 'PROVIDER_SESSION_BUSY');
    const winnerTask = raceResults.find((r) => r.status === 'fulfilled').value;

    const multiThread = await admin.call('create_thread', { title: 'Multi-Member Early Finish Binding Test' });
    const multiTask1 = await admin.call('submit_task', {
      prompt: '__SLEEP_MOCK_MS=30__ __SLEEP_MOCK2_MS=900__ multi stateful turn 1',
      thread_id: multiThread.thread_id,
      mode: 'single',
      members: ['@mock', '@mock2'],
      cwd: workspaceDir,
      wait_seconds: 0,
    });
    let mockTurn1Uuid = null;
    for (let i = 0; i < 40; i++) {
      const snap = await admin.call('get_task', { task_id: multiTask1.task_id });
      const rMock = snap.runs.find((r) => r.bot_slug === '@mock');
      const rMock2 = snap.runs.find((r) => r.bot_slug === '@mock2');
      if (rMock?.status === 'SUCCEEDED' && rMock2?.status === 'RUNNING') {
        const td = await admin.call('get_thread', { thread_id: multiThread.thread_id });
        const activeMockSess = td.provider_sessions.find((s) => s.bot_slug === '@mock' && s.status === 'ACTIVE');
        if (activeMockSess && activeMockSess.provider_session_id === rMock.provider_session_id) {
          mockTurn1Uuid = activeMockSess.provider_session_id;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 35));
    }
    assert.ok(mockTurn1Uuid, 'Early-finishing @mock MUST bind provider_sessions while @mock2 is still RUNNING');
    const multiTask2 = await admin.call('submit_task', {
      prompt: 'turn 2 for mock immediately after early finish',
      thread_id: multiThread.thread_id,
      mode: 'single',
      members: ['@mock'],
      cwd: workspaceDir,
      wait_seconds: 5,
    });
    assert.equal(multiTask2.status, 'SUCCEEDED');
    assert.equal(multiTask2.runs[0].provider_session_id, mockTurn1Uuid);
    await admin.call('get_task', { task_id: multiTask1.task_id, wait_seconds: 5 });

    // 4. Startup failures, empty reply, missing turn.completed, 512 KiB single-line overflow, AND 8 MiB cumulative overflow!
    for (const [failPrompt, expectedPattern] of [
      ['__THROW_BUILD_INVOCATION__', /Supervisor startup error/],
      ['__BAD_BINARY__', /Provider exited with code (127|-1)/],
      ['__EMPTY_REPLY__', /empty final response/i],
      ['__OMIT_TURN_COMPLETED__', /turn\.completed/i],
      ['__OVERFLOW_EVENTS__', /524288|exceeded/i],
      ['__OVERFLOW_EVENTS_CUMULATIVE__', /8388608|exceeded/i],
    ]) {
      const snap = await admin.call('submit_task', {
        prompt: failPrompt,
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 10,
      });
      assert.equal(snap.status, 'FAILED', `Prompt ${failPrompt} must converge to FAILED (got ${snap.status})`);
      assert.match(snap.runs[0].error_message || '', expectedPattern);
    }

    // Wrong resume UUID
    const wrongResumeTask = await admin.call('followup_task', {
      task_id: winnerTask.task_id,
      prompt: '__WRONG_RESUME_UUID__ corrupt resume',
      wait_seconds: 5,
    });
    assert.equal(wrongResumeTask.status, 'FAILED');
    assert.match(wrongResumeTask.runs[0].error_message || '', /UUID mismatch/);

    // 5. Physical forged-output SIGKILL recovery
    const inFlight = await admin.call('submit_task', {
      prompt: '__SLEEP_MS=25000__ __SPAWN_GRANDCHILD__ __FORGE_SUCCESS__',
      members: ['@mock'],
      cwd: workspaceDir,
      wait_seconds: 0,
    });
    const runId = inFlight.runs[0].run_id;
    const attemptId = inFlight.runs[0].attempt_id;
    const eventsPath = join(dataDir, '.runtime', 'runs', runId, `${attemptId}.events.jsonl`);
    const metaPath = join(dataDir, '.runtime', 'runs', runId, `${attemptId}.meta.json`);

    let readyForKill = false;
    for (let i = 0; i < 40; i++) {
      if (
        existsSync(eventsPath) &&
        readFileSync(eventsPath, 'utf8').includes('__COMPLETED_OK__ SUCCEEDED') &&
        existsSync(metaPath)
      ) {
        try {
          const m = JSON.parse(readFileSync(metaPath, 'utf8'));
          if (m.worker_pgid > 0 && m.supervisor_lstart && m.worker_lstart) {
            readyForKill = true;
            break;
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(readyForKill, true);

    hubChild.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));

    const recoveryHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await recoveryHub.start();

    try {
      const runRow = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(runId);
      assert.ok(runRow.worker_pgid > 0);
      assert.equal(isPgidAlive(runRow.worker_pgid), false, 'Orphan worker_gate PGID and grandchildren MUST be dead');
      assert.equal(runRow.status, 'INTERRUPTED');

      const recoveryAdmin = new HubRpcClient({ dataDir, role: 'admin' });

      // 6. P1-05 Worker Startup Barrier fault-injection: supervisor exits BEFORE releasing fd 3 GO -> provider NEVER executes!
      process.env.AGENT_POD_TEST_ABORT_BEFORE_GATE = '1';
      let barrierTask;
      try {
        barrierTask = await recoveryAdmin.call('submit_task', {
          prompt: '__FORGE_SUCCESS__ should never execute before barrier',
          members: ['@mock'],
          cwd: workspaceDir,
          wait_seconds: 5,
        });
      } finally {
        delete process.env.AGENT_POD_TEST_ABORT_BEFORE_GATE;
      }
      assert.equal(barrierTask.status, 'INTERRUPTED', 'Supervisor abort before barrier must converge to INTERRUPTED');
      const barrierRun = recoveryHub.db.prepare('SELECT events_path FROM task_runs WHERE run_id = ?').get(barrierTask.runs[0].run_id);
      assert.equal(readFileSync(barrierRun.events_path, 'utf8'), '', 'Provider MUST NOT emit a single byte when supervisor dies before startup barrier!');

      // 7. P1-05 Unverified live PGID fencing safety: Hub must NEVER blindly signal unrelated PGID & must INVALIDATE active session!
      dummySleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
      const unrelatedPgid = dummySleeper.pid;
      assert.equal(isPgidAlive(unrelatedPgid), true);

      const unverifiedThread = await recoveryAdmin.call('create_thread', { title: 'Unverified Fence Test' });
      const baseTurn = await recoveryAdmin.call('submit_task', {
        prompt: 'establish active session',
        thread_id: unverifiedThread.thread_id,
        mode: 'single',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      assert.equal(baseTurn.status, 'SUCCEEDED');

      // Synthesize a RUNNING task pointing to unrelatedPgid with wrong lstart
      const now = Date.now();
      const fakeMetaPath = join(dataDir, '.runtime', 'fake_unverified_meta.json');
      writeFileSync(fakeMetaPath, JSON.stringify({ attempt_id: 'att_unver', worker_pgid: unrelatedPgid, worker_lstart: 'Mon Jan 1 00:00:00 1999' }));
      recoveryHub.db.prepare(`
        INSERT INTO tasks (task_id, thread_id, mode, origin, request_hash, prompt, cwd, write_policy, status, created_at, updated_at)
        VALUES ('tsk_unver', ?, 'single', 'local_admin', 'h_unver', 'p', ?, 'readonly', 'RUNNING', ?, ?)
      `).run(unverifiedThread.thread_id, workspaceDir, now, now);
      recoveryHub.db.prepare(`
        INSERT INTO task_runs (run_id, task_id, round_num, bot_slug, provider, attempt_id, status, stage, worker_pgid, meta_path, updated_at)
        VALUES ('run_unver', 'tsk_unver', 1, '@mock', 'mock', 'att_unver', 'RUNNING', 'running', ?, ?, ?)
      `).run(unrelatedPgid, fakeMetaPath, now);

      const afterCancelUnver = await recoveryAdmin.call('cancel_task', { task_id: 'tsk_unver' });
      assert.equal(isPgidAlive(unrelatedPgid), true, 'Hub MUST NOT kill an unrelated PGID whose identity cannot be verified!');
      assert.equal(afterCancelUnver.runs[0].status, 'INTERRUPTED', 'Unverified live PGID must NOT be falsely marked CANCELLED');
      assert.match(afterCancelUnver.runs[0].error_message || '', /Fencing incomplete/);
      const invSession = recoveryHub.db
        .prepare("SELECT status FROM provider_sessions WHERE thread_id = ? AND bot_slug = '@mock'")
        .get(unverifiedThread.thread_id);
      assert.equal(invSession.status, 'INVALIDATED', 'Active provider session MUST be invalidated when fencing is incomplete');

      // 7b. P1-05 Independent Supervisor SIGKILL while Hub STAYS ALIVE:
      // Case A: Verified worker_gate PGID must be fenced BEFORE releasing mutex!
      const supCrashThread = await recoveryAdmin.call('create_thread', { title: 'Independent Supervisor Crash Test' });
      const supTurn1 = await recoveryAdmin.call('submit_task', {
        prompt: 'establish active session for sup crash',
        thread_id: supCrashThread.thread_id,
        mode: 'single',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      assert.equal(supTurn1.status, 'SUCCEEDED');
      const supTurn1Uuid = supTurn1.runs[0].provider_session_id;

      const supTurn2 = await recoveryAdmin.call('followup_task', {
        task_id: supTurn1.task_id,
        prompt: '__SLEEP_MS=25000__ __SPAWN_GRANDCHILD__ independent supervisor sigkill',
        wait_seconds: 0,
      });
      const supRun2 = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(supTurn2.runs[0].run_id);
      let supMeta2 = null;
      for (let i = 0; i < 40; i++) {
        if (existsSync(supRun2.meta_path)) {
          try {
            const m = JSON.parse(readFileSync(supRun2.meta_path, 'utf8'));
            if (m.supervisor_pid > 0 && m.worker_pgid > 0 && m.worker_lstart) {
              supMeta2 = m;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(supMeta2, 'meta.json must contain supervisor_pid + worker_pgid + worker_lstart');
      assert.equal(isPgidAlive(supMeta2.worker_pgid), true);

      // SIGKILL ONLY the supervisor (Hub stays completely alive!)
      process.kill(supMeta2.supervisor_pid, 'SIGKILL');
      const supTurn2Settled = await recoveryAdmin.call('get_task', { task_id: supTurn2.task_id, wait_seconds: 5 });
      assert.equal(supTurn2Settled.status, 'INTERRUPTED');
      assert.equal(isPgidAlive(supMeta2.worker_pgid), false, 'Hub MUST fence orphan worker_gate PGID on independent supervisor crash!');
      assert.match(supTurn2Settled.runs[0].error_message || '', /orphan worker fenced/i);

      // Case B: Independent Supervisor SIGKILL with unverified PGID -> MUST NOT kill unrelated PGID AND MUST INVALIDATE ACTIVE session so next turn gets a fresh UUID!
      const supTurn3 = await recoveryAdmin.call('followup_task', {
        task_id: supTurn1.task_id,
        prompt: '__SLEEP_MS=25000__ independent supervisor crash unverified pgid',
        wait_seconds: 0,
      });
      const supRun3 = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(supTurn3.runs[0].run_id);
      let supMeta3 = null;
      for (let i = 0; i < 40; i++) {
        if (existsSync(supRun3.meta_path)) {
          try {
            const m = JSON.parse(readFileSync(supRun3.meta_path, 'utf8'));
            if (m.supervisor_pid > 0 && m.worker_pgid > 0 && m.worker_lstart) {
              supMeta3 = m;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(supMeta3);
      // Cleanly kill the real mock worker first, then point meta.json to unrelatedPgid with mismatched lstart to deterministically trigger unverifiedAlive on supervisor SIGKILL!
      try { process.kill(-supMeta3.worker_pgid, 'SIGKILL'); } catch {}
      writeFileSync(
        supRun3.meta_path,
        JSON.stringify({ ...supMeta3, worker_pgid: unrelatedPgid, worker_lstart: 'Mon Jan 1 00:00:00 1999' }) + '\n'
      );
      recoveryHub.db.prepare('UPDATE task_runs SET worker_pgid = ? WHERE run_id = ?').run(unrelatedPgid, supRun3.run_id);
      process.kill(supMeta3.supervisor_pid, 'SIGKILL');

      const supTurn3Settled = await recoveryAdmin.call('get_task', { task_id: supTurn3.task_id, wait_seconds: 5 });
      assert.equal(supTurn3Settled.status, 'INTERRUPTED');
      assert.equal(isPgidAlive(unrelatedPgid), true, 'Unrelated PGID must NOT be killed on unverified supervisor crash');
      assert.match(supTurn3Settled.runs[0].error_message || '', /fencing was incomplete/i);
      const supSessAfterUnver = recoveryHub.db
        .prepare("SELECT status FROM provider_sessions WHERE thread_id = ? AND provider_session_id = ?")
        .get(supCrashThread.thread_id, supTurn1Uuid);
      assert.equal(supSessAfterUnver.status, 'INVALIDATED', 'Active session MUST be invalidated when supervisor crash fencing is incomplete');

      // Subsequent turn on the same thread MUST NOT reuse invalidated supTurn1Uuid!
      const supTurn4 = await recoveryAdmin.call('submit_task', {
        prompt: 'fresh turn after session invalidation',
        thread_id: supCrashThread.thread_id,
        mode: 'single',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      assert.equal(supTurn4.status, 'SUCCEEDED');
      assert.notEqual(supTurn4.runs[0].provider_session_id, supTurn1Uuid, 'Invalidated session UUID MUST NEVER be resumed concurrently');
      const supTurn4Uuid = supTurn4.runs[0].provider_session_id;

      // Case C (Combined Fault): Independent Supervisor SIGKILL + unverifiedAlive + SQLite session invalidation write FAILURE!
      // Locks MUST remain quarantined (blocking concurrent reuse with PROVIDER_SESSION_BUSY) until SQLite recovers and invalidates!
      const supTurn5 = await recoveryAdmin.call('followup_task', {
        task_id: supTurn4.task_id,
        prompt: '__SLEEP_MS=25000__ combined unverified + db fail',
        wait_seconds: 0,
      });
      const supRun5 = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(supTurn5.runs[0].run_id);
      let supMeta5 = null;
      for (let i = 0; i < 40; i++) {
        if (existsSync(supRun5.meta_path)) {
          try {
            const m = JSON.parse(readFileSync(supRun5.meta_path, 'utf8'));
            if (m.supervisor_pid > 0 && m.worker_pgid > 0 && m.worker_lstart) {
              supMeta5 = m;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(supMeta5);
      try { process.kill(-supMeta5.worker_pgid, 'SIGKILL'); } catch {}
      writeFileSync(
        supRun5.meta_path,
        JSON.stringify({ ...supMeta5, worker_pgid: unrelatedPgid, worker_lstart: 'Mon Jan 1 00:00:00 1999' }) + '\n'
      );
      recoveryHub.db.prepare('UPDATE task_runs SET worker_pgid = ? WHERE run_id = ?').run(unrelatedPgid, supRun5.run_id);

      // Inject SQLite write failure specifically on provider_sessions INVALIDATED update!
      recoveryHub.db.exec(`
        CREATE TEMP TRIGGER fail_invalidate_session_once
        BEFORE UPDATE ON provider_sessions
        WHEN NEW.status = 'INVALIDATED' AND OLD.provider_session_id = '${supTurn4Uuid}'
        BEGIN
          SELECT RAISE(ABORT, 'SQLITE_BUSY_SESSION_INVALIDATE');
        END;
      `);

      process.kill(supMeta5.supervisor_pid, 'SIGKILL');
      await new Promise((r) => setTimeout(r, 350));

      // While DB invalidation is failing, locks MUST stay quarantined so concurrent followup CANNOT reuse supTurn4Uuid!
      assert.equal(recoveryHub.activeProviderSessions.has(`mock:${supTurn4Uuid}`), true, 'lockKey MUST stay quarantined on DB write failure');
      assert.equal(recoveryHub.activeThreadBotTurns.has(`${supCrashThread.thread_id}::@mock`), true, 'turnKey MUST stay quarantined until DB invalidation commits');
      await assert.rejects(
        () =>
          recoveryAdmin.call('followup_task', {
            task_id: supTurn4.task_id,
            prompt: 'attempted concurrent hijack during DB outage',
            wait_seconds: 1,
          }),
        (err) => err.code === 'PROVIDER_SESSION_BUSY',
        'Concurrent followup MUST be blocked while unverified-PGID session invalidation is pending'
      );

      // Remove injected DB fault -> poller MUST atomically mark session INVALIDATED + run INTERRUPTED, and next turn gets a fresh UUID!
      recoveryHub.db.exec('DROP TRIGGER fail_invalidate_session_once;');
      const supTurn5Settled = await recoveryAdmin.call('get_task', { task_id: supTurn5.task_id, wait_seconds: 5 });
      assert.equal(supTurn5Settled.status, 'INTERRUPTED');
      assert.equal(
        recoveryHub.db.prepare('SELECT status FROM provider_sessions WHERE provider_session_id = ?').get(supTurn4Uuid).status,
        'INVALIDATED'
      );
      assert.equal(recoveryHub.activeProviderSessions.has(`mock:${supTurn4Uuid}`), true, 'Old session lockKey remains quarantined');

      const supTurn6 = await recoveryAdmin.call('submit_task', {
        prompt: 'fresh turn after combined fault recovery',
        thread_id: supCrashThread.thread_id,
        mode: 'single',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      assert.equal(supTurn6.status, 'SUCCEEDED');
      assert.notEqual(supTurn6.runs[0].provider_session_id, supTurn4Uuid);

      // 7c. P1-02 SQLite transient write-failure fault injection -> pendingFailedRuns auto-retry convergence
      const retryTaskId = 'tsk_sql_retry';
      const retryRunId = 'run_sql_retry';
      const retryAttId = 'att_sql_retry';
      recoveryHub.db.prepare(`
        INSERT INTO tasks (task_id, thread_id, mode, origin, request_hash, prompt, cwd, write_policy, status, created_at, updated_at)
        VALUES (?, ?, 'independent', 'local_admin', 'h_retry', 'p', ?, 'readonly', 'RUNNING', ?, ?)
      `).run(retryTaskId, unverifiedThread.thread_id, workspaceDir, now, now);
      recoveryHub.db.prepare(`
        INSERT INTO task_runs (run_id, task_id, round_num, bot_slug, provider, attempt_id, status, stage, updated_at)
        VALUES (?, ?, 1, '@mock', 'mock', ?, 'SPAWNING', 'spawning', ?)
      `).run(retryRunId, retryTaskId, retryAttId, now);

      // Inject temporary SQLite trigger failure on task_runs UPDATE, enqueue failure, remove trigger, and verify poller converges to FAILED!
      recoveryHub.db.exec(`
        CREATE TEMP TRIGGER fail_retry_run_once
        BEFORE UPDATE ON task_runs
        WHEN NEW.run_id = 'run_sql_retry'
        BEGIN
          SELECT RAISE(ABORT, 'SQLITE_BUSY_INJECTED');
        END;
      `);
      recoveryHub.pendingFailedRuns.set(retryRunId, {
        taskId: retryTaskId,
        runId: retryRunId,
        attemptId: retryAttId,
        errorMessage: 'Simulated startup error during SQLITE_BUSY',
      });
      await new Promise((r) => setTimeout(r, 450));
      assert.equal(recoveryHub.pendingFailedRuns.has(retryRunId), true, 'Pending failure must remain queued while SQLite throws');
      recoveryHub.db.exec('DROP TRIGGER fail_retry_run_once;');
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(recoveryHub.pendingFailedRuns.has(retryRunId), false, 'Poller must flush pendingFailedRuns once SQLite recovers');
      assert.equal(recoveryHub.db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(retryRunId).status, 'FAILED');
      assert.equal(recoveryHub.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(retryTaskId).status, 'FAILED');

      // 8. Events SHA-256 tamper & Receipt HMAC tamper checks
      const cleanTaskA = await recoveryAdmin.call('submit_task', { prompt: 'events tamper', members: ['@mock'], cwd: workspaceDir, wait_seconds: 5 });
      const cleanTaskB = await recoveryAdmin.call('submit_task', { prompt: 'receipt tamper', members: ['@mock'], cwd: workspaceDir, wait_seconds: 5 });

      const rowA = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(cleanTaskA.runs[0].run_id);
      appendFileSync(rowA.events_path, JSON.stringify({ ts: Date.now(), seq: 999, raw: '{}' }) + '\n');
      recoveryHub.db.prepare("UPDATE task_runs SET status = 'RECOVERING' WHERE run_id = ?").run(rowA.run_id);
      recoveryHub.db.prepare("UPDATE tasks SET status = 'RECOVERING' WHERE task_id = ?").run(cleanTaskA.task_id);

      const rowB = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(cleanTaskB.runs[0].run_id);
      const parsedReceiptB = JSON.parse(readFileSync(rowB.receipt_path, 'utf8'));
      parsedReceiptB.hmac = '00'.repeat(32);
      writeFileSync(rowB.receipt_path, JSON.stringify(parsedReceiptB) + '\n');
      recoveryHub.db.prepare("UPDATE task_runs SET status = 'RECOVERING' WHERE run_id = ?").run(rowB.run_id);
      recoveryHub.db.prepare("UPDATE tasks SET status = 'RECOVERING' WHERE task_id = ?").run(cleanTaskB.task_id);

      await recoveryHub.recoverInFlightTasks();
      assert.equal(recoveryHub.db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(rowA.run_id).status, 'INTERRUPTED');
      assert.equal(recoveryHub.db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(rowB.run_id).status, 'INTERRUPTED');
    } finally {
      await recoveryHub.stop();
    }
  } finally {
    if (dummySleeper?.pid) { try { process.kill(-dummySleeper.pid, 'SIGKILL'); } catch {} }
    if (hubChild) { try { hubChild.kill('SIGKILL'); } catch {} }
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('T12 (P0-01 & P1-08 Phase 1.2.1): Legacy v1->v4 AND already-v3->v4 corrective migration covering all 4 ownership combinations (pure A, A+NULL, A+B, all NULL)', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-migration-test-'));
  const dataDirV1 = join(baseDir, 'data_v1');
  const dataDirV3 = join(baseDir, 'data_v3');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(join(dataDirV1, '.runtime'), { recursive: true });
  mkdirSync(join(dataDirV3, '.runtime'), { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const now = Date.now();

  // --- Part A: Authentic v1 DB with all 4 ownership mixes ---
  const dbPathV1 = join(dataDirV1, '.runtime', 'state.sqlite');
  const legacyDb = new DatabaseSync(dbPathV1);
  legacyDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY, title TEXT NOT NULL,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('adhoc', 'bot', 'group')),
      owner_slug TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
      summary_markdown TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      task_id TEXT, run_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('user', 'bot', 'system')),
      author_slug TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE provider_sessions (
      binding_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      bot_slug TEXT NOT NULL, provider TEXT NOT NULL, provider_session_id TEXT NOT NULL,
      storage_mode TEXT NOT NULL DEFAULT 'native',
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED', 'INVALIDATED')),
      turn_count INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (provider, provider_session_id)
    );
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
      origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'app_ui')),
      caller_conversation_id TEXT, idempotency_scope TEXT, idempotency_key TEXT,
      request_hash TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT NOT NULL,
      write_policy TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy IN ('readonly', 'scoped_write', 'workspace_write')),
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
      UNIQUE (idempotency_scope, idempotency_key)
    );
    CREATE TABLE task_runs (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1, bot_slug TEXT NOT NULL, provider TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      stage TEXT NOT NULL DEFAULT 'queued',
      provider_session_id TEXT, resumed_from_session_id TEXT,
      supervisor_pid INTEGER, worker_pgid INTEGER, events_path TEXT, meta_path TEXT, receipt_path TEXT,
      result_text TEXT, error_message TEXT, tool_call_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE delivery_outbox (
      delivery_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
      target_conversation_id TEXT,
      channel TEXT NOT NULL CHECK (channel IN ('inbox_only', 'conversation_notify')),
      origin TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'DEFERRED', 'SENT', 'ACKNOWLEDGED', 'FAILED')),
      payload_json TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER, last_error TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, acknowledged_at INTEGER
    );
    CREATE TABLE bot_inbox (
      inbox_id TEXT PRIMARY KEY, bot_slug TEXT NOT NULL, task_id TEXT, thread_id TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('info', 'action_required', 'urgent')),
      unread INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, summary TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE hook_tickets (
      ticket_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, tool_call_id TEXT NOT NULL UNIQUE,
      origin TEXT NOT NULL DEFAULT 'user_request', expires_at INTEGER NOT NULL,
      consumed_at INTEGER, created_at INTEGER NOT NULL
    );
  `);

  legacyDb.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1')").run();
  for (const tid of ['thr_pure_a', 'thr_mix_a_null', 'thr_mix_a_b', 'thr_all_null']) {
    legacyDb.prepare("INSERT INTO threads VALUES (?, ?, 'adhoc', '@mock', 'ACTIVE', '', ?, ?)").run(tid, tid, now, now);
  }

  // 1) Pure A (with app_ui origin + 1 SUCCEEDED + 1 FAILED run)
  legacyDb.prepare("INSERT INTO tasks VALUES ('tsk_pure_a', 'thr_pure_a', 'independent', 'app_ui', 'conv-A', NULL, NULL, 'h1', 'p1', ?, 'readonly', 'PARTIAL', NULL, ?, ?, ?)").run(workspaceDir, now, now, now);
  legacyDb.prepare("INSERT INTO task_runs VALUES ('run_ok', 'tsk_pure_a', 1, '@mock', 'mock', 'att1', 'SUCCEEDED', 'done', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'Trusted', NULL, 0, ?, ?, ?)").run(now, now, now);
  legacyDb.prepare("INSERT INTO task_runs VALUES ('run_fail', 'tsk_pure_a', 1, '@mock_fail', 'mock_fail', 'att2', 'FAILED', 'failed', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'Poisoned', 'err', 0, ?, ?, ?)").run(now, now, now);
  legacyDb.prepare("INSERT INTO thread_messages VALUES ('msg_u', 'thr_pure_a', 'tsk_pure_a', NULL, 'user', 'user', 'p1', ?)").run(now);
  legacyDb.prepare("INSERT INTO thread_messages VALUES ('msg_ok', 'thr_pure_a', 'tsk_pure_a', 'run_ok', 'bot', '@mock', 'Trusted', ?)").run(now + 1);
  legacyDb.prepare("INSERT INTO thread_messages VALUES ('msg_bad', 'thr_pure_a', 'tsk_pure_a', 'run_fail', 'bot', '@mock_fail', 'Poisoned', ?)").run(now + 2);
  legacyDb.prepare("INSERT INTO delivery_outbox VALUES ('dlv_1', 'tsk_pure_a', 'conv-A', 'inbox_only', 'app_ui', 'ACKNOWLEDGED', '{}', 0, NULL, NULL, ?, ?, ?)").run(now, now, now);
  legacyDb.prepare("INSERT INTO bot_inbox VALUES ('inb_1', '@mock', 'tsk_pure_a', 'thr_pure_a', 'info', 1, 't', 's', '', ?)").run(now);

  // 2) Mixed A + NULL (THE EXACT P0-01 CASE!)
  legacyDb.prepare("INSERT INTO tasks VALUES ('tsk_mix1_a', 'thr_mix_a_null', 'single', 'user_request', 'conv-A', NULL, NULL, 'h2', 'p2', ?, 'readonly', 'SUCCEEDED', NULL, ?, ?, ?)").run(workspaceDir, now, now, now);
  legacyDb.prepare("INSERT INTO tasks VALUES ('tsk_mix1_null', 'thr_mix_a_null', 'single', 'app_ui', NULL, NULL, NULL, 'h3', 'secret admin prompt', ?, 'readonly', 'SUCCEEDED', NULL, ?, ?, ?)").run(workspaceDir, now + 1, now + 1, now + 1);

  // 3) Mixed A + B
  legacyDb.prepare("INSERT INTO tasks VALUES ('tsk_mix2_a', 'thr_mix_a_b', 'single', 'user_request', 'conv-A', NULL, NULL, 'h4', 'p4', ?, 'readonly', 'SUCCEEDED', NULL, ?, ?, ?)").run(workspaceDir, now, now, now);
  legacyDb.prepare("INSERT INTO tasks VALUES ('tsk_mix2_b', 'thr_mix_a_b', 'single', 'user_request', 'conv-B', NULL, NULL, 'h5', 'p5', ?, 'readonly', 'SUCCEEDED', NULL, ?, ?, ?)").run(workspaceDir, now + 1, now + 1, now + 1);

  // 4) All NULL
  legacyDb.prepare("INSERT INTO tasks VALUES ('tsk_all_null', 'thr_all_null', 'single', 'app_ui', NULL, NULL, NULL, 'h6', 'p6', ?, 'readonly', 'SUCCEEDED', NULL, ?, ?, ?)").run(workspaceDir, now, now, now);
  legacyDb.close();

  const hubV1 = new AgentPodHub({ dataDir: dataDirV1, enableTestMock: true });
  await hubV1.start();

  try {
    assert.equal(hubV1.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '16');
    const taskColsV1 = new Set(hubV1.db.prepare("PRAGMA table_info('tasks')").all().map((c) => c.name));
    assert.equal(taskColsV1.has('workspace_changes_json'), true, 'v1->v15 tasks table rebuild must include workspace_changes_json');
    assert.equal(taskColsV1.has('workspace_baseline_json'), true, 'v1->v15 tasks table rebuild must include workspace_baseline_json');
    assert.ok(hubV1.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_quarantines'").get());
    assert.equal(hubV1.db.prepare("SELECT origin FROM tasks WHERE task_id = 'tsk_pure_a'").get().origin, 'local_admin');
    assert.equal(hubV1.db.prepare("SELECT COUNT(*) as c FROM task_runs WHERE task_id = 'tsk_pure_a'").get().c, 2);
    assert.equal(hubV1.db.prepare("SELECT COUNT(*) as c FROM delivery_outbox WHERE task_id = 'tsk_pure_a'").get().c, 1);

    const ownerByThread = Object.fromEntries(
      hubV1.db.prepare('SELECT thread_id, owner_conversation_id FROM threads').all()
        .map((r) => [r.thread_id, r.owner_conversation_id])
    );
    assert.equal(ownerByThread.thr_pure_a, 'conv-A', 'Pure A thread must backfill to conv-A');
    assert.equal(ownerByThread.thr_mix_a_null, null, 'Mixed A+NULL thread MUST remain NULL (fail-closed!)');
    assert.equal(ownerByThread.thr_mix_a_b, null, 'Mixed A+B thread MUST remain NULL');
    assert.equal(ownerByThread.thr_all_null, null, 'All-NULL thread MUST remain NULL');

    // Verify conv-A CAN read pure A (with only trusted messages) and CANNOT read or continue A+NULL, A+B, or all-NULL!
    const mcpV1 = new HubRpcClient({ dataDir: dataDirV1, role: 'mcp' });
    const injPureA = await mintArgsViaHook({
      dataDir: dataDirV1,
      conversationId: 'conv-A',
      toolCallId: 'tc_v1_pure_a',
      toolName: 'pod_thread',
      args: { action: 'get', thread_id: 'thr_pure_a' },
      workspacePaths: [workspaceDir],
    });
    const pureDetail = await mcpV1.call('read_thread', injPureA);
    assert.deepEqual(pureDetail.messages.map((m) => m.message_id), ['msg_u', 'msg_ok']);

    for (const deniedTid of ['thr_mix_a_null', 'thr_mix_a_b', 'thr_all_null']) {
      const injRead = await mintArgsViaHook({
        dataDir: dataDirV1,
        conversationId: 'conv-A',
        toolCallId: 'tc_read_' + deniedTid,
        toolName: 'pod_thread',
        args: { action: 'get', thread_id: deniedTid },
        workspacePaths: [workspaceDir],
      });
      await assert.rejects(() => mcpV1.call('read_thread', injRead), (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED');

      const injResume = await mintArgsViaHook({
        dataDir: dataDirV1,
        conversationId: 'conv-A',
        toolCallId: 'tc_resume_' + deniedTid,
        toolName: 'pod_submit',
        args: { prompt: 'hijack mixed session', thread_id: deniedTid, mode: 'single', members: ['@mock'], cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      });
      await assert.rejects(() => mcpV1.call('submit_task', injResume), (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED');
    }
  } finally {
    await hubV1.stop();
  }

  // --- Part B: Authentic physical v3 DB (NO hook_tickets.trusted_workspace_roots_json!) polluted by previous backfill bug -> corrective v3->v4 migration MUST revoke ownership & add column! ---
  const dbPathV3 = join(dataDirV3, '.runtime', 'state.sqlite');
  const v3Db = new DatabaseSync(dbPathV3);
  v3Db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY, title TEXT NOT NULL,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('adhoc', 'bot', 'group')),
      owner_slug TEXT NOT NULL, owner_conversation_id TEXT, default_cwd TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
      summary_markdown TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      task_id TEXT, run_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('user', 'bot', 'system')),
      author_slug TEXT NOT NULL, content TEXT NOT NULL,
      is_trusted_result INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE provider_sessions (
      binding_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      bot_slug TEXT NOT NULL, provider TEXT NOT NULL, provider_session_id TEXT NOT NULL,
      storage_mode TEXT NOT NULL DEFAULT 'native',
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED', 'INVALIDATED')),
      turn_count INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (provider, provider_session_id)
    );
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
      origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'local_admin')),
      caller_conversation_id TEXT, idempotency_scope TEXT, idempotency_key TEXT,
      request_hash TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT NOT NULL,
      write_policy TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy IN ('readonly', 'scoped_write', 'workspace_write')),
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
      UNIQUE (idempotency_scope, idempotency_key)
    );
    CREATE TABLE task_runs (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1, bot_slug TEXT NOT NULL, provider TEXT NOT NULL,
      attempt_id TEXT NOT NULL, is_ephemeral INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      stage TEXT NOT NULL DEFAULT 'queued',
      provider_session_id TEXT, resumed_from_session_id TEXT,
      supervisor_pid INTEGER, worker_pgid INTEGER, events_path TEXT, meta_path TEXT, receipt_path TEXT,
      events_sha256 TEXT, result_text TEXT, error_message TEXT, tool_call_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE delivery_outbox (
      delivery_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
      target_conversation_id TEXT,
      channel TEXT NOT NULL CHECK (channel IN ('inbox_only', 'conversation_notify')),
      origin TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'DEFERRED', 'SENT', 'ACKNOWLEDGED', 'FAILED')),
      payload_json TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER, last_error TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, acknowledged_at INTEGER
    );
    CREATE TABLE bot_inbox (
      inbox_id TEXT PRIMARY KEY, bot_slug TEXT NOT NULL, owner_conversation_id TEXT,
      task_id TEXT, thread_id TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('info', 'action_required', 'urgent')),
      unread INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, summary TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE hook_tickets (
      ticket_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, tool_call_id TEXT NOT NULL UNIQUE,
      expected_action TEXT NOT NULL, target_resource_id TEXT, args_sha256 TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'user_request', expires_at INTEGER NOT NULL,
      consumed_at INTEGER, created_at INTEGER NOT NULL
    );
  `);
  v3Db.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3')").run();
  v3Db.prepare("INSERT INTO threads (thread_id, title, owner_type, owner_slug, owner_conversation_id, status, created_at, updated_at) VALUES ('thr_v3_polluted', 'Polluted v3', 'adhoc', '@mock', 'conv-A', 'ACTIVE', ?, ?)").run(now, now);
  v3Db.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, request_hash, prompt, cwd, write_policy, status, created_at, updated_at) VALUES ('tsk_v3_a', 'thr_v3_polluted', 'single', 'user_request', 'conv-A', 'ha', 'p', ?, 'readonly', 'SUCCEEDED', ?, ?)").run(workspaceDir, now, now);
  v3Db.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, request_hash, prompt, cwd, write_policy, status, created_at, updated_at) VALUES ('tsk_v3_null', 'thr_v3_polluted', 'single', 'local_admin', NULL, 'hn', 'secret', ?, 'readonly', 'SUCCEEDED', ?, ?)").run(workspaceDir, now + 1, now + 1);
  v3Db.close();

  const hubV4Check = new AgentPodHub({ dataDir: dataDirV3, enableTestMock: true });
  await hubV4Check.start();
  try {
    assert.equal(hubV4Check.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '16');
    const phase2Tables = new Set(
      hubV4Check.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    );
    for (const tbl of [
      'bots', 'memory_revisions', 'pinned_items', 'bot_ask_audit', 'system_delivery_windows',
      'groups', 'group_members', 'group_memory_revisions', 'committed_group_fs_txns',
      'group_orchestration_state', 'thread_member_cursors', 'workspace_quarantines',
    ]) {
      assert.equal(phase2Tables.has(tbl), true, `Migration to v13 must create table ${tbl}`);
    }
    const cursorColsV3 = new Set(hubV4Check.db.prepare("PRAGMA table_info('thread_member_cursors')").all().map((c) => c.name));
    assert.equal(cursorColsV3.has('provider_session_id'), true, 'v13 thread_member_cursors must include provider_session_id');
    const gmColsV3 = new Set(hubV4Check.db.prepare("PRAGMA table_info('group_members')").all().map((c) => c.name));
    assert.equal(gmColsV3.has('membership_id'), true, 'v13 group_members must include membership_id');
    const ticketCols = new Set(hubV4Check.db.prepare("PRAGMA table_info('hook_tickets')").all().map((c) => c.name));
    assert.equal(ticketCols.has('trusted_workspace_roots_json'), true, 'Physical v3->v6 migration must add trusted_workspace_roots_json column');
    const pollutedRow = hubV4Check.db.prepare("SELECT owner_conversation_id FROM threads WHERE thread_id = 'thr_v3_polluted'").get();
    assert.equal(pollutedRow.owner_conversation_id, null, 'Corrective v3->v6 migration MUST revoke polluted owner_conversation_id back to NULL!');
  } finally {
    await hubV4Check.stop();
  }

  // --- Part C (P2-05): Authentic physical v4 DB -> v6 migration, member_key backfill, AND clean second reopen ---
  const dataDirV4 = join(baseDir, 'data_v4');
  mkdirSync(join(dataDirV4, '.runtime'), { recursive: true });
  const dbPathV4 = join(dataDirV4, '.runtime', 'state.sqlite');
  const v4Db = new DatabaseSync(dbPathV4);
  v4Db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY, title TEXT NOT NULL,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('adhoc', 'bot', 'group')),
      owner_slug TEXT NOT NULL, owner_conversation_id TEXT, default_cwd TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
      summary_markdown TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      task_id TEXT, run_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('user', 'bot', 'system')),
      author_slug TEXT NOT NULL, content TEXT NOT NULL,
      is_trusted_result INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE provider_sessions (
      binding_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      bot_slug TEXT NOT NULL, provider TEXT NOT NULL, provider_session_id TEXT NOT NULL,
      storage_mode TEXT NOT NULL DEFAULT 'native',
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED', 'INVALIDATED')),
      turn_count INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (provider, provider_session_id)
    );
    CREATE UNIQUE INDEX idx_provider_sessions_one_active ON provider_sessions(thread_id, bot_slug) WHERE status = 'ACTIVE';
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
      origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'local_admin')),
      caller_conversation_id TEXT, idempotency_scope TEXT, idempotency_key TEXT,
      request_hash TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT NOT NULL,
      write_policy TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy IN ('readonly', 'scoped_write', 'workspace_write')),
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
      UNIQUE (idempotency_scope, idempotency_key)
    );
    CREATE TABLE task_runs (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1, bot_slug TEXT NOT NULL, provider TEXT NOT NULL,
      attempt_id TEXT NOT NULL, is_ephemeral INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SPAWNING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
      stage TEXT NOT NULL DEFAULT 'queued',
      provider_session_id TEXT, resumed_from_session_id TEXT,
      supervisor_pid INTEGER, worker_pgid INTEGER, events_path TEXT, meta_path TEXT, receipt_path TEXT,
      events_sha256 TEXT, result_text TEXT, error_message TEXT, tool_call_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE delivery_outbox (
      delivery_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
      target_conversation_id TEXT,
      channel TEXT NOT NULL CHECK (channel IN ('inbox_only', 'conversation_notify')),
      origin TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'DEFERRED', 'SENT', 'ACKNOWLEDGED', 'FAILED')),
      payload_json TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER, last_error TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, acknowledged_at INTEGER
    );
    CREATE TABLE bot_inbox (
      inbox_id TEXT PRIMARY KEY, bot_slug TEXT NOT NULL, owner_conversation_id TEXT,
      task_id TEXT, thread_id TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('info', 'action_required', 'urgent')),
      unread INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, summary TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE hook_tickets (
      ticket_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, tool_call_id TEXT NOT NULL UNIQUE,
      expected_action TEXT NOT NULL, target_resource_id TEXT, args_sha256 TEXT NOT NULL,
      trusted_workspace_roots_json TEXT NOT NULL DEFAULT '[]',
      origin TEXT NOT NULL DEFAULT 'user_request', expires_at INTEGER NOT NULL,
      consumed_at INTEGER, created_at INTEGER NOT NULL
    );
  `);
  v4Db.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '4')").run();
  v4Db.prepare("INSERT INTO threads (thread_id, title, owner_type, owner_slug, owner_conversation_id, status, created_at, updated_at) VALUES ('thr_v4', 'V4 Thread', 'adhoc', '@mock', 'conv-v4', 'ACTIVE', ?, ?)").run(now, now);
  v4Db.prepare("INSERT INTO provider_sessions (binding_id, thread_id, bot_slug, provider, provider_session_id, status, turn_count, created_at, updated_at) VALUES ('ps_v4', 'thr_v4', '@mock', 'mock', '11111111-2222-4333-8444-555555555555', 'ACTIVE', 2, ?, ?)").run(now, now);
  v4Db.close();

  const hubV4First = new AgentPodHub({ dataDir: dataDirV4, enableTestMock: true });
  await hubV4First.start();
  try {
    assert.equal(hubV4First.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '16');
    const migratedPs = hubV4First.db.prepare("SELECT member_key, bot_slug, status FROM provider_sessions WHERE binding_id = 'ps_v4'").get();
    assert.equal(migratedPs.member_key, '@mock', 'v4->v8 migration must backfill built-in provider_sessions.member_key');
    assert.equal(migratedPs.status, 'ACTIVE');
    const botCols = new Set(hubV4First.db.prepare("PRAGMA table_info('bots')").all().map((c) => c.name));
    assert.equal(botCols.has('granted_user_sections_json'), true);
    assert.equal(botCols.has('public_summary_markdown'), true);
    assert.equal(botCols.has('session_generation'), true);
  } finally {
    await hubV4First.stop();
  }

  // Reopen migrated v8 database a second time cleanly!
  const hubV4Reopen = new AgentPodHub({ dataDir: dataDirV4, enableTestMock: true });
  await hubV4Reopen.start();
  try {
    assert.equal(hubV4Reopen.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '16');
    const reopenedPsV4 = hubV4Reopen.db.prepare("SELECT member_key, bot_slug, status FROM provider_sessions WHERE binding_id = 'ps_v4'").get();
    assert.equal(reopenedPsV4.member_key, '@mock');
    assert.equal(reopenedPsV4.status, 'ACTIVE');
  } finally {
    await hubV4Reopen.stop();
  }

  // --- Part C2 (F-01): Authentic physical v5 DB covering ALL 4 edge cases + reopen + v6 corrective sweep ---
  const dataDirV5 = join(baseDir, 'data_v5');
  mkdirSync(join(dataDirV5, '.runtime'), { recursive: true });
  const dbPathV5 = join(dataDirV5, '.runtime', 'state.sqlite');
  const v5Db = new DatabaseSync(dbPathV5);
  v5Db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE bots (
      bot_id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'codex', status TEXT NOT NULL DEFAULT 'ACTIVE',
      owner_conversation_id TEXT, visibility TEXT NOT NULL DEFAULT 'owner_only',
      write_policy_max TEXT NOT NULL DEFAULT 'readonly',
      allowed_user_sections_json TEXT NOT NULL DEFAULT '[]',
      allow_cross_bot_ask INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY, title TEXT NOT NULL,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('adhoc', 'bot', 'group')),
      owner_slug TEXT NOT NULL, bot_id TEXT, owner_conversation_id TEXT, default_cwd TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE', summary_markdown TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE thread_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      task_id TEXT, run_id TEXT, role TEXT NOT NULL, author_slug TEXT NOT NULL, content TEXT NOT NULL,
      is_trusted_result INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE provider_sessions (
      binding_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      bot_slug TEXT NOT NULL, provider TEXT NOT NULL, provider_session_id TEXT NOT NULL,
      storage_mode TEXT NOT NULL DEFAULT 'native', status TEXT NOT NULL DEFAULT 'ACTIVE',
      turn_count INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (provider, provider_session_id)
    );
    CREATE UNIQUE INDEX idx_provider_sessions_one_active ON provider_sessions(thread_id, bot_slug) WHERE status = 'ACTIVE';
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL, origin TEXT NOT NULL, caller_conversation_id TEXT,
      parent_task_id TEXT, root_task_id TEXT, hop_depth INTEGER NOT NULL DEFAULT 0, bot_id TEXT,
      idempotency_scope TEXT, idempotency_key TEXT, request_hash TEXT NOT NULL, prompt TEXT NOT NULL,
      cwd TEXT NOT NULL, write_policy TEXT NOT NULL DEFAULT 'readonly', status TEXT NOT NULL,
      error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
      UNIQUE (idempotency_scope, idempotency_key)
    );
    CREATE TABLE task_runs (
      run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1, bot_id TEXT, bot_slug TEXT NOT NULL, provider TEXT NOT NULL,
      attempt_id TEXT NOT NULL, is_ephemeral INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'queued', provider_session_id TEXT, resumed_from_session_id TEXT,
      supervisor_pid INTEGER, worker_pgid INTEGER, events_path TEXT, meta_path TEXT, receipt_path TEXT,
      events_sha256 TEXT, result_text TEXT, error_message TEXT, tool_call_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE delivery_outbox (
      delivery_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
      target_conversation_id TEXT, channel TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL,
      payload_json TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, acknowledged_at INTEGER
    );
    CREATE TABLE bot_inbox (
      inbox_id TEXT PRIMARY KEY, bot_slug TEXT NOT NULL, owner_conversation_id TEXT, task_id TEXT, thread_id TEXT,
      severity TEXT NOT NULL, unread INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, summary TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE hook_tickets (
      ticket_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, tool_call_id TEXT NOT NULL UNIQUE,
      expected_action TEXT NOT NULL, target_resource_id TEXT, args_sha256 TEXT NOT NULL,
      trusted_workspace_roots_json TEXT NOT NULL DEFAULT '[]', origin TEXT NOT NULL DEFAULT 'user_request',
      expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE TABLE memory_revisions (
      revision_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      file_kind TEXT NOT NULL, operation TEXT NOT NULL, prev_sha256 TEXT, next_sha256 TEXT NOT NULL,
      prev_content TEXT NOT NULL, next_content TEXT NOT NULL, actor_role TEXT NOT NULL,
      actor_origin TEXT NOT NULL, actor_conversation_id TEXT, source_task_id TEXT, source_run_id TEXT,
      summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE pinned_items (
      item_id TEXT PRIMARY KEY, bot_id TEXT REFERENCES bots(bot_id) ON DELETE CASCADE, bot_slug TEXT NOT NULL,
      owner_conversation_id TEXT, title TEXT NOT NULL, detail_markdown TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal', status TEXT NOT NULL DEFAULT 'OPEN', due_at INTEGER,
      source_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER
    );
    CREATE TABLE bot_ask_audit (
      ask_id TEXT PRIMARY KEY, requester_bot_id TEXT, requester_slug TEXT NOT NULL,
      target_bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE, target_slug TEXT NOT NULL,
      caller_conversation_id TEXT, origin TEXT NOT NULL, root_task_id TEXT, parent_task_id TEXT,
      child_task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL, hop_depth INTEGER NOT NULL DEFAULT 1,
      max_hops INTEGER NOT NULL DEFAULT 3, call_chain_json TEXT NOT NULL DEFAULT '[]',
      question_summary TEXT NOT NULL, status TEXT NOT NULL, denial_reason TEXT, created_at INTEGER NOT NULL, finished_at INTEGER
    );
  `);
  v5Db.prepare("INSERT INTO schema_meta VALUES ('schema_version', '5')").run();
  // bot_A created at t=1 and renamed to @portfolio; bot_B created at t=3 recycling @investor; bot_C created at t=1!
  v5Db.prepare("INSERT INTO bots VALUES ('bot_A', '@portfolio', 'Old A', 'mock', 'ACTIVE', 'conv-v5', 'owner_only', 'readonly', '[]', 1, 2, 1, 3)").run();
  v5Db.prepare("INSERT INTO bots VALUES ('bot_B', '@investor', 'New B', 'mock', 'ACTIVE', 'conv-v5', 'owner_only', 'readonly', '[]', 1, 1, 3, 3)").run();
  v5Db.prepare("INSERT INTO bots VALUES ('bot_C', '@advisor_c', 'Bot C', 'mock', 'ACTIVE', 'conv-v5', 'owner_only', 'readonly', '[]', 1, 1, 1, 1)").run();

  v5Db.prepare("INSERT INTO threads VALUES ('thr_v5_m1', 'Multi 1', 'group', '@investor,@other', NULL, 'conv-v5', ?, 'ACTIVE', '', 2, 2)").run(workspaceDir);
  v5Db.prepare("INSERT INTO threads VALUES ('thr_v5_m2', 'Multi 2', 'group', '@investor,@other', NULL, 'conv-v5', ?, 'ACTIVE', '', 2, 2)").run(workspaceDir);
  // Counterexample 1: owner_type='bot', bot_id='bot_A', BUT thread ALSO has a historical run by bot_C (both created_at=1 <= ps.created_at=2)!
  v5Db.prepare("INSERT INTO threads VALUES ('thr_v5_mixed_owner', 'Mixed Bot Thread', 'bot', '@portfolio', 'bot_A', 'conv-v5', ?, 'ACTIVE', '', 2, 2)").run(workspaceDir);
  // Counterexample 2: thread has TWO ACTIVE sessions for bot_A (pre-rename @investor + post-rename @portfolio) with old idx_provider_sessions_one_active!
  v5Db.prepare("INSERT INTO threads VALUES ('thr_v5_dup_active', 'Dup Active Thread', 'group', '@investor,@portfolio', NULL, 'conv-v5', ?, 'ACTIVE', '', 2, 2)").run(workspaceDir);

  v5Db.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, request_hash, prompt, cwd, status, created_at, updated_at) VALUES ('tsk_v5_1', 'thr_v5_m1', 'single', 'user_request', 'conv-v5', 'h1', 'p', ?, 'SUCCEEDED', 2, 2)").run(workspaceDir);
  v5Db.prepare("INSERT INTO task_runs (run_id, task_id, round_num, bot_id, bot_slug, provider, attempt_id, status, provider_session_id, updated_at) VALUES ('run_v5_1', 'tsk_v5_1', 1, 'bot_A', '@portfolio', 'mock', 'att1', 'SUCCEEDED', 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111', 2)").run();
  v5Db.prepare("INSERT INTO provider_sessions VALUES ('ps_v5_with_run', 'thr_v5_m1', '@investor', 'mock', 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111', 'native', 'ACTIVE', 1, 2, 2)").run();
  v5Db.prepare("INSERT INTO provider_sessions VALUES ('ps_v5_ambig', 'thr_v5_m2', '@investor', 'mock', 'bbbbbbbb-cccc-4ddd-8eee-222222222222', 'native', 'ACTIVE', 1, 2, 2)").run();

  v5Db.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, request_hash, prompt, cwd, status, created_at, updated_at) VALUES ('tsk_v5_mix', 'thr_v5_mixed_owner', 'single', 'user_request', 'conv-v5', 'h2', 'p', ?, 'SUCCEEDED', 2, 2)").run(workspaceDir);
  v5Db.prepare("INSERT INTO task_runs (run_id, task_id, round_num, bot_id, bot_slug, provider, attempt_id, status, provider_session_id, updated_at) VALUES ('run_v5_mix_c', 'tsk_v5_mix', 1, 'bot_C', '@advisor_c', 'mock', 'att2', 'SUCCEEDED', 'cccccccc-dddd-4eee-8fff-333333333333', 2)").run();
  v5Db.prepare("INSERT INTO provider_sessions VALUES ('ps_v5_mixed_owner', 'thr_v5_mixed_owner', '@investor', 'mock', 'dddddddd-eeee-4fff-8aaa-444444444444', 'native', 'ACTIVE', 1, 2, 2)").run();

  v5Db.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, request_hash, prompt, cwd, status, created_at, updated_at) VALUES ('tsk_v5_dup', 'thr_v5_dup_active', 'single', 'user_request', 'conv-v5', 'h3', 'p', ?, 'SUCCEEDED', 2, 2)").run(workspaceDir);
  v5Db.prepare("INSERT INTO task_runs (run_id, task_id, round_num, bot_id, bot_slug, provider, attempt_id, status, provider_session_id, updated_at) VALUES ('run_v5_dup1', 'tsk_v5_dup', 1, 'bot_A', '@portfolio', 'mock', 'att3', 'SUCCEEDED', 'eeeeeeee-1111-4222-8333-555555555555', 2)").run();
  v5Db.prepare("INSERT INTO task_runs (run_id, task_id, round_num, bot_id, bot_slug, provider, attempt_id, status, provider_session_id, updated_at) VALUES ('run_v5_dup2', 'tsk_v5_dup', 2, 'bot_A', '@portfolio', 'mock', 'att4', 'SUCCEEDED', 'ffffffff-1111-4222-8333-666666666666', 3)").run();
  v5Db.prepare("INSERT INTO provider_sessions VALUES ('ps_v5_dup_old', 'thr_v5_dup_active', '@investor', 'mock', 'eeeeeeee-1111-4222-8333-555555555555', 'native', 'ACTIVE', 1, 2, 2)").run();
  v5Db.prepare("INSERT INTO provider_sessions VALUES ('ps_v5_dup_new', 'thr_v5_dup_active', '@portfolio', 'mock', 'ffffffff-1111-4222-8333-666666666666', 'native', 'ACTIVE', 1, 3, 3)").run();
  v5Db.close();

  const assertV5MigratedSessions = (db, phaseLabel) => {
    assert.equal(db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '16');
    const psKnown = { ...db.prepare("SELECT bot_id, member_key, bot_slug, status FROM provider_sessions WHERE binding_id = 'ps_v5_with_run'").get() };
    assert.deepEqual(psKnown, { bot_id: 'bot_A', member_key: 'bot_A', bot_slug: '@portfolio', status: 'ACTIVE' }, `${phaseLabel}: ps_v5_with_run`);

    const psAmbig = { ...db.prepare("SELECT bot_id, member_key, status FROM provider_sessions WHERE binding_id = 'ps_v5_ambig'").get() };
    assert.deepEqual(psAmbig, { bot_id: null, member_key: 'legacy_unverified:ps_v5_ambig', status: 'INVALIDATED' }, `${phaseLabel}: ps_v5_ambig`);

    const psMixed = { ...db.prepare("SELECT bot_id, member_key, status FROM provider_sessions WHERE binding_id = 'ps_v5_mixed_owner'").get() };
    assert.deepEqual(
      psMixed,
      { bot_id: null, member_key: 'legacy_unverified:ps_v5_mixed_owner', status: 'INVALIDATED' },
      `${phaseLabel}: owner_type=bot thread with foreign bot_C run MUST invalidate ambiguous session!`
    );

    const dupOld = { ...db.prepare("SELECT bot_id, member_key, bot_slug, status FROM provider_sessions WHERE binding_id = 'ps_v5_dup_old'").get() };
    const dupNew = { ...db.prepare("SELECT bot_id, member_key, bot_slug, status FROM provider_sessions WHERE binding_id = 'ps_v5_dup_new'").get() };
    assert.deepEqual(dupOld, { bot_id: 'bot_A', member_key: 'bot_A', bot_slug: '@portfolio', status: 'ROTATED' }, `${phaseLabel}: dup_old rotated`);
    assert.deepEqual(dupNew, { bot_id: 'bot_A', member_key: 'bot_A', bot_slug: '@portfolio', status: 'ACTIVE' }, `${phaseLabel}: dup_new stays ACTIVE`);
  };

  const hubV5First = new AgentPodHub({ dataDir: dataDirV5, enableTestMock: true });
  await hubV5First.start();
  try {
    assertV5MigratedSessions(hubV5First.db, 'first_open');
  } finally {
    await hubV5First.stop();
  }

  const hubV5Reopen = new AgentPodHub({ dataDir: dataDirV5, enableTestMock: true });
  await hubV5Reopen.start();
  try {
    assertV5MigratedSessions(hubV5Reopen.db, 'second_reopen');
  } finally {
    await hubV5Reopen.stop();
  }

  // --- Part C3 (F-01): v6->v8 corrective sweep for misattributed session where timestamps WERE valid (bot_C.created_at <= ps.created_at) ---
  const dataDirV6 = join(baseDir, 'data_v6_corrective');
  mkdirSync(join(dataDirV6, '.runtime'), { recursive: true });
  const dbPathV6 = join(dataDirV6, '.runtime', 'state.sqlite');
  const v6Db = new DatabaseSync(dbPathV6);
  v6Db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE bots (
      bot_id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'codex', status TEXT NOT NULL DEFAULT 'ACTIVE',
      owner_conversation_id TEXT, visibility TEXT NOT NULL DEFAULT 'owner_only',
      write_policy_max TEXT NOT NULL DEFAULT 'readonly',
      granted_user_sections_json TEXT NOT NULL DEFAULT '[]',
      allowed_user_sections_json TEXT NOT NULL DEFAULT '[]',
      public_summary_markdown TEXT NOT NULL DEFAULT '',
      allow_cross_bot_ask INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, owner_type TEXT NOT NULL, owner_slug TEXT NOT NULL,
      bot_id TEXT, owner_conversation_id TEXT, default_cwd TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE',
      summary_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE thread_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      task_id TEXT, run_id TEXT, role TEXT NOT NULL, author_slug TEXT NOT NULL, content TEXT NOT NULL,
      is_trusted_result INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE provider_sessions (
      binding_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      bot_id TEXT, member_key TEXT, bot_slug TEXT NOT NULL, provider TEXT NOT NULL, provider_session_id TEXT NOT NULL,
      storage_mode TEXT NOT NULL DEFAULT 'native', status TEXT NOT NULL DEFAULT 'ACTIVE',
      turn_count INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (provider, provider_session_id)
    );
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL, origin TEXT NOT NULL, caller_conversation_id TEXT,
      parent_task_id TEXT, root_task_id TEXT, hop_depth INTEGER NOT NULL DEFAULT 0, bot_id TEXT,
      idempotency_scope TEXT, idempotency_key TEXT, request_hash TEXT NOT NULL, prompt TEXT NOT NULL,
      cwd TEXT NOT NULL, write_policy TEXT NOT NULL DEFAULT 'readonly', status TEXT NOT NULL,
      error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE task_runs (
      run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1, bot_id TEXT, bot_slug TEXT NOT NULL, provider TEXT NOT NULL,
      attempt_id TEXT NOT NULL, is_ephemeral INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'queued', provider_session_id TEXT, resumed_from_session_id TEXT,
      supervisor_pid INTEGER, worker_pgid INTEGER, events_path TEXT, meta_path TEXT, receipt_path TEXT,
      events_sha256 TEXT, result_text TEXT, error_message TEXT, tool_call_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE delivery_outbox (
      delivery_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
      target_conversation_id TEXT, channel TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL,
      payload_json TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, acknowledged_at INTEGER
    );
    CREATE TABLE bot_inbox (
      inbox_id TEXT PRIMARY KEY, bot_slug TEXT NOT NULL, owner_conversation_id TEXT, task_id TEXT, thread_id TEXT,
      severity TEXT NOT NULL, unread INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, summary TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE hook_tickets (
      ticket_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, tool_call_id TEXT NOT NULL UNIQUE,
      expected_action TEXT NOT NULL, target_resource_id TEXT, args_sha256 TEXT NOT NULL,
      trusted_workspace_roots_json TEXT NOT NULL DEFAULT '[]', origin TEXT NOT NULL DEFAULT 'user_request',
      expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE TABLE memory_revisions (
      revision_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      file_kind TEXT NOT NULL, operation TEXT NOT NULL, prev_sha256 TEXT, next_sha256 TEXT NOT NULL,
      prev_content TEXT NOT NULL, next_content TEXT NOT NULL, actor_role TEXT NOT NULL,
      actor_origin TEXT NOT NULL, actor_conversation_id TEXT, source_task_id TEXT, source_run_id TEXT,
      summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE pinned_items (
      item_id TEXT PRIMARY KEY, bot_id TEXT REFERENCES bots(bot_id) ON DELETE CASCADE, bot_slug TEXT NOT NULL,
      owner_conversation_id TEXT, title TEXT NOT NULL, detail_markdown TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal', status TEXT NOT NULL DEFAULT 'OPEN', due_at INTEGER,
      source_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER
    );
    CREATE TABLE bot_ask_audit (
      ask_id TEXT PRIMARY KEY, requester_bot_id TEXT, requester_slug TEXT NOT NULL,
      target_bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE, target_slug TEXT NOT NULL,
      caller_conversation_id TEXT, origin TEXT NOT NULL, root_task_id TEXT, parent_task_id TEXT,
      child_task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL, hop_depth INTEGER NOT NULL DEFAULT 1,
      max_hops INTEGER NOT NULL DEFAULT 3, call_chain_json TEXT NOT NULL DEFAULT '[]',
      question_summary TEXT NOT NULL, status TEXT NOT NULL, denial_reason TEXT, created_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE system_delivery_windows (
      conversation_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  v6Db.prepare("INSERT INTO schema_meta VALUES ('schema_version', '6')").run();
  // Case 1: bot_wrong created at t=1 (valid timestamp <= session created_at=5!), erroneously assigned by v6 slug backfill without task_runs proof!
  v6Db.prepare("INSERT INTO bots VALUES ('bot_wrong', '@investor', 'Wrong', 'mock', 'ACTIVE', 'conv-v6', 'owner_only', 'readonly', '[]', '[]', '', 1, 1, 1, 1)").run();
  v6Db.prepare("INSERT INTO threads VALUES ('thr_v6_bad', 'Group', 'group', '@investor,@other', NULL, 'conv-v6', ?, 'ACTIVE', '', 5, 5)").run(workspaceDir);
  v6Db.prepare("INSERT INTO provider_sessions VALUES ('ps_v6_bad', 'thr_v6_bad', 'bot_wrong', 'bot_wrong', '@investor', 'mock', '12345678-1111-4222-8333-444444444444', 'native', 'ACTIVE', 1, 5, 5)").run();
  // Case 2 (Codex Phase 2.1.2 Step 0->Step 3 counterexample!):
  // owner_type='bot', bot_id='bot_alpha', historical session has bot_id='bot_beta', bot_slug='@beta', zero task_runs, valid timestamps!
  // Step 0 clears bot_beta, and Step 3 MUST remember pre-Step-0 evidence and NEVER rebind to bot_alpha!
  v6Db.prepare("INSERT INTO bots VALUES ('bot_alpha', '@alpha', 'Alpha', 'mock', 'ACTIVE', 'conv-v6', 'owner_only', 'readonly', '[]', '[]', '', 1, 1, 1, 1)").run();
  v6Db.prepare("INSERT INTO bots VALUES ('bot_beta', '@beta', 'Beta', 'mock', 'ACTIVE', 'conv-v6', 'owner_only', 'readonly', '[]', '[]', '', 1, 1, 1, 1)").run();
  v6Db.prepare("INSERT INTO threads VALUES ('thr_v6_a_with_b', 'Bot A Thread', 'bot', '@alpha', 'bot_alpha', 'conv-v6', ?, 'ACTIVE', '', 5, 5)").run(workspaceDir);
  v6Db.prepare("INSERT INTO provider_sessions VALUES ('ps_v6_a_with_b', 'thr_v6_a_with_b', 'bot_beta', 'bot_beta', '@beta', 'mock', '87654321-1111-4222-8333-444444444444', 'native', 'ACTIVE', 1, 5, 5)").run();
  v6Db.close();

  const assertV6Corrected = (db, label) => {
    assert.equal(db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '16');
    const fixed = { ...db.prepare("SELECT bot_id, member_key, status FROM provider_sessions WHERE binding_id = 'ps_v6_bad'").get() };
    assert.deepEqual(
      fixed,
      { bot_id: null, member_key: 'legacy_unverified:ps_v6_bad', status: 'INVALIDATED' },
      `${label}: v6->v9 corrective sweep MUST invalidate misattributed v6 session`
    );
    const fixedAB = { ...db.prepare("SELECT bot_id, member_key, bot_slug, status FROM provider_sessions WHERE binding_id = 'ps_v6_a_with_b'").get() };
    assert.deepEqual(
      fixedAB,
      { bot_id: null, member_key: 'legacy_unverified:ps_v6_a_with_b', bot_slug: '@beta', status: 'INVALIDATED' },
      `${label}: Step 0 clearing bot_beta MUST NOT allow Step 3 to misattribute session to bot_alpha!`
    );
  };

  const hubV6Fix = new AgentPodHub({ dataDir: dataDirV6, enableTestMock: true });
  await hubV6Fix.start();
  try {
    assertV6Corrected(hubV6Fix.db, 'v6_first_open');
  } finally {
    await hubV6Fix.stop();
  }

  const hubV6Reopen = new AgentPodHub({ dataDir: dataDirV6, enableTestMock: true });
  await hubV6Reopen.start();
  try {
    assertV6Corrected(hubV6Reopen.db, 'v6_second_reopen');
  } finally {
    await hubV6Reopen.stop();
  }

  // --- Part C4 (Phase 3.1.1): Authentic physical v9 DB -> v12 migration + full Group CRUD + pod_send + clean second reopen ---
  const dataDirV9 = join(baseDir, 'data_v9_to_v12');
  mkdirSync(join(dataDirV9, '.runtime'), { recursive: true });
  mkdirSync(join(dataDirV9, 'bots', 'legacy_researcher'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDirV9, 'bots', 'legacy_researcher', 'SOUL.md'), '# Legacy Researcher\n', { mode: 0o600 });
  writeFileSync(join(dataDirV9, 'bots', 'legacy_researcher', 'MEMORY.md'), '# Memory\n\n## User Notes\n\n## Learned Facts\n', { mode: 0o600 });
  writeFileSync(
    join(dataDirV9, 'bots', 'legacy_researcher', 'bot.json'),
    JSON.stringify({ bot_id: 'bot_v9_res', slug: '@legacy_researcher', display_name: 'Legacy Researcher', provider: 'mock', status: 'ACTIVE', revision: 1, session_generation: 1 }) + '\n',
    { mode: 0o600 }
  );
  const dbPathV9 = join(dataDirV9, '.runtime', 'state.sqlite');
  const v9Db = new DatabaseSync(dbPathV9);
  v9Db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE bots (
      bot_id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'codex', status TEXT NOT NULL DEFAULT 'ACTIVE',
      owner_conversation_id TEXT, visibility TEXT NOT NULL DEFAULT 'owner_only',
      write_policy_max TEXT NOT NULL DEFAULT 'readonly',
      granted_user_sections_json TEXT NOT NULL DEFAULT '[]',
      allowed_user_sections_json TEXT NOT NULL DEFAULT '[]',
      public_summary_markdown TEXT NOT NULL DEFAULT '',
      allow_cross_bot_ask INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1, session_generation INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, owner_type TEXT NOT NULL, owner_slug TEXT NOT NULL,
      bot_id TEXT, owner_conversation_id TEXT, default_cwd TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE',
      summary_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE thread_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      task_id TEXT, run_id TEXT, role TEXT NOT NULL, author_slug TEXT NOT NULL, content TEXT NOT NULL,
      is_trusted_result INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE provider_sessions (
      binding_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      bot_id TEXT, member_key TEXT, bot_slug TEXT NOT NULL, provider TEXT NOT NULL, provider_session_id TEXT NOT NULL,
      storage_mode TEXT NOT NULL DEFAULT 'native', status TEXT NOT NULL DEFAULT 'ACTIVE',
      turn_count INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (provider, provider_session_id)
    );
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id),
      mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
      origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'local_admin')),
      caller_conversation_id TEXT, parent_task_id TEXT, root_task_id TEXT, hop_depth INTEGER NOT NULL DEFAULT 0,
      bot_id TEXT, idempotency_scope TEXT, idempotency_key TEXT, request_hash TEXT NOT NULL, prompt TEXT NOT NULL,
      cwd TEXT NOT NULL, write_policy TEXT NOT NULL DEFAULT 'readonly', status TEXT NOT NULL,
      error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
      UNIQUE (idempotency_scope, idempotency_key)
    );
    CREATE TABLE task_runs (
      run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      round_num INTEGER NOT NULL DEFAULT 1, bot_id TEXT, bot_session_generation INTEGER, bot_slug TEXT NOT NULL,
      provider TEXT NOT NULL, attempt_id TEXT NOT NULL, is_ephemeral INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'queued', provider_session_id TEXT, resumed_from_session_id TEXT,
      supervisor_pid INTEGER, worker_pgid INTEGER, events_path TEXT, meta_path TEXT, receipt_path TEXT,
      events_sha256 TEXT, result_text TEXT, error_message TEXT, tool_call_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE delivery_outbox (
      delivery_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
      target_conversation_id TEXT, channel TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL,
      payload_json TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, acknowledged_at INTEGER
    );
    CREATE TABLE bot_inbox (
      inbox_id TEXT PRIMARY KEY, bot_slug TEXT NOT NULL, owner_conversation_id TEXT, task_id TEXT, thread_id TEXT,
      severity TEXT NOT NULL, unread INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, summary TEXT NOT NULL,
      detail_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE hook_tickets (
      ticket_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, tool_call_id TEXT NOT NULL UNIQUE,
      expected_action TEXT NOT NULL, target_resource_id TEXT, args_sha256 TEXT NOT NULL,
      trusted_workspace_roots_json TEXT NOT NULL DEFAULT '[]', origin TEXT NOT NULL DEFAULT 'user_request',
      expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE TABLE memory_revisions (
      revision_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
      file_kind TEXT NOT NULL, operation TEXT NOT NULL, prev_sha256 TEXT, next_sha256 TEXT NOT NULL,
      prev_content TEXT NOT NULL, next_content TEXT NOT NULL, actor_role TEXT NOT NULL,
      actor_origin TEXT NOT NULL, actor_conversation_id TEXT, source_task_id TEXT, source_run_id TEXT,
      summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE TABLE pinned_items (
      item_id TEXT PRIMARY KEY, bot_id TEXT REFERENCES bots(bot_id) ON DELETE CASCADE, bot_slug TEXT NOT NULL,
      owner_conversation_id TEXT, title TEXT NOT NULL, detail_markdown TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal', status TEXT NOT NULL DEFAULT 'OPEN', due_at INTEGER,
      source_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER
    );
    CREATE TABLE bot_ask_audit (
      ask_id TEXT PRIMARY KEY, requester_bot_id TEXT, requester_slug TEXT NOT NULL,
      target_bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE, target_slug TEXT NOT NULL,
      caller_conversation_id TEXT, origin TEXT NOT NULL, root_task_id TEXT, parent_task_id TEXT,
      child_task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL, hop_depth INTEGER NOT NULL DEFAULT 1,
      max_hops INTEGER NOT NULL DEFAULT 3, call_chain_json TEXT NOT NULL DEFAULT '[]',
      question_summary TEXT NOT NULL, status TEXT NOT NULL, denial_reason TEXT, created_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE system_delivery_windows (
      conversation_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE committed_fs_txns (
      tx_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL
    );
  `);
  v9Db.prepare("INSERT INTO schema_meta VALUES ('schema_version', '9')").run();
  v9Db.prepare("INSERT INTO bots VALUES ('bot_v9_res', '@legacy_researcher', 'Legacy Researcher', 'mock', 'ACTIVE', 'conv-v9', 'owner_only', 'readonly', '[]', '[]', '', 1, 1, 1, 10, 10)").run();
  v9Db.prepare("INSERT INTO threads VALUES ('thr_v9_bot', 'Legacy Bot Thread', 'bot', '@legacy_researcher', 'bot_v9_res', 'conv-v9', ?, 'ACTIVE', '', 10, 10)").run(workspaceDir);
  v9Db.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, bot_id, request_hash, prompt, cwd, status, created_at, updated_at, finished_at) VALUES ('tsk_v9_1', 'thr_v9_bot', 'single', 'user_request', 'conv-v9', 'bot_v9_res', 'hv9', 'legacy prompt', ?, 'SUCCEEDED', 10, 10, 10)").run(workspaceDir);
  v9Db.prepare("INSERT INTO task_runs (run_id, task_id, round_num, bot_id, bot_session_generation, bot_slug, provider, attempt_id, status, provider_session_id, updated_at, finished_at) VALUES ('run_v9_1', 'tsk_v9_1', 1, 'bot_v9_res', 1, '@legacy_researcher', 'mock', 'attv9', 'SUCCEEDED', '99999999-1111-4222-8333-444444444444', 10, 10)").run();
  v9Db.prepare("INSERT INTO provider_sessions VALUES ('ps_v9_1', 'thr_v9_bot', 'bot_v9_res', 'bot_v9_res', '@legacy_researcher', 'mock', '99999999-1111-4222-8333-444444444444', 'native', 'ACTIVE', 1, 10, 10)").run();
  v9Db.prepare("INSERT INTO thread_messages VALUES ('msg_v9_1', 'thr_v9_bot', 'tsk_v9_1', 'run_v9_1', 'bot', '@legacy_researcher', 'legacy answer', 1, 10)").run();
  v9Db.close();

  const hubV9First = new AgentPodHub({ dataDir: dataDirV9, enableTestMock: true });
  await hubV9First.start();
  let v9GroupId = null;
  try {
    assert.equal(hubV9First.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '16');
    const taskColsV9 = new Set(hubV9First.db.prepare("PRAGMA table_info('tasks')").all().map((c) => c.name));
    assert.equal(taskColsV9.has('workspace_changes_json'), true, 'v9->v15 migration must include tasks.workspace_changes_json');
    assert.equal(taskColsV9.has('workspace_baseline_json'), true, 'v9->v15 migration must include tasks.workspace_baseline_json');
    assert.ok(hubV9First.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_quarantines'").get());
    const cursorColsV9 = new Set(hubV9First.db.prepare("PRAGMA table_info('thread_member_cursors')").all().map((c) => c.name));
    assert.equal(cursorColsV9.has('provider_session_id'), true, 'v9->v13 migration must include thread_member_cursors.provider_session_id');
    const gmColsV9 = new Set(hubV9First.db.prepare("PRAGMA table_info('group_members')").all().map((c) => c.name));
    assert.equal(gmColsV9.has('membership_id'), true, 'v9->v13 migration must include group_members.membership_id');
    // Existing v9 Bot, provider_session, and thread_message MUST be preserved intact!
    assert.equal(hubV9First.db.prepare("SELECT status FROM provider_sessions WHERE binding_id = 'ps_v9_1'").get().status, 'ACTIVE');
    assert.equal(hubV9First.db.prepare("SELECT content FROM thread_messages WHERE message_id = 'msg_v9_1'").get().content, 'legacy answer');

    // Run full Group CRUD (create, add_member, update rules/display_name, memory_append, remove_member) + pod_send on migrated DB!
    const mcpV9 = new HubRpcClient({ dataDir: dataDirV9, role: 'mcp' });
    const bV9Second = await mcpV9.call('bot_create', await mintArgsViaHook({
      dataDir: dataDirV9, conversationId: 'conv-v9', toolCallId: 'tc_v9_bot2', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@v9_helper', display_name: 'V9 Helper', provider: 'mock2', soul: 'Helper.' },
      workspacePaths: [workspaceDir],
    }));
    const gV9 = await mcpV9.call('group_create', await mintArgsViaHook({
      dataDir: dataDirV9, conversationId: 'conv-v9', toolCallId: 'tc_v9_grp_c', toolName: 'pod_group_manage',
      args: { action: 'create', slug: '@v9_team', display_name: 'V9 Migrated Team', members: [{ bot_id: 'bot_v9_res', role: 'lead' }] },
      workspacePaths: [workspaceDir],
    }));
    v9GroupId = gV9.group.group_id;
    await mcpV9.call('group_add_member', await mintArgsViaHook({
      dataDir: dataDirV9, conversationId: 'conv-v9', toolCallId: 'tc_v9_grp_addm', toolName: 'pod_group_manage',
      args: { action: 'add_member', group_id: v9GroupId, bot_id: bV9Second.bot.bot_id, role: 'member' },
      workspacePaths: [workspaceDir],
    }));
    const updatedV9 = await mcpV9.call('group_update', await mintArgsViaHook({
      dataDir: dataDirV9, conversationId: 'conv-v9', toolCallId: 'tc_v9_grp_upd', toolName: 'pod_group_manage',
      args: { action: 'update', group_id: v9GroupId, display_name: 'V9 Upgraded Team', rules: '# V9 Updated Charter\nBe thorough.' },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(updatedV9.group.display_name, 'V9 Upgraded Team');
    assert.equal(updatedV9.group.members.length, 2);
    const memV9 = await mcpV9.call('group_memory_append', await mintArgsViaHook({
      dataDir: dataDirV9, conversationId: 'conv-v9', toolCallId: 'tc_v9_grp_mem', toolName: 'pod_group_manage',
      args: { action: 'memory_append', group_id: v9GroupId, fact: 'V9_MIGRATED_GROUP_FACT' },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(memV9.status, 'COMMITTED');
    const sendV9 = await mcpV9.call('group_send', await mintArgsViaHook({
      dataDir: dataDirV9, conversationId: 'conv-v9', toolCallId: 'tc_v9_send', toolName: 'pod_send',
      args: { group_id: v9GroupId, message: '@legacy_researcher verify v9 upgrade chat', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(sendV9.status, 'SUCCEEDED');
    assert.equal(sendV9.runs.length, 1);
    const removedV9 = await mcpV9.call('group_remove_member', await mintArgsViaHook({
      dataDir: dataDirV9, conversationId: 'conv-v9', toolCallId: 'tc_v9_grp_rmm', toolName: 'pod_group_manage',
      args: { action: 'remove_member', group_id: v9GroupId, bot_id: bV9Second.bot.bot_id },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(removedV9.group.members.length, 1);
  } finally {
    await hubV9First.stop();
  }

  // Clean second reopen of the migrated v9->v12 DB!
  const hubV9Reopen = new AgentPodHub({ dataDir: dataDirV9, enableTestMock: true });
  await hubV9Reopen.start();
  try {
    assert.equal(hubV9Reopen.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '16');
    const mcpV9Re = new HubRpcClient({ dataDir: dataDirV9, role: 'mcp' });
    const reopenedGrp = await mcpV9Re.call('group_get', await mintArgsViaHook({
      dataDir: dataDirV9, conversationId: 'conv-v9', toolCallId: 'tc_v9_reopen_get', toolName: 'pod_group_manage',
      args: { action: 'get', group_id: v9GroupId },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(reopenedGrp.group.slug, '@v9_team');
    assert.equal(reopenedGrp.group.display_name, 'V9 Upgraded Team');
    assert.equal(reopenedGrp.group.members.length, 1);
    assert.equal(reopenedGrp.rules_markdown.includes('V9 Updated Charter'), true);
    assert.equal(reopenedGrp.memory_markdown.includes('V9_MIGRATED_GROUP_FACT'), true);
    assert.equal(hubV9Reopen.db.prepare("SELECT status FROM provider_sessions WHERE binding_id = 'ps_v9_1'").get().status, 'ACTIVE');
  } finally {
    await hubV9Reopen.stop();
  }

  // --- Part D (F-05 / P2-05): TRUE zero-write fail-closed rejection of future schema version (> SCHEMA_VERSION)! ---
  const dataDirFuture = join(baseDir, 'data_future');
  mkdirSync(join(dataDirFuture, '.runtime'), { recursive: true });
  const dbPathFuture = join(dataDirFuture, '.runtime', 'state.sqlite');
  const futDb = new DatabaseSync(dbPathFuture);
  futDb.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO schema_meta VALUES ('schema_version', '99');");
  const journalModeBefore = futDb.prepare('PRAGMA journal_mode').get().journal_mode;
  futDb.close();
  const futureBytesBefore = readFileSync(dbPathFuture);

  const hubFuture = new AgentPodHub({ dataDir: dataDirFuture, enableTestMock: true });
  try {
    await assert.rejects(
      () => hubFuture.start(),
      (err) => err.code === 'UNSUPPORTED_FUTURE_SCHEMA_VERSION',
      'Future schema_version=99 MUST fail closed before setting WAL or modifying schema!'
    );
    // Verify ZERO bytes changed on disk and ZERO -wal/-shm sidecars created!
    assert.equal(existsSync(dbPathFuture + '-wal'), false, 'No -wal file may be created for future DB');
    assert.equal(existsSync(dbPathFuture + '-shm'), false, 'No -shm file may be created for future DB');
    assert.equal(Buffer.compare(readFileSync(dbPathFuture), futureBytesBefore), 0, 'Future DB bytes MUST remain bit-for-bit identical');
    const verifyFut = new DatabaseSync(dbPathFuture, { readOnly: true });
    assert.equal(verifyFut.prepare('PRAGMA journal_mode').get().journal_mode, journalModeBefore);
    const tbls = verifyFut.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    assert.deepEqual(tbls, ['schema_meta']);
    assert.equal(verifyFut.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '99');
    verifyFut.close();
  } finally {
    await hubFuture.stop().catch(() => {});
    rmSync(baseDir, { recursive: true, force: true });
  }
});
