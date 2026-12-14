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

test('P2-1 (Phase 2.1): Immutable member_key sessions across rename+slug reuse, alias duplicate rejection, dangling symlink, rollback compensation, and personal_global read redaction', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-bots-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();

  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    // 1. MCP cannot call admin-only USER.md / grant endpoints or bypass hook tickets
    await assert.rejects(() => mcp.call('user_md_set_section', { section: 'General', content: 'hack' }), (e) => e.code === 'FORBIDDEN_ROLE');
    await assert.rejects(() => mcp.call('bot_grant_user_sections', { slug: '@x', sections: ['General'] }), (e) => e.code === 'FORBIDDEN_ROLE');
    await assert.rejects(() => mcp.call('bot_list', {}), (e) => e.code === 'MISSING_HOOK_TICKET');
    await assert.rejects(() => mcp.call('bot_create', { slug: '@evil', provider: 'mock' }), (e) => e.code === 'MISSING_HOOK_TICKET');

    // 2. Reject reserved slugs, traversal slugs, wildcard USER.md sections, MCP self-granted USER.md sections (P0-02), and non-readonly write_policy_max
    for (const [id, args, expectedCode] of [
      ['tc_res_slug', { action: 'create', slug: '@codex', provider: 'mock' }, 'RESERVED_BOT_SLUG'],
      ['tc_bad_slug', { action: 'create', slug: '@../escape', provider: 'mock' }, 'INVALID_BOT_SLUG'],
      ['tc_wild_sec', { action: 'create', slug: '@wild', provider: 'mock', allowed_user_sections: ['*'] }, 'INVALID_PARAMS'],
      ['tc_self_grant', { action: 'create', slug: '@enum', provider: 'mock', allowed_user_sections: ['Investment Profile'] }, 'USER_SECTION_NOT_GRANTED'],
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

    // 3. Create owner_only @investor and personal_global @researcher (with distinct private soul vs public_summary!)
    const invDetail = await mcp.call(
      'bot_create',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_create_inv',
        toolName: 'pod_bot_manage',
        args: {
          action: 'create',
          slug: '@investor',
          display_name: 'Investment Analyst',
          provider: 'mock',
          soul: 'PRIVATE_SOUL_INVESTOR_CANARY',
          public_summary: 'PUBLIC_INVESTOR_PROFILE_OK',
          visibility: 'owner_only',
        },
        workspacePaths: [workspaceDir],
      })
    );
    assert.ok(invDetail.bot.bot_id.startsWith('bot_'));
    assert.deepEqual(invDetail.bot.granted_user_sections, []);
    assert.deepEqual(invDetail.bot.effective_user_sections, []);

    const resDetail = await mcp.call(
      'bot_create',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_create_res',
        toolName: 'pod_bot_manage',
        args: {
          action: 'create',
          slug: '@researcher',
          display_name: 'Research Assistant',
          provider: 'mock2',
          soul: 'PRIVATE_SOUL_RESEARCHER_SECRET_881',
          public_summary: 'PUBLIC_RESEARCHER_PROFILE_OK',
          visibility: 'personal_global',
        },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(resDetail.bot.visibility, 'personal_global');

    // Add a private learned fact to @researcher under owner conv-alpha
    await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_res_priv_fact',
        toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@researcher', fact: 'PRIVATE_LEARNED_RESEARCHER_992' },
        workspacePaths: [workspaceDir],
      })
    );

    // 4. P2-01 Cross-conversation visibility isolation:
    //    conv-beta CANNOT see/get/run owner_only @investor;
    //    conv-beta CAN discover personal_global @researcher, gets ONLY redacted metadata on bot_get (NO SOUL/MEMORY/revisions!),
    //    is DENIED memory_revisions, and running @researcher directly receives ONLY public_summary (ZERO private secrets)!
    const betaBots = await mcp.call(
      'bot_list',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-beta',
        toolCallId: 'tc_beta_list',
        toolName: 'pod_bot_manage',
        args: { action: 'list' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(betaBots.bots.some((b) => b.slug === '@investor'), false);
    assert.equal(betaBots.bots.some((b) => b.slug === '@researcher'), true);

    await assert.rejects(
      async () => mcp.call('bot_get', await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'tc_beta_get_inv', toolName: 'pod_bot_manage',
        args: { action: 'get', slug: '@investor' }, workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    const betaResDetail = await mcp.call(
      'bot_get',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-beta',
        toolCallId: 'tc_beta_get_res',
        toolName: 'pod_bot_manage',
        args: { action: 'get', slug: '@researcher' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(betaResDetail.private_fields_redacted, true);
    assert.equal(betaResDetail.bot.public_summary, 'PUBLIC_RESEARCHER_PROFILE_OK');
    assert.equal(betaResDetail.soul_markdown, undefined, 'Non-owner bot_get MUST NOT leak SOUL.md');
    assert.equal(betaResDetail.memory_markdown, undefined, 'Non-owner bot_get MUST NOT leak MEMORY.md');
    assert.equal(betaResDetail.recent_revisions, undefined, 'Non-owner bot_get MUST NOT leak revisions');

    await assert.rejects(
      async () => mcp.call('bot_memory_revisions', await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'tc_beta_revs_res', toolName: 'pod_bot_manage',
        args: { action: 'memory_revisions', slug: '@researcher' }, workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    const betaRunRes = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-beta',
        toolCallId: 'tc_beta_run_res',
        toolName: 'pod_submit',
        args: { prompt: '__ECHO_PREAMBLE__ public turn', members: ['@researcher'], mode: 'independent', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(betaRunRes.status, 'SUCCEEDED');
    assert.equal(betaRunRes.runs[0].result_preview.includes('PUBLIC_RESEARCHER_PROFILE_OK'), true);
    assert.equal(betaRunRes.runs[0].result_preview.includes('PRIVATE_SOUL_RESEARCHER_SECRET_881'), false);
    assert.equal(betaRunRes.runs[0].result_preview.includes('PRIVATE_LEARNED_RESEARCHER_992'), false);

    // 5. P1-07 Alias duplicate member rejection (investor / @investor / @INVESTOR / bot_id / mock / @MOCK)
    for (const [id, members] of [
      ['tc_dup_case', ['@investor', 'investor']],
      ['tc_dup_id', ['@investor', invDetail.bot.bot_id]],
      ['tc_dup_builtin', ['@mock', 'MOCK']],
    ]) {
      await assert.rejects(
        async () => mcp.call('submit_task', await mintViaHook({
          dataDir, conversationId: 'conv-alpha', toolCallId: id, toolName: 'pod_submit',
          args: { prompt: 'alias dup', members, mode: 'single', cwd: workspaceDir, wait_seconds: 2 },
          workspacePaths: [workspaceDir],
        })),
        (e) => e.code === 'DUPLICATE_TASK_MEMBERS',
        `Alias duplicate ${id} MUST be rejected`
      );
    }

    // 6. P1-01 Multi-member stateful thread -> busy rename rejected -> rename @investor->@portfolio ->
    //    re-create NEW Bot taking recycled slug @investor -> followup resumes EXACT SAME provider_session_id for @portfolio
    //    and NEVER collides with brand-new @investor!
    const multiSnap = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_multi_busy',
        toolName: 'pod_submit',
        args: { prompt: '__SLEEP_MS=600__ multi turn', members: ['@investor', '@researcher'], mode: 'single', cwd: workspaceDir, wait_seconds: 0 },
        workspacePaths: [workspaceDir],
      })
    );
    await assert.rejects(
      async () => mcp.call('bot_update', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_rename_busy', toolName: 'pod_bot_manage',
        args: { action: 'update', bot_id: invDetail.bot.bot_id, rename_slug: '@portfolio' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_BUSY_RENAME_DENIED'
    );

    const multiSettled = await admin.call('get_task', { task_id: multiSnap.task_id, wait_seconds: 5 });
    assert.equal(multiSettled.status, 'SUCCEEDED');
    const origInvRun = multiSettled.runs.find((r) => r.bot_id === invDetail.bot.bot_id);
    assert.ok(origInvRun?.provider_session_id);

    // P1-05: Inject SQLite trigger abort during updateBot (rename + SOUL update) -> verify disk directory & SOUL.md roll back cleanly!
    hub.db.exec(`
      CREATE TEMP TRIGGER fail_bot_update_once
      BEFORE UPDATE ON bots
      WHEN NEW.bot_id = '${invDetail.bot.bot_id}' AND NEW.slug = '@portfolio'
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_SQLITE_UPDATE_FAILURE');
      END;
    `);
    await assert.rejects(
      async () => mcp.call('bot_update', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_rename_fail_rb', toolName: 'pod_bot_manage',
        args: { action: 'update', bot_id: invDetail.bot.bot_id, rename_slug: '@portfolio', soul: 'SHOULD_ROLL_BACK' },
        workspacePaths: [workspaceDir],
      }))
    );
    hub.db.exec('DROP TRIGGER fail_bot_update_once;');
    assert.equal(existsSync(join(dataDir, 'bots', 'investor', 'SOUL.md')), true, 'Rollback must restore original botDir');
    assert.equal(existsSync(join(dataDir, 'bots', 'portfolio')), false, 'Rollback must not leave renamed dir behind');
    assert.equal(readFileSync(join(dataDir, 'bots', 'investor', 'SOUL.md'), 'utf8').includes('PRIVATE_SOUL_INVESTOR_CANARY'), true);

    // Now perform clean rename @investor -> @portfolio
    const renamed = await mcp.call(
      'bot_update',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_rename_ok',
        toolName: 'pod_bot_manage',
        args: { action: 'update', bot_id: invDetail.bot.bot_id, rename_slug: '@portfolio' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(renamed.bot.bot_id, invDetail.bot.bot_id);
    assert.equal(renamed.bot.slug, '@portfolio');

    // Create a brand-new Bot recycling the old slug `@investor`!
    const newInv = await mcp.call(
      'bot_create',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_reuse_inv_slug',
        toolName: 'pod_bot_manage',
        args: { action: 'create', slug: '@investor', display_name: 'Brand New Investor', provider: 'mock' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.notEqual(newInv.bot.bot_id, invDetail.bot.bot_id);

    // Followup on original multi-member task MUST resume EXACT SAME provider_session_id for @portfolio!
    const followRenamed = await mcp.call(
      'followup_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_follow_renamed',
        toolName: 'pod_task',
        args: { action: 'followup', task_id: multiSnap.task_id, prompt: 'continue after rename', wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(followRenamed.status, 'SUCCEEDED');
    const followPortRun = followRenamed.runs.find((r) => r.bot_id === invDetail.bot.bot_id);
    assert.equal(followPortRun.bot_slug, '@portfolio');
    assert.equal(
      followPortRun.provider_session_id,
      origInvRun.provider_session_id,
      'Renamed Bot MUST resume EXACT same provider_session_id via immutable member_key=bot_id'
    );

    // Running the brand-new `@investor` on the SAME thread gets a completely independent session UUID!
    const newInvTurn = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_new_inv_same_thr',
        toolName: 'pod_submit',
        args: { prompt: 'new investor turn', thread_id: multiSnap.thread_id, members: ['@investor'], mode: 'single', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(newInvTurn.status, 'SUCCEEDED');
    assert.notEqual(newInvTurn.runs[0].provider_session_id, origInvRun.provider_session_id, 'Recycled slug MUST NOT hijack old Bot session!');

    // P1-01: Updating SOUL.md automatically invalidates ACTIVE session -> next turn gets a fresh UUID!
    await mcp.call(
      'bot_update',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_upd_soul_inv',
        toolName: 'pod_bot_manage',
        args: { action: 'update', bot_id: invDetail.bot.bot_id, soul: 'UPDATED_SOUL_V2' },
        workspacePaths: [workspaceDir],
      })
    );
    const afterSoulTurn = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_after_soul_turn',
        toolName: 'pod_submit',
        args: { prompt: 'turn after soul change', thread_id: multiSnap.thread_id, members: ['@portfolio'], mode: 'single', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(afterSoulTurn.status, 'SUCCEEDED');
    assert.notEqual(afterSoulTurn.runs[0].provider_session_id, origInvRun.provider_session_id, 'SOUL update MUST invalidate old ACTIVE session');

    // 7. P1-04 Live symlink AND dangling symlink rejection inside bots/
    symlinkSync(workspaceDir, join(dataDir, 'bots', 'symbot'));
    await assert.rejects(
      async () => mcp.call('bot_create', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_sym_live', toolName: 'pod_bot_manage',
        args: { action: 'create', slug: '@symbot', provider: 'mock' }, workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'SYMLINK_FORBIDDEN'
    );

    symlinkSync(join(baseDir, 'does_not_exist_target'), join(dataDir, 'bots', 'danglingbot'));
    await assert.rejects(
      async () => mcp.call('bot_create', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_sym_dangling', toolName: 'pod_bot_manage',
        args: { action: 'create', slug: '@danglingbot', provider: 'mock' }, workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'SYMLINK_FORBIDDEN',
      'Dangling symlink MUST be caught via lstatSync (never masked by existsSync)!'
    );
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P2-2 (Phase 2.1): Admin-only USER.md grant ceiling, malformed USER.md/MEMORY.md guards, fenced code blocks, trusted-source digest gate, rollback, and hardened memory_undo', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-memory-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    // 1. Admin populates USER.md with 3 sections; Bot starts with ZERO grants!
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
        },
        workspacePaths: [workspaceDir],
      })
    );

    // P0-02: MCP cannot self-grant via updateBot either!
    await assert.rejects(
      async () => mcp.call('bot_update', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_self_grant_upd', toolName: 'pod_bot_manage',
        args: { action: 'update', slug: '@investor', allowed_user_sections: ['Investment Profile'] },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'USER_SECTION_NOT_GRANTED'
    );

    // Admin grants ONLY ['Investment Profile'], then owner enables it (subset of granted)
    const granted = await admin.call('bot_grant_user_sections', { bot_id: inv.bot.bot_id, sections: ['Investment Profile'] });
    assert.deepEqual(granted.bot.granted_user_sections, ['Investment Profile']);
    await mcp.call(
      'bot_update',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_allow_granted',
        toolName: 'pod_bot_manage',
        args: { action: 'update', slug: '@investor', allowed_user_sections: ['Investment Profile'] },
        workspacePaths: [workspaceDir],
      })
    );

    // 2. Human writes ## User Notes containing a FENCED CODE BLOCK with a fake `## Learned Facts` heading (P2-02)!
    const memPath = join(dataDir, 'bots', 'investor', 'MEMORY.md');
    const humanBlock = [
      '## User Notes',
      '<!-- Human-only section. Automated memory writes NEVER modify this section. -->',
      '',
      '- MY_HANDWRITTEN_PORTFOLIO_NOTE_DO_NOT_TOUCH',
      '```markdown',
      '## Learned Facts',
      '- fake heading inside fenced code block',
      '```',
    ].join('\n');
    const diskWithNotes = readFileSync(memPath, 'utf8').replace(
      '## User Notes\n<!-- Human-only section. Automated memory writes NEVER modify this section. -->',
      humanBlock
    );
    writeFileSync(memPath, diskWithNotes, { mode: 0o600 });
    const exactProtectedPrefix = diskWithNotes.slice(0, diskWithNotes.lastIndexOf('## Learned Facts'));

    // 3. Execute stateful turn -> verify ONLY granted USER.md section injected + exact User Notes present!
    const runSnap = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_run_ok',
        toolName: 'pod_submit',
        args: { prompt: '__ECHO_PREAMBLE__ inspect context', members: ['@investor'], mode: 'single', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(runSnap.status, 'SUCCEEDED');
    const firstSessionUuid = runSnap.runs[0].provider_session_id;
    const echoed = runSnap.runs[0].result_preview;
    assert.equal(echoed.includes('SOUL_INVESTOR_MARKER_101'), true);
    assert.equal(echoed.includes('MY_HANDWRITTEN_PORTFOLIO_NOTE_DO_NOT_TOUCH'), true);
    assert.equal(echoed.includes('USER_ALLOWED_ETF_PREF_42'), true);
    assert.equal(echoed.includes('USER_FORBIDDEN_HEALTH_999'), false);
    assert.equal(echoed.includes('USER_FORBIDDEN_RESEARCH_888'), false);

    // P0-02: Malformed USER.md (duplicate or indented heading) MUST fail closed!
    const userMdPath = join(dataDir, 'USER.md');
    const cleanUserMd = readFileSync(userMdPath, 'utf8');
    writeFileSync(userMdPath, cleanUserMd + '\n## Investment Profile\nDUPLICATE_POISON\n', { mode: 0o600 });
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_dup_usermd', toolName: 'pod_submit',
        args: { prompt: 'read dup usermd', members: ['@investor'], mode: 'independent', cwd: workspaceDir, wait_seconds: 2 },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'MALFORMED_USER_MD'
    );
    writeFileSync(userMdPath, cleanUserMd + '\n  ## Indented Ambiguous\nSECRET\n', { mode: 0o600 });
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_ind_usermd', toolName: 'pod_submit',
        args: { prompt: 'read indented usermd', members: ['@investor'], mode: 'independent', cwd: workspaceDir, wait_seconds: 2 },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'MALFORMED_USER_MD'
    );
    writeFileSync(userMdPath, cleanUserMd, { mode: 0o600 });

    // P0-02 + P1-01: Revoking USER.md grant narrows allowed_user_sections AND invalidates ACTIVE session!
    await admin.call('bot_grant_user_sections', { bot_id: inv.bot.bot_id, sections: [] });
    const afterRevokePs = hub.db.prepare('SELECT status FROM provider_sessions WHERE provider_session_id = ?').get(firstSessionUuid);
    assert.equal(afterRevokePs.status, 'INVALIDATED', 'Revoking USER.md grant MUST invalidate ACTIVE provider_session');

    // 4. P1-06 Trusted-Source Gate: reject FAILED run, task-only with missing events_sha256, RUNNING/INTERRUPTED run, and foreign run!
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
    await assert.rejects(
      async () => mcp.call('bot_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_ing_fail', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'poisoned', source_run_id: failedTask.runs[0].run_id },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'UNTRUSTED_MEMORY_SOURCE'
    );

    // Task-only bypass test: SUCCEEDED task whose run lacks valid 64-hex events_sha256 MUST be rejected!
    const unverifiedTask = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_unver_tsk', toolName: 'pod_submit',
        args: { prompt: 'ok task', members: ['@mock'], mode: 'independent', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    hub.db.prepare('UPDATE task_runs SET events_sha256 = NULL WHERE task_id = ?').run(unverifiedTask.task_id);
    await assert.rejects(
      async () => mcp.call('bot_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_ing_nodigest', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'no digest fact', source_task_id: unverifiedTask.task_id },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'UNTRUSTED_MEMORY_SOURCE',
      'Task-only source with missing run events_sha256 MUST be rejected!'
    );

    // P1-05: SQLite commit failure rollback on memory_append restores disk MEMORY.md!
    const memBeforeRb = readFileSync(memPath, 'utf8');
    hub.db.exec(`
      CREATE TEMP TRIGGER fail_mem_rev_once
      BEFORE INSERT ON memory_revisions
      WHEN NEW.operation = 'append'
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_MEM_REV_DB_FAIL');
      END;
    `);
    await assert.rejects(
      async () => mcp.call('bot_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_append_rb', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'must rollback from disk' },
        workspacePaths: [workspaceDir],
      }))
    );
    hub.db.exec('DROP TRIGGER fail_mem_rev_once;');
    assert.equal(readFileSync(memPath, 'utf8'), memBeforeRb, 'Disk MEMORY.md MUST roll back byte-for-byte on SQLite failure');

    // Valid append from verified SUCCEEDED run -> byte-for-byte User Notes preservation (including fenced code block!)
    const append1 = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_ing_ok1',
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
    assert.equal(append1.status, 'COMMITTED');
    const afterAppend1 = readFileSync(memPath, 'utf8');
    assert.equal(afterAppend1.startsWith(exactProtectedPrefix), true, '## User Notes MUST be preserved BYTE-FOR-BYTE across fenced code block!');
    assert.equal(afterAppend1.includes('verified_run:' + runSnap.runs[0].run_id), true);

    const append2 = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: 'tc_m_ing_ok2',
        toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'Second fact for undo order test' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(append2.status, 'COMMITTED');

    // 5. P0-03 Hardened memory_undo checks:
    //    (a) Reject explicit 'init' revision_id (NEVER wipes MEMORY.md!)
    const allRevs = await mcp.call(
      'bot_memory_revisions',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_revs', toolName: 'pod_bot_manage',
        args: { action: 'memory_revisions', slug: '@investor' }, workspacePaths: [workspaceDir],
      })
    );
    const initMemRev = allRevs.revisions.find((r) => r.file_kind === 'MEMORY' && r.operation === 'init');
    assert.ok(initMemRev);
    await assert.rejects(
      async () => mcp.call('bot_memory_undo', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_undo_init', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor', revision_id: initMemRev.revision_id },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'REVISION_NOT_REVERSIBLE',
      'memory_undo MUST reject init revision!'
    );

    //    (b) Reject non-latest revision_id
    await assert.rejects(
      async () => mcp.call('bot_memory_undo', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_undo_old', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor', revision_id: append1.revision_id },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'NON_LATEST_REVISION_UNDO_DENIED'
    );

    //    (c) Valid undo of latest managed revision (append2) restores Learned Facts while preserving User Notes BYTE-FOR-BYTE!
    const undoOk = await mcp.call(
      'bot_memory_undo',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_undo_ok', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor' }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(undoOk.status, 'UNDONE');
    const afterUndoDisk = readFileSync(memPath, 'utf8');
    assert.equal(afterUndoDisk.startsWith(exactProtectedPrefix), true, 'Undo MUST preserve ## User Notes BYTE-FOR-BYTE!');
    assert.equal(afterUndoDisk.includes('Second fact for undo order test'), false);
    assert.equal(afterUndoDisk.includes('Prefer quarterly index rebalancing'), true);

    //    (d) Human edits MEMORY.md AFTER latest revision; caller passes the NEW human-edited disk SHA-256
    //        in expected_sha256 -> MUST STILL return CONFLICT_PRESERVED (cannot bypass managed baseline!)
    const humanEdited = afterUndoDisk.replace('MY_HANDWRITTEN_PORTFOLIO_NOTE_DO_NOT_TOUCH', 'HUMAN_NEWER_EDIT_999');
    writeFileSync(memPath, humanEdited, { mode: 0o600 });
    const detailAfterHuman = await mcp.call(
      'bot_get',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_get_human', toolName: 'pod_bot_manage',
        args: { action: 'get', slug: '@investor' }, workspacePaths: [workspaceDir],
      })
    );
    const undoBypassAttempt = await mcp.call(
      'bot_memory_undo',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_undo_bypass', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor', expected_sha256: detailAfterHuman.memory_sha256 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(undoBypassAttempt.status, 'CONFLICT_PRESERVED', 'Passing current human-edited SHA-256 MUST NOT bypass managed baseline check!');
    assert.equal(readFileSync(memPath, 'utf8'), humanEdited, 'Human-edited MEMORY.md MUST remain untouched byte-for-byte!');
    assert.equal(
      readFileSync(undoBypassAttempt.conflict_path, 'utf8').includes('HUMAN_NEWER_EDIT_999'),
      true,
      'Proposed conflict artifact from Learned-Facts-only undo MUST preserve human ## User Notes!'
    );

    // 6. P2-02: Duplicate real `## Learned Facts` heading outside code fences -> fail-closed MALFORMED_MEMORY_STRUCTURE!
    writeFileSync(memPath, humanEdited + '\n## Learned Facts\n- duplicate section\n', { mode: 0o600 });
    await assert.rejects(
      async () => mcp.call('bot_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_dup_hdr', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'should fail closed' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'MALFORMED_MEMORY_STRUCTURE'
    );
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P2-3 & P2-4 (Phase 2.1): Anti-echo canary privacy proof on pod_bot_ask across ALL exits, true ancestor lineage + sibling branches + concurrent atomic budget + persisted system_delivery + read-only workbench split', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-ask-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  let hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    // 1. Populate sensitive USER.md section and grant it to @inv (so direct owner turn sees it, while pod_bot_ask MUST withhold it!)
    await admin.call('user_md_set_section', { section: 'Brokerage', content: 'CANARY_USER_MD_ACCOUNT_7741' });

    for (const [slug, allowAsk, soul, pubSummary] of [
      ['@sched', true, 'SOUL_SCHED_SECRET', 'Public scheduler profile'],
      ['@inv', true, 'CANARY_SOUL_SECRET_1122', 'PUBLIC_INV_SAFE_SUMMARY_OK'],
      ['@tax', true, 'SOUL_TAX_SECRET', 'Public tax profile'],
      ['@legal', true, 'SOUL_LEGAL_SECRET', 'Public legal profile'],
      ['@audit', true, 'SOUL_AUDIT_SECRET', 'Public audit profile'],
      ['@vault', false, 'SOUL_VAULT_SECRET', 'Vault disabled'],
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
            soul,
            public_summary: pubSummary,
            allow_cross_bot_ask: allowAsk,
          },
          workspacePaths: [workspaceDir],
        })
      );
    }

    // Grant & enable Brokerage USER.md section on @inv, plus plant canaries in ## User Notes and ## Learned Facts!
    await admin.call('bot_grant_user_sections', { slug: '@inv', sections: ['Brokerage'] });
    await mcp.call(
      'bot_update',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_inv_allow_brk', toolName: 'pod_bot_manage',
        args: { action: 'update', slug: '@inv', allowed_user_sections: ['Brokerage'] },
        workspacePaths: [workspaceDir],
      })
    );
    const invMemPath = join(dataDir, 'bots', 'inv', 'MEMORY.md');
    writeFileSync(
      invMemPath,
      readFileSync(invMemPath, 'utf8').replace(
        '## User Notes\n<!-- Human-only section. Automated memory writes NEVER modify this section. -->',
        '## User Notes\n<!-- Human-only section. Automated memory writes NEVER modify this section. -->\n\n- CANARY_USER_NOTES_SECRET_3344'
      ),
      { mode: 0o600 }
    );
    await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_inv_canary_fact', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@inv', fact: 'CANARY_LEARNED_FACT_SECRET_5566' },
        workspacePaths: [workspaceDir],
      })
    );

    const PRIVATE_CANARIES = [
      'CANARY_SOUL_SECRET_1122',
      'CANARY_USER_NOTES_SECRET_3344',
      'CANARY_LEARNED_FACT_SECRET_5566',
      'CANARY_USER_MD_ACCOUNT_7741',
    ];

    // 2. P0-01 Adversarial anti-echo privacy test on pod_bot_ask across EVERY output exit!
    //    Even when mock worker echoes its ENTIRE stdin prompt (__ECHO_PREAMBLE__), ZERO private canaries may appear anywhere!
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
    assert.equal(ask1.answer.includes('CROSS-BOT CONSULTATION PRIVACY CONTRACT'), true);
    assert.equal(ask1.answer.includes('PUBLIC_INV_SAFE_SUMMARY_OK'), true, 'Explicit public_summary MUST be available');

    const askTaskRow = hub.db.prepare('SELECT thread_id FROM tasks WHERE task_id = ?').get(ask1.task_id);
    const threadDetail = await admin.call('get_thread', { thread_id: askTaskRow.thread_id, include_untrusted: true });
    const runPage = await admin.call('get_run_page', { run_id: ask1.run_id, offset: 0, limit: 48000 });
    const inboxAll = await admin.call('inbox_list', { limit: 50 });

    const allExitsBlob = JSON.stringify({
      ask1,
      threadDetail,
      runPage,
      inboxAll,
    });
    for (const canary of PRIVATE_CANARIES) {
      assert.equal(
        allExitsBlob.includes(canary),
        false,
        `CRITICAL PRIVACY LEAK: private canary "${canary}" leaked through pod_bot_ask exits!`
      );
    }

    // 3. Idempotency deduplication + P1-03 lineage-bound IDEMPOTENCY_CONFLICT!
    const ask1Dup = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_1_dup', toolName: 'pod_bot_ask',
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
    assert.equal(ask1Dup.ask_id, ask1.ask_id);

    // Same idempotency_key with different requester_slug -> IDEMPOTENCY_CONFLICT!
    await assert.rejects(
      async () => mcp.call('bot_ask', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_1_conflict', toolName: 'pod_bot_ask',
        args: {
          requester_slug: '@tax',
          target_slug: '@inv',
          question: '__ECHO_PREAMBLE__ Any deadlines today?',
          cwd: workspaceDir,
          idempotency_key: 'ask-k1',
          wait_seconds: 5,
        },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'IDEMPOTENCY_CONFLICT'
    );

    // 4. Disabled allow_cross_bot_ask on BOTH target AND requester!
    await assert.rejects(
      async () => mcp.call('bot_ask', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_vault_tgt', toolName: 'pod_bot_ask',
        args: { requester_slug: '@sched', target_slug: '@vault', question: 'secrets?', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_ASK_FORBIDDEN'
    );
    await assert.rejects(
      async () => mcp.call('bot_ask', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_vault_req', toolName: 'pod_bot_ask',
        args: { requester_slug: '@vault', target_slug: '@inv', question: 'from disabled requester', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_ASK_FORBIDDEN'
    );

    // 5. P1-02 Anti-spoofing (unrelated requester on parent_task_id -> BOT_ASK_REQUESTER_MISMATCH)
    await assert.rejects(
      async () => mcp.call('bot_ask', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_spoof', toolName: 'pod_bot_ask',
        args: { requester_slug: '@tax', target_slug: '@legal', parent_task_id: ask1.task_id, question: 'spoofed parent', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_ASK_REQUESTER_MISMATCH'
    );

    // 6. P1-02 Valid sibling branches under SAME root_task_id MUST succeed (no sibling false-positive cycle!),
    //    AND true ancestor cycle AFTER slug rename (@sched -> @calendar) MUST still be caught via immutable bot_id!
    const rootSchedTask = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_root_sched', toolName: 'pod_submit',
        args: { prompt: 'root task by @sched', members: ['@sched'], mode: 'independent', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    const branchA = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_branch_a', toolName: 'pod_bot_ask',
        args: { requester_slug: '@sched', target_slug: '@inv', parent_task_id: rootSchedTask.task_id, question: 'branch A', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    const branchB = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_branch_b', toolName: 'pod_bot_ask',
        args: { requester_slug: '@sched', target_slug: '@tax', parent_task_id: rootSchedTask.task_id, question: 'branch B', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    // Both sibling branches ask @legal — MUST BOTH SUCCEED (no false-positive cycle across siblings!)
    const branchALegal = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_branch_a_legal', toolName: 'pod_bot_ask',
        args: { requester_slug: '@inv', target_slug: '@legal', parent_task_id: branchA.task_id, question: 'A->legal', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    const branchBLegal = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_branch_b_legal', toolName: 'pod_bot_ask',
        args: { requester_slug: '@tax', target_slug: '@legal', parent_task_id: branchB.task_id, question: 'B->legal', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(branchALegal.status, 'SUCCEEDED');
    assert.equal(branchBLegal.status, 'SUCCEEDED');

    // Rename @sched -> @calendar mid-lineage -> asking @calendar from branchALegal MUST STILL trigger BOT_ASK_CYCLE_DETECTED via bot_id!
    await mcp.call(
      'bot_update',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ren_sched', toolName: 'pod_bot_manage',
        args: { action: 'update', slug: '@sched', rename_slug: '@calendar' },
        workspacePaths: [workspaceDir],
      })
    );
    await assert.rejects(
      async () => mcp.call('bot_ask', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_cycle_renamed', toolName: 'pod_bot_ask',
        args: { requester_slug: '@legal', target_slug: '@calendar', parent_task_id: branchALegal.task_id, question: 'cycle via renamed ancestor', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_ASK_CYCLE_DETECTED',
      'Cycle detection MUST track immutable bot_id across slug renames!'
    );

    // Hop limit enforcement: hop 3 (@legal -> @audit from branchALegal where hop_depth=2 -> hop 3 OK, then hop 4 DENIED!)
    const hop3 = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_hop3', toolName: 'pod_bot_ask',
        args: { requester_slug: '@legal', target_slug: '@audit', parent_task_id: branchALegal.task_id, question: 'hop 3 ok', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(hop3.hop_depth, 3);
    await assert.rejects(
      async () => mcp.call('bot_ask', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_hop4', toolName: 'pod_bot_ask',
        args: { requester_slug: '@audit', target_slug: '@tax', parent_task_id: hop3.task_id, question: 'hop 4 denied', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_ASK_HOP_LIMIT_EXCEEDED'
    );

    // 7. P1-03 Concurrent atomic root-budget test: 8 concurrent asks under ONE root -> EXACTLY 6 accepted (with immediate RUNNING audit!) and 2 BOT_ASK_BUDGET_EXCEEDED!
    const budgetRoot = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_budget_root', toolName: 'pod_submit',
        args: { prompt: 'budget root', members: ['@calendar'], mode: 'independent', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    const burstPromises = [];
    for (let i = 0; i < 8; i++) {
      const inj = await mintViaHook({
        dataDir,
        conversationId: 'conv-alpha',
        toolCallId: `tc_burst_${i}`,
        toolName: 'pod_bot_ask',
        args: {
          requester_slug: '@calendar',
          target_slug: '@inv',
          parent_task_id: budgetRoot.task_id,
          question: `__SLEEP_MS=220__ burst ${i}`,
          cwd: workspaceDir,
          wait_seconds: 0,
        },
        workspacePaths: [workspaceDir],
      });
      burstPromises.push(
        mcp.call('bot_ask', inj).then(
          (val) => ({ ok: true, val }),
          (err) => ({ ok: false, code: err.code })
        )
      );
    }
    const burstResults = await Promise.all(burstPromises);
    const accepted = burstResults.filter((r) => r.ok);
    const budgetDenied = burstResults.filter((r) => !r.ok && r.code === 'BOT_ASK_BUDGET_EXCEEDED');
    assert.equal(accepted.length, 6, `Expected exactly 6 accepted asks, got ${accepted.length}`);
    assert.equal(budgetDenied.length, 2, `Expected exactly 2 BOT_ASK_BUDGET_EXCEEDED, got ${budgetDenied.length}`);

    // Confirm RUNNING audit rows existed immediately before tasks completed, then wait for all 6 to settle!
    const runningOrDoneAudits = hub.db
      .prepare("SELECT status FROM bot_ask_audit WHERE root_task_id = ? AND status != 'DENIED'")
      .all(budgetRoot.task_id);
    assert.equal(runningOrDoneAudits.length, 6);
    for (const a of accepted) {
      await admin.call('get_task', { task_id: a.val.task_id, wait_seconds: 5 });
    }

    // P1-03 Orphan RUNNING bot_ask_audit reconciliation on recovery!
    const invRow = hub.db.prepare("SELECT bot_id FROM bots WHERE slug = '@inv'").get();
    hub.db.prepare(`
      INSERT INTO bot_ask_audit
        (ask_id, requester_slug, target_bot_id, target_slug, caller_conversation_id, origin, hop_depth, max_hops, call_chain_json, question_summary, status, created_at)
      VALUES ('ask_orphan_rec', '@calendar', ?, '@inv', 'conv-alpha', 'user_request', 1, 3, '[]', 'orphan', 'RUNNING', ?)
    `).run(invRow.bot_id, Date.now());
    await hub.recoverInFlightTasks();
    const reconciled = hub.db.prepare("SELECT status, finished_at FROM bot_ask_audit WHERE ask_id = 'ask_orphan_rec'").get();
    assert.equal(reconciled.status, 'INTERRUPTED');
    assert.ok(reconciled.finished_at > 0);

    // 8. P2-03 Persisted system_delivery re-entrancy window survives full Hub restart!
    await admin.call('mark_system_delivery', { conversation_id: 'conv-deliv-persist', duration_ms: 25000 });
    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();

    for (const [id, toolName, args] of [
      ['tc_sd_ask', 'pod_bot_ask', { target_slug: '@inv', question: 'loop' }],
      ['tc_sd_mem', 'pod_bot_manage', { action: 'memory_append', slug: '@inv', fact: 'loop' }],
      ['tc_sd_itm', 'pod_bot_manage', { action: 'item_add', title: 'loop' }],
      ['tc_sd_ibx', 'pod_bot_manage', { action: 'inbox_ack_all' }],
    ]) {
      const h = await runHookSubprocess(
        {
          conversationId: 'conv-deliv-persist',
          workspacePaths: [workspaceDir],
          toolCall: { id, name: 'call_mcp_tool', args: { ServerName: 'agent-pod_hub', ToolName: toolName, Arguments: args } },
        },
        { AGENT_POD_DATA_DIR: dataDir }
      );
      assert.equal(h.parsed?.decision, 'deny', `Persisted system_delivery MUST deny ${id} even after Hub restart!`);
    }

    // 9. P2-04 Read-only pod_workbench split & Workbench generation/token reset check!
    const deniedWbWrite = await runHookSubprocess(
      {
        conversationId: 'conv-alpha',
        workspacePaths: [workspaceDir],
        toolCall: { id: 'tc_wb_write_deny', name: 'call_mcp_tool', args: { ServerName: 'agent-pod_hub', ToolName: 'pod_workbench', Arguments: { action: 'inbox_ack_all' } } },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(deniedWbWrite.parsed?.decision, 'deny', 'pod_workbench MUST reject inbox mutations at PreToolUse Hook');
    const wbHtml = renderWorkbenchHtml();
    assert.equal(wbHtml.includes('viewGeneration += 1'), true, 'Workbench HTML must reset viewGeneration on tool-result');
    assert.equal(wbHtml.includes('currentReadToken = (typeof sc.ui_read_token'), true, 'Workbench HTML must clear stale token on context switch');

    // 10. Pinned items + inbox management on pod_bot_manage with strict cross-conversation isolation!
    const addedItem = await mcp.call(
      'item_add',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_itm_add', toolName: 'pod_bot_manage',
        args: { action: 'item_add', bot_slug: '@inv', title: 'Rebalance Q4 ETF allocation', priority: 'high' },
        workspacePaths: [workspaceDir],
      })
    );
    const itemId = addedItem.item.item_id;
    const adminNullItem = await admin.call('item_add', { title: 'Admin NULL-owner todo', priority: 'urgent' });

    const ovAlpha = await mcp.call(
      'workbench_overview',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ov_alpha', toolName: 'pod_workbench',
        args: { action: 'overview' }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(ovAlpha.pinned_items.some((i) => i.item_id === itemId), true);
    assert.equal(ovAlpha.pinned_items.some((i) => i.item_id === adminNullItem.item.item_id), false);

    const alphaInbox = await mcp.call(
      'inbox_list',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ibx_list', toolName: 'pod_bot_manage',
        args: { action: 'inbox_list', unread_only: true }, workspacePaths: [workspaceDir],
      })
    );
    assert.ok(alphaInbox.inbox.length > 0);
    await assert.rejects(
      async () => mcp.call('inbox_mark_read', await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'tc_ibx_steal', toolName: 'pod_bot_manage',
        args: { action: 'inbox_mark_read', inbox_id: alphaInbox.inbox[0].inbox_id }, workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );
    await mcp.call(
      'inbox_mark_read',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ibx_ack', toolName: 'pod_bot_manage',
        args: { action: 'inbox_ack_all' }, workspacePaths: [workspaceDir],
      })
    );
    const alphaInboxAfter = await mcp.call(
      'inbox_list',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ibx_after', toolName: 'pod_bot_manage',
        args: { action: 'inbox_list', unread_only: true }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(alphaInboxAfter.inbox.length, 0);
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
