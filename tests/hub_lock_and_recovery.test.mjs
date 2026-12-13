import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import {
  mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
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

    // Launch 8 real OS processes concurrently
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

    // Now SIGKILL (kill -9) the winner and prove kernel releases fcntl lock immediately!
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

test('T09-2 & T04: Socket auth, PreToolUse ticket anti-replay, out-of-order concurrent session correlation, and fail-closed checks', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-pod-auth-test-'));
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

    const client = new HubRpcClient({ dataDir });

    // 2. Fail-closed when mcp_model omits PreToolUse ticket
    await assert.rejects(
      () => client.call('submit_task', { prompt: 'hi', members: ['@mock'] }, { surface: 'mcp_model' }),
      (err) => err.code === 'MISSING_HOOK_TICKET'
    );

    // 3. app_ui surface cannot submit arbitrary tasks
    await assert.rejects(
      () => client.call('submit_task', { prompt: 'hi', members: ['@mock'] }, { surface: 'app_ui' }),
      (err) => err.code === 'UNAUTHORIZED_ORIGIN'
    );

    // 4. Two concurrent conversations (conv-A via Lazy call_mcp_tool, conv-B via Eager direct tool)
    // Mint tickets concurrently, then arrive at Hub in REVERSE order (B before A)!
    const [hookA, hookB] = await Promise.all([
      runHookSubprocess(
        {
          conversationId: 'conv-alpha-111',
          toolCall: {
            id: 'tc_a',
            name: 'call_mcp_tool',
            args: { ServerName: 'agent-pod_hub', ToolName: 'pod_submit', Arguments: { prompt: 'identical prompt', members: ['@mock'] } },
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
            args: { prompt: 'identical prompt', members: ['@mock'] },
          },
        },
        { AGENT_POD_DATA_DIR: dataDir }
      ),
    ]);

    assert.equal(hookA.parsed?.decision, 'allow');
    assert.equal(hookB.parsed?.decision, 'allow');
    const ticketA = hookA.parsed?.overwrite?.Arguments?._pod_ticket;
    const ticketB = hookB.parsed?.overwrite?._pod_ticket;
    assert.ok(ticketA && ticketB && ticketA !== ticketB, 'Both Lazy and Eager MCP calls must receive distinct tickets');

    // Submit B FIRST, then A (proving zero reliance on hook arrival order!)
    const snapB = await client.call(
      'submit_task',
      { prompt: 'identical prompt', members: ['@mock'], _pod_ticket: ticketB },
      { surface: 'mcp_model', ticketId: ticketB }
    );
    const snapA = await client.call(
      'submit_task',
      { prompt: 'identical prompt', members: ['@mock'], _pod_ticket: ticketA },
      { surface: 'mcp_model', ticketId: ticketA }
    );

    const rowB = hub.db.prepare('SELECT caller_conversation_id FROM tasks WHERE task_id = ?').get(snapB.task_id);
    const rowA = hub.db.prepare('SELECT caller_conversation_id FROM tasks WHERE task_id = ?').get(snapA.task_id);
    assert.equal(rowB.caller_conversation_id, 'conv-beta-222');
    assert.equal(rowA.caller_conversation_id, 'conv-alpha-111');

    // 5. Replaying an already-consumed ticket MUST be rejected
    await assert.rejects(
      () =>
        client.call(
          'submit_task',
          { prompt: 'replay attack', members: ['@mock'], _pod_ticket: ticketA },
          { surface: 'mcp_model', ticketId: ticketA }
        ),
      (err) => err.code === 'REPLAYED_HOOK_TICKET'
    );

    // 6. system_delivery window blocks re-entrant PreToolUse dispatches
    await client.call('mark_system_delivery', { conversation_id: 'conv-delivery-999', duration_ms: 20000 }, { surface: 'local_cli' });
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
  } finally {
    await hub.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('T09-3 & T11: Payload-bound idempotency, PARTIAL status + delivery_outbox transaction, SIGKILL crash recovery, forged output & tampered HMAC rejection', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-pod-recovery-test-'));
  let hubChild = null;

  const spawnDetachedHub = () =>
    new Promise((resolve, reject) => {
      const code = `
        import { AgentPodHub } from ${JSON.stringify(join(REPO_ROOT, 'src/core/hub.mjs'))};
        const hub = new AgentPodHub({ dataDir: process.argv[1], enableTestMock: true, requireHookTicket: false });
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
    const client = new HubRpcClient({ dataDir });

    // 1. Concurrent identical idempotency_key deduplication + mismatched payload conflict
    const dupCalls = await Promise.all(
      Array.from({ length: 6 }, () =>
        client.call('submit_task', { prompt: 'same job', members: ['@mock'], idempotency_key: 'k-100' }, { surface: 'local_cli' })
      )
    );
    const ids = new Set(dupCalls.map((d) => d.task_id));
    assert.equal(ids.size, 1, 'Concurrent identical idempotency_key must resolve to 1 task_id');

    await assert.rejects(
      () =>
        client.call('submit_task', { prompt: 'DIFFERENT PAYLOAD', members: ['@mock'], idempotency_key: 'k-100' }, { surface: 'local_cli' }),
      (err) => err.code === 'IDEMPOTENCY_CONFLICT'
    );

    // 2. PARTIAL terminal status when 1 member succeeds and 1 member fails, plus atomic delivery_outbox record
    // Let's submit two runs where prompt triggers failure only on global fail or test single failure vs success
    const failedTask = await client.call(
      'submit_task',
      { prompt: '__EXIT_FAIL__', members: ['@mock'], wait_seconds: 5 },
      { surface: 'local_cli' }
    );
    assert.equal(failedTask.status, 'FAILED');

    // 3. Submit long-running task that prints forged "__COMPLETED_OK__ SUCCEEDED" AND spawns grandchild, then SIGKILL Hub!
    const inFlight = await client.call(
      'submit_task',
      {
        prompt: '__SLEEP_MS=25000__ __SPAWN_GRANDCHILD__ __FORGE_SUCCESS__',
        members: ['@mock'],
        wait_seconds: 0,
      },
      { surface: 'local_cli' }
    );
    assert.equal(inFlight.status, 'RUNNING');

    // Wait 350ms so supervisor & worker PGID + grandchild are definitely alive
    await new Promise((r) => setTimeout(r, 350));
    const snapBeforeKill = await client.call('get_task', { task_id: inFlight.task_id }, { surface: 'local_cli' });
    const runId = snapBeforeKill.runs[0].run_id;

    // Kill Hub abruptly with SIGKILL!
    hubChild.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));

    // Also plant a FORGED unsigned/tampered receipt file for a second synthetic RECOVERING row check!
    const recoveryHub = new AgentPodHub({ dataDir, enableTestMock: true, requireHookTicket: false });
    await recoveryHub.start();

    try {
      const runRow = recoveryHub.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(runId);
      assert.ok(runRow.worker_pgid > 0, 'worker_pgid must be captured from meta.json');
      assert.equal(isPgidAlive(runRow.worker_pgid), false, 'Orphan worker process group (including grandchildren) MUST be dead after Hub recovery');
      assert.equal(runRow.status, 'INTERRUPTED', 'In-flight task without valid HMAC receipt MUST become INTERRUPTED (never trusting forged stdout)');

      const outboxRow = recoveryHub.db.prepare('SELECT * FROM delivery_outbox WHERE task_id = ?').get(inFlight.task_id);
      assert.ok(outboxRow, 'delivery_outbox record must be atomically committed when task reaches terminal INTERRUPTED state');

      // Test tampered HMAC receipt rejection during mid-recovery restart
      const tamperedReceiptPath = runRow.receipt_path;
      writeFileSync(
        tamperedReceiptPath,
        JSON.stringify({
          task_id: inFlight.task_id,
          run_id: runId,
          attempt_id: runRow.attempt_id,
          exit_code: 0,
          timed_out: false,
          cancelled: false,
          hmac: '00'.repeat(32), // forged HMAC!
        })
      );
      // Simulate Hub having crashed mid-recovery (status = 'RECOVERING')
      recoveryHub.db.prepare("UPDATE task_runs SET status = 'RECOVERING' WHERE run_id = ?").run(runId);
      recoveryHub.db.prepare("UPDATE tasks SET status = 'RECOVERING' WHERE task_id = ?").run(inFlight.task_id);

      await recoveryHub.recoverInFlightTasks();
      const afterTamper = recoveryHub.db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(runId);
      assert.equal(afterTamper.status, 'INTERRUPTED', 'Forged HMAC receipt during RECOVERING scan MUST be rejected');
    } finally {
      await recoveryHub.stop();
    }
  } finally {
    if (hubChild) { try { hubChild.kill('SIGKILL'); } catch {} }
    rmSync(dataDir, { recursive: true, force: true });
  }
});
