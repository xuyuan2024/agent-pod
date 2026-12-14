import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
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

test('T09-2 & T04 (P0-01): Role-separated tokens, ticket action/resource/args/expiry binding, cross-conversation ownership, and UI HMAC cancel capability', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-auth-test-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true, requireHookTicket: true });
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

    // 2. Role privilege separation: MCP token CANNOT mint tickets or modify system_delivery; Hook token CANNOT dispatch tasks!
    await assert.rejects(
      () =>
        mcpClient.call('mint_ticket', {
          conversation_id: 'conv-spoof',
          tool_call_id: 'tc-spoof',
          expected_action: 'submit_task',
          args_sha256: 'a'.repeat(64),
        }),
      (err) => err.code === 'FORBIDDEN_ROLE'
    );
    await assert.rejects(
      () => mcpClient.call('mark_system_delivery', { conversation_id: 'conv-spoof' }),
      (err) => err.code === 'FORBIDDEN_ROLE'
    );
    await assert.rejects(
      () => hookClient.call('workbench_overview', {}),
      (err) => err.code === 'FORBIDDEN_ROLE'
    );

    // 3. MCP mutating methods fail-closed without PreToolUse ticket (even if client tries passing spoofed params.origin!)
    for (const [method, params] of [
      ['submit_task', { prompt: 'hi', members: ['@mock'], cwd: workspaceDir, origin: 'local_admin' }],
      ['create_thread', { action: 'create', title: 'unauth thread' }],
      ['cancel_task', { action: 'cancel', task_id: 'tsk_nonexistent' }],
      ['followup_task', { action: 'followup', task_id: 'tsk_nonexistent', prompt: 'hi' }],
    ]) {
      await assert.rejects(
        () => mcpClient.call(method, params),
        (err) => err.code === 'MISSING_HOOK_TICKET',
        `Expected MISSING_HOOK_TICKET for ${method}`
      );
    }

    // 4. Hook fails closed if conversationId OR toolCall.id is missing (no Date.now() fabrication!)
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
    const argsCommon = { prompt: 'identical prompt', members: ['@mock'], mode: 'single', cwd: workspaceDir };
    const [hookA, hookB] = await Promise.all([
      runHookSubprocess(
        {
          conversationId: 'conv-alpha-111',
          toolCall: {
            id: 'tc_a',
            name: 'call_mcp_tool',
            args: { ServerName: 'agent-pod_hub', ToolName: 'pod_submit', Arguments: argsCommon },
          },
        },
        { AGENT_POD_DATA_DIR: dataDir }
      ),
      runHookSubprocess(
        {
          conversationId: 'conv-beta-222',
          toolCall: {
            id: 'tc_b',
            name: 'mcp_agent-pod_hub_pod_submit',
            args: argsCommon,
          },
        },
        { AGENT_POD_DATA_DIR: dataDir }
      ),
    ]);

    assert.equal(hookA.parsed?.decision, 'allow');
    assert.equal(hookB.parsed?.decision, 'allow');
    const ticketA = hookA.parsed?.overwrite?.Arguments?._pod_ticket;
    const ticketB = hookB.parsed?.overwrite?._pod_ticket;
    assert.ok(ticketA && ticketB && ticketA !== ticketB);

    // Submit B FIRST, then A
    const snapB = await mcpClient.call('submit_task', { ...argsCommon, _pod_ticket: ticketB });
    const snapA = await mcpClient.call('submit_task', { ...argsCommon, _pod_ticket: ticketA });

    const rowB = hub.db.prepare('SELECT caller_conversation_id FROM tasks WHERE task_id = ?').get(snapB.task_id);
    const rowA = hub.db.prepare('SELECT caller_conversation_id FROM tasks WHERE task_id = ?').get(snapA.task_id);
    assert.equal(rowB.caller_conversation_id, 'conv-beta-222');
    assert.equal(rowA.caller_conversation_id, 'conv-alpha-111');

    // 6. Ticket replay rejection
    await assert.rejects(
      () => mcpClient.call('submit_task', { ...argsCommon, _pod_ticket: ticketA }),
      (err) => err.code === 'REPLAYED_HOOK_TICKET'
    );

    // 7. Ticket action mismatch & args tampering rejection + pod_thread(create) hook coverage
    const threadHook = await runHookSubprocess(
      {
        conversationId: 'conv-alpha-111',
        toolCall: {
          id: 'tc_thr_create',
          name: 'mcp_agent-pod_hub_pod_thread',
          args: { action: 'create', title: 'Alpha Thread' },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(threadHook.parsed?.decision, 'allow');
    const threadTicket = threadHook.parsed?.overwrite?._pod_ticket;
    assert.ok(threadTicket);

    // Attempt using create_thread ticket on submit_task -> TICKET_ACTION_MISMATCH (and ticket remains unconsumed for real check or rejected!)
    await assert.rejects(
      () => mcpClient.call('submit_task', { ...argsCommon, _pod_ticket: threadTicket }),
      (err) => err.code === 'TICKET_ACTION_MISMATCH'
    );
    // Attempt tampering title -> TICKET_ARGS_MISMATCH
    await assert.rejects(
      () => mcpClient.call('create_thread', { action: 'create', title: 'TAMPERED TITLE', _pod_ticket: threadTicket }),
      (err) => err.code === 'TICKET_ARGS_MISMATCH'
    );
    // Exact unmodified create_thread succeeds and binds owner_conversation_id
    const createdThread = await mcpClient.call('create_thread', {
      action: 'create',
      title: 'Alpha Thread',
      _pod_ticket: threadTicket,
    });
    assert.equal(createdThread.owner_conversation_id, 'conv-alpha-111');

    // 8. Ticket target resource mismatch & cross-conversation resource ownership denial
    const betaCancelAlphaHook = await runHookSubprocess(
      {
        conversationId: 'conv-beta-222',
        toolCall: {
          id: 'tc_beta_cancel_alpha',
          name: 'mcp_agent-pod_hub_pod_task',
          args: { action: 'cancel', task_id: snapA.task_id },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    const betaCancelTicket = betaCancelAlphaHook.parsed?.overwrite?._pod_ticket;
    // Try using ticket bound to snapA.task_id against snapB.task_id -> TICKET_RESOURCE_MISMATCH
    await assert.rejects(
      () => mcpClient.call('cancel_task', { action: 'cancel', task_id: snapB.task_id, _pod_ticket: betaCancelTicket }),
      (err) => err.code === 'TICKET_RESOURCE_MISMATCH'
    );
    // Now pass matching task_id (snapA.task_id), owned by conv-alpha-111, from conv-beta-222 -> RESOURCE_OWNERSHIP_DENIED!
    await assert.rejects(
      () => mcpClient.call('cancel_task', { action: 'cancel', task_id: snapA.task_id, _pod_ticket: betaCancelTicket }),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    // Cross-conversation followup denial
    const betaFollowAlphaHook = await runHookSubprocess(
      {
        conversationId: 'conv-beta-222',
        toolCall: {
          id: 'tc_beta_follow_alpha',
          name: 'mcp_agent-pod_hub_pod_task',
          args: { action: 'followup', task_id: snapA.task_id, prompt: 'steal thread' },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    await assert.rejects(
      () =>
        mcpClient.call('followup_task', {
          action: 'followup',
          task_id: snapA.task_id,
          prompt: 'steal thread',
          _pod_ticket: betaFollowAlphaHook.parsed?.overwrite?._pod_ticket,
        }),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    // Cross-conversation thread_id hijack on submit_task denial
    const betaThreadHijackHook = await runHookSubprocess(
      {
        conversationId: 'conv-beta-222',
        toolCall: {
          id: 'tc_beta_hijack_thread',
          name: 'mcp_agent-pod_hub_pod_submit',
          args: { prompt: 'hijack', thread_id: createdThread.thread_id, members: ['@mock'], mode: 'single', cwd: workspaceDir },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    await assert.rejects(
      () =>
        mcpClient.call('submit_task', {
          prompt: 'hijack',
          thread_id: createdThread.thread_id,
          members: ['@mock'],
          mode: 'single',
          cwd: workspaceDir,
          _pod_ticket: betaThreadHijackHook.parsed?.overwrite?._pod_ticket,
        }),
      (err) => err.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    // 9. Ticket expiry verification
    process.env.AGENT_POD_TICKET_TTL_MS = '60';
    let expiredTicket;
    try {
      const expHook = await runHookSubprocess(
        {
          conversationId: 'conv-alpha-111',
          toolCall: {
            id: 'tc_exp_1',
            name: 'mcp_agent-pod_hub_pod_submit',
            args: argsCommon,
          },
        },
        { AGENT_POD_DATA_DIR: dataDir }
      );
      expiredTicket = expHook.parsed?.overwrite?._pod_ticket;
    } finally {
      delete process.env.AGENT_POD_TICKET_TTL_MS;
    }
    await new Promise((r) => setTimeout(r, 110));
    await assert.rejects(
      () => mcpClient.call('submit_task', { ...argsCommon, _pod_ticket: expiredTicket }),
      (err) => err.code === 'EXPIRED_HOOK_TICKET'
    );

    // 10. UI HMAC capability cancel verification
    const slowSnap = await adminClient.call('submit_task', {
      prompt: '__SLEEP_MS=10000__',
      members: ['@mock'],
      cwd: workspaceDir,
      wait_seconds: 0,
    });
    assert.equal(slowSnap.status, 'RUNNING');
    assert.ok(slowSnap.ui_cancel_token, 'Running snapshot must carry HMAC ui_cancel_token for MCP App iframe');

    await assert.rejects(
      () => mcpClient.call('cancel_task_ui', { task_id: slowSnap.task_id, ui_cancel_token: '00'.repeat(32) }),
      (err) => err.code === 'INVALID_UI_CAPABILITY_TOKEN'
    );

    const cancelledViaUi = await mcpClient.call('cancel_task_ui', {
      task_id: slowSnap.task_id,
      ui_cancel_token: slowSnap.ui_cancel_token,
    });
    assert.equal(cancelledViaUi.status, 'CANCELLED');

    // 11. system_delivery window blocks re-entrant PreToolUse dispatches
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

    // 12. Forbidden workspace cwd boundary checks
    for (const badCwd of [dataDir, homedir(), join(homedir(), '.gemini', 'config')]) {
      await assert.rejects(
        () => adminClient.call('submit_task', { prompt: 'bad cwd', members: ['@mock'], cwd: badCwd }),
        (err) => err.code === 'FORBIDDEN_WORKSPACE_CWD'
      );
    }
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('T09-3 & T11 (P1-02..P1-06): Idempotency, 2-member PARTIAL, first-turn mutex, startup failure convergence, turn_count invariance, physical forged-output SIGKILL recovery, and events SHA-256 tamper rejection', async () => {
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
    const ids = new Set(dupCalls.map((d) => d.task_id));
    assert.equal(ids.size, 1, 'Concurrent identical idempotency_key must resolve to 1 task_id');

    await assert.rejects(
      () =>
        admin.call('submit_task', {
          prompt: 'same job',
          members: ['@mock'],
          cwd: workspaceDir,
          ephemeral: false,
          timeout_ms: 15000, // execution-semantic param differs!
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
    assert.equal(partialTask.status, 'PARTIAL', `Expected PARTIAL, got ${partialTask.status}`);
    const byBot = Object.fromEntries(partialTask.runs.map((r) => [r.bot_slug, r.status]));
    assert.equal(byBot['@mock'], 'SUCCEEDED');
    assert.equal(byBot['@mock_fail'], 'FAILED');

    const partialThread = await admin.call('get_thread', { thread_id: partialTask.thread_id });
    const botAuthors = partialThread.messages.filter((m) => m.role === 'bot').map((m) => m.author_slug);
    assert.deepEqual(botAuthors, ['@mock'], 'Only SUCCEEDED member outputs may be committed to thread_messages');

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
    assert.equal(fulfilled.length, 1, 'Exactly one concurrent first-turn task on (thread_id, bot_slug) may proceed');
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason?.code, 'PROVIDER_SESSION_BUSY');

    // 4. Repeated cancelTask on already-SUCCEEDED stateful task MUST NOT inflate turn_count (P1-06)
    const winnerTask = fulfilled[0].value;
    assert.equal(winnerTask.status, 'SUCCEEDED');
    await admin.call('cancel_task', { task_id: winnerTask.task_id });
    await admin.call('cancel_task', { task_id: winnerTask.task_id });
    const threadDetailAfterCancel = await admin.call('get_thread', { thread_id: freshThread.thread_id });
    assert.equal(threadDetailAfterCancel.provider_sessions.length, 1);
    assert.equal(threadDetailAfterCancel.provider_sessions[0].turn_count, 1, 'Repeated cancel on terminal task must never increment turn_count');

    // 5. Supervisor startup failure convergence (__THROW_BUILD_INVOCATION__ & __BAD_BINARY__) (P1-02)
    for (const failPrompt of ['__THROW_BUILD_INVOCATION__', '__BAD_BINARY__']) {
      const snap = await admin.call('submit_task', {
        prompt: failPrompt,
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      assert.equal(snap.status, 'FAILED', `Prompt ${failPrompt} must deterministically converge to FAILED`);
    }

    // 6. Submit long-running task that writes forged "__COMPLETED_OK__ SUCCEEDED" BEFORE sleeping + spawns grandchild,
    // verify forged text is PHYSICALLY ON DISK in events.jsonl, then SIGKILL Hub!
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
          if (m.worker_pgid > 0) metaReady = true;
        } catch {}
      }
      if (forgedPhysicallyOnDisk && metaReady) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(forgedPhysicallyOnDisk, true, 'Forged success marker MUST be physically flushed to events.jsonl before SIGKILL');
    assert.equal(metaReady, true, 'Supervisor meta.json with worker_pgid MUST exist before SIGKILL');

    hubChild.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));

    const recoveryHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await recoveryHub.start();

    try {
      const runRow = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(runId);
      assert.ok(runRow.worker_pgid > 0);
      assert.equal(isPgidAlive(runRow.worker_pgid), false, 'Orphan worker process group (including grandchildren) MUST be dead after Hub recovery');
      assert.equal(runRow.status, 'INTERRUPTED', 'In-flight task with forged stdout on disk MUST still recover as INTERRUPTED');

      const outboxRow = recoveryHub.db.prepare('SELECT * FROM delivery_outbox WHERE task_id = ?').get(inFlight.task_id);
      assert.ok(outboxRow && outboxRow.channel === 'inbox_only', 'Transactional delivery_outbox record must exist with channel=inbox_only');

      const inboxRow = recoveryHub.db.prepare('SELECT * FROM bot_inbox WHERE task_id = ?').get(inFlight.task_id);
      assert.ok(inboxRow, 'Authoritative bot_inbox record must be written atomically on terminal transition');

      // 7. Events SHA-256 tamper check against a genuinely HMAC-signed receipt (P1-04)
      const recoveryAdmin = new HubRpcClient({ dataDir, role: 'admin' });
      const cleanTask = await recoveryAdmin.call('submit_task', {
        prompt: 'integrity baseline',
        members: ['@mock'],
        cwd: workspaceDir,
        wait_seconds: 5,
      });
      assert.equal(cleanTask.status, 'SUCCEEDED');
      const cleanRunRow = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(cleanTask.runs[0].run_id);
      assert.ok(cleanRunRow.events_sha256 && cleanRunRow.events_sha256.length === 64);

      // Append forged line to events.jsonl AFTER supervisor signed receipt, reset DB row to RECOVERING, and re-run recovery!
      appendFileSync(
        cleanRunRow.events_path,
        JSON.stringify({ ts: Date.now(), seq: 999, raw: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'TAMPERED_RESULT' } }) }) + '\n'
      );
      recoveryHub.db.prepare("UPDATE task_runs SET status = 'RECOVERING' WHERE run_id = ?").run(cleanRunRow.run_id);
      recoveryHub.db.prepare("UPDATE tasks SET status = 'RECOVERING' WHERE task_id = ?").run(cleanTask.task_id);

      await recoveryHub.recoverInFlightTasks();
      const afterEventsTamper = recoveryHub.db.prepare('SELECT status, error_message FROM task_runs WHERE run_id = ?').get(cleanRunRow.run_id);
      assert.equal(afterEventsTamper.status, 'INTERRUPTED', 'Tampered events.jsonl must fail signed SHA-256 verification and become INTERRUPTED');
      assert.match(afterEventsTamper.error_message || '', /SHA-256\/byte mismatch/);
    } finally {
      await recoveryHub.stop();
    }
  } finally {
    if (hubChild) { try { hubChild.kill('SIGKILL'); } catch {} }
    rmSync(baseDir, { recursive: true, force: true });
  }
});
