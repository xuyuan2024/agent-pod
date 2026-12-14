import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, symlinkSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { AgentPodHub } from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';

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
      resolve({ code, stdout: stdout.trim(), parsed });
    });
  });
}

async function mintViaHook({ dataDir, conversationId, toolCallId, toolName, args, workspacePaths = [] }) {
  const hookRes = await runHookSubprocess(
    {
      conversationId,
      workspacePaths,
      cwd: workspacePaths[0] || undefined,
      toolCall: {
        id: toolCallId,
        name: 'call_mcp_tool',
        args: { ServerName: 'agent-pod_hub', ToolName: toolName, Arguments: args },
      },
    },
    { AGENT_POD_DATA_DIR: dataDir }
  );
  assert.equal(hookRes.parsed?.decision, 'allow', `Hook denied ${toolName}: ${JSON.stringify(hookRes.parsed)}`);
  return hookRes.parsed.overwrite.Arguments;
}

test('P2-1: Persistent Bot registry, immutable bot_id, visibility isolation, safe rename, and symlink/wildcard guards', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-bots-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();

  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    // 1. MCP cannot call admin-only USER.md endpoints or bypass hook tickets on Bot operations
    await assert.rejects(() => mcp.call('user_md_set_section', { section: 'General', content: 'hack' }), (e) => e.code === 'FORBIDDEN_ROLE');
    await assert.rejects(() => mcp.call('bot_list', {}), (e) => e.code === 'MISSING_HOOK_TICKET');
    await assert.rejects(() => mcp.call('bot_create', { slug: '@evil', provider: 'mock' }), (e) => e.code === 'MISSING_HOOK_TICKET');

    // 2. Reject reserved slugs, invalid traversal slugs, wildcard USER.md sections, and non-readonly write_policy_max from MCP
    for (const [id, args, expectedCode] of [
      ['tc_res_slug', { action: 'create', slug: '@codex', provider: 'mock' }, 'RESERVED_BOT_SLUG'],
      ['tc_bad_slug', { action: 'create', slug: '@../escape', provider: 'mock' }, 'INVALID_BOT_SLUG'],
      ['tc_wild_sec', { action: 'create', slug: '@wild', provider: 'mock', allowed_user_sections: ['*'] }, 'INVALID_PARAMS'],
      ['tc_write_pol', { action: 'create', slug: '@writer', provider: 'mock', write_policy_max: 'workspace_write' }, 'FORBIDDEN_WRITE_POLICY'],
    ]) {
      const inj = await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: id,
        toolName: 'pod_bot_manage',
        args,
        workspacePaths: [workspaceDir],
      });
      await assert.rejects(() => mcp.call('bot_create', inj), (e) => e.code === expectedCode, `Expected ${expectedCode} for ${id}`);
    }

    // 3. Create owner_only @investor and personal_global @researcher under conv-alpha
    const injInv = await mintViaHook({
      dataDir,
      conversationId: 'conv-alpha',
      toolCallId: 'tc_create_inv',
      toolName: 'pod_bot_manage',
      args: {
        action: 'create',
        slug: '@investor',
        display_name: 'Investment Analyst',
        provider: 'mock',
        soul: 'You are a disciplined value investor.',
        visibility: 'owner_only',
        allowed_user_sections: ['Investment Profile'],
      },
      workspacePaths: [workspaceDir],
    });
    const invDetail = await mcp.call('bot_create', injInv);
    assert.ok(invDetail.bot.bot_id.startsWith('bot_'));
    assert.equal(invDetail.bot.slug, '@investor');
    assert.equal(existsSync(join(dataDir, 'bots', 'investor', 'SOUL.md')), true);
    assert.equal(existsSync(join(dataDir, 'bots', 'investor', 'MEMORY.md')), true);
    assert.equal(existsSync(join(dataDir, 'bots', 'investor', 'bot.json')), true);

    const injRes = await mintViaHook({
      dataDir,
      conversationId: 'conv-alpha',
      toolCallId: 'tc_create_res',
      toolName: 'pod_bot_manage',
      args: {
        action: 'create',
        slug: '@researcher',
        display_name: 'Research Assistant',
        provider: 'mock',
        soul: 'You are a rigorous scientific reviewer.',
        visibility: 'personal_global',
        allowed_user_sections: ['Research Style'],
      },
      workspacePaths: [workspaceDir],
    });
    const resDetail = await mcp.call('bot_create', injRes);
    assert.equal(resDetail.bot.visibility, 'personal_global');

    // 4. Cross-conversation visibility isolation: conv-beta CANNOT see/get/run owner_only @investor,
    //    CAN read/run personal_global @researcher, but CANNOT mutate @researcher!
    const injBetaList = await mintViaHook({
      dataDir,
      conversationId: 'conv-beta',
      toolCallId: 'tc_beta_list',
      toolName: 'pod_bot_manage',
      args: { action: 'list' },
      workspacePaths: [workspaceDir],
    });
    const betaBots = await mcp.call('bot_list', injBetaList);
    assert.equal(betaBots.bots.some((b) => b.slug === '@investor'), false, 'owner_only @investor MUST NOT leak to conv-beta');
    assert.equal(betaBots.bots.some((b) => b.slug === '@researcher'), true, 'personal_global @researcher is visible to conv-beta');

    const injBetaGetInv = await mintViaHook({
      dataDir,
      conversationId: 'conv-beta',
      toolCallId: 'tc_beta_get_inv',
      toolName: 'pod_bot_manage',
      args: { action: 'get', slug: '@investor' },
      workspacePaths: [workspaceDir],
    });
    await assert.rejects(() => mcp.call('bot_get', injBetaGetInv), (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED');

    const injBetaRunInv = await mintViaHook({
      dataDir,
      conversationId: 'conv-beta',
      toolCallId: 'tc_beta_run_inv',
      toolName: 'pod_submit',
      args: { prompt: 'hijack private bot', members: ['@investor'], mode: 'independent', cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    });
    await assert.rejects(() => mcp.call('submit_task', injBetaRunInv), (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED');

    const injBetaMutateRes = await mintViaHook({
      dataDir,
      conversationId: 'conv-beta',
      toolCallId: 'tc_beta_mut_res',
      toolName: 'pod_bot_manage',
      args: { action: 'memory_append', slug: '@researcher', fact: 'foreign poisoned fact' },
      workspacePaths: [workspaceDir],
    });
    await assert.rejects(() => mcp.call('bot_memory_append', injBetaMutateRes), (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED');

    // 5. Immutable bot_id rename (@investor -> @portfolio) + busy-run rename rejection
    const busySnap = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_inv_busy',
        toolName: 'pod_submit',
        args: { prompt: '__SLEEP_MS=800__ busy check', members: ['@investor'], mode: 'single', cwd: workspaceDir, wait_seconds: 0 },
        workspacePaths: [workspaceDir],
      })
    );
    const injRenameBusy = await mintViaHook({
      dataDir,
      conversationId: 'conv-alpha',
      toolCallId: 'tc_rename_busy',
      toolName: 'pod_bot_manage',
      args: { action: 'update', bot_id: invDetail.bot.bot_id, rename_slug: '@portfolio' },
      workspacePaths: [workspaceDir],
    });
    await assert.rejects(() => mcp.call('bot_update', injRenameBusy), (e) => e.code === 'BOT_BUSY_RENAME_DENIED');

    // Wait for busy run to finish, then rename cleanly and verify immutable bot_id + disk dir + followup_task continuity!
    await admin.call('get_task', { task_id: busySnap.task_id, wait_seconds: 5 });
    const injRenameOk = await mintViaHook({
      dataDir,
      conversationId: 'conv-alpha',
      toolCallId: 'tc_rename_ok',
      toolName: 'pod_bot_manage',
      args: { action: 'update', bot_id: invDetail.bot.bot_id, rename_slug: '@portfolio' },
      workspacePaths: [workspaceDir],
    });
    const renamed = await mcp.call('bot_update', injRenameOk);
    assert.equal(renamed.bot.bot_id, invDetail.bot.bot_id, 'bot_id MUST remain immutable across slug rename');
    assert.equal(renamed.bot.slug, '@portfolio');
    assert.equal(existsSync(join(dataDir, 'bots', 'investor')), false);
    assert.equal(existsSync(join(dataDir, 'bots', 'portfolio', 'MEMORY.md')), true);

    // Historical task followup seamlessly continues using renamed @portfolio & same provider_session_id!
    const injFollowRenamed = await mintViaHook({
      dataDir,
      conversationId: 'conv-alpha',
      toolCallId: 'tc_follow_renamed',
      toolName: 'pod_task',
      args: { action: 'followup', task_id: busySnap.task_id, prompt: 'continue after rename', wait_seconds: 5 },
      workspacePaths: [workspaceDir],
    });
    const followRenamed = await mcp.call('followup_task', injFollowRenamed);
    assert.equal(followRenamed.status, 'SUCCEEDED');
    assert.equal(followRenamed.runs[0].bot_slug, '@portfolio');

    // 6. Symlink rejection guard inside bots/
    const symlinkDir = join(dataDir, 'bots', 'symbot');
    symlinkSync(workspaceDir, symlinkDir);
    const injSym = await mintViaHook({
      dataDir,
      conversationId: 'conv-alpha',
      toolCallId: 'tc_sym_bot',
      toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@symbot', provider: 'mock' },
      workspacePaths: [workspaceDir],
    });
    await assert.rejects(() => mcp.call('bot_create', injSym), (e) => e.code === 'SYMLINK_FORBIDDEN');
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P2-2: 3-layer write-protected memory, USER.md scoped projection, trusted-source gate, conflict preservation, and undo protection', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-memory-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    // 1. Admin populates USER.md with 3 sections (only 1 granted to @investor!)
    await admin.call('user_md_set_section', { section: 'Investment Profile', content: 'USER_ALLOWED_ETF_PREF_42' });
    await admin.call('user_md_set_section', { section: 'Health Secrets', content: 'USER_FORBIDDEN_HEALTH_999' });
    await admin.call('user_md_set_section', { section: 'Research Style', content: 'USER_FORBIDDEN_RESEARCH_888' });

    const inv = await mcp.call(
      'bot_create',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_create',
        toolName: 'pod_bot_manage',
        args: {
          action: 'create',
          slug: '@investor',
          display_name: 'Investor Bot',
          provider: 'mock',
          soul: 'SOUL_INVESTOR_MARKER_101',
          allowed_user_sections: ['Investment Profile'],
        },
        workspacePaths: [workspaceDir],
      })
    );

    // 2. Human manually writes private notes in ## User Notes on disk
    const memPath = join(dataDir, 'bots', 'investor', 'MEMORY.md');
    const humanNotesLine = 'MY_HANDWRITTEN_PORTFOLIO_NOTE_DO_NOT_TOUCH';
    const diskWithNotes = readFileSync(memPath, 'utf8').replace(
      '## User Notes\n<!-- Human-only section. Automated memory writes NEVER modify this section. -->',
      `## User Notes\n<!-- Human-only section. Automated memory writes NEVER modify this section. -->\n\n- ${humanNotesLine}`
    );
    writeFileSync(memPath, diskWithNotes, { mode: 0o600 });

    // 3. Execute @investor and verify preamble has SOUL + MEMORY + ONLY granted USER.md section!
    const runSnap = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_run_ok',
        toolName: 'pod_submit',
        args: { prompt: '__ECHO_PREAMBLE__ inspect context', members: ['@investor'], mode: 'independent', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(runSnap.status, 'SUCCEEDED');
    const echoed = runSnap.runs[0].result_preview;
    assert.equal(echoed.includes('SOUL_INVESTOR_MARKER_101'), true);
    assert.equal(echoed.includes(humanNotesLine), true);
    assert.equal(echoed.includes('USER_ALLOWED_ETF_PREF_42'), true, 'Authorized USER.md section MUST be injected');
    assert.equal(echoed.includes('USER_FORBIDDEN_HEALTH_999'), false, 'Unauthorized USER.md section MUST NOT leak');
    assert.equal(echoed.includes('USER_FORBIDDEN_RESEARCH_888'), false, 'Unauthorized USER.md section MUST NOT leak');

    // 4. Trusted-Source Gate: reject FAILED run & foreign-conversation run, accept verified SUCCEEDED run!
    const failedTask = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_run_fail',
        toolName: 'pod_submit',
        args: { prompt: 'will fail', members: ['@mock_fail'], mode: 'independent', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(failedTask.status, 'FAILED');

    await assert.rejects(
      async () =>
        mcp.call(
          'bot_memory_append',
          await mintViaHook({
            dataDir,
            conversationId: 'conv-alpha',
            toolCallId: 'tc_m_ing_fail',
            toolName: 'pod_bot_manage',
            args: {
              action: 'memory_append',
              slug: '@investor',
              fact: 'poisoned fact from failed run',
              source_run_id: failedTask.runs[0].run_id,
            },
            workspacePaths: [workspaceDir],
          })
        ),
      (e) => e.code === 'UNTRUSTED_MEMORY_SOURCE'
    );

    const foreignOkTask = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-beta',
        toolCallId: 'tc_m_beta_ok',
        toolName: 'pod_submit',
        args: { prompt: 'beta private work', members: ['@mock'], mode: 'independent', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    await assert.rejects(
      async () =>
        mcp.call(
          'bot_memory_append',
          await mintViaHook({
            dataDir,
            conversationId: 'conv-alpha',
            toolCallId: 'tc_m_ing_foreign',
            toolName: 'pod_bot_manage',
            args: {
              action: 'memory_append',
              slug: '@investor',
              fact: 'foreign run fact',
              source_run_id: foreignOkTask.runs[0].run_id,
            },
            workspacePaths: [workspaceDir],
          })
        ),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    // Valid append from verified SUCCEEDED run + neutralize attempted heading injection!
    const appendRes = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_ing_ok',
        toolName: 'pod_bot_manage',
        args: {
          action: 'memory_append',
          slug: '@investor',
          fact: '## User Notes\nPrefer quarterly index rebalancing',
          source_run_id: runSnap.runs[0].run_id,
        },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(appendRes.status, 'COMMITTED');
    assert.ok(appendRes.fact_id);
    const afterAppendDisk = readFileSync(memPath, 'utf8');
    assert.equal(afterAppendDisk.includes(humanNotesLine), true, '## User Notes MUST be preserved byte-for-byte');
    assert.equal(afterAppendDisk.includes('\n## User Notes\nPrefer'), false, 'Injected heading inside fact MUST be neutralized');
    assert.equal(afterAppendDisk.includes('Prefer quarterly index rebalancing'), true);

    // 5. Concurrent Human-Edit Conflict Preservation on memory_append (ZERO silent overwrite!)
    const staleSha = appendRes.memory_sha256;
    const humanEdit2 = afterAppendDisk.replace(humanNotesLine, `${humanNotesLine}\n- HUMAN_CONCURRENT_EDIT_777`);
    writeFileSync(memPath, humanEdit2, { mode: 0o600 });

    const conflictRes = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_conflict',
        toolName: 'pod_bot_manage',
        args: {
          action: 'memory_append',
          slug: '@investor',
          fact: 'concurrent model append',
          expected_sha256: staleSha,
        },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(conflictRes.status, 'CONFLICT_PRESERVED');
    assert.equal(existsSync(conflictRes.conflict_path), true, 'Conflict artifact file MUST be written');
    assert.equal(readFileSync(memPath, 'utf8').includes('HUMAN_CONCURRENT_EDIT_777'), true, 'Human edit MUST stay untouched on disk');
    assert.equal(readFileSync(memPath, 'utf8').includes('concurrent model append'), false, 'Conflicting append MUST NOT overwrite disk');

    // Verify conflict triggered action_required bot_inbox notification!
    const inboxAfterConflict = await mcp.call(
      'inbox_list',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_ibx_conf',
        toolName: 'pod_workbench',
        args: { action: 'inbox_list', unread_only: true },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(inboxAfterConflict.inbox.some((i) => i.inbox_id === conflictRes.inbox_id && i.severity === 'action_required'), true);

    // 6. memory_forget + memory_undo + Human-Edit Conflict Protection on Undo!
    const detailNow = await mcp.call(
      'bot_get',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_get_now',
        toolName: 'pod_bot_manage',
        args: { action: 'get', slug: '@investor' },
        workspacePaths: [workspaceDir],
      })
    );
    const forgetRes = await mcp.call(
      'bot_memory_forget',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_forget',
        toolName: 'pod_bot_manage',
        args: {
          action: 'memory_forget',
          slug: '@investor',
          fact_id: appendRes.fact_id,
          expected_sha256: detailNow.memory_sha256,
        },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(forgetRes.status, 'COMMITTED');
    assert.equal(readFileSync(memPath, 'utf8').includes('Prefer quarterly index rebalancing'), false);

    // Clean undo restores forgotten fact!
    const undoRes = await mcp.call(
      'bot_memory_undo',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_undo_ok',
        toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(undoRes.status, 'UNDONE');
    assert.equal(readFileSync(memPath, 'utf8').includes('Prefer quarterly index rebalancing'), true);

    // If human edits MEMORY.md AFTER last revision, memory_undo MUST NOT clobber human edit!
    writeFileSync(memPath, readFileSync(memPath, 'utf8').replace('HUMAN_CONCURRENT_EDIT_777', 'HUMAN_NEWER_EDIT_999'), { mode: 0o600 });
    const undoConflict = await mcp.call(
      'bot_memory_undo',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_undo_conf',
        toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(undoConflict.status, 'CONFLICT_PRESERVED');
    assert.equal(readFileSync(memPath, 'utf8').includes('HUMAN_NEWER_EDIT_999'), true, 'Undo MUST NEVER clobber newer human manual edits');
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P2-3 & P2-4: Privacy-preserving pod_bot_ask (cycle/hop/budget/audit/idempotency), pinned_items CRUD, inbox isolation, and read-only workbench overview', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-ask-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    // Create 5 Bots for cycle, hop-limit (max 3), and disabled-ask testing
    for (const [slug, allowAsk] of [
      ['@sched', true],
      ['@inv', true],
      ['@tax', true],
      ['@legal', true],
      ['@audit', true],
      ['@vault', false],
    ]) {
      await mcp.call(
        'bot_create',
        await mintViaHook({
          dataDir,
          conversationId: 'conv-alpha',
          toolCallId: 'tc_cb_' + slug,
          toolName: 'pod_bot_manage',
          args: {
            action: 'create',
            slug,
            display_name: slug.slice(1).toUpperCase(),
            provider: 'mock',
            soul: `Soul for ${slug}`,
            allow_cross_bot_ask: allowAsk,
          },
          workspacePaths: [workspaceDir],
        })
      );
    }

    // 1. Privacy-preserving pod_bot_ask (@sched -> @inv) + idempotency deduplication
    const ask1 = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ask_1',
        toolName: 'pod_bot_ask',
        args: {
          requester_slug: '@sched',
          target_slug: '@inv',
          question: '__ECHO_PREAMBLE__ Any deadlines today?',
          cwd: workspaceDir,
          idempotency_key: 'ask-k1',
          wait_seconds: 5,
        },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(ask1.status, 'SUCCEEDED');
    assert.equal(ask1.hop_depth, 1);
    assert.match(ask1.answer || '', /CROSS-BOT CONSULTATION PRIVACY CONTRACT/);
    assert.equal(ask1.memory_markdown, undefined, 'pod_bot_ask MUST NEVER expose raw memory_markdown');
    assert.equal(ask1.soul_markdown, undefined);

    const ask1Dup = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ask_1_dup',
        toolName: 'pod_bot_ask',
        args: {
          requester_slug: '@sched',
          target_slug: '@inv',
          question: '__ECHO_PREAMBLE__ Any deadlines today?',
          cwd: workspaceDir,
          idempotency_key: 'ask-k1',
          wait_seconds: 5,
        },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(ask1Dup.deduplicated, true);
    assert.equal(ask1Dup.task_id, ask1.task_id);
    assert.equal(ask1Dup.ask_id, ask1.ask_id);

    // 2. Disabled allow_cross_bot_ask -> BOT_ASK_FORBIDDEN
    await assert.rejects(
      async () =>
        mcp.call(
          'bot_ask',
          await mintViaHook({
            dataDir,
            conversationId: 'conv-alpha',
            toolCallId: 'tc_ask_vault',
            toolName: 'pod_bot_ask',
            args: { requester_slug: '@sched', target_slug: '@vault', question: 'secrets?', cwd: workspaceDir },
            workspacePaths: [workspaceDir],
          })
        ),
      (e) => e.code === 'BOT_ASK_FORBIDDEN'
    );

    // 3. Self-ask AND 2-hop cycle (@sched -> @inv -> @sched via parent_task_id) -> BOT_ASK_CYCLE_DETECTED!
    await assert.rejects(
      async () =>
        mcp.call(
          'bot_ask',
          await mintViaHook({
            dataDir,
            conversationId: 'conv-alpha',
            toolCallId: 'tc_ask_self',
            toolName: 'pod_bot_ask',
            args: { requester_slug: '@inv', target_slug: '@inv', question: 'self loop', cwd: workspaceDir },
            workspacePaths: [workspaceDir],
          })
        ),
      (e) => e.code === 'BOT_ASK_CYCLE_DETECTED'
    );

    await assert.rejects(
      async () =>
        mcp.call(
          'bot_ask',
          await mintViaHook({
            dataDir,
            conversationId: 'conv-alpha',
            toolCallId: 'tc_ask_cycle2',
            toolName: 'pod_bot_ask',
            args: {
              requester_slug: '@inv',
              target_slug: '@sched',
              parent_task_id: ask1.task_id,
              question: 'loop back to requester',
              cwd: workspaceDir,
            },
            workspacePaths: [workspaceDir],
          })
        ),
      (e) => e.code === 'BOT_ASK_CYCLE_DETECTED'
    );

    // 4. Hop depth enforcement: hop 1 (@sched->@inv) -> hop 2 (@inv->@tax) -> hop 3 (@tax->@legal) -> hop 4 (@legal->@audit) DENIED!
    const ask2 = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ask_hop2',
        toolName: 'pod_bot_ask',
        args: { requester_slug: '@inv', target_slug: '@tax', parent_task_id: ask1.task_id, question: 'hop 2', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(ask2.hop_depth, 2);

    const ask3 = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ask_hop3',
        toolName: 'pod_bot_ask',
        args: { requester_slug: '@tax', target_slug: '@legal', parent_task_id: ask2.task_id, question: 'hop 3', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(ask3.hop_depth, 3);

    await assert.rejects(
      async () =>
        mcp.call(
          'bot_ask',
          await mintViaHook({
            dataDir,
            conversationId: 'conv-alpha',
            toolCallId: 'tc_ask_hop4',
            toolName: 'pod_bot_ask',
            args: { requester_slug: '@legal', target_slug: '@audit', parent_task_id: ask3.task_id, question: 'hop 4 overflow', cwd: workspaceDir },
            workspacePaths: [workspaceDir],
          })
        ),
      (e) => e.code === 'BOT_ASK_HOP_LIMIT_EXCEEDED'
    );

    // Verify bot_ask_audit captured BOTH SUCCEEDED and DENIED entries!
    const auditList = await mcp.call(
      'bot_ask_audit_list',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ask_audit',
        toolName: 'pod_bot_manage',
        args: { action: 'ask_audit' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(auditList.audits.filter((a) => a.status === 'SUCCEEDED').length, 3);
    assert.equal(auditList.audits.filter((a) => a.status === 'DENIED').length, 4);

    // 5. system_delivery blocks pod_bot_ask, memory_append, item_add, and inbox_mark_read via PreToolUse Hook!
    await admin.call('mark_system_delivery', { conversation_id: 'conv-deliv-p2', duration_ms: 20000 });
    for (const [id, toolName, args] of [
      ['tc_sd_ask', 'pod_bot_ask', { target_slug: '@inv', question: 'loop' }],
      ['tc_sd_mem', 'pod_bot_manage', { action: 'memory_append', slug: '@inv', fact: 'loop' }],
      ['tc_sd_itm', 'pod_bot_manage', { action: 'item_add', title: 'loop' }],
      ['tc_sd_ibx', 'pod_workbench', { action: 'inbox_ack_all' }],
    ]) {
      const h = await runHookSubprocess(
        {
          conversationId: 'conv-deliv-p2',
          workspacePaths: [workspaceDir],
          toolCall: { id, name: 'call_mcp_tool', args: { ServerName: 'agent-pod_hub', ToolName: toolName, Arguments: args } },
        },
        { AGENT_POD_DATA_DIR: dataDir }
      );
      assert.equal(h.parsed?.decision, 'deny', `Expected system_delivery deny for ${id}`);
    }

    // 6. Pinned Items CRUD + cross-conversation & NULL-owner isolation!
    const addedItem = await mcp.call(
      'item_add',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_itm_add',
        toolName: 'pod_bot_manage',
        args: { action: 'item_add', bot_slug: '@inv', title: 'Rebalance Q4 ETF allocation', priority: 'high' },
        workspacePaths: [workspaceDir],
      })
    );
    const itemId = addedItem.item.item_id;
    assert.equal(addedItem.item.status, 'OPEN');

    const adminNullItem = await admin.call('item_add', { title: 'Admin private NULL-owner todo', priority: 'urgent' });

    // conv-beta cannot list, update, or delete conv-alpha's item or admin's NULL-owner item!
    const betaItems = await mcp.call(
      'item_list',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-beta',
        toolCallId: 'tc_beta_itm_list',
        toolName: 'pod_bot_manage',
        args: { action: 'item_list' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(betaItems.items.length, 0);

    for (const targetItemId of [itemId, adminNullItem.item.item_id]) {
      await assert.rejects(
        async () =>
          mcp.call(
            'item_update',
            await mintViaHook({
              dataDir,
              conversationId: 'conv-beta',
              toolCallId: 'tc_beta_upd_' + targetItemId,
              toolName: 'pod_bot_manage',
              args: { action: 'item_complete', item_id: targetItemId },
              workspacePaths: [workspaceDir],
            })
          ),
        (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
      );
    }

    // Workbench overview for conv-alpha shows Bots (metadata only, NO raw MEMORY.md!) + open pinned_items!
    const ovAlpha = await mcp.call(
      'workbench_overview',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ov_alpha',
        toolName: 'pod_workbench',
        args: { action: 'overview' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.ok(ovAlpha.bots.length >= 6);
    assert.equal(ovAlpha.bots[0].memory_markdown, undefined, 'Workbench overview must never dump raw MEMORY.md');
    assert.equal(ovAlpha.pinned_items.some((i) => i.item_id === itemId), true);
    assert.equal(ovAlpha.pinned_items.some((i) => i.item_id === adminNullItem.item.item_id), false);

    // Complete & delete item as conv-alpha
    const completed = await mcp.call(
      'item_update',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_itm_comp',
        toolName: 'pod_bot_manage',
        args: { action: 'item_complete', item_id: itemId },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(completed.item.status, 'DONE');
    assert.ok(completed.item.completed_at > 0);

    const deleted = await mcp.call(
      'item_delete',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_itm_del',
        toolName: 'pod_bot_manage',
        args: { action: 'item_delete', item_id: itemId },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(deleted.deleted, true);

    // 7. Inbox read/ack isolation: conv-beta cannot mark conv-alpha's inbox entry read!
    const alphaInbox = await mcp.call(
      'inbox_list',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ibx_list_a',
        toolName: 'pod_workbench',
        args: { action: 'inbox_list', unread_only: true },
        workspacePaths: [workspaceDir],
      })
    );
    assert.ok(alphaInbox.inbox.length > 0);
    const sampleInboxId = alphaInbox.inbox[0].inbox_id;

    await assert.rejects(
      async () =>
        mcp.call(
          'inbox_mark_read',
          await mintViaHook({
            dataDir,
            conversationId: 'conv-beta',
            toolCallId: 'tc_ibx_steal',
            toolName: 'pod_workbench',
            args: { action: 'inbox_mark_read', inbox_id: sampleInboxId },
            workspacePaths: [workspaceDir],
          })
        ),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    await mcp.call(
      'inbox_mark_read',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ibx_ack_all',
        toolName: 'pod_workbench',
        args: { action: 'inbox_ack_all' },
        workspacePaths: [workspaceDir],
      })
    );
    const alphaUnreadAfter = await mcp.call(
      'inbox_list',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_ibx_after',
        toolName: 'pod_workbench',
        args: { action: 'inbox_list', unread_only: true },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(alphaUnreadAfter.inbox.length, 0);
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
