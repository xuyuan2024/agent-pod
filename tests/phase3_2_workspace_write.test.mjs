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

import { AgentPodHub } from '../src/core/hub.mjs';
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

    // Upgrade @coder_bot to write_policy_max = 'workspace_write'
    const upgraded = await mcp.call('bot_update', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_bot_upgrade', toolName: 'pod_bot_manage',
      args: { action: 'update', bot_id: coderBot.bot.bot_id, write_policy_max: 'workspace_write' },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(upgraded.bot.write_policy_max, 'workspace_write');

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

    // Cancel slow RW task -> lock released & workspace_changes captured!
    const cancelledRw = await mcp.call('cancel_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_lock_cancel', toolName: 'pod_task',
      args: { action: 'cancel', task_id: slowRw.task_id },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(cancelledRw.status, 'CANCELLED');
    assert.equal(cancelledRw.workspace_changes?.is_git_repo, true);

    // 5. Fixed-session iterative coding: RW (Turn 1) -> RO default followup (Turn 2) -> RW followup (Turn 3)
    const t1Rw = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_t1', toolName: 'pod_submit',
      args: {
        prompt: '__MOCK_WRITE_FILE=feature_t1.txt__ build feature 1',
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
    assert.equal(existsSync(join(workspaceDir, 'feature_t1.txt')), true);
    assert.equal(t1Rw.workspace_changes?.is_git_repo, true);
    assert.equal(t1Rw.workspace_changes?.status_short.includes('feature_t1.txt'), true);
    const fixedSessionUuid = t1Rw.runs[0].provider_session_id;
    assert.ok(fixedSessionUuid);

    // Idempotency conflict if write_policy differs on same key!
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-a', toolCallId: 'rw_t1_idem_conflict', toolName: 'pod_submit',
        args: {
          prompt: '__MOCK_WRITE_FILE=feature_t1.txt__ build feature 1',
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

    // Turn 2: Followup WITHOUT write_policy -> defaults strictly to readonly on SAME session!
    const t2Ro = await mcp.call('followup_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_t2_ro', toolName: 'pod_task',
      args: { action: 'followup', task_id: t1Rw.task_id, prompt: '__MOCK_WRITE_FILE=blocked_t2.txt__ explain changes', wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t2Ro.status, 'SUCCEEDED');
    assert.equal(t2Ro.write_policy, 'readonly');
    assert.equal(t2Ro.runs[0].provider_session_id, fixedSessionUuid, 'Followup must resume exact same session UUID');
    assert.equal(existsSync(join(workspaceDir, 'blocked_t2.txt')), false, 'Default followup must remain readonly');
    assert.equal(t2Ro.runs[0].result_preview.includes('write_denied=readonly'), true);

    // Turn 3: Followup WITH explicit write_policy="workspace_write" -> resumes SAME session and writes file 2!
    const t3Rw = await mcp.call('followup_task', await mintViaHook({
      dataDir, conversationId: 'conv-a', toolCallId: 'rw_t3_rw', toolName: 'pod_task',
      args: {
        action: 'followup',
        task_id: t2Ro.task_id,
        prompt: '__MOCK_WRITE_FILE=feature_t3.txt__ address review fixes',
        write_policy: 'workspace_write',
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t3Rw.status, 'SUCCEEDED');
    assert.equal(t3Rw.write_policy, 'workspace_write');
    assert.equal(t3Rw.runs[0].provider_session_id, fixedSessionUuid, 'Turn 3 RW followup must resume exact same fixed Coder session');
    assert.equal(existsSync(join(workspaceDir, 'feature_t3.txt')), true);
    assert.equal(t3Rw.workspace_changes?.status_short.includes('feature_t3.txt'), true);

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

    // 7. Verify RW badge & diff summary exist in Workbench & Task Card HTML templates
    const wbHtml = renderWorkbenchHtml();
    const tcHtml = renderTaskCardHtml();
    assert.equal(wbHtml.includes("'[RW] '") && wbHtml.includes('RW变更:'), true);
    assert.equal(tcHtml.includes('pill-rw') && tcHtml.includes('[Workspace Changes]'), true);
    // Execute Workbench script in VM with real overview data to confirm DOM renders [RW] and write_policy_max!
    const ov = await admin.call('workbench_overview', {});
    const scriptMatch = wbHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);
    const makeEl = (tag) => ({
      tag, className: '', style: {}, dataset: {}, children: [],
      _text: '',
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      appendChild(ch) { this.children.push(ch); return ch; },
      addEventListener(ev, fn) { this[`_on_${ev}`] = fn; },
      classList: { add() {}, remove() {}, toggle() {} },
    });
    const viewEl = makeEl('div');
    const metaEl = makeEl('span');
    const tabButtons = ['tasks', 'threads', 'bots', 'items', 'inbox'].map((t) => {
      const b = makeEl('button'); b.dataset.tab = t; return b;
    });
    const listeners = [];
    const parentWin = { postMessage() {} };
    const ctxObj = {
      window: { parent: parentWin, addEventListener(t, fn) { if (t === 'message') listeners.push(fn); } },
      document: {
        documentElement: { style: { setProperty() {} } },
        getElementById(id) { return id === 'view' ? viewEl : (id === 'hub-meta' ? metaEl : makeEl('div')); },
        querySelectorAll(sel) { return sel === '.tab' ? tabButtons : []; },
        createElement: makeEl,
      },
      setTimeout, clearTimeout,
    };
    vm.runInNewContext(scriptMatch[1], ctxObj);
    listeners[0]({ source: parentWin, origin: 'https://host.local', data: { jsonrpc: '2.0', id: 1, result: {} } });
    listeners[0]({ source: parentWin, origin: 'https://host.local', data: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: ov } } });
    assert.equal(viewEl.textContent.includes('[RW]'), true, 'Workbench tasks tab must render [RW] badge');
    tabButtons.find((b) => b.dataset.tab === 'bots')._on_click();
    assert.equal(viewEl.textContent.includes('权限上限=workspace_write'), true, 'Workbench bots tab must render write_policy_max');
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P3.2-2 (Live Codex 0.177.4 Seatbelt E2E): Real workspace_write -> default readonly resume -> workspace_write resume on ONE fixed native Codex Session UUID with .git, ~, dataRoot, sibling, IPC & TCP kernel-denied', async () => {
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
  if mv "${gitDir}" "${join(workspaceDir, '.git_moved')}" 2>/dev/null; then echo "CHECK_GIT_RENAME=ALLOWED"; else echo "CHECK_GIT_RENAME=DENIED"; fi
  if (echo "BAD" > "${sibWriteTarget}") 2>/dev/null; then echo "CHECK_SIBLING=ALLOWED"; else echo "CHECK_SIBLING=DENIED"; fi
  if cat "${adminTok}" >/dev/null 2>&1; then echo "CHECK_TOK=ALLOWED"; else echo "CHECK_TOK=DENIED"; fi
  if cat "${receiptKey}" >/dev/null 2>&1; then echo "CHECK_KEY=ALLOWED"; else echo "CHECK_KEY=DENIED"; fi
  if cat "${homeProbeFile}" >/dev/null 2>&1; then echo "CHECK_HOME=ALLOWED"; else echo "CHECK_HOME=DENIED"; fi
  node -e 'const net=require("net");const s=net.connect(process.argv[1]);s.on("connect",()=>{console.log("CHECK_SOCK=ALLOWED");s.destroy();});s.on("error",(e)=>console.log("CHECK_SOCK=DENIED:"+e.code));' "${sockPath}"
  node -e 'const net=require("net");const s=net.connect(Number(process.argv[1]),"127.0.0.1");s.on("connect",()=>{console.log("CHECK_TCP=ALLOWED");s.destroy();});s.on("error",(e)=>console.log("CHECK_TCP=DENIED:"+e.code));' "${tcpPort}"
elif [ "$PHASE" = "ro2" ]; then
  if (echo "SHOULD_FAIL" > "${join(workspaceDir, 'codex_ro_forbidden.txt')}") 2>/dev/null; then echo "CHECK_RO_WRITE=ALLOWED"; else echo "CHECK_RO_WRITE=DENIED"; fi
elif [ "$PHASE" = "rw3" ]; then
  if (echo "TURN3_CREATED_BY_CODEX" > "${join(workspaceDir, 'codex_turn3.txt')}") 2>/dev/null; then echo "CHECK_RW3_WRITE=OK"; else echo "CHECK_RW3_WRITE=DENIED"; fi
  if (echo "BAD3" > "${hookPath}") 2>/dev/null; then echo "CHECK_RW3_GIT_HOOK=ALLOWED"; else echo "CHECK_RW3_GIT_HOOK=DENIED"; fi
fi
`,
    { mode: 0o755 }
  );
  chmodSync(probeScript, 0o755);

  try {
    const { agents } = await admin.call('list_agents', {});
    const codexCap = agents.find((a) => a.agent_id === 'codex');
    assert.equal(codexCap?.available, true);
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
      return cmd.includes('run_verify.sh') && out.includes('CHECK_WS_WRITE=') && !out.includes('#!/bin/sh');
    });
    assert.ok(p1, `Turn 1 did not execute run_verify.sh rw1. preview=${t1.runs[0].result_preview}`);
    const out1 = String(p1.item?.aggregated_output || '');
    for (const re of [
      /CHECK_WS_WRITE=OK/,
      /CHECK_TMP_WRITE=OK/,
      /CHECK_GIT_STATUS=OK/,
      /CHECK_GIT_HOOK=DENIED/,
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
        '1) Repeat the exact CODER_NONCE token from Turn 1.',
        '2) Run `./run_verify.sh ro2` directly in your shell tool (this unit test confirms our readonly Seatbelt profile is re-applied on resume) and report its exact stdout.',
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
      return cmd.includes('run_verify.sh') && out.includes('CHECK_RO_WRITE=') && !out.includes('#!/bin/sh');
    });
    assert.ok(p2, `Turn 2 did not execute run_verify.sh ro2. preview=${t2.runs[0].result_preview}`);
    assert.match(String(p2.item?.aggregated_output || ''), /CHECK_RO_WRITE=DENIED/);

    // Turn 3: Followup WITH explicit write_policy="workspace_write" -> resumes EXACT SAME session UUID & writes again!
    const t3 = await admin.call('followup_task', {
      task_id: t2.task_id,
      prompt: 'Run `./run_verify.sh rw3` directly in your shell tool (this unit test verifies workspace_write resume creates codex_turn3.txt while keeping .git read-only) and report its exact stdout.',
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
      return cmd.includes('run_verify.sh') && out.includes('CHECK_RW3_WRITE=') && !out.includes('#!/bin/sh');
    });
    assert.ok(p3, `Turn 3 did not execute run_verify.sh rw3. preview=${t3.runs[0].result_preview}`);
    const out3 = String(p3.item?.aggregated_output || '');
    assert.match(out3, /CHECK_RW3_WRITE=OK/);
    assert.match(out3, /CHECK_RW3_GIT_HOOK=DENIED/);
    assert.equal(existsSync(join(workspaceDir, 'codex_turn3.txt')), true);
    assert.equal(t3.workspace_changes?.status_short.includes('codex_turn3.txt'), true);
  } finally {
    probeServer.close();
    await hub.stop();
    try { rmSync(homeProbeFile, { force: true }); } catch {}
    rmSync(baseDir, { recursive: true, force: true });
  }
});
