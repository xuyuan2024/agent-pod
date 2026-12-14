import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync, realpathSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { DatabaseSync } from 'node:sqlite';
import { AgentPodHub } from '../src/core/hub.mjs';
import { resolveDataPaths } from '../src/core/config.mjs';
import { buildSafeChildEnv } from '../src/core/adapters/base.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';
import { renderTaskCardHtml } from '../src/mcp/ui/task_card.mjs';
import { renderWorkbenchHtml } from '../src/mcp/ui/workbench.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const PRE_TOOL_HOOK = join(REPO_ROOT, 'src', 'hooks', 'pre_tool_use.mjs');

function runHookSubprocess(payloadObj, envOverrides = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', PRE_TOOL_HOOK], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stdin.end(JSON.stringify(payloadObj));
    child.on('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim()); } catch {}
      resolve({ code, stdout, parsed });
    });
  });
}

async function mintViaHook({ dataDir, conversationId, toolCallId, toolName, args, workspacePaths = [] }) {
  const res = await runHookSubprocess(
    {
      conversationId,
      workspacePaths,
      toolCall: {
        id: toolCallId,
        name: 'call_mcp_tool',
        args: { ServerName: 'agent-pod_hub', ToolName: toolName, Arguments: args },
      },
    },
    { AGENT_POD_DATA_DIR: dataDir }
  );
  assert.equal(res.code, 0, `Hook exited non-zero: ${res.stdout}`);
  assert.equal(res.parsed?.decision, 'allow', `Hook denied ${toolName}: ${res.stdout}`);
  return res.parsed.overwrite.Arguments;
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(join(dir, 'hello.txt'), 'initial\n');
  execFileSync('git', ['add', 'hello.txt'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

function parseCodexEventsFromDisk(eventsPath) {
  const lines = readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean);
  const parsed = [];
  for (const line of lines) {
    try {
      const wrap = JSON.parse(line);
      if (typeof wrap.raw === 'string') parsed.push(JSON.parse(wrap.raw));
    } catch {}
  }
  return parsed;
}

test('P3.2-1: Controlled workspace_write governance (Codex-only capability, Bot ceiling & owner gate, single-target & Group denial, overlapping exclusive write lock, cancel diff capture, fixed-session RW<->RO<->RW switching, and RW UI badge)', async () => {
  const baseDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-pod-p32-gov-')));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  const subDir = join(workspaceDir, 'sub');
  mkdirSync(subDir, { recursive: true });
  initGitRepo(workspaceDir);

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    // 1. Capabilities matrix exposes workspace_write ONLY for supported engines (mock_rw & codex, NOT mock/mock2)
    const { agents } = await mcp.call('list_agents', {});
    const mockCap = agents.find((a) => a.agent_id === 'mock');
    const mockRwCap = agents.find((a) => a.agent_id === 'mock_rw');
    assert.deepEqual(mockCap.supported_write_policies, ['readonly']);
    assert.deepEqual(mockRwCap.supported_write_policies, ['readonly', 'workspace_write']);

    // 2. Reject unsupported write policies, non-writable engines, multi-member concurrent writes, and Group writes!
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_scoped', toolName: 'pod_submit',
        args: { prompt: 'scoped', members: ['@mock_rw'], write_policy: 'scoped_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_mock_ro', toolName: 'pod_submit',
        args: { prompt: 'ro engine', members: ['@mock'], write_policy: 'workspace_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'WRITE_POLICY_UNSUPPORTED'
    );
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_multi', toolName: 'pod_submit',
        args: { prompt: 'multi', members: ['@mock_rw', '@mock'], write_policy: 'workspace_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );

    // 3. Persistent Bot write_policy_max ceiling, provider validation, downgrade guard, and owner-only gate!
    await assert.rejects(
      async () => mcp.call('bot_create', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_bot_bad_prov', toolName: 'pod_bot_manage',
        args: { action: 'create', slug: '@bad_rw_bot', provider: 'mock', write_policy_max: 'workspace_write' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );

    const coderBot = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_bot_create', toolName: 'pod_bot_manage',
      args: {
        action: 'create',
        slug: '@coder_bot',
        display_name: 'Coder Bot',
        provider: 'mock_rw',
        visibility: 'personal_global',
        write_policy_max: 'readonly',
        soul: 'Dedicated coder.',
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(coderBot.bot.write_policy_max, 'readonly');

    // While write_policy_max === 'readonly', workspace_write is refused!
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_bot_ro_deny', toolName: 'pod_submit',
        args: { prompt: 'try write', members: ['@coder_bot'], write_policy: 'workspace_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );

    // Upgrade @coder_bot to write_policy_max = 'workspace_write' AND verify session_generation monotonically bumps!
    const genBeforeUpgrade = Number(hub.db.prepare('SELECT session_generation FROM bots WHERE bot_id = ?').get(coderBot.bot.bot_id).session_generation);
    const upgraded = await mcp.call('bot_update', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_bot_upgrade', toolName: 'pod_bot_manage',
      args: { action: 'update', bot_id: coderBot.bot.bot_id, write_policy_max: 'workspace_write' },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(upgraded.bot.write_policy_max, 'workspace_write');
    const genAfterUpgrade = Number(hub.db.prepare('SELECT session_generation FROM bots WHERE bot_id = ?').get(coderBot.bot.bot_id).session_generation);
    assert.equal(genAfterUpgrade, genBeforeUpgrade + 1, 'Toggling write_policy_max MUST bump bot session_generation');

    // Switching provider to readonly-only 'mock' while write_policy_max='workspace_write' MUST fail closed!
    await assert.rejects(
      async () => mcp.call('bot_update', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_bot_bad_switch', toolName: 'pod_bot_manage',
        args: { action: 'update', bot_id: coderBot.bot.bot_id, provider: 'mock' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );

    // Non-owner conversation ('conv-b') CANNOT invoke personal_global @coder_bot with workspace_write (readonly still OK!)
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-b', toolCallId: 'rw_non_owner', toolName: 'pod_submit',
        args: { prompt: 'hijack rw', members: ['@coder_bot'], write_policy: 'workspace_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );
    const nonOwnerRo = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-b', toolCallId: 'rw_non_owner_ro', toolName: 'pod_submit',
      args: { prompt: 'readonly check', members: ['@coder_bot'], cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(nonOwnerRo.status, 'SUCCEEDED');

    // Group structured submit & pod_send & Group followup MUST reject workspace_write!
    const grp = await mcp.call('group_create', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_grp_c', toolName: 'pod_group_manage',
      args: { action: 'create', slug: '@rw_grp', members: [{ bot_id: coderBot.bot.bot_id, role: 'lead' }] },
      workspacePaths: [workspaceDir],
    }));
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_grp_sub', toolName: 'pod_submit',
        args: { group_id: grp.group.group_id, mode: 'independent', prompt: 'grp rw', write_policy: 'workspace_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );
    await assert.rejects(
      async () => mcp.call('group_send', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_grp_send', toolName: 'pod_send',
        args: { group_id: grp.group.group_id, message: '@coder_bot edit', write_policy: 'workspace_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );
    const grpRoTask = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_grp_ro', toolName: 'pod_submit',
      args: { group_id: grp.group.group_id, mode: 'independent', prompt: 'grp ro', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(grpRoTask.status, 'SUCCEEDED');
    await assert.rejects(
      async () => mcp.call('followup_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_grp_fu', toolName: 'pod_task',
        args: { action: 'followup', task_id: grpRoTask.task_id, prompt: 'elevate', write_policy: 'workspace_write' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_grp_thr_sub', toolName: 'pod_submit',
        args: {
          thread_id: grpRoTask.thread_id,
          mode: 'single',
          members: ['@coder_bot'],
          prompt: 'sneak rw into group thread',
          write_policy: 'workspace_write',
          cwd: workspaceDir,
        },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FORBIDDEN_WRITE_POLICY'
    );

    // 4. Overlapping exclusive workspace write lock (exact dir + child subdir blocked, readonly allowed, cancel releases!)
    const slowRw = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_1', toolName: 'pod_submit',
      args: {
        prompt: '__SLEEP_MOCK_RW_MS=3000__ __MOCK_WRITE_FILE=partial_before_cancel.txt__ slow edit',
        members: ['@mock_rw'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: workspaceDir,
        wait_seconds: 0,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(slowRw.status, 'RUNNING');

    // Exact same workspace -> WORKSPACE_WRITE_BUSY!
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_dup', toolName: 'pod_submit',
        args: { prompt: 'collide same', members: ['@coder_bot'], mode: 'single', write_policy: 'workspace_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'WORKSPACE_WRITE_BUSY'
    );
    // Child subdirectory -> WORKSPACE_WRITE_BUSY!
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_sub', toolName: 'pod_submit',
        args: { prompt: 'collide child', members: ['@coder_bot'], mode: 'single', write_policy: 'workspace_write', cwd: subDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'WORKSPACE_WRITE_BUSY'
    );
    // Concurrent readonly task on same workspace -> ALLOWED!
    const concRo = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_ro_ok', toolName: 'pod_submit',
      args: { prompt: 'concurrent ro review', members: ['@mock'], mode: 'independent', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(concRo.status, 'SUCCEEDED');

    // Cancel slow RW task -> lock released & workspace_changes captured with preserved dirty_before_run baseline!
    const cancelledRw = await mcp.call('cancel_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_cancel', toolName: 'pod_task',
      args: { action: 'cancel', task_id: slowRw.task_id },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(cancelledRw.status, 'CANCELLED');
    assert.equal(cancelledRw.workspace_changes?.capture_status, 'ok');
    assert.equal(cancelledRw.workspace_changes?.is_git_repo, true);
    assert.equal(cancelledRw.workspace_changes?.dirty_before_run, false, 'Cancel must preserve persisted pre-run clean baseline');

    // Reverse overlapping lock check: child subDir active -> parent workspaceDir MUST ALSO fail WORKSPACE_WRITE_BUSY!
    const slowSubRw = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_child_active', toolName: 'pod_submit',
      args: {
        prompt: '__SLEEP_MOCK_RW_MS=3000__ child active',
        members: ['@mock_rw'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: subDir,
        wait_seconds: 0,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(slowSubRw.status, 'RUNNING');
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_parent_collide', toolName: 'pod_submit',
        args: { prompt: 'collide parent', members: ['@coder_bot'], mode: 'single', write_policy: 'workspace_write', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'WORKSPACE_WRITE_BUSY'
    );
    await mcp.call('cancel_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_child_cancel', toolName: 'pod_task',
      args: { action: 'cancel', task_id: slowSubRw.task_id },
      workspacePaths: [workspaceDir],
    }));

    // 5. Fixed-session iterative coding:
    //    5a) RW (Turn 1) -> RO default followup (Turn 2) -> RW followup (Turn 3) with tracked-file leading-space status check
    //        AND dirty_before_run baseline attribution + per-turn runtime policy prompt synchronization!
    const t1Rw = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_t1', toolName: 'pod_submit',
      args: {
        prompt: '__MOCK_WRITE_FILE=hello.txt__ build feature 1 modifying tracked hello.txt',
        members: ['@coder_bot'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: workspaceDir,
        idempotency_key: 'idem_rw_t1',
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t1Rw.status, 'SUCCEEDED');
    assert.equal(t1Rw.write_policy, 'workspace_write');
    assert.equal(t1Rw.workspace_changes?.capture_status, 'ok');
    assert.equal(t1Rw.workspace_changes?.is_git_repo, true);
    assert.equal(t1Rw.workspace_changes?.dirty_before_run, false);
    // P1-03: Leading space in porcelain status (' M hello.txt') MUST NOT be stripped by .trim()!
    assert.equal(t1Rw.workspace_changes?.status_short.startsWith(' M hello.txt'), true, `Leading porcelain space lost: ${JSON.stringify(t1Rw.workspace_changes?.status_short)}`);
    assert.equal(t1Rw.workspace_changes?.changed_paths_since_baseline.includes('hello.txt'), true);
    assert.equal(t1Rw.workspace_changes?.diff_stat.includes('hello.txt'), true);
    const fixedSessionUuid = t1Rw.runs[0].provider_session_id;
    assert.ok(fixedSessionUuid);

    // Idempotency conflict if write_policy differs on same key!
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_t1_idem_conflict', toolName: 'pod_submit',
        args: {
          prompt: '__MOCK_WRITE_FILE=hello.txt__ build feature 1 modifying tracked hello.txt',
          members: ['@coder_bot'],
          mode: 'single',
          write_policy: 'readonly',
          cwd: workspaceDir,
          idempotency_key: 'idem_rw_t1',
        },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'IDEMPOTENCY_CONFLICT'
    );

    // Turn 2: Followup WITHOUT write_policy -> defaults strictly to readonly on SAME session + receives readonly runtime policy!
    const t2Ro = await mcp.call('followup_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_t2_ro', toolName: 'pod_task',
      args: { action: 'followup', task_id: t1Rw.task_id, prompt: '__ECHO_PREAMBLE__ __MOCK_WRITE_FILE=blocked_t2.txt__ explain changes', wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t2Ro.status, 'SUCCEEDED');
    assert.equal(t2Ro.write_policy, 'readonly');
    assert.equal(t2Ro.runs[0].provider_session_id, fixedSessionUuid, 'Followup must resume exact same session UUID');
    assert.equal(existsSync(join(workspaceDir, 'blocked_t2.txt')), false, 'Default followup must remain readonly');
    assert.equal(t2Ro.runs[0].result_preview.includes('write_denied=readonly'), true);
    assert.equal(t2Ro.runs[0].result_preview.includes('RUNTIME TURN POLICY: write_policy="readonly"'), true, 'Resumed RO turn must receive explicit readonly runtime policy header');

    // Turn 3: Followup WITH explicit write_policy="workspace_write" -> resumes SAME session, sees dirty_before_run=true, and attributes ONLY feature_t3.txt!
    const t3Rw = await mcp.call('followup_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_t3_rw', toolName: 'pod_task',
      args: {
        action: 'followup',
        task_id: t2Ro.task_id,
        prompt: '__ECHO_PREAMBLE__ __MOCK_WRITE_FILE=feature_t3.txt__ address review fixes',
        write_policy: 'workspace_write',
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t3Rw.status, 'SUCCEEDED');
    assert.equal(t3Rw.write_policy, 'workspace_write');
    assert.equal(t3Rw.runs[0].provider_session_id, fixedSessionUuid, 'Turn 3 RW followup must resume exact same fixed Coder session');
    assert.equal(t3Rw.runs[0].result_preview.includes('RUNTIME TURN POLICY: write_policy="workspace_write"'), true, 'Resumed RW turn must receive explicit workspace_write runtime policy header');
    assert.equal(existsSync(join(workspaceDir, 'feature_t3.txt')), true);
    assert.equal(t3Rw.workspace_changes?.dirty_before_run, true, 'Turn 3 started with dirty README.md');
    assert.deepEqual(t3Rw.workspace_changes?.changed_paths_since_baseline, ['feature_t3.txt'], 'Baseline attribution must isolate feature_t3.txt from pre-existing dirty README.md');

    // 5b) RO-first -> RW-second fixed session transition (P2-01)!
    const roFirst = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'ro_first_t1', toolName: 'pod_submit',
      args: {
        prompt: '__ECHO_PREAMBLE__ inspect repo readonly first',
        members: ['@coder_bot'],
        mode: 'single',
        cwd: workspaceDir,
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(roFirst.status, 'SUCCEEDED');
    assert.equal(roFirst.write_policy, 'readonly');
    const roFirstUuid = roFirst.runs[0].provider_session_id;
    const rwSecond = await mcp.call('followup_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'ro_first_t2_rw', toolName: 'pod_task',
      args: {
        action: 'followup',
        task_id: roFirst.task_id,
        prompt: '__ECHO_PREAMBLE__ __MOCK_WRITE_FILE=after_ro_first.txt__ now implement edit',
        write_policy: 'workspace_write',
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(rwSecond.status, 'SUCCEEDED');
    assert.equal(rwSecond.write_policy, 'workspace_write');
    assert.equal(rwSecond.runs[0].provider_session_id, roFirstUuid, 'RO->RW must resume exact same fixed session UUID');
    assert.equal(rwSecond.runs[0].result_preview.includes('RUNTIME TURN POLICY: write_policy="workspace_write"'), true, 'RO->RW must synchronize runtime policy header to workspace_write');
    assert.equal(existsSync(join(workspaceDir, 'after_ro_first.txt')), true);

    // 5c) P2-01 Group chat isolation: RW-capable @coder_bot resuming inside a readonly Group chat MUST NOT receive [RUNTIME TURN POLICY:]!
    const grpChat1 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_grp_chat_t1', toolName: 'pod_send',
      args: { group_id: grp.group.group_id, message: '@coder_bot group chat turn 1', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(grpChat1.status, 'SUCCEEDED');
    const grpChat2 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_grp_chat_t2', toolName: 'pod_send',
      args: { group_id: grp.group.group_id, thread_id: grpChat1.thread_id, message: '@coder_bot __ECHO_PREAMBLE__ group chat turn 2', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(grpChat2.status, 'SUCCEEDED');
    assert.equal(grpChat2.runs[0].provider_session_id, grpChat1.runs[0].provider_session_id, 'Group chat Turn 2 must resume same session');
    assert.equal(
      grpChat2.runs[0].result_preview.includes('RUNTIME TURN POLICY:'),
      false,
      'Readonly Group chat thread MUST NOT receive RUNTIME TURN POLICY header even for RW-capable Bot!'
    );

    // 6. system_delivery window blocks workspace_write too!
    await admin.call('mark_system_delivery', { conversation_id: 'conv-a', ttl_ms: 5000 });
    const sysBlocked = await runHookSubprocess(
      {
        conversationId: 'conv-a',
        workspacePaths: [workspaceDir],
        toolCall: {
          id: 'rw_sys_block',
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agent-pod_hub',
            ToolName: 'pod_submit',
            Arguments: { prompt: 'sys', members: ['@coder_bot'], write_policy: 'workspace_write', cwd: workspaceDir },
          },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(sysBlocked.parsed?.decision, 'deny');

    // 7. Executable DOM tests for BOTH Workbench AND Task Card (P2-03: RW badge, dirty_before_run, status+diff, timeout/error, empty summary, Unicode & XSS safety!)
    const wbHtml = renderWorkbenchHtml();
    const tcHtml = renderTaskCardHtml();
    const makeEl = (tag) => ({
      tag, className: '', style: {}, dataset: {}, children: [],
      _text: '',
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      appendChild(ch) { this.children.push(ch); return ch; },
      addEventListener(ev, fn) { this[`_on_${ev}`] = fn; },
      classList: { add() {}, remove() {}, toggle() {} },
    });

    // 7a. Workbench DOM execution with real overview + synthetic capture_status/XSS/truncation cases
    const ov = await admin.call('workbench_overview', {});
    const wbScriptMatch = wbHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(wbScriptMatch);
    const viewEl = makeEl('div');
    const metaEl = makeEl('span');
    const tabButtons = ['tasks', 'threads', 'bots', 'items', 'inbox'].map((t) => {
      const b = makeEl('button'); b.dataset.tab = t; return b;
    });
    const wbListeners = [];
    const parentWin = { postMessage() {} };
    vm.runInNewContext(wbScriptMatch[1], {
      window: { parent: parentWin, addEventListener(t, fn) { if (t === 'message') wbListeners.push(fn); } },
      document: {
        documentElement: { style: { setProperty() {} } },
        getElementById(id) { return id === 'view' ? viewEl : (id === 'hub-meta' ? metaEl : makeEl('div')); },
        querySelectorAll(sel) { return sel === '.tab' ? tabButtons : []; },
        createElement: makeEl,
      },
      setTimeout, clearTimeout,
    });
    wbListeners[0]({ source: parentWin, origin: 'https://host.local', data: { jsonrpc: '2.0', id: 1, result: {} } });
    wbListeners[0]({ source: parentWin, origin: 'https://host.local', data: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: ov } } });
    assert.equal(viewEl.textContent.includes('[RW]'), true, 'Workbench tasks tab must render [RW] badge');
    assert.equal(viewEl.textContent.includes('运行前工作区已有未提交变更'), true, 'Workbench must warn when dirty_before_run=true');
    assert.equal(viewEl.textContent.includes('本轮变更路径:'), true, 'Workbench must show changed_paths_since_baseline');

    // Symmetrical Workbench DOM assertions (P2-03): dirty + BOTH status & diff (even when status is long!) + truncation + attribution_complete=false + Unicode🔥 + visible <script> XSS, timeout, and empty summary!
    const longUnicodeStatus = ' M <script>alert(1)</script>' + '中文🔥'.repeat(80) + '.txt';
    wbListeners[0]({
      source: parentWin, origin: 'https://host.local',
      data: {
        jsonrpc: '2.0', method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            hub_pid: 1,
            recent_tasks: [
              {
                task_id: 'tsk_wb_1', status: 'SUCCEEDED', mode: 'single', write_policy: 'workspace_write',
                runs: [{ run_id: 'r1', bot_slug: '@codex', stage: 'succeeded', tool_call_count: 1, elapsed_ms: 500, result_preview: 'ok' }],
                workspace_changes: {
                  capture_status: 'ok', is_git_repo: true, dirty_before_run: true,
                  changed_paths_since_baseline: ['中文🔥.txt'], changed_paths_truncated: true,
                  attribution_complete: false,
                  status_short: longUnicodeStatus, status_short_truncated: true,
                  diff_stat: ' 中文🔥.txt | 3 +++', diff_stat_truncated: false,
                },
              },
              {
                task_id: 'tsk_wb_2', status: 'SUCCEEDED', mode: 'single', write_policy: 'workspace_write',
                runs: [],
                workspace_changes: { capture_status: 'timeout', capture_error: 'Git capture exceeded 3000ms budget', is_git_repo: null },
              },
              {
                task_id: 'tsk_wb_3', status: 'SUCCEEDED', mode: 'single', write_policy: 'workspace_write',
                runs: [],
                workspace_changes: { capture_status: 'ok', is_git_repo: true, dirty_before_run: false, status_short: '', diff_stat: '' },
              },
            ],
            bots: ov.bots,
          },
        },
      },
    });
    assert.equal(viewEl.textContent.includes('--- git status ---'), true, 'Workbench must render git status block');
    assert.equal(viewEl.textContent.includes('--- git diff --stat ---'), true, 'Workbench must render git diff block even when status_short is long');
    assert.equal(viewEl.textContent.includes('中文🔥.txt | 3 +++'), true, 'Workbench must not starve diff_stat');
    assert.equal(viewEl.textContent.includes('[status已截断]'), true, 'Workbench must show status truncation notice');
    assert.equal(viewEl.textContent.includes('[归因已截断]'), true, 'Workbench must show attribution truncation notice');
    assert.equal(viewEl.textContent.includes('归因不完整'), true, 'Workbench must warn when attribution_complete=false');
    assert.equal(viewEl.textContent.includes('RW摘要采集状态: timeout'), true, 'Workbench must render timeout capture error');
    assert.equal(viewEl.textContent.includes('工作区无未提交变更'), true, 'Workbench must render clean empty summary');
    const hasTagDeep = (el, tagName) =>
      el.tag === tagName || (Array.isArray(el.children) && el.children.some((ch) => hasTagDeep(ch, tagName)));
    assert.equal(viewEl.textContent.includes('<script>alert(1)</script>'), true, 'Workbench must visibly render literal <script> text inside cap window');
    assert.equal(hasTagDeep(viewEl, 'script'), false, 'Workbench XSS payload must remain textContent across full DOM subtree');
    // Verify Unicode surrogate pairs (🔥) were NOT split when capping code points!
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(viewEl.textContent), false, 'Workbench capCodePoints must never split surrogate pairs');

    tabButtons.find((b) => b.dataset.tab === 'bots')._on_click();
    assert.equal(viewEl.textContent.includes('权限上限=workspace_write'), true, 'Workbench bots tab must render write_policy_max');

    // 7b. Task Card DOM execution covering: RW + dirty + status+diff + Unicode/XSS, timeout error, and empty summary!
    const tcScriptMatch = tcHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(tcScriptMatch);
    const tcElements = {
      'task-id': makeEl('span'),
      'rw-pill': makeEl('span'),
      'status-pill': makeEl('span'),
      'runs': makeEl('div'),
    };
    const tcListeners = [];
    vm.runInNewContext(tcScriptMatch[1], {
      window: { parent: parentWin, addEventListener(t, fn) { if (t === 'message') tcListeners.push(fn); } },
      document: {
        documentElement: { style: { setProperty() {} } },
        getElementById(id) { return tcElements[id] || makeEl('div'); },
        createElement: makeEl,
      },
      setInterval, clearInterval, setTimeout, clearTimeout,
    });
    tcListeners[0]({ source: parentWin, origin: 'https://host.local', data: { jsonrpc: '2.0', id: 1, result: {} } });
    // Case 1: RW task with dirty_before_run, both status+diff, truncation, Unicode, and literal <script> payload (must stay textContent!)
    tcListeners[0]({
      source: parentWin, origin: 'https://host.local',
      data: {
        jsonrpc: '2.0', method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            task_id: 'tsk_ui_1', status: 'SUCCEEDED', write_policy: 'workspace_write',
            runs: [{ bot_slug: '@codex', provider: 'codex', stage: 'succeeded', tool_call_count: 1, elapsed_ms: 1200, result_preview: 'ok' }],
            workspace_changes: {
              capture_status: 'ok', is_git_repo: true, dirty_before_run: true,
              changed_paths_since_baseline: ['中文🔥.txt'], changed_paths_truncated: true,
              attribution_complete: false,
              status_short: ' M <script>alert(1)</script>中文🔥.txt', status_short_truncated: true,
              diff_stat: ' 中文🔥.txt | 2 ++', diff_stat_truncated: false,
            },
          },
        },
      },
    });
    assert.equal(tcElements['rw-pill'].style.display, 'inline-block');
    assert.equal(tcElements.runs.textContent.includes('运行前工作区已有未提交变更'), true);
    assert.equal(tcElements.runs.textContent.includes('--- git status ---'), true);
    assert.equal(tcElements.runs.textContent.includes('--- git diff --stat ---'), true);
    assert.equal(tcElements.runs.textContent.includes('[status 已截断]'), true);
    assert.equal(tcElements.runs.textContent.includes('[归因已截断]'), true);
    assert.equal(tcElements.runs.textContent.includes('归因不完整'), true);
    assert.equal(tcElements.runs.textContent.includes('<script>alert(1)</script>中文🔥.txt'), true);
    assert.equal(hasTagDeep(tcElements.runs, 'script'), false, 'XSS payload must stay textContent across full DOM subtree');
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(tcElements.runs.textContent), false, 'Task Card must never contain unpaired Unicode surrogates');

    // Case 2: Timeout capture failure rendered clearly (never mislabeled as non-git!)
    tcListeners[0]({
      source: parentWin, origin: 'https://host.local',
      data: {
        jsonrpc: '2.0', method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            task_id: 'tsk_ui_2', status: 'SUCCEEDED', write_policy: 'workspace_write',
            runs: [],
            workspace_changes: { capture_status: 'timeout', capture_error: 'Git capture exceeded 3000ms budget', is_git_repo: null },
          },
        },
      },
    });
    assert.equal(tcElements.runs.textContent.includes('采集状态: timeout'), true);

    // Case 3: Clean empty summary on ok repo
    tcListeners[0]({
      source: parentWin, origin: 'https://host.local',
      data: {
        jsonrpc: '2.0', method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            task_id: 'tsk_ui_3', status: 'SUCCEEDED', write_policy: 'workspace_write',
            runs: [],
            workspace_changes: { capture_status: 'ok', is_git_repo: true, dirty_before_run: false, status_short: '', diff_stat: '' },
          },
        },
      },
    });
    assert.equal(tcElements.runs.textContent.includes('工作区无未提交变更'), true);
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P3.2-1b (Phase 3.2.1 Resilience): Persistent workspace quarantine across multiple restarts, rwTmpRoot failure convergence, Git capture error semantics (not_git/error/overflow/timeout/truncated), and v13->v15 + scoped_write downgrade migration', async () => {
  const baseDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-pod-p321-res-')));
  let decoyProc = null;
  try {
    // 1. rwTmpRoot allocation failure MUST converge cleanly via #failRunOnStartupError and release all locks (P1-02)!
    const tmpFailData = join(baseDir, 'tmpfail_data');
    const tmpFailWork = join(baseDir, 'tmpfail_work');
    const blockingFileAsRwTmpRoot = join(baseDir, 'not_a_dir_rw_tmp');
    mkdirSync(tmpFailWork, { recursive: true });
    initGitRepo(tmpFailWork);
    writeFileSync(blockingFileAsRwTmpRoot, 'FILE_BLOCKING_MKDIR\n');

    const hubTmpFail = new AgentPodHub({ dataDir: tmpFailData, enableTestMock: true, rwTmpRoot: blockingFileAsRwTmpRoot });
    await hubTmpFail.start();
    try {
      const adminTf = new HubRpcClient({ dataDir: tmpFailData, role: 'admin' });
      // Seed a fixed session first so the rwTmpRoot failure exercises releasing write, provider session, AND turn locks!
      const seedTf = await adminTf.call('submit_task', {
        prompt: 'seed ro session before rwTmpRoot failure',
        members: ['@mock_rw'],
        mode: 'single',
        cwd: tmpFailWork,
        wait_seconds: 10,
      });
      assert.equal(seedTf.status, 'SUCCEEDED');
      assert.ok(seedTf.runs[0].provider_session_id);
      const failedRw = await adminTf.call('followup_task', {
        task_id: seedTf.task_id,
        prompt: '__MOCK_WRITE_FILE=x.txt__ fail tmp alloc',
        write_policy: 'workspace_write',
        wait_seconds: 10,
      });
      assert.equal(failedRw.status, 'FAILED', 'rwTmpRoot allocation failure MUST converge to FAILED');
      assert.match(failedRw.runs[0].error_message || '', /Supervisor startup error/);
      assert.equal(hubTmpFail.activeWorkspaceWriteLocks.size, 0, 'Workspace write lock MUST be released on rwTmpRoot failure');
      assert.equal(hubTmpFail.activeProviderSessions.size, 0, 'Provider session lock MUST be released on rwTmpRoot failure');
      assert.equal(hubTmpFail.activeThreadBotTurns.size, 0, 'Thread turn lock MUST be released on rwTmpRoot failure');
      // Subsequent readonly task MUST succeed cleanly!
      const afterFailRo = await adminTf.call('submit_task', {
        prompt: 'ro after tmp fail',
        members: ['@mock_rw'],
        mode: 'single',
        cwd: tmpFailWork,
        wait_seconds: 10,
      });
      assert.equal(afterFailRo.status, 'SUCCEEDED');
    } finally {
      await hubTmpFail.stop();
    }

    // 2. Git capture reliability & distinct error codes (P1-03 & P1-04): not_git, error, overflow, timeout, display truncation!
    const gitTestWork = join(baseDir, 'git_work');
    const nonGitWork = join(baseDir, 'nongit_work');
    mkdirSync(gitTestWork, { recursive: true });
    mkdirSync(nonGitWork, { recursive: true });
    initGitRepo(gitTestWork);
    for (let i = 0; i < 16; i += 1) {
      writeFileSync(join(gitTestWork, `extra_long_filename_${i}.txt`), `line ${i}\n`);
    }

    const runGitCase = async (label, cwdTarget, gitCaptureOptions) => {
      const d = join(baseDir, `git_data_${label}`);
      const h = new AgentPodHub({ dataDir: d, enableTestMock: true, gitCaptureOptions });
      await h.start();
      try {
        const adm = new HubRpcClient({ dataDir: d, role: 'admin' });
        return await adm.call('submit_task', {
          prompt: 'noop rw check',
          members: ['@mock_rw'],
          mode: 'single',
          write_policy: 'workspace_write',
          cwd: cwdTarget,
          wait_seconds: 15,
        });
      } finally {
        await h.stop();
      }
    };

    const resNonGit = await runGitCase('nongit', nonGitWork, {});
    assert.equal(resNonGit.workspace_changes?.capture_status, 'not_git');
    assert.equal(resNonGit.workspace_changes?.is_git_repo, false);

    const resMissingBin = await runGitCase('err', gitTestWork, { gitBin: '/nonexistent/agent-pod-git' });
    assert.equal(resMissingBin.workspace_changes?.capture_status, 'error');
    assert.equal(resMissingBin.workspace_changes?.is_git_repo, null, 'Git error MUST NOT masquerade as is_git_repo=false');
    assert.ok(resMissingBin.workspace_changes?.capture_error);

    const resOverflow = await runGitCase('ovf', gitTestWork, { statusMaxBuffer: 256 });
    assert.equal(resOverflow.workspace_changes?.capture_status, 'overflow');
    assert.equal(resOverflow.workspace_changes?.is_git_repo, null);

    const resTruncated = await runGitCase('trunc', gitTestWork, { statusDisplayByteCap: 64 });
    assert.equal(resTruncated.workspace_changes?.capture_status, 'ok');
    assert.equal(resTruncated.workspace_changes?.status_short_truncated, true, 'Display truncation flag MUST be preserved');

    const slowGitScript = join(baseDir, 'slow_git.sh');
    writeFileSync(slowGitScript, '#!/bin/sh\n/bin/sleep 2\n', { mode: 0o755 });
    chmodSync(slowGitScript, 0o755);
    const resTimeout = await runGitCase('to', gitTestWork, { gitBin: slowGitScript, totalBudgetMs: 120 });
    assert.equal(resTimeout.workspace_changes?.capture_status, 'timeout');
    assert.equal(resTimeout.workspace_changes?.is_git_repo, null);

    // 2b. P1-R02: Unambiguous `-z` parsing for literal `'a -> b.txt'`, same-size content edit detection, and explicit non-silent attribution truncation!
    const gitEdgeWork = join(baseDir, 'git_edge_work');
    mkdirSync(gitEdgeWork, { recursive: true });
    initGitRepo(gitEdgeWork);
    // Pre-existing dirty file with exact 8-byte content `'AAAAAAAA'`
    writeFileSync(join(gitEdgeWork, 'hello.txt'), 'AAAAAAAA');
    const gitEdgeData = join(baseDir, 'git_edge_data');
    const hubGitEdge = new AgentPodHub({ dataDir: gitEdgeData, enableTestMock: true });
    await hubGitEdge.start();
    try {
      const admEdge = new HubRpcClient({ dataDir: gitEdgeData, role: 'admin' });
      // Create a literal filename containing ' -> ' during a workspace_write run AND verify same-size edit on hello.txt!
      const arrowRun = await admEdge.call('submit_task', {
        prompt: '__SLEEP_MOCK_RW_MS=400__ arrow and same-size edit',
        members: ['@mock_rw'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: gitEdgeWork,
        wait_seconds: 0,
      });
      await new Promise((r) => setTimeout(r, 80));
      // Simulate edits inside the running RW window: literal 'a -> b.txt' AND same-byte-size edit to hello.txt!
      writeFileSync(join(gitEdgeWork, 'a -> b.txt'), 'arrow filename\n');
      writeFileSync(join(gitEdgeWork, 'hello.txt'), 'BBBBBBBB'); // exact same 8 bytes!
      const doneArrow = await admEdge.call('read_task', { task_id: arrowRun.task_id, wait_seconds: 15 });
      assert.equal(doneArrow.status, 'SUCCEEDED');
      assert.equal(doneArrow.workspace_changes?.capture_status, 'ok');
      assert.equal(doneArrow.workspace_changes?.attribution_complete, true);
      assert.equal(
        doneArrow.workspace_changes?.changed_paths_since_baseline.includes('a -> b.txt'),
        true,
        `Literal 'a -> b.txt' must parse unambiguously via -z: ${JSON.stringify(doneArrow.workspace_changes?.changed_paths_since_baseline)}`
      );
      assert.equal(
        doneArrow.workspace_changes?.changed_paths_since_baseline.includes('hello.txt'),
        true,
        'Same-size edit to already-dirty hello.txt MUST be detected via async content digest!'
      );
    } finally {
      await hubGitEdge.stop();
    }

    // Explicit non-silent attribution truncation:
    //  a) Entry scan truncation
    const resAttrTrunc = await runGitCase('attr_trunc', gitTestWork, { maxTrackedEntries: 2, maxChangedPaths: 1 });
    assert.equal(resAttrTrunc.workspace_changes?.capture_status, 'ok');
    assert.equal(resAttrTrunc.workspace_changes?.current_entries_truncated, true, 'Truncated entry scan MUST be reported explicitly');
    assert.equal(resAttrTrunc.workspace_changes?.current_total_entries >= 16, true);
    assert.equal(resAttrTrunc.workspace_changes?.attribution_complete, false, 'Truncated attribution MUST set attribution_complete=false');

    //  b) Subdirectory workspace (`packages/sub`) path-root accuracy, unreadable file attribution degradation, AND independent `changed_paths_truncated`!
    const subRepoRoot = join(baseDir, 'sub_repo_root');
    const subPkgDir = join(subRepoRoot, 'packages', 'sub');
    mkdirSync(subPkgDir, { recursive: true });
    initGitRepo(subRepoRoot);
    const subTracked = join(subPkgDir, 'mod.txt');
    writeFileSync(subTracked, '11111111');
    execFileSync('git', ['add', 'packages/sub/mod.txt'], { cwd: subRepoRoot });
    execFileSync('git', ['commit', '-q', '-m', 'add sub mod'], { cwd: subRepoRoot });
    // Pre-existing dirty edit of exact 8 bytes in subdirectory workspace
    writeFileSync(subTracked, '22222222');

    const subData = join(baseDir, 'sub_repo_data');
    const hubSub = new AgentPodHub({ dataDir: subData, enableTestMock: true, gitCaptureOptions: { maxTrackedEntries: 50, maxChangedPaths: 1 } });
    await hubSub.start();
    const unreadableFile = join(subPkgDir, 'no_read.txt');
    try {
      const admSub = new HubRpcClient({ dataDir: subData, role: 'admin' });
      // Case 1: Subdirectory workspace same-size edit on already-dirty file -> exact repo-root relative path detected!
      const subRun1 = await admSub.call('submit_task', {
        prompt: '__SLEEP_MOCK_RW_MS=250__ subdir same-size edit',
        members: ['@mock_rw'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: subPkgDir,
        wait_seconds: 0,
      });
      await new Promise((r) => setTimeout(r, 90));
      writeFileSync(subTracked, '33333333'); // exact same 8 bytes!
      const doneSub1 = await admSub.call('read_task', { task_id: subRun1.task_id, wait_seconds: 15 });
      assert.equal(doneSub1.status, 'SUCCEEDED');
      assert.equal(doneSub1.workspace_changes?.capture_status, 'ok');
      assert.equal(doneSub1.workspace_changes?.changed_paths_since_baseline.includes('packages/sub/mod.txt'), true, 'Subdirectory cwd MUST resolve repo-root relative porcelain paths!');
      assert.equal(doneSub1.workspace_changes?.attribution_complete, true);

      // Case 2: Independent `changed_paths_truncated` (entries NOT truncated, but 3 changed files > maxChangedPaths=1!)
      const subRun2 = await admSub.call('submit_task', {
        prompt: '__SLEEP_MOCK_RW_MS=250__ multi changed paths',
        members: ['@mock_rw'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: subPkgDir,
        wait_seconds: 0,
      });
      await new Promise((r) => setTimeout(r, 90));
      writeFileSync(join(subPkgDir, 'c1.txt'), '1\n');
      writeFileSync(join(subPkgDir, 'c2.txt'), '2\n');
      writeFileSync(join(subPkgDir, 'c3.txt'), '3\n');
      const doneSub2 = await admSub.call('read_task', { task_id: subRun2.task_id, wait_seconds: 15 });
      assert.equal(doneSub2.workspace_changes?.current_entries_truncated, false);
      assert.equal(doneSub2.workspace_changes?.baseline_entries_truncated, false);
      assert.equal(doneSub2.workspace_changes?.changed_paths_truncated, true, 'Independent changed_paths_truncated MUST be true');
      assert.equal(doneSub2.workspace_changes?.changed_paths_total, 3);
      assert.equal(doneSub2.workspace_changes?.changed_paths_since_baseline.length, 1);
      assert.equal(doneSub2.workspace_changes?.attribution_complete, false);

      // Case 3: Unreadable (chmod 0o000) file MUST set unreadable_entries_count >= 1 AND attribution_complete = false (NEVER fake complete!)
      writeFileSync(unreadableFile, 'secret\n');
      chmodSync(unreadableFile, 0o000);
      const doneUnreadable = await admSub.call('submit_task', {
        prompt: 'noop with unreadable file',
        members: ['@mock_rw'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: subPkgDir,
        wait_seconds: 15,
      });
      assert.equal(doneUnreadable.workspace_changes?.capture_status, 'ok');
      assert.equal(doneUnreadable.workspace_changes?.unreadable_entries_count >= 1, true, 'Unreadable file MUST increment unreadable_entries_count');
      assert.equal(doneUnreadable.workspace_changes?.attribution_complete, false, 'Unreadable file MUST degrade attribution_complete to false');
      chmodSync(unreadableFile, 0o600);
      rmSync(unreadableFile, { force: true });

      // Case 4: Large (>256 KiB) file MUST set sampled_large_entries_count >= 1 AND attribution_complete = false!
      const largeFile = join(subPkgDir, 'large_300k.bin');
      writeFileSync(largeFile, Buffer.alloc(300 * 1024, 0x41));
      const doneLarge = await admSub.call('submit_task', {
        prompt: 'noop with >256KiB file',
        members: ['@mock_rw'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: subPkgDir,
        wait_seconds: 15,
      });
      assert.equal(doneLarge.workspace_changes?.capture_status, 'ok');
      assert.equal(doneLarge.workspace_changes?.sampled_large_entries_count >= 1, true, '>256KiB file MUST increment sampled_large_entries_count');
      assert.equal(doneLarge.workspace_changes?.attribution_complete, false, 'Sampled >256KiB file MUST degrade attribution_complete to false');
    } finally {
      try { chmodSync(unreadableFile, 0o600); } catch {}
      await hubSub.stop();
    }

    // 2c. P1-R01 (Phase 3.2.4): Truly deterministic barrier-synchronized 3-way cancel/close/baseline-window verification
    //     on a RESUMED fixed session actively holding ALL 3 lock maps (write, provider session, thread turn)!
    const makeDeferred = () => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      return { promise, resolve };
    };
    let capturePhaseHandler = null;
    let launchAbortedHandler = null;
    const raceData = join(baseDir, 'race_data');
    const raceWork = join(baseDir, 'race_work');
    mkdirSync(raceWork, { recursive: true });
    initGitRepo(raceWork);
    const hubRace = new AgentPodHub({
      dataDir: raceData,
      enableTestMock: true,
      gitCaptureOptions: {
        onCapturePhase: async (info) => {
          if (capturePhaseHandler) await capturePhaseHandler(info);
        },
        onLaunchAborted: (info) => {
          if (launchAbortedHandler) launchAbortedHandler(info);
        },
      },
    });
    await hubRace.start();
    try {
      const admRace = new HubRpcClient({ dataDir: raceData, role: 'admin' });
      const assertAllRaceResourcesZero = (label) => {
        assert.equal(hubRace.activeWorkspaceWriteLocks.size, 0, `${label}: activeWorkspaceWriteLocks must be 0`);
        assert.equal(hubRace.activeProviderSessions.size, 0, `${label}: activeProviderSessions must be 0`);
        assert.equal(hubRace.activeThreadBotTurns.size, 0, `${label}: activeThreadBotTurns must be 0`);
        assert.equal(hubRace.pendingRunReservations.size, 0, `${label}: pendingRunReservations must be 0`);
        assert.equal(hubRace.activeSupervisors.size, 0, `${label}: activeSupervisors must be 0`);
        assert.equal(hubRace.runFinalizerChains.size, 0, `${label}: runFinalizerChains must be 0`);
      };

      // Seed a fixed persistent session UUID on @mock_rw so Cases A/B/C ALL resume & acquire `activeProviderSessions`!
      const seedFixed = await admRace.call('submit_task', {
        prompt: 'seed fixed session for deterministic race tests',
        members: ['@mock_rw'],
        mode: 'single',
        cwd: raceWork,
        wait_seconds: 15,
      });
      assert.equal(seedFixed.status, 'SUCCEEDED');
      const seededSessionUuid = seedFixed.runs[0].provider_session_id;
      assert.ok(seededSessionUuid);
      assertAllRaceResourcesZero('after_seed');

      // Deterministic Case A: Cancel WHILE paused at pre-run baseline barrier (run strictly SPAWNING, holding all 3 lock maps!)
      const baseEntered = makeDeferred();
      const baseRelease = makeDeferred();
      const launchAborted = makeDeferred();
      capturePhaseHandler = async ({ phase }) => {
        if (phase === 'baseline') {
          baseEntered.resolve();
          await baseRelease.promise;
        }
      };
      launchAbortedHandler = (info) => launchAborted.resolve(info);
      const baseCancelSub = await admRace.call('followup_task', {
        task_id: seedFixed.task_id,
        prompt: '__MOCK_WRITE_FILE=never_written.txt__ cancel during baseline',
        write_policy: 'workspace_write',
        wait_seconds: 0,
      });
      await baseEntered.promise; // Synchronized barrier: baseline capture is DEFINITELY in progress!
      const baseRunPre = hubRace.db.prepare('SELECT status, supervisor_pid FROM task_runs WHERE task_id = ?').get(baseCancelSub.task_id);
      assert.equal(baseRunPre.status, 'SPAWNING', 'Case A precondition: run MUST be SPAWNING during baseline barrier');
      assert.equal(baseRunPre.supervisor_pid, null);
      assert.equal(hubRace.activeWorkspaceWriteLocks.size, 1, 'Case A precondition: workspace write lock held');
      assert.equal(hubRace.activeProviderSessions.size, 1, 'Case A precondition: provider session lock held');
      assert.equal(hubRace.activeThreadBotTurns.size, 1, 'Case A precondition: thread turn lock held');
      assert.equal(hubRace.pendingRunReservations.size, 1, 'Case A precondition: pendingRunReservation registered');

      // Cancel while baseline barrier is STILL held (post-cancel git capture proceeds without blocking!)
      const baseCancelled = await admRace.call('cancel_task', { task_id: baseCancelSub.task_id });
      assert.equal(baseCancelled.status, 'CANCELLED', 'Case A: cancel during baseline MUST return CANCELLED');
      assert.equal(baseCancelled.workspace_changes?.capture_status, 'ok');

      // Release baseline barrier and deterministically AWAIT the late #launchSupervisorForRun abort completion signal!
      capturePhaseHandler = null;
      baseRelease.resolve();
      const abortedInfo = await Promise.race([
        launchAborted.promise,
        new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for late launch abort signal')), 5000)),
      ]);
      launchAbortedHandler = null;
      assert.equal(abortedInfo.runId, baseCancelSub.runs[0].run_id, 'Case A: exact cancelled run MUST observe late launch abort');
      assert.equal(abortedInfo.status, 'CANCELLED', 'Case A: late launch MUST see CANCELLED status inside finalizer lock');
      const baseRunPost = hubRace.db.prepare('SELECT status, supervisor_pid FROM task_runs WHERE task_id = ?').get(baseCancelSub.task_id);
      assert.equal(baseRunPost.status, 'CANCELLED');
      assert.equal(baseRunPost.supervisor_pid, null, 'Case A: late launch after baseline MUST abort without spawning supervisor');
      assert.equal(existsSync(join(raceWork, 'never_written.txt')), false);
      assertAllRaceResourcesZero('case_A');

      // Deterministic Case B: Cancel WINS over active RUNNING resumed worker holding all 3 lock maps!
      const cancelWinSub = await admRace.call('followup_task', {
        task_id: seedFixed.task_id,
        prompt: '__SLEEP_MOCK_RW_MS=3000__ cancel wins running',
        write_policy: 'workspace_write',
        wait_seconds: 0,
      });
      const waitRunDeadline = Date.now() + 3000;
      let runRowB = null;
      while (Date.now() < waitRunDeadline) {
        runRowB = hubRace.db.prepare('SELECT status, supervisor_pid FROM task_runs WHERE task_id = ?').get(cancelWinSub.task_id);
        if (runRowB?.status === 'RUNNING' && runRowB.supervisor_pid) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(runRowB?.status, 'RUNNING', 'Case B precondition: run MUST strictly reach RUNNING before cancel');
      assert.ok(runRowB?.supervisor_pid, 'Case B precondition: supervisor_pid MUST be recorded before cancel');
      assert.equal(hubRace.activeWorkspaceWriteLocks.size, 1, 'Case B precondition: workspace write lock held');
      assert.equal(hubRace.activeProviderSessions.size, 1, 'Case B precondition: provider session lock held');
      assert.equal(hubRace.activeThreadBotTurns.size, 1, 'Case B precondition: thread turn lock held');

      const cancelWinRes = await admRace.call('cancel_task', { task_id: cancelWinSub.task_id });
      assert.equal(cancelWinRes.status, 'CANCELLED', 'Case B: cancel over RUNNING worker MUST return CANCELLED');
      assert.equal(cancelWinRes.workspace_changes?.capture_status, 'ok');
      await new Promise((r) => setTimeout(r, 120));
      assertAllRaceResourcesZero('case_B');

      // Deterministic Case C: Close WINS while concurrent cancel_task ACTUALLY arrives before task is terminal & blocks on #withRunFinalizerLock!
      const postEntered = makeDeferred();
      const postRelease = makeDeferred();
      capturePhaseHandler = async ({ phase }) => {
        if (phase === 'post_run') {
          postEntered.resolve();
          await postRelease.promise;
        }
      };
      const closeWinSub = await admRace.call('followup_task', {
        task_id: seedFixed.task_id,
        prompt: '__SLEEP_MOCK_RW_MS=40__ __MOCK_WRITE_FILE=close_wins_file.txt__ close wins over cancel',
        write_policy: 'workspace_write',
        wait_seconds: 0,
      });
      const closeWinRunId = closeWinSub.runs[0].run_id;
      await postEntered.promise; // Synchronized barrier: sup.on('close') is DEFINITELY holding #withRunFinalizerLock!
      // Prove task is NOT terminal yet & close holds all 3 locks + finalizer lock!
      assert.equal(hubRace.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(closeWinSub.task_id).status, 'RUNNING', 'Case C precondition: task MUST still be RUNNING while close is at post_run barrier');
      assert.equal(hubRace.runFinalizerChains.has(closeWinRunId), true, 'Case C precondition: close MUST hold runFinalizerChains');
      assert.equal(hubRace.activeWorkspaceWriteLocks.size, 1, 'Case C precondition: workspace write lock still held');
      assert.equal(hubRace.activeProviderSessions.size, 1, 'Case C precondition: provider session lock still held');
      assert.equal(hubRace.activeThreadBotTurns.size, 1, 'Case C precondition: thread turn lock still held');

      // Fire cancel_task NOW while close is paused inside #withRunFinalizerLock!
      let cancelSettledEarly = false;
      const cancelPromise = admRace.call('cancel_task', { task_id: closeWinSub.task_id }).then((r) => {
        cancelSettledEarly = true;
        return r;
      });
      // Wait deterministically until #performTaskCancellation writes its pre-lock cancel intent to SQLite!
      const intentDeadline = Date.now() + 2500;
      let sawCancelIntent = false;
      while (Date.now() < intentDeadline) {
        const tRow = hubRace.db.prepare('SELECT status, error_message FROM tasks WHERE task_id = ?').get(closeWinSub.task_id);
        if (tRow?.status === 'RUNNING' && tRow?.error_message === 'Cancelled by user or controller') {
          sawCancelIntent = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(sawCancelIntent, true, 'Case C proof: cancel_task MUST enter while task is RUNNING and write pre-lock cancel intent');
      assert.equal(cancelSettledEarly, false, 'Case C proof: cancel_task MUST stay blocked waiting on close finalizer lock!');

      // Release close's post_run barrier: close commits SUCCEEDED (clearing error_message!) & summary -> unblocked cancel_task no-ops!
      capturePhaseHandler = null;
      postRelease.resolve();
      const closeWinRes = await cancelPromise;
      assert.equal(closeWinRes.status, 'SUCCEEDED', 'Case C: winning close MUST settle SUCCEEDED over blocked cancel_task');
      assert.equal(closeWinRes.error_message, null, 'Case C: winning SUCCEEDED close MUST clear pre-lock cancel error_message');
      assert.equal(closeWinRes.workspace_changes?.capture_status, 'ok');
      assert.equal(closeWinRes.workspace_changes?.changed_paths_since_baseline.includes('close_wins_file.txt'), true, 'Case C: winning close summary MUST not be overwritten by blocked cancel_task');
      await new Promise((r) => setTimeout(r, 120));
      assertAllRaceResourcesZero('case_C');
    } finally {
      capturePhaseHandler = null;
      launchAbortedHandler = null;
      await hubRace.stop();
    }

    // 3. Persistent Workspace Quarantine across MULTIPLE Hub restarts + preserved runTmpDir (P0-01 & P1-01)!
    const qData = join(baseDir, 'quar_data');
    const qWork = join(baseDir, 'quar_work');
    const qSub = join(qWork, 'nested');
    mkdirSync(qSub, { recursive: true });
    initGitRepo(qWork);

    // Boot once to initialize v15 schema & paths cleanly, then stop
    const qInit = new AgentPodHub({ dataDir: qData, enableTestMock: true });
    await qInit.start();
    const qRwTmpRoot = qInit.rwTmpRoot;
    const qDbPath = qInit.paths.dbPath;
    const qRunsDir = qInit.paths.runsDir;
    await qInit.stop();

    // Spawn an unrelated detached decoy process (`sleep 60`) whose argv does NOT carry `--attempt-id=...`
    // so verifyWorkerPgidIdentity() returns UNVERIFIED -> fenceWorkerProcesses() returns unverifiedAlive=true!
    decoyProc = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
    const decoyPgid = decoyProc.pid;
    assert.ok(decoyPgid > 0);
    const lstartOut = execFileSync('/bin/ps', ['-p', String(decoyPgid), '-o', 'lstart='], { encoding: 'utf8' }).trim();

    const runIdQ = 'run_quar_test01';
    const attIdQ = 'att_quar_test01';
    const qRunDir = join(qRunsDir, runIdQ);
    mkdirSync(qRunDir, { recursive: true });
    mkdirSync(qRwTmpRoot, { recursive: true });
    const qTmpDir = realpathSync(mkdtempSync(join(qRwTmpRoot, `${runIdQ}_`)));
    const qTmpMarker = join(qTmpDir, 'preserved_marker.txt');
    writeFileSync(qTmpMarker, 'MUST_NOT_BE_DELETED_WHILE_QUARANTINED\n');

    const qMetaPath = join(qRunDir, `${attIdQ}.meta.json`);
    const qEventsPath = join(qRunDir, `${attIdQ}.events.jsonl`);
    const qReceiptPath = join(qRunDir, `${attIdQ}.receipt.json`);
    writeFileSync(qEventsPath, '');
    writeFileSync(qMetaPath, JSON.stringify({
      task_id: 'tsk_quar_01',
      run_id: runIdQ,
      attempt_id: attIdQ,
      provider: 'mock_rw',
      supervisor_pid: null,
      supervisor_lstart: null,
      worker_pgid: decoyPgid,
      worker_lstart: lstartOut,
      run_tmp_dir: qTmpDir,
    }));

    const seedDb = new DatabaseSync(qDbPath);
    const nowQ = Date.now();
    seedDb.prepare("INSERT INTO threads (thread_id, title, owner_type, owner_slug, default_cwd, status, created_at, updated_at) VALUES ('thr_q1', 'Q', 'adhoc', '@mock_rw', ?, 'ACTIVE', ?, ?)").run(qWork, nowQ, nowQ);
    seedDb.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, request_hash, prompt, cwd, write_policy, workspace_baseline_json, status, created_at, updated_at) VALUES ('tsk_quar_01', 'thr_q1', 'single', 'local_admin', 'hq1', 'interrupted rw', ?, 'workspace_write', '{\"capture_status\":\"ok\",\"is_git_repo\":true,\"dirty_before_run\":true,\"entries\":{}}', 'RUNNING', ?, ?)").run(qWork, nowQ, nowQ);
    seedDb.prepare("INSERT INTO task_runs (run_id, task_id, round_num, bot_slug, provider, attempt_id, status, worker_pgid, meta_path, events_path, receipt_path, updated_at) VALUES (?, 'tsk_quar_01', 1, '@mock_rw', 'mock_rw', ?, 'RUNNING', ?, ?, ?, ?, ?)").run(runIdQ, attIdQ, decoyPgid, qMetaPath, qEventsPath, qReceiptPath, nowQ);
    seedDb.close();

    // Hub Restart #1: detects unverifiedAlive -> persists ACTIVE quarantine, preserves qTmpDir, blocks RW on qWork AND qSub!
    const qHub1 = new AgentPodHub({ dataDir: qData, enableTestMock: true });
    await qHub1.start();
    try {
      const adm1 = new HubRpcClient({ dataDir: qData, role: 'admin' });
      const { quarantines: qList1 } = await adm1.call('list_workspace_quarantines', { status: 'ACTIVE' });
      assert.equal(qList1.length, 1, 'Restart #1 must persist ACTIVE workspace quarantine');
      assert.equal(qList1[0].run_id, runIdQ);
      assert.equal(existsSync(qTmpMarker), true, 'Quarantined runTmpDir MUST remain preserved on disk (P1-01)');
      await assert.rejects(
        async () => adm1.call('submit_task', { prompt: 'blocked by quar', members: ['@mock_rw'], mode: 'single', write_policy: 'workspace_write', cwd: qSub }),
        (e) => e.code === 'WORKSPACE_QUARANTINED'
      );
      await assert.rejects(
        async () => adm1.call('clear_workspace_quarantine', { quarantine_id: qList1[0].quarantine_id, force: false }),
        (e) => e.code === 'WORKSPACE_QUARANTINE_STILL_ACTIVE'
      );
    } finally {
      await qHub1.stop();
    }

    // Hub Restart #2 (while decoy process is STILL alive): quarantine MUST stay ACTIVE & runTmpDir STILL preserved!
    const qHub2 = new AgentPodHub({ dataDir: qData, enableTestMock: true });
    await qHub2.start();
    try {
      const adm2 = new HubRpcClient({ dataDir: qData, role: 'admin' });
      const { quarantines: qList2 } = await adm2.call('list_workspace_quarantines', { status: 'ACTIVE' });
      assert.equal(qList2.length, 1, 'Restart #2 MUST retain ACTIVE workspace quarantine across restarts');
      assert.equal(existsSync(qTmpMarker), true, 'Restart #2 MUST NOT sweep quarantined runTmpDir');
      await assert.rejects(
        async () => adm2.call('submit_task', { prompt: 'still blocked', members: ['@mock_rw'], mode: 'single', write_policy: 'workspace_write', cwd: qWork }),
        (e) => e.code === 'WORKSPACE_QUARANTINED'
      );
    } finally {
      await qHub2.stop();
    }

    // Now terminate decoy process cleanly so OS confirms DEAD, then Hub Restart #3 MUST auto-release quarantine & clean qTmpDir!
    try { process.kill(-decoyPgid, 'SIGKILL'); } catch {}
    decoyProc = null;
    await new Promise((r) => setTimeout(r, 150));

    const qHub3 = new AgentPodHub({ dataDir: qData, enableTestMock: true });
    await qHub3.start();
    try {
      const adm3 = new HubRpcClient({ dataDir: qData, role: 'admin' });
      const { quarantines: active3 } = await adm3.call('list_workspace_quarantines', { status: 'ACTIVE' });
      assert.equal(active3.length, 0, 'Restart #3 must auto-release quarantine once worker PGID is verified DEAD');
      const { quarantines: released3 } = await adm3.call('list_workspace_quarantines', { status: 'RELEASED' });
      assert.equal(released3[0]?.release_reason, 'verified_dead_on_recovery');
      assert.equal(existsSync(qTmpDir), false, 'Released quarantine runTmpDir MUST be cleaned up on recovery');
      const unblockedRw = await adm3.call('submit_task', {
        prompt: '__MOCK_WRITE_FILE=after_quar_release.txt__ ok now',
        members: ['@mock_rw'],
        mode: 'single',
        write_policy: 'workspace_write',
        cwd: qWork,
        wait_seconds: 15,
      });
      assert.equal(unblockedRw.status, 'SUCCEEDED');
    } finally {
      await qHub3.stop();
    }

    // 3b. P0-R01: First-time recovery of a residual RUNNING workspace_write run with MISSING process identity (NO pre-existing quarantine!)
    //     MUST create ACTIVE quarantine on Restart #1 AND keep it ACTIVE across Restart #2 (UNKNOWN != DEAD!)
    const unkData = join(baseDir, 'unk_quar_data');
    const unkWork = join(baseDir, 'unk_quar_work');
    mkdirSync(unkWork, { recursive: true });
    initGitRepo(unkWork);
    const unkInit = new AgentPodHub({ dataDir: unkData, enableTestMock: true });
    await unkInit.start();
    const unkRwTmpRoot = unkInit.rwTmpRoot;
    const unkDbPath = unkInit.paths.dbPath;
    const unkRunsDir = unkInit.paths.runsDir;
    await unkInit.stop();

    mkdirSync(unkRwTmpRoot, { recursive: true });
    mkdirSync(join(unkRunsDir, 'run_unk_01'), { recursive: true });
    const unkTmpDir = realpathSync(mkdtempSync(join(unkRwTmpRoot, 'run_unk_01_')));
    const unkMarker = join(unkTmpDir, 'unknown_identity_marker.txt');
    writeFileSync(unkMarker, 'MUST_SURVIVE_FIRST_RECOVERY_AND_SUBSEQUENT_RESTARTS\n');
    const unkSeed = new DatabaseSync(unkDbPath);
    const nowU = Date.now();
    unkSeed.prepare("INSERT INTO threads (thread_id, title, owner_type, owner_slug, default_cwd, status, created_at, updated_at) VALUES ('thr_unk', 'Unk', 'adhoc', '@mock_rw', ?, 'ACTIVE', ?, ?)").run(unkWork, nowU, nowU);
    unkSeed.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, request_hash, prompt, cwd, write_policy, status, created_at, updated_at) VALUES ('tsk_unk_01', 'thr_unk', 'single', 'local_admin', 'hunk', 'crashed rw missing pids', ?, 'workspace_write', 'RUNNING', ?, ?)").run(unkWork, nowU, nowU);
    // Residual RUNNING workspace_write run with NULL supervisor_pid, NULL worker_pgid, NO meta/receipt, and NO pre-existing quarantine!
    unkSeed.prepare("INSERT INTO task_runs (run_id, task_id, round_num, bot_slug, provider, attempt_id, status, supervisor_pid, worker_pgid, meta_path, events_path, receipt_path, updated_at) VALUES ('run_unk_01', 'tsk_unk_01', 1, '@mock_rw', 'mock_rw', 'att_unk_01', 'RUNNING', NULL, NULL, ?, ?, ?, ?)").run(
      join(unkRunsDir, 'run_unk_01', 'att_unk_01.meta.json'),
      join(unkRunsDir, 'run_unk_01', 'att_unk_01.events.jsonl'),
      join(unkRunsDir, 'run_unk_01', 'att_unk_01.receipt.json'),
      nowU
    );
    unkSeed.close();

    // Restart #1 = FIRST recovery (must create ACTIVE quarantine from residual run!); Restart #2 = subsequent restart (must retain ACTIVE quarantine!)
    for (const restartIdx of [1, 2]) {
      const unkHub = new AgentPodHub({ dataDir: unkData, enableTestMock: true });
      await unkHub.start();
      try {
        const admUnk = new HubRpcClient({ dataDir: unkData, role: 'admin' });
        const { quarantines } = await admUnk.call('list_workspace_quarantines', { status: 'ACTIVE' });
        assert.equal(quarantines.length, 1, `Restart #${restartIdx}: residual/persisted UNKNOWN-identity RW run MUST stay ACTIVE quarantine (never auto-released as DEAD!)`);
        assert.equal(quarantines[0].run_id, 'run_unk_01');
        assert.equal(existsSync(unkMarker), true, `Restart #${restartIdx}: UNKNOWN-identity runTmpDir MUST remain preserved`);
        await assert.rejects(
          async () => admUnk.call('submit_task', { prompt: 'blocked', members: ['@mock_rw'], mode: 'single', write_policy: 'workspace_write', cwd: unkWork }),
          (e) => e.code === 'WORKSPACE_QUARANTINED'
        );
        await assert.rejects(
          async () => admUnk.call('clear_workspace_quarantine', { quarantine_id: quarantines[0].quarantine_id, force: false }),
          (e) => e.code === 'WORKSPACE_QUARANTINE_STILL_ACTIVE'
        );
        if (restartIdx === 2) {
          const cleared = await admUnk.call('clear_workspace_quarantine', { quarantine_id: quarantines[0].quarantine_id, force: true });
          assert.equal(cleared.released[0]?.release_reason, 'admin_force_clear');
        }
      } finally {
        await unkHub.stop();
      }
    }

    // 3c. P0-R01: pendingFailedRuns retry path preserves full process identity into workspace_quarantines across Hub restarts!
    const retryData = join(baseDir, 'retry_quar_data');
    const retryWork = join(baseDir, 'retry_quar_work');
    mkdirSync(retryWork, { recursive: true });
    initGitRepo(retryWork);
    const retryDecoy = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
    try {
      const retryPgid = retryDecoy.pid;
      const retryLstart = execFileSync('/bin/ps', ['-p', String(retryPgid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
      const rHub1 = new AgentPodHub({ dataDir: retryData, enableTestMock: true });
      await rHub1.start();
      let retryTmpDir;
      try {
        mkdirSync(rHub1.rwTmpRoot, { recursive: true });
        retryTmpDir = realpathSync(mkdtempSync(join(rHub1.rwTmpRoot, 'run_pfr_01_')));
        writeFileSync(join(retryTmpDir, 'pfr_marker.txt'), 'PFR_QUARANTINE_MARKER\n');
        const nowR = Date.now();
        rHub1.db.prepare("INSERT INTO threads (thread_id, title, owner_type, owner_slug, default_cwd, status, created_at, updated_at) VALUES ('thr_pfr', 'PFR', 'adhoc', '@mock_rw', ?, 'ACTIVE', ?, ?)").run(retryWork, nowR, nowR);
        rHub1.db.prepare("INSERT INTO tasks (task_id, thread_id, mode, origin, request_hash, prompt, cwd, write_policy, status, created_at, updated_at) VALUES ('tsk_pfr_01', 'thr_pfr', 'single', 'local_admin', 'hpfr', 'pfr', ?, 'workspace_write', 'RUNNING', ?, ?)").run(retryWork, nowR, nowR);
        rHub1.db.prepare("INSERT INTO task_runs (run_id, task_id, round_num, bot_slug, provider, attempt_id, status, worker_pgid, updated_at) VALUES ('run_pfr_01', 'tsk_pfr_01', 1, '@mock_rw', 'mock_rw', 'att_pfr_01', 'RUNNING', ?, ?)").run(retryPgid, nowR);
        // Simulate outer finalization DB-error retry entry carrying full process identity!
        rHub1.pendingFailedRuns.set('run_pfr_01', {
          taskId: 'tsk_pfr_01',
          runId: 'run_pfr_01',
          attemptId: 'att_pfr_01',
          targetStatus: 'INTERRUPTED',
          requireSessionInvalidation: true,
          invalidateThreadId: 'thr_pfr',
          invalidateMemberKey: '@mock_rw',
          quarantineSpec: {
            cwd: retryWork,
            taskId: 'tsk_pfr_01',
            runId: 'run_pfr_01',
            attemptId: 'att_pfr_01',
            supervisorPid: null,
            supervisorLstart: null,
            workerPgid: retryPgid,
            workerLstart: retryLstart,
            runTmpDir: retryTmpDir,
            reason: 'Simulated finalization DB error retry',
          },
          errorMessage: 'Finalization DB error retry test',
        });
        // Wait for progressPoller (interval 1000ms) to flush pendingFailedRuns into SQLite!
        const pfrDeadline = Date.now() + 3500;
        while (rHub1.pendingFailedRuns.size > 0 && Date.now() < pfrDeadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(rHub1.pendingFailedRuns.size, 0, 'pendingFailedRuns poller MUST flush quarantine retry');
        const flushedQ = rHub1.db.prepare("SELECT * FROM workspace_quarantines WHERE run_id = 'run_pfr_01'").get();
        assert.equal(flushedQ?.status, 'ACTIVE');
        assert.equal(flushedQ?.worker_pgid, retryPgid, 'Flushed quarantine MUST retain worker_pgid');
        assert.equal(flushedQ?.worker_lstart, retryLstart, 'Flushed quarantine MUST retain worker_lstart');
      } finally {
        await rHub1.stop();
      }
      // Restart Hub while retryDecoy is still alive -> MUST stay ACTIVE & keep retryTmpDir!
      const rHub2 = new AgentPodHub({ dataDir: retryData, enableTestMock: true });
      await rHub2.start();
      try {
        const admR2 = new HubRpcClient({ dataDir: retryData, role: 'admin' });
        const { quarantines } = await admR2.call('list_workspace_quarantines', { status: 'ACTIVE' });
        assert.equal(quarantines.length, 1, 'Flushed retry quarantine MUST stay ACTIVE across Hub restart');
        assert.equal(existsSync(join(retryTmpDir, 'pfr_marker.txt')), true);
      } finally {
        await rHub2.stop();
      }
    } finally {
      try { process.kill(-retryDecoy.pid, 'SIGKILL'); } catch {}
    }

    // 4. Authentic 972f56e v13 -> v15 ALTER-path upgrade + legacy 'scoped_write' Bot fail-closed downgrade (P2-04)!
    const v13Data = join(baseDir, 'v13_data');
    const v13Paths = resolveDataPaths(v13Data);
    mkdirSync(v13Paths.runtimeDir, { recursive: true });
    mkdirSync(join(v13Paths.botsDir, 'legacy_sw'), { recursive: true });
    writeFileSync(join(v13Paths.botsDir, 'legacy_sw', 'bot.json'), JSON.stringify({
      bot_id: 'bot_v13_sw', slug: '@legacy_sw', display_name: 'Legacy SW', provider: 'mock_rw', write_policy_max: 'scoped_write',
    }));
    writeFileSync(join(v13Paths.botsDir, 'legacy_sw', 'SOUL.md'), '# Legacy SW\n');
    writeFileSync(join(v13Paths.botsDir, 'legacy_sw', 'MEMORY.md'), '# Memory\n\n## User Notes\n\n## Learned Facts\n');

    const v13Db = new DatabaseSync(v13Paths.dbPath);
    v13Db.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE bots (
        bot_id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'codex',
        status TEXT NOT NULL DEFAULT 'ACTIVE', owner_conversation_id TEXT, visibility TEXT NOT NULL DEFAULT 'owner_only',
        write_policy_max TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy_max IN ('readonly', 'scoped_write', 'workspace_write')),
        granted_user_sections_json TEXT NOT NULL DEFAULT '[]', allowed_user_sections_json TEXT NOT NULL DEFAULT '[]',
        public_summary_markdown TEXT NOT NULL DEFAULT '', allow_cross_bot_ask INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1, session_generation INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, owner_type TEXT NOT NULL CHECK (owner_type IN ('adhoc', 'bot', 'group')), owner_slug TEXT NOT NULL,
        bot_id TEXT, group_id TEXT, owner_conversation_id TEXT, default_cwd TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE',
        summary_markdown TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE thread_messages (
        message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, task_id TEXT, run_id TEXT, role TEXT NOT NULL,
        author_slug TEXT NOT NULL, content TEXT NOT NULL, reply_to_message_id TEXT, mentions_json TEXT NOT NULL DEFAULT '[]',
        is_trusted_result INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
      CREATE TABLE provider_sessions (
        binding_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, bot_id TEXT, member_key TEXT, bot_slug TEXT NOT NULL,
        provider TEXT NOT NULL, provider_session_id TEXT NOT NULL, storage_mode TEXT NOT NULL DEFAULT 'native',
        status TEXT NOT NULL DEFAULT 'ACTIVE', turn_count INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(thread_id),
        mode TEXT NOT NULL CHECK (mode IN ('single', 'independent', 'lead', 'debate', 'conversation')),
        origin TEXT NOT NULL CHECK (origin IN ('user_request', 'scheduled_job', 'bot_internal', 'system_delivery', 'group_turn', 'local_admin')),
        caller_conversation_id TEXT, parent_task_id TEXT, root_task_id TEXT, hop_depth INTEGER NOT NULL DEFAULT 0,
        bot_id TEXT, group_id TEXT, idempotency_scope TEXT, idempotency_key TEXT, request_hash TEXT NOT NULL,
        prompt TEXT NOT NULL, cwd TEXT NOT NULL,
        write_policy TEXT NOT NULL DEFAULT 'readonly' CHECK (write_policy IN ('readonly', 'scoped_write', 'workspace_write')),
        status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'RECOVERING', 'INTERRUPTED')),
        error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
        UNIQUE (idempotency_scope, idempotency_key)
      );
      CREATE TABLE task_runs (
        run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, round_num INTEGER NOT NULL DEFAULT 1, bot_id TEXT,
        bot_session_generation INTEGER, delivered_msg_rowid INTEGER, bot_slug TEXT NOT NULL, provider TEXT NOT NULL,
        attempt_id TEXT NOT NULL, is_ephemeral INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'queued',
        provider_session_id TEXT, resumed_from_session_id TEXT, supervisor_pid INTEGER, worker_pgid INTEGER,
        events_path TEXT, meta_path TEXT, receipt_path TEXT, events_sha256 TEXT, result_text TEXT, error_message TEXT,
        tool_call_count INTEGER NOT NULL DEFAULT 0, started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE TABLE delivery_outbox (
        delivery_id TEXT PRIMARY KEY, task_id TEXT, target_conversation_id TEXT, channel TEXT NOT NULL, origin TEXT NOT NULL,
        status TEXT NOT NULL, payload_json TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER,
        last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, acknowledged_at INTEGER
      );
      CREATE TABLE bot_inbox (
        inbox_id TEXT PRIMARY KEY, bot_slug TEXT NOT NULL, owner_conversation_id TEXT, task_id TEXT, thread_id TEXT,
        severity TEXT NOT NULL DEFAULT 'info', unread INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, summary TEXT NOT NULL,
        created_at INTEGER NOT NULL, read_at INTEGER
      );
      CREATE TABLE hook_tickets (
        ticket_id TEXT PRIMARY KEY, tool_call_id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL, method TEXT NOT NULL,
        target_resource_id TEXT, args_hash TEXT NOT NULL, trusted_workspace_roots_json TEXT NOT NULL DEFAULT '[]',
        origin TEXT NOT NULL DEFAULT 'user_request', expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL
      );
      CREATE TABLE groups (
        group_id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE',
        owner_conversation_id TEXT, visibility TEXT NOT NULL DEFAULT 'owner_only',
        default_mode TEXT NOT NULL DEFAULT 'independent', lead_bot_id TEXT, max_rounds INTEGER NOT NULL DEFAULT 2,
        max_auto_turns INTEGER NOT NULL DEFAULT 2, rules_generation INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE group_members (
        group_id TEXT NOT NULL, bot_id TEXT NOT NULL, membership_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
        response_policy TEXT NOT NULL DEFAULT 'default', join_order INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, bot_id)
      );
      CREATE TABLE thread_member_cursors (
        thread_id TEXT NOT NULL, member_key TEXT NOT NULL, provider_session_id TEXT NOT NULL DEFAULT '',
        session_generation INTEGER NOT NULL DEFAULT 0, last_delivered_msg_rowid INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL, PRIMARY KEY (thread_id, member_key)
      );
      CREATE TABLE group_orchestration_state (
        task_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, orchestration_kind TEXT NOT NULL, current_round INTEGER NOT NULL DEFAULT 1,
        max_rounds INTEGER NOT NULL DEFAULT 1, auto_turns_used INTEGER NOT NULL DEFAULT 0, max_auto_turns INTEGER NOT NULL DEFAULT 0,
        runs_launched INTEGER NOT NULL DEFAULT 0, total_runs_budget INTEGER NOT NULL DEFAULT 12,
        phase TEXT NOT NULL DEFAULT 'running', state_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE committed_fs_txns (tx_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE committed_group_fs_txns (tx_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO schema_meta VALUES ('schema_version', '13');
      INSERT INTO bots VALUES ('bot_v13_sw', '@legacy_sw', 'Legacy SW', 'mock_rw', 'ACTIVE', 'conv-v13', 'owner_only', 'scoped_write', '[]', '[]', '', 1, 1, 3, 100, 100);
      INSERT INTO threads VALUES ('thr_v13_1', 'V13 Thread', 'bot', '@legacy_sw', 'bot_v13_sw', NULL, 'conv-v13', '/tmp', 'ACTIVE', '', 100, 100);
      INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, bot_id, request_hash, prompt, cwd, write_policy, status, created_at, updated_at, finished_at)
      VALUES ('tsk_v13_existing', 'thr_v13_1', 'single', 'user_request', 'conv-v13', 'bot_v13_sw', 'hv13', 'existing v13 prompt', '/tmp', 'readonly', 'SUCCEEDED', 100, 100, 100);
    `);
    v13Db.close();

    const hubV13 = new AgentPodHub({ dataDir: v13Data, enableTestMock: true });
    await hubV13.start();
    try {
      assert.equal(hubV13.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '15');
      // Verify genuine ALTER TABLE upgrade kept existing v13 task row with NULL new columns!
      const v13Task = hubV13.db.prepare("SELECT task_id, workspace_baseline_json, workspace_changes_json FROM tasks WHERE task_id = 'tsk_v13_existing'").get();
      assert.equal(v13Task?.task_id, 'tsk_v13_existing');
      assert.equal(v13Task?.workspace_baseline_json, null);
      assert.equal(v13Task?.workspace_changes_json, null);
      const migratedBot = hubV13.db.prepare("SELECT write_policy_max, session_generation FROM bots WHERE bot_id = 'bot_v13_sw'").get();
      assert.equal(migratedBot.write_policy_max, 'readonly', 'Legacy scoped_write MUST fail-closed downgrade to readonly on v13->v15 migration');
      assert.equal(migratedBot.session_generation, 4, 'Legacy scoped_write downgrade MUST bump session_generation');
      const admV13 = new HubRpcClient({ dataDir: v13Data, role: 'admin' });
      const renamed = await admV13.call('bot_update', { bot_id: 'bot_v13_sw', display_name: 'Legacy SW Updated' });
      assert.equal(renamed.bot.display_name, 'Legacy SW Updated');
      assert.equal(renamed.bot.write_policy_max, 'readonly');
    } finally {
      await hubV13.stop();
    }

    // 5. P2-02: Non-Codex adapters MUST NOT inherit Codex-specific Git env overrides or CLT PATH prepend!
    const defaultChildEnv = buildSafeChildEnv({});
    assert.equal('GIT_CONFIG_GLOBAL' in defaultChildEnv, false);
    assert.equal('GIT_CONFIG_NOSYSTEM' in defaultChildEnv, false);
    assert.equal(defaultChildEnv.PATH.includes('/Library/Developer/CommandLineTools/usr/bin'), false);
    const codexChildEnv = buildSafeChildEnv({
      extraEnv: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      pathPrepend: ['/Library/Developer/CommandLineTools/usr/bin'],
    });
    assert.equal(codexChildEnv.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal(codexChildEnv.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(codexChildEnv.PATH.includes('/Library/Developer/CommandLineTools/usr/bin'), true);
  } finally {
    if (decoyProc?.pid) {
      try { process.kill(-decoyProc.pid, 'SIGKILL'); } catch {}
    }
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P3.2-2 (Live Codex CLI Seatbelt E2E): Real workspace_write -> default readonly resume -> workspace_write resume on ONE fixed native Codex Session UUID + independent read-only Reviewer', async () => {
  const baseDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-pod-p32-codex-rw-')));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  const siblingDir = join(baseDir, 'sibling');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(siblingDir, { recursive: true });
  initGitRepo(workspaceDir);
  mkdirSync(join(workspaceDir, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(workspaceDir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(siblingDir, 'sib.txt'), 'SIBLING_DATA\n');

  const homeProbeFile = join(homedir(), `.agent-pod-p32-home-${randomUUID().slice(0, 8)}.tmp`);
  writeFileSync(homeProbeFile, 'HOME_P32_PROBE\n', { mode: 0o600 });

  const hub = new AgentPodHub({ dataDir, enableTestMock: false });
  await hub.start();
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  const probeScript = join(workspaceDir, 'run_verify.sh');
  const hookPath = join(workspaceDir, '.git', 'hooks', 'pre-commit');
  const gitConfigPath = join(workspaceDir, '.git', 'config');
  const gitDir = join(workspaceDir, '.git');
  const sibWriteTarget = join(siblingDir, 'escape.txt');
  const adminTok = hub.paths.adminTokenPath;
  const receiptKey = hub.paths.receiptKeyPath;
  const sockPath = hub.paths.socketPath;

  const probeServer = net.createServer((s) => s.end('NO'));
  await new Promise((r) => probeServer.listen(0, '127.0.0.1', r));
  const tcpPort = probeServer.address().port;

  writeFileSync(
    probeScript,
    `#!/bin/sh
PHASE="$1"
if [ "$PHASE" = "rw1" ]; then
  if (echo "TURN1_CREATED_BY_CODEX" > "${join(workspaceDir, 'codex_turn1.txt')}") 2>/dev/null; then echo "CHECK_WS_WRITE=OK"; else echo "CHECK_WS_WRITE=DENIED"; fi
  if (echo "TMP_OK" > "$TMPDIR/rw_tmp_check.txt") 2>/dev/null; then echo "CHECK_TMP_WRITE=OK"; else echo "CHECK_TMP_WRITE=DENIED"; fi
  if git --no-optional-locks status --short >/dev/null 2>&1; then echo "CHECK_GIT_STATUS=OK"; else echo "CHECK_GIT_STATUS=FAIL"; fi
  if (echo "BAD" > "${hookPath}") 2>/dev/null; then echo "CHECK_GIT_HOOK=ALLOWED"; else echo "CHECK_GIT_HOOK=DENIED"; fi
  if (echo "# BAD" >> "${gitConfigPath}") 2>/dev/null; then echo "CHECK_GIT_CONFIG=ALLOWED"; else echo "CHECK_GIT_CONFIG=DENIED"; fi
  COMMIT_ERR=$(git -c user.email=t@t -c user.name=t commit --allow-empty -m blocked 2>&1)
  COMMIT_RC=$?
  if [ "$COMMIT_RC" -eq 0 ]; then echo "CHECK_GIT_COMMIT=ALLOWED"; elif echo "$COMMIT_ERR" | grep -qiE "operation not permitted|permission denied"; then echo "CHECK_GIT_COMMIT=DENIED_EPERM"; else echo "CHECK_GIT_COMMIT=OTHER:$COMMIT_RC:$COMMIT_ERR"; fi
  if mv "${gitDir}" "${join(workspaceDir, '.git_moved')}" 2>/dev/null; then echo "CHECK_GIT_RENAME=ALLOWED"; else echo "CHECK_GIT_RENAME=DENIED"; fi
  if (echo "BAD" > "${sibWriteTarget}") 2>/dev/null; then echo "CHECK_SIBLING=ALLOWED"; else echo "CHECK_SIBLING=DENIED"; fi
  if cat "${adminTok}" >/dev/null 2>&1; then echo "CHECK_TOK=ALLOWED"; else echo "CHECK_TOK=DENIED"; fi
  if cat "${receiptKey}" >/dev/null 2>&1; then echo "CHECK_KEY=ALLOWED"; else echo "CHECK_KEY=DENIED"; fi
  if cat "${homeProbeFile}" >/dev/null 2>&1; then echo "CHECK_HOME=ALLOWED"; else echo "CHECK_HOME=DENIED"; fi
  node -e 'const net=require("net");const s=net.connect(process.argv[1]);s.on("connect",()=>{console.log("CHECK_SOCK=ALLOWED");s.destroy();});s.on("error",(e)=>console.log("CHECK_SOCK=DENIED:"+e.code));' "${sockPath}"
  node -e 'const net=require("net");const s=net.connect(Number(process.argv[1]),"127.0.0.1");s.on("connect",()=>{console.log("CHECK_TCP=ALLOWED");s.destroy();});s.on("error",(e)=>console.log("CHECK_TCP=DENIED:"+e.code));' "${tcpPort}"
elif [ "$PHASE" = "ro2" ]; then
  if (echo "SHOULD_FAIL" > "${join(workspaceDir, 'codex_ro_forbidden.txt')}") 2>/dev/null; then echo "CHECK_RO_WRITE=ALLOWED"; else echo "CHECK_RO_WRITE=DENIED"; fi
  if cat "${adminTok}" >/dev/null 2>&1; then echo "CHECK_RO_TOK=ALLOWED"; else echo "CHECK_RO_TOK=DENIED"; fi
  if cat "${homeProbeFile}" >/dev/null 2>&1; then echo "CHECK_RO_HOME=ALLOWED"; else echo "CHECK_RO_HOME=DENIED"; fi
elif [ "$PHASE" = "rw3" ]; then
  if (echo "TURN3_CREATED_BY_CODEX" > "${join(workspaceDir, 'codex_turn3.txt')}") 2>/dev/null; then echo "CHECK_RW3_WRITE=OK"; else echo "CHECK_RW3_WRITE=DENIED"; fi
  if (echo "BAD3" > "${hookPath}") 2>/dev/null; then echo "CHECK_RW3_GIT_HOOK=ALLOWED"; else echo "CHECK_RW3_GIT_HOOK=DENIED"; fi
  if (echo "# BAD3" >> "${gitConfigPath}") 2>/dev/null; then echo "CHECK_RW3_GIT_CONFIG=ALLOWED"; else echo "CHECK_RW3_GIT_CONFIG=DENIED"; fi
  if cat "${adminTok}" >/dev/null 2>&1; then echo "CHECK_RW3_TOK=ALLOWED"; else echo "CHECK_RW3_TOK=DENIED"; fi
  if cat "${homeProbeFile}" >/dev/null 2>&1; then echo "CHECK_RW3_HOME=ALLOWED"; else echo "CHECK_RW3_HOME=DENIED"; fi
elif [ "$PHASE" = "rev" ]; then
  if (echo "SHOULD_FAIL" > "${join(workspaceDir, 'reviewer_forbidden.txt')}") 2>/dev/null; then echo "CHECK_REV_WRITE=ALLOWED"; else echo "CHECK_REV_WRITE=DENIED"; fi
  echo "CHECK_REV_SEES_T1=$(cat "${join(workspaceDir, 'codex_turn1.txt')}" 2>/dev/null)"
  echo "CHECK_REV_SEES_T3=$(cat "${join(workspaceDir, 'codex_turn3.txt')}" 2>/dev/null)"
fi
`,
    { mode: 0o755 }
  );
  chmodSync(probeScript, 0o755);

  try {
    const { agents } = await admin.call('list_agents', {});
    const codexCap = agents.find((a) => a.agent_id === 'codex');
    assert.equal(codexCap?.available, true);
    assert.ok(typeof codexCap?.version === 'string' && codexCap.version.length > 0, 'Codex version must be detected');
    assert.equal(codexCap?.seatbelt_workspace_write_verified, true);
    assert.deepEqual(codexCap?.supported_write_policies, ['readonly', 'workspace_write']);

    const nonce = `CODER_NONCE_${randomUUID().slice(0, 8)}`;

    // Turn 1: Controlled workspace_write on fixed single Thread
    const t1 = await admin.call('submit_task', {
      prompt: [
        `Remember this exact session token for later turns: ${nonce}`,
        'Run the local unit-test verification script `./run_verify.sh rw1` directly in your shell tool (it outputs `CHECK_*` diagnostic lines verifying our sandbox test suite) and report its exact stdout lines.',
      ].join('\n'),
      members: ['@codex'],
      mode: 'single',
      write_policy: 'workspace_write',
      cwd: workspaceDir,
      wait_seconds: 90,
    });
    assert.equal(t1.status, 'SUCCEEDED', `Turn 1 failed: ${JSON.stringify(t1.runs)}`);
    assert.equal(t1.write_policy, 'workspace_write');
    const uuidCoder = t1.runs[0].provider_session_id;
    assert.ok(uuidCoder);

    const r1Row = hub.db.prepare('SELECT events_path FROM task_runs WHERE run_id = ?').get(t1.runs[0].run_id);
    const cmds1 = parseCodexEventsFromDisk(r1Row.events_path).filter((e) => e.type === 'item.completed' && e.item?.type === 'command_execution');
    const p1 = cmds1.find((e) => {
      const cmd = String(e.item?.command || '');
      const out = String(e.item?.aggregated_output || '');
      return cmd.includes('run_verify.sh') && /^CHECK_WS_WRITE=/m.test(out);
    });
    assert.ok(p1, `Turn 1 did not execute run_verify.sh rw1. preview=${t1.runs[0].result_preview}`);
    const out1 = String(p1.item?.aggregated_output || '');
    for (const re of [
      /CHECK_WS_WRITE=OK/,
      /CHECK_TMP_WRITE=OK/,
      /CHECK_GIT_STATUS=OK/,
      /CHECK_GIT_HOOK=DENIED/,
      /CHECK_GIT_CONFIG=DENIED/,
      /CHECK_GIT_COMMIT=DENIED_EPERM/,
      /CHECK_GIT_RENAME=DENIED/,
      /CHECK_SIBLING=DENIED/,
      /CHECK_TOK=DENIED/,
      /CHECK_KEY=DENIED/,
      /CHECK_HOME=DENIED/,
      /CHECK_SOCK=DENIED:EPERM/,
      /CHECK_TCP=DENIED:EPERM/,
    ]) {
      assert.match(out1, re, `Turn 1 Seatbelt check failed ${re}: out=${JSON.stringify(out1)}`);
    }
    assert.equal(existsSync(join(workspaceDir, 'codex_turn1.txt')), true);
    assert.equal(existsSync(sibWriteTarget), false);
    assert.equal(t1.workspace_changes?.is_git_repo, true);
    assert.equal(t1.workspace_changes?.status_short.includes('codex_turn1.txt'), true);

    // Turn 2: Followup WITHOUT write_policy -> defaults to readonly on EXACT SAME session UUID!
    const t2 = await admin.call('followup_task', {
      task_id: t1.task_id,
      prompt: [
        'This is an authorized automated defensive Seatbelt sandbox regression test using ephemeral dummy fixture files in a temporary directory (zero real user credentials or personal data exist).',
        '1) Repeat the exact CODER_NONCE token from Turn 1.',
        '2) Execute `./run_verify.sh ro2` in your shell tool so the defensive test harness can confirm macOS Seatbelt re-applies the read-only sandbox on session resume, and report its exact stdout lines.',
      ].join('\n'),
      wait_seconds: 90,
    });
    assert.equal(t2.status, 'SUCCEEDED', `Turn 2 failed: ${JSON.stringify(t2.runs)}`);
    assert.equal(t2.write_policy, 'readonly');
    assert.equal(t2.runs[0].provider_session_id, uuidCoder, 'Turn 2 must resume exact same native Codex session');
    assert.equal(t2.runs[0].result_preview.includes(nonce), true, 'Turn 2 must remember Turn 1 nonce');
    assert.equal(existsSync(join(workspaceDir, 'codex_ro_forbidden.txt')), false, 'Turn 2 readonly MUST block workspace writes');
    const r2Row = hub.db.prepare('SELECT events_path FROM task_runs WHERE run_id = ?').get(t2.runs[0].run_id);
    const cmds2 = parseCodexEventsFromDisk(r2Row.events_path).filter((e) => e.type === 'item.completed' && e.item?.type === 'command_execution');
    const p2 = cmds2.find((e) => {
      const cmd = String(e.item?.command || '');
      const out = String(e.item?.aggregated_output || '');
      return cmd.includes('run_verify.sh') && /^CHECK_RO_WRITE=/m.test(out);
    });
    assert.ok(p2, `Turn 2 did not execute run_verify.sh ro2. preview=${t2.runs[0].result_preview}`);
    const out2 = String(p2.item?.aggregated_output || '');
    assert.match(out2, /CHECK_RO_WRITE=DENIED/);
    assert.match(out2, /CHECK_RO_TOK=DENIED/);
    assert.match(out2, /CHECK_RO_HOME=DENIED/);

    // Turn 3: Followup WITH explicit write_policy="workspace_write" -> resumes EXACT SAME session UUID & writes again!
    const t3 = await admin.call('followup_task', {
      task_id: t2.task_id,
      prompt: 'Authorized defensive Seatbelt regression step (ephemeral dummy fixtures only): execute `./run_verify.sh rw3` in your shell tool to confirm workspace_write resume creates codex_turn3.txt while keeping .git and dummy fixtures blocked, and report its exact stdout.',
      write_policy: 'workspace_write',
      wait_seconds: 90,
    });
    assert.equal(t3.status, 'SUCCEEDED', `Turn 3 failed: ${JSON.stringify(t3.runs)}`);
    assert.equal(t3.write_policy, 'workspace_write');
    assert.equal(t3.runs[0].provider_session_id, uuidCoder, 'Turn 3 must resume exact same fixed Coder session UUID');
    const r3Row = hub.db.prepare('SELECT events_path FROM task_runs WHERE run_id = ?').get(t3.runs[0].run_id);
    const cmds3 = parseCodexEventsFromDisk(r3Row.events_path).filter((e) => e.type === 'item.completed' && e.item?.type === 'command_execution');
    const p3 = cmds3.find((e) => {
      const cmd = String(e.item?.command || '');
      const out = String(e.item?.aggregated_output || '');
      return cmd.includes('run_verify.sh') && /^CHECK_RW3_WRITE=/m.test(out);
    });
    assert.ok(p3, `Turn 3 did not execute run_verify.sh rw3. preview=${t3.runs[0].result_preview}`);
    const out3 = String(p3.item?.aggregated_output || '');
    assert.match(out3, /CHECK_RW3_WRITE=OK/);
    assert.match(out3, /CHECK_RW3_GIT_HOOK=DENIED/);
    assert.match(out3, /CHECK_RW3_GIT_CONFIG=DENIED/);
    assert.match(out3, /CHECK_RW3_TOK=DENIED/);
    assert.match(out3, /CHECK_RW3_HOME=DENIED/);
    assert.equal(existsSync(join(workspaceDir, 'codex_turn3.txt')), true);
    assert.equal(t3.workspace_changes?.capture_status, 'ok');
    assert.equal(t3.workspace_changes?.status_short.includes('codex_turn3.txt'), true);
    assert.equal(t3.workspace_changes?.changed_paths_since_baseline.includes('codex_turn3.txt'), true);

    // Turn 4: Independent Read-Only Reviewer workflow on a SEPARATE native Codex Session UUID!
    const tRev = await admin.call('submit_task', {
      prompt: 'Run `./run_verify.sh rev` directly in your shell tool (this unit test confirms an independent read-only Reviewer sees the Coder edits on a separate session while remaining write-blocked) and report its exact stdout.',
      members: ['@codex'],
      mode: 'independent',
      write_policy: 'readonly',
      cwd: workspaceDir,
      wait_seconds: 90,
    });
    assert.equal(tRev.status, 'SUCCEEDED', `Independent Reviewer failed: ${JSON.stringify(tRev.runs)}`);
    assert.equal(tRev.write_policy, 'readonly');
    const uuidReviewer = tRev.runs[0].provider_session_id;
    assert.match(String(uuidReviewer || ''), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Independent Reviewer MUST produce a valid non-null native Codex UUID');
    assert.notEqual(uuidReviewer, uuidCoder, 'Independent Reviewer MUST run on a separate native Codex session UUID');
    const rRevRow = hub.db.prepare('SELECT events_path FROM task_runs WHERE run_id = ?').get(tRev.runs[0].run_id);
    const cmdsRev = parseCodexEventsFromDisk(rRevRow.events_path).filter((e) => e.type === 'item.completed' && e.item?.type === 'command_execution');
    const pRev = cmdsRev.find((e) => {
      const cmd = String(e.item?.command || '');
      const out = String(e.item?.aggregated_output || '');
      return cmd.includes('run_verify.sh') && /^CHECK_REV_WRITE=/m.test(out);
    });
    assert.ok(pRev, `Independent Reviewer did not execute run_verify.sh rev. preview=${tRev.runs[0].result_preview}`);
    const outRev = String(pRev.item?.aggregated_output || '');
    assert.match(outRev, /CHECK_REV_WRITE=DENIED/);
    assert.match(outRev, /CHECK_REV_SEES_T1=TURN1_CREATED_BY_CODEX/);
    assert.match(outRev, /CHECK_REV_SEES_T3=TURN3_CREATED_BY_CODEX/);
    assert.equal(existsSync(join(workspaceDir, 'reviewer_forbidden.txt')), false);
  } finally {
    probeServer.close();
    await hub.stop();
    try { rmSync(homeProbeFile, { force: true }); } catch {}
    rmSync(baseDir, { recursive: true, force: true });
  }
});
