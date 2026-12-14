import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import {
  mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, symlinkSync, renameSync, readdirSync, cpSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { AgentPodHub } from '../src/core/hub.mjs';
import { sha256Hex } from '../src/core/crypto.mjs';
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

test('P2-1 (Phase 2.1.1): Immutable member_key sessions, in-flight config generation coordination (F-02), durable FS crash rollback & roll-forward (F-03), alias duplicates, dangling symlink, and personal_global read/write isolation', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-bots-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  let hub = new AgentPodHub({ dataDir, enableTestMock: true });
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

    // 3. Create owner_only @investor and personal_global @researcher (distinct private soul vs public_summary)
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
    assert.equal(invDetail.bot.session_generation, 1);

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

    // 4. P2-01 + F-07 Cross-conversation visibility & non-owner write denial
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
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'tc_beta_run_inv', toolName: 'pod_submit',
        args: { prompt: 'hijack private bot', members: ['@investor'], mode: 'independent', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );
    await assert.rejects(
      async () => mcp.call('bot_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'tc_beta_mut_res', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@researcher', fact: 'foreign poisoned fact' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    const betaResDetail = await mcp.call(
      'bot_get',
      await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'tc_beta_get_res', toolName: 'pod_bot_manage',
        args: { action: 'get', slug: '@researcher' }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(betaResDetail.private_fields_redacted, true);
    assert.equal(betaResDetail.bot.public_summary, 'PUBLIC_RESEARCHER_PROFILE_OK');
    assert.equal(betaResDetail.soul_markdown, undefined);
    assert.equal(betaResDetail.memory_markdown, undefined);
    assert.equal(betaResDetail.recent_revisions, undefined);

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
        dataDir, conversationId: 'conv-beta', toolCallId: 'tc_beta_run_res', toolName: 'pod_submit',
        args: { prompt: '__ECHO_PREAMBLE__ public turn', members: ['@researcher'], mode: 'independent', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(betaRunRes.status, 'SUCCEEDED');
    assert.equal(betaRunRes.runs[0].result_preview.includes('PUBLIC_RESEARCHER_PROFILE_OK'), true);
    assert.equal(betaRunRes.runs[0].result_preview.includes('PRIVATE_SOUL_RESEARCHER_SECRET_881'), false);
    assert.equal(betaRunRes.runs[0].result_preview.includes('PRIVATE_LEARNED_RESEARCHER_992'), false);

    // 5. P1-07 Alias duplicate rejection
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
        (e) => e.code === 'DUPLICATE_TASK_MEMBERS'
      );
    }

    // 6. P1-01 Multi-member stateful thread -> busy rename rejected -> post-SOUL-write rollback trigger -> clean rename -> slug recycling!
    const multiSnap = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_multi_busy', toolName: 'pod_submit',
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

    // F-03: Abort AFTER directory rename AND AFTER SOUL.md is physically overwritten (via trigger on memory_revisions INSERT)!
    const origSoulDisk = readFileSync(join(dataDir, 'bots', 'investor', 'SOUL.md'), 'utf8');
    const origBotJsonDisk = readFileSync(join(dataDir, 'bots', 'investor', 'bot.json'), 'utf8');
    hub.db.exec(`
      CREATE TEMP TRIGGER fail_after_soul_written
      BEFORE INSERT ON memory_revisions
      WHEN NEW.file_kind = 'SOUL' AND NEW.operation = 'update'
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_POST_SOUL_WRITE_DB_ABORT');
      END;
    `);
    await assert.rejects(
      async () => mcp.call('bot_update', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_post_soul_rb', toolName: 'pod_bot_manage',
        args: { action: 'update', bot_id: invDetail.bot.bot_id, rename_slug: '@portfolio', soul: 'OVERWRITTEN_SOUL_MUST_ROLL_BACK' },
        workspacePaths: [workspaceDir],
      }))
    );
    hub.db.exec('DROP TRIGGER fail_after_soul_written;');
    assert.equal(existsSync(join(dataDir, 'bots', 'investor', 'SOUL.md')), true, 'Post-SOUL-write rollback must restore original botDir');
    assert.equal(existsSync(join(dataDir, 'bots', 'portfolio')), false);
    assert.equal(readFileSync(join(dataDir, 'bots', 'investor', 'SOUL.md'), 'utf8'), origSoulDisk, 'Post-SOUL-write rollback must restore SOUL.md byte-for-byte');
    assert.equal(readFileSync(join(dataDir, 'bots', 'investor', 'bot.json'), 'utf8'), origBotJsonDisk);
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0, 'Journal dir must be cleaned after rollback');

    // Clean rename @investor -> @portfolio + recycle slug `@investor`
    const renamed = await mcp.call(
      'bot_update',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_rename_ok', toolName: 'pod_bot_manage',
        args: { action: 'update', bot_id: invDetail.bot.bot_id, rename_slug: '@portfolio' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(renamed.bot.bot_id, invDetail.bot.bot_id);
    assert.equal(renamed.bot.slug, '@portfolio');

    const newInv = await mcp.call(
      'bot_create',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_reuse_inv_slug', toolName: 'pod_bot_manage',
        args: { action: 'create', slug: '@investor', display_name: 'Brand New Investor', provider: 'mock' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.notEqual(newInv.bot.bot_id, invDetail.bot.bot_id);

    const followRenamed = await mcp.call(
      'followup_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_follow_renamed', toolName: 'pod_task',
        args: { action: 'followup', task_id: multiSnap.task_id, prompt: 'continue after rename', wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(followRenamed.status, 'SUCCEEDED');
    const followPortRun = followRenamed.runs.find((r) => r.bot_id === invDetail.bot.bot_id);
    assert.equal(followPortRun.bot_slug, '@portfolio');
    assert.equal(followPortRun.provider_session_id, origInvRun.provider_session_id);

    const newInvTurn = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_new_inv_same_thr', toolName: 'pod_submit',
        args: { prompt: 'new investor turn', thread_id: multiSnap.thread_id, members: ['@investor'], mode: 'single', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(newInvTurn.status, 'SUCCEEDED');
    assert.notEqual(newInvTurn.runs[0].provider_session_id, origInvRun.provider_session_id);

    // 7. F-02 Deterministic IN-FLIGHT config-change vs run-completion coordination test!
    //    Start a stateful turn on @portfolio at generation G; WHILE IT IS RUNNING, update SOUL.md (bumping generation to G+1);
    //    when the in-flight run finishes SUCCEEDED, its session MUST be recorded as INVALIDATED (NEVER ACTIVE!),
    //    and the next turn on the same thread MUST start a brand-new session UUID!
    const overlapThread = await mcp.call(
      'create_thread',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ov_thr', toolName: 'pod_thread',
        args: { action: 'create', title: 'Overlap Gen Test' }, workspacePaths: [workspaceDir],
      })
    );
    const inFlightTask = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_inflight_gen', toolName: 'pod_submit',
        args: { prompt: '__SLEEP_MS=650__ running at old generation', thread_id: overlapThread.thread_id, members: ['@portfolio'], mode: 'single', cwd: workspaceDir, wait_seconds: 0 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(inFlightTask.status, 'RUNNING');

    // Mutate SOUL.md WHILE inFlightTask is still RUNNING!
    const soulUpdDuringRun = await mcp.call(
      'bot_update',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_soul_during_run', toolName: 'pod_bot_manage',
        args: { action: 'update', bot_id: invDetail.bot.bot_id, soul: 'SOUL_UPDATED_MID_FLIGHT_GEN2' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.ok(soulUpdDuringRun.bot.session_generation > renamed.bot.session_generation);

    // Wait for old-generation run to finish SUCCEEDED
    const inFlightSettled = await admin.call('get_task', { task_id: inFlightTask.task_id, wait_seconds: 5 });
    assert.equal(inFlightSettled.status, 'SUCCEEDED');
    const staleGenSessionUuid = inFlightSettled.runs[0].provider_session_id;
    assert.ok(staleGenSessionUuid);

    const stalePsRow = hub.db
      .prepare('SELECT status FROM provider_sessions WHERE provider_session_id = ?')
      .get(staleGenSessionUuid);
    assert.equal(
      stalePsRow?.status,
      'INVALIDATED',
      'In-flight run from older session_generation MUST NOT bind an ACTIVE session after config change!'
    );

    const nextGenTurn = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_next_gen_turn', toolName: 'pod_submit',
        args: { prompt: 'turn under new generation', thread_id: overlapThread.thread_id, members: ['@portfolio'], mode: 'single', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(nextGenTurn.status, 'SUCCEEDED');
    assert.notEqual(nextGenTurn.runs[0].provider_session_id, staleGenSessionUuid, 'Post-change turn MUST open a brand-new session UUID');

    // F-02 bonus: Verify in-flight run vs USER.md grant revocation mid-flight ALSO invalidates stale-generation session!
    await admin.call('bot_grant_user_sections', { bot_id: invDetail.bot.bot_id, sections: ['General'] });
    const inFlightGrantTask = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_inflight_grant', toolName: 'pod_submit',
        args: { prompt: '__SLEEP_MS=650__ running before grant revoke', thread_id: overlapThread.thread_id, members: ['@portfolio'], mode: 'single', cwd: workspaceDir, wait_seconds: 0 },
        workspacePaths: [workspaceDir],
      })
    );
    await admin.call('bot_grant_user_sections', { bot_id: invDetail.bot.bot_id, sections: [] });
    const inFlightGrantSettled = await admin.call('get_task', { task_id: inFlightGrantTask.task_id, wait_seconds: 5 });
    assert.equal(inFlightGrantSettled.status, 'SUCCEEDED');
    assert.equal(
      hub.db.prepare('SELECT status FROM provider_sessions WHERE provider_session_id = ?').get(inFlightGrantSettled.runs[0].provider_session_id)?.status,
      'INVALIDATED',
      'In-flight run across USER.md grant revocation MUST NOT bind ACTIVE session!'
    );

    // 8. F-03 TRUE Crash Recovery across Hub restart (directory-backed blobs + committed_fs_txns receipts!):
    //    (a) Uncommitted crash rollback (rename + MEMORY.md)
    //    (b) Committed crash roll-forward (with committed_fs_txns receipt!)
    //    (c) Interleaved stale uncommitted tx_A vs newer committed tx_B (tx_A MUST NOT clobber tx_B!)
    //    (d) Unrecoverable corrupted journal -> fail-closed Hub boot (FS_TXN_RECOVERY_FAILED) + bot_inbox alert!
    const portBotRow = hub.db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(invDetail.bot.bot_id);
    const portMemPath = join(dataDir, 'bots', 'portfolio', 'MEMORY.md');
    const portBotJsonPath = join(dataDir, 'bots', 'portfolio', 'bot.json');
    const originalBotJsonBytes = readFileSync(portBotJsonPath, 'utf8');
    const crashedBotJsonBytes = JSON.stringify({ ...JSON.parse(originalBotJsonBytes), slug: '@crashed_half_rename' }, null, 2) + '\n';
    const originalMemBytes = readFileSync(portMemPath, 'utf8');
    const crashedMemBytes = originalMemBytes + '\n<!-- UNCOMMITTED_CRASH_WRITE -->\n';

    const txDir1 = join(hub.paths.fsTxnDir, 'fstx_001_uncommitted_crash');
    mkdirSync(txDir1, { recursive: true, mode: 0o700 });
    writeFileSync(join(txDir1, 'prev_0.blob'), originalBotJsonBytes, { mode: 0o600 });
    writeFileSync(join(txDir1, 'next_0.blob'), crashedBotJsonBytes, { mode: 0o600 });
    writeFileSync(join(txDir1, 'prev_1.blob'), originalMemBytes, { mode: 0o600 });
    writeFileSync(join(txDir1, 'next_1.blob'), crashedMemBytes, { mode: 0o600 });
    writeFileSync(
      join(txDir1, 'manifest.json'),
      JSON.stringify({
        tx_id: 'fstx_001_uncommitted_crash',
        kind: 'bot_update',
        bot_id: portBotRow.bot_id,
        base_revision: portBotRow.revision,
        committed_revision: portBotRow.revision + 1,
        old_slug: '@portfolio',
        new_slug: '@crashed_half_rename',
        is_rename: true,
        files: [
          {
            rel_name: 'bot.json',
            prev_blob: 'prev_0.blob',
            prev_sha256: sha256Hex(originalBotJsonBytes),
            next_blob: 'next_0.blob',
            next_sha256: sha256Hex(crashedBotJsonBytes),
          },
          {
            rel_name: 'MEMORY.md',
            prev_blob: 'prev_1.blob',
            prev_sha256: sha256Hex(originalMemBytes),
            next_blob: 'next_1.blob',
            next_sha256: sha256Hex(crashedMemBytes),
          },
        ],
        created_at: Date.now(),
      }) + '\n',
      { mode: 0o600 }
    );
    renameSync(join(dataDir, 'bots', 'portfolio'), join(dataDir, 'bots', 'crashed_half_rename'));
    writeFileSync(join(dataDir, 'bots', 'crashed_half_rename', 'bot.json'), crashedBotJsonBytes, { mode: 0o600 });
    writeFileSync(join(dataDir, 'bots', 'crashed_half_rename', 'MEMORY.md'), crashedMemBytes, { mode: 0o600 });

    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();

    assert.equal(existsSync(join(dataDir, 'bots', 'portfolio', 'MEMORY.md')), true, 'Crash recovery must roll back uncommitted rename');
    assert.equal(existsSync(join(dataDir, 'bots', 'crashed_half_rename')), false);
    assert.equal(readFileSync(portBotJsonPath, 'utf8'), originalBotJsonBytes, 'Crash recovery must restore pre-crash bot.json byte-for-byte');
    assert.equal(readFileSync(portMemPath, 'utf8'), originalMemBytes, 'Crash recovery must restore pre-crash MEMORY.md byte-for-byte');
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // (b) Committed crash roll-forward (backed by authoritative `committed_fs_txns` receipt!)
    const rolledForwardMem = originalMemBytes + '<!-- COMMITTED_ROLLFORWARD_OK -->\n';
    const nextCommittedRev = portBotRow.revision + 1;
    hub.db.prepare('UPDATE bots SET revision = ? WHERE bot_id = ?').run(nextCommittedRev, portBotRow.bot_id);
    hub.db.prepare('INSERT INTO committed_fs_txns (tx_id, bot_id, kind, created_at) VALUES (?, ?, ?, ?)').run(
      'fstx_002_committed_rollforward', portBotRow.bot_id, 'memory_mutate', Date.now()
    );
    const txDir2 = join(hub.paths.fsTxnDir, 'fstx_002_committed_rollforward');
    mkdirSync(txDir2, { recursive: true, mode: 0o700 });
    writeFileSync(join(txDir2, 'prev_0.blob'), originalMemBytes, { mode: 0o600 });
    writeFileSync(join(txDir2, 'next_0.blob'), rolledForwardMem, { mode: 0o600 });
    writeFileSync(
      join(txDir2, 'manifest.json'),
      JSON.stringify({
        tx_id: 'fstx_002_committed_rollforward',
        kind: 'memory_mutate',
        bot_id: portBotRow.bot_id,
        base_revision: portBotRow.revision,
        committed_revision: nextCommittedRev,
        old_slug: '@portfolio',
        new_slug: '@portfolio',
        is_rename: false,
        files: [{
          rel_name: 'MEMORY.md',
          prev_blob: 'prev_0.blob',
          prev_sha256: sha256Hex(originalMemBytes),
          next_blob: 'next_0.blob',
          next_sha256: sha256Hex(rolledForwardMem),
        }],
        created_at: Date.now(),
      }) + '\n',
      { mode: 0o600 }
    );

    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();

    assert.equal(readFileSync(portMemPath, 'utf8'), rolledForwardMem, 'Crash recovery must roll forward committed disk target byte-for-byte');
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // (c) Interleaved stale uncommitted tx_A (NOT in committed_fs_txns!) vs newer committed tx_B at same revision number:
    //     tx_A MUST NOT mistakenly roll forward over tx_B or roll back tx_B!
    const revBeforeInterleave = hub.db.prepare('SELECT revision FROM bots WHERE bot_id = ?').get(portBotRow.bot_id).revision;
    const staleTxAProposed = rolledForwardMem + '<!-- STALE_TX_A_MUST_NEVER_WIN -->\n';
    const txBAppend = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_tx_b_winner', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@portfolio', fact: 'TX_B_COMMITTED_FACT_WINNER' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(txBAppend.status, 'COMMITTED');
    const diskAfterTxB = readFileSync(portMemPath, 'utf8');

    const txDirStaleA = join(hub.paths.fsTxnDir, 'fstx_003_stale_uncommitted_A');
    mkdirSync(txDirStaleA, { recursive: true, mode: 0o700 });
    writeFileSync(join(txDirStaleA, 'prev_0.blob'), rolledForwardMem, { mode: 0o600 });
    writeFileSync(join(txDirStaleA, 'next_0.blob'), staleTxAProposed, { mode: 0o600 });
    writeFileSync(
      join(txDirStaleA, 'manifest.json'),
      JSON.stringify({
        tx_id: 'fstx_003_stale_uncommitted_A',
        kind: 'memory_mutate',
        bot_id: portBotRow.bot_id,
        base_revision: revBeforeInterleave,
        committed_revision: revBeforeInterleave + 1, // Matches tx_B's revision, yet tx_A has NO committed_fs_txns receipt!
        old_slug: '@portfolio',
        new_slug: '@portfolio',
        is_rename: false,
        files: [{
          rel_name: 'MEMORY.md',
          prev_blob: 'prev_0.blob',
          prev_sha256: sha256Hex(rolledForwardMem),
          next_blob: 'next_0.blob',
          next_sha256: sha256Hex(staleTxAProposed),
        }],
        created_at: Date.now(),
      }) + '\n',
      { mode: 0o600 }
    );

    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    assert.equal(readFileSync(portMemPath, 'utf8'), diskAfterTxB, 'Stale uncommitted tx_A MUST NEVER overwrite or roll back newer committed tx_B!');
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // (d) Structurally corrupt manifests (invalid JSON, valid JSON missing `files`, AND missing target botDir!)
    //     MUST ALL fail-closed on Hub startup (`FS_TXN_RECOVERY_FAILED`), keep journal intact, and record bot_inbox alert!
    const corruptTxDir = join(hub.paths.fsTxnDir, 'fstx_999_corrupt');
    mkdirSync(corruptTxDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(corruptTxDir, 'manifest.json'), '{not-valid-json', { mode: 0o600 });

    await hub.stop();
    const failBootHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await assert.rejects(
      () => failBootHub.start(),
      (err) => err.code === 'FS_TXN_RECOVERY_FAILED',
      'Invalid JSON fs_txn manifest MUST fail-closed on Hub boot!'
    );
    assert.equal(existsSync(corruptTxDir), true, 'Unrecoverable journal MUST remain on disk');
    rmSync(corruptTxDir, { recursive: true, force: true });

    // Valid JSON manifest missing required `files` array (with valid base_revision AND committed_fs_txns receipt!)
    // MUST specifically fail the `manifest.files` validation rule & NOT be silently deleted!
    const missingFilesTxDir = join(hub.paths.fsTxnDir, 'fstx_998_missing_files');
    mkdirSync(missingFilesTxDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(missingFilesTxDir, 'manifest.json'),
      JSON.stringify({
        tx_id: 'fstx_998_missing_files',
        kind: 'memory_mutate',
        bot_id: portBotRow.bot_id,
        base_revision: 1,
        committed_revision: 99,
        old_slug: '@portfolio',
        new_slug: '@portfolio',
        is_rename: false,
        created_at: Date.now(),
      }) + '\n',
      { mode: 0o600 }
    );
    // Insert real committed_fs_txns receipt first so we prove missing `files` fails BEFORE/EVEN WITH commit receipt!
    const prepCommitHub = new AgentPodHub({ dataDir, enableTestMock: true });
    const tempDbForReceipt = new DatabaseSync(prepCommitHub.paths.dbPath);
    tempDbForReceipt
      .prepare("INSERT OR REPLACE INTO committed_fs_txns (tx_id, bot_id, kind, created_at) VALUES ('fstx_998_missing_files', ?, 'memory_mutate', ?)")
      .run(portBotRow.bot_id, Date.now());
    tempDbForReceipt.close();

    const failMissingFilesHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await assert.rejects(
      () => failMissingFilesHub.start(),
      (err) => err.code === 'FS_TXN_RECOVERY_FAILED' && String(err.message).includes('manifest.files must be a non-empty array'),
      'Valid JSON manifest missing `files` (even with committed_fs_txns receipt) MUST hit manifest.files validation and fail-closed!'
    );
    assert.equal(existsSync(missingFilesTxDir), true, 'Corrupt missing-files journal MUST NOT be deleted');
    rmSync(missingFilesTxDir, { recursive: true, force: true });
    const cleanupDbReceipt = new DatabaseSync(prepCommitHub.paths.dbPath);
    cleanupDbReceipt.prepare("DELETE FROM committed_fs_txns WHERE tx_id = 'fstx_998_missing_files'").run();
    cleanupDbReceipt.close();

    // Uncommitted journal pointing at missing botDir MUST fail-closed & NOT silently skip/delete!
    const missingDirTx = join(hub.paths.fsTxnDir, 'fstx_997_missing_dir');
    mkdirSync(missingDirTx, { recursive: true, mode: 0o700 });
    writeFileSync(join(missingDirTx, 'prev_0.blob'), 'prev', { mode: 0o600 });
    writeFileSync(join(missingDirTx, 'next_0.blob'), 'next', { mode: 0o600 });
    writeFileSync(
      join(missingDirTx, 'manifest.json'),
      JSON.stringify({
        tx_id: 'fstx_997_missing_dir',
        kind: 'memory_mutate',
        bot_id: 'bot_missing_dir',
        base_revision: 1,
        committed_revision: 2,
        old_slug: '@nonexistent_dir_slug',
        new_slug: '@nonexistent_dir_slug',
        is_rename: false,
        files: [{
          rel_name: 'MEMORY.md',
          prev_blob: 'prev_0.blob',
          prev_sha256: sha256Hex('prev'),
          next_blob: 'next_0.blob',
          next_sha256: sha256Hex('next'),
        }],
        created_at: Date.now(),
      }) + '\n',
      { mode: 0o600 }
    );
    const failMissingDirHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await assert.rejects(
      () => failMissingDirHub.start(),
      (err) => err.code === 'FS_TXN_RECOVERY_FAILED',
      'Uncommitted journal with missing target botDir MUST fail-closed!'
    );
    assert.equal(existsSync(missingDirTx), true, 'Missing-dir journal MUST NOT be silently deleted');
    rmSync(missingDirTx, { recursive: true, force: true });

    // Restart cleanly and verify action_required alert was persisted in bot_inbox!
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    const fsAlerts = hub.db
      .prepare("SELECT severity, title FROM bot_inbox WHERE title LIKE '%fstx_999_corrupt%'")
      .all();
    assert.equal(fsAlerts.length >= 1 && fsAlerts[0].severity === 'action_required', true, 'Recovery failure must persist observable bot_inbox alert');

    // (e) REAL end-to-end live compensation failure -> production catch automatically throws FS_COMPENSATION_FAILED,
    //     keeps journal on disk, AND automatically adds Bot to quarantinedBots (ZERO manual quarantinedBots.add())!
    const memBeforeSabotage = readFileSync(portMemPath, 'utf8');
    hub.db.function('sabotage_fs_txn_prev_blob', () => {
      for (const entry of readdirSync(hub.paths.fsTxnDir)) {
        const p = join(hub.paths.fsTxnDir, entry, 'prev_0.blob');
        if (existsSync(p)) writeFileSync(p, 'CORRUPTED_BLOB_FOR_COMPENSATION_TEST', { mode: 0o600 });
      }
      return 1;
    });
    hub.db.exec(`
      CREATE TEMP TRIGGER trigger_real_comp_failure
      BEFORE INSERT ON memory_revisions
      WHEN NEW.operation = 'append'
      BEGIN
        SELECT sabotage_fs_txn_prev_blob();
        SELECT RAISE(ABORT, 'FORCE_LIVE_COMPENSATION_PATH');
      END;
    `);
    await assert.rejects(
      async () => mcp.call('bot_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_real_comp_fail', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@portfolio', fact: 'trigger real compensation failure' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FS_COMPENSATION_FAILED',
      'Real live compensation failure MUST throw FS_COMPENSATION_FAILED!'
    );
    hub.db.exec('DROP TRIGGER trigger_real_comp_failure;');
    assert.equal(hub.botManager.quarantinedBots.has(portBotRow.bot_id), true, 'Compensation failure MUST automatically quarantine Bot!');
    assert.ok(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length >= 1, 'Failed journal MUST remain on disk');

    // Subsequent write to the automatically quarantined Bot MUST be rejected with BOT_RECOVERY_QUARANTINED!
    await assert.rejects(
      async () => mcp.call('bot_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_quarantined_write', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@portfolio', fact: 'blocked while quarantined' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_RECOVERY_QUARANTINED'
    );
    // Clean up sabotaged test journal & restore file for remaining assertions
    for (const entry of readdirSync(hub.paths.fsTxnDir)) {
      if (!entry.startsWith('.')) rmSync(join(hub.paths.fsTxnDir, entry), { recursive: true, force: true });
    }
    writeFileSync(portMemPath, memBeforeSabotage, { mode: 0o600 });
    hub.botManager.quarantinedBots.delete(portBotRow.bot_id);

    // (f) Real production `bot_create` journal recovery (`base_revision: 0`):
    //     (f1) Online rollback + crash uncommitted rollback + second-restart idempotency
    //     (f2) Crash committed roll-forward + second-restart idempotency
    const capturedRbRoot = join(baseDir, 'captured_create_rb');
    mkdirSync(capturedRbRoot, { recursive: true });
    let capturedRbTxName = null;
    hub.db.function('capture_bot_create_rb', () => {
      for (const entry of readdirSync(hub.paths.fsTxnDir)) {
        if (!entry.startsWith('.')) {
          capturedRbTxName = entry;
          cpSync(join(hub.paths.fsTxnDir, entry), join(capturedRbRoot, entry), { recursive: true });
        }
      }
      return 1;
    });
    hub.db.exec(`
      CREATE TEMP TRIGGER trig_capture_abort_create
      BEFORE INSERT ON committed_fs_txns
      WHEN NEW.kind = 'bot_create'
      BEGIN
        SELECT capture_bot_create_rb();
        SELECT RAISE(ABORT, 'SIMULATE_CREATE_ABORT');
      END;
    `);
    await assert.rejects(
      async () => mcp.call('bot_create', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_real_create_rb', toolName: 'pod_bot_manage',
        args: { action: 'create', slug: '@create_rb_bot', display_name: 'Rollback Bot', provider: 'mock', soul: 'rb soul' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code !== 'FS_COMPENSATION_FAILED' && String(e.message).includes('SIMULATE_CREATE_ABORT'),
      'Real bot_create online rollback MUST succeed cleanly without hitting FS_COMPENSATION_FAILED!'
    );
    hub.db.exec('DROP TRIGGER trig_capture_abort_create;');
    assert.ok(capturedRbTxName, 'Must have captured real production bot_create journal');
    const capturedRbManifest = JSON.parse(readFileSync(join(capturedRbRoot, capturedRbTxName, 'manifest.json'), 'utf8'));
    assert.equal(capturedRbManifest.kind, 'bot_create');
    assert.equal(capturedRbManifest.base_revision, 0, 'Production bot_create manifest writes base_revision: 0');
    assert.equal(existsSync(join(dataDir, 'bots', 'create_rb_bot')), false, 'Online rollback must delete created bot dir');
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // Replay real uncommitted crash of that exact production bot_create journal + partial bot dir on disk
    cpSync(join(capturedRbRoot, capturedRbTxName), join(hub.paths.fsTxnDir, capturedRbTxName), { recursive: true });
    mkdirSync(join(dataDir, 'bots', 'create_rb_bot'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, 'bots', 'create_rb_bot', 'SOUL.md'), 'partial crash', { mode: 0o600 });

    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    assert.equal(existsSync(join(dataDir, 'bots', 'create_rb_bot')), false, 'Startup recovery must roll back real uncommitted bot_create journal');
    assert.equal(hub.db.prepare("SELECT 1 FROM bots WHERE slug = '@create_rb_bot'").get(), undefined);
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // Second restart idempotency after uncommitted bot_create rollback
    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    assert.equal(existsSync(join(dataDir, 'bots', 'create_rb_bot')), false);
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // (f2) Real production bot_create committed roll-forward + second-restart idempotency
    const capturedRfRoot = join(baseDir, 'captured_create_rf');
    mkdirSync(capturedRfRoot, { recursive: true });
    let capturedRfTxName = null;
    hub.db.function('capture_bot_create_rf', () => {
      for (const entry of readdirSync(hub.paths.fsTxnDir)) {
        if (!entry.startsWith('.')) {
          capturedRfTxName = entry;
          cpSync(join(hub.paths.fsTxnDir, entry), join(capturedRfRoot, entry), { recursive: true });
        }
      }
      return 1;
    });
    hub.db.exec(`
      CREATE TEMP TRIGGER trig_capture_rf_create
      AFTER INSERT ON committed_fs_txns
      WHEN NEW.kind = 'bot_create'
      BEGIN
        SELECT capture_bot_create_rf();
      END;
    `);
    const createdRfBot = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_real_create_rf', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@create_rf_bot', display_name: 'Rollforward Bot', provider: 'mock', soul: 'rf soul line' },
      workspacePaths: [workspaceDir],
    }));
    hub.db.exec('DROP TRIGGER trig_capture_rf_create;');
    assert.equal(createdRfBot.bot.slug, '@create_rf_bot');
    assert.ok(capturedRfTxName, 'Must have captured committed production bot_create journal');
    const capturedRfManifest = JSON.parse(readFileSync(join(capturedRfRoot, capturedRfTxName, 'manifest.json'), 'utf8'));
    assert.equal(capturedRfManifest.kind, 'bot_create');
    assert.equal(capturedRfManifest.base_revision, 0);

    const rfBotDir = join(dataDir, 'bots', 'create_rf_bot');
    const expectedRfSoul = readFileSync(join(rfBotDir, 'SOUL.md'), 'utf8');
    const expectedRfMem = readFileSync(join(rfBotDir, 'MEMORY.md'), 'utf8');
    const expectedRfJson = readFileSync(join(rfBotDir, 'bot.json'), 'utf8');

    // Simulate crash after SQLite COMMIT before filesystem flush/journal unlink
    rmSync(rfBotDir, { recursive: true, force: true });
    cpSync(join(capturedRfRoot, capturedRfTxName), join(hub.paths.fsTxnDir, capturedRfTxName), { recursive: true });

    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    assert.equal(readFileSync(join(rfBotDir, 'SOUL.md'), 'utf8'), expectedRfSoul, 'Committed bot_create roll-forward must restore SOUL.md byte-for-byte');
    assert.equal(readFileSync(join(rfBotDir, 'MEMORY.md'), 'utf8'), expectedRfMem, 'Committed bot_create roll-forward must restore MEMORY.md byte-for-byte');
    assert.equal(readFileSync(join(rfBotDir, 'bot.json'), 'utf8'), expectedRfJson, 'Committed bot_create roll-forward must restore bot.json byte-for-byte');
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // Second restart idempotency after committed bot_create roll-forward
    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    assert.equal(readFileSync(join(rfBotDir, 'SOUL.md'), 'utf8'), expectedRfSoul);
    assert.equal(readFileSync(join(rfBotDir, 'MEMORY.md'), 'utf8'), expectedRfMem);
    assert.equal(readFileSync(join(rfBotDir, 'bot.json'), 'utf8'), expectedRfJson);
    assert.equal(readdirSync(hub.paths.fsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // 9. P1-04 Live symlink AND dangling symlink rejection inside bots/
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
      (e) => e.code === 'SYMLINK_FORBIDDEN'
    );
  } finally {
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P2-2 (Phase 2.1.1): Admin-only USER.md grant ceiling, malformed USER.md/MEMORY.md guards, fenced code block preservation in BOTH User Notes and Learned Facts (F-04), append conflict + forget + undo regressions (F-07), and trusted-source digest gate', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-memory-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    await admin.call('user_md_set_section', { section: 'Investment Profile', content: 'USER_ALLOWED_ETF_PREF_42' });
    await admin.call('user_md_set_section', { section: 'Health Secrets', content: 'USER_FORBIDDEN_HEALTH_999' });
    await admin.call('user_md_set_section', { section: 'Research Style', content: 'USER_FORBIDDEN_RESEARCH_888' });

    const inv = await mcp.call(
      'bot_create',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_create', toolName: 'pod_bot_manage',
        args: { action: 'create', slug: '@investor', display_name: 'Investor Bot', provider: 'mock', soul: 'SOUL_INVESTOR_MARKER_101' },
        workspacePaths: [workspaceDir],
      })
    );

    // P0-02: MCP cannot self-grant via updateBot
    await assert.rejects(
      async () => mcp.call('bot_update', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_self_grant_upd', toolName: 'pod_bot_manage',
        args: { action: 'update', slug: '@investor', allowed_user_sections: ['Investment Profile'] },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'USER_SECTION_NOT_GRANTED'
    );

    // Admin grants ONLY ['Investment Profile'], then owner enables it
    const granted = await admin.call('bot_grant_user_sections', { bot_id: inv.bot.bot_id, sections: ['Investment Profile'] });
    assert.deepEqual(granted.bot.granted_user_sections, ['Investment Profile']);
    await mcp.call(
      'bot_update',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_allow_granted', toolName: 'pod_bot_manage',
        args: { action: 'update', slug: '@investor', allowed_user_sections: ['Investment Profile'] },
        workspacePaths: [workspaceDir],
      })
    );

    // F-04: Plant fenced code blocks inside BOTH ## User Notes AND ## Learned Facts (Codex's exact `~~~` fake-fact counterexample!)
    const memPath = join(dataDir, 'bots', 'investor', 'MEMORY.md');
    const fencedDemoBlock = '~~~\n- [fact:demo | sample] example\n~~~';
    const seededMemory = [
      '# Investor Bot (@investor) Memory',
      '',
      '## User Notes',
      '<!-- Human-only section. Automated memory writes NEVER modify this section. -->',
      '',
      '- MY_HANDWRITTEN_PORTFOLIO_NOTE_DO_NOT_TOUCH',
      '```markdown',
      '## Learned Facts',
      '- fake heading inside fenced code block',
      '```',
      '',
      '## Learned Facts',
      '<!-- Managed append/forget entries with provenance and revision snapshots. -->',
      fencedDemoBlock,
      '',
    ].join('\n');
    writeFileSync(memPath, seededMemory, { mode: 0o600 });
    const exactProtectedPrefix = seededMemory.slice(0, seededMemory.lastIndexOf('## Learned Facts'));

    // Execute stateful turn -> verify ONLY granted USER.md section injected + exact User Notes present
    const runSnap = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_run_ok', toolName: 'pod_submit',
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

    // P0-02: Malformed USER.md (duplicate or indented heading) fails closed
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

    // Revoking USER.md grant invalidates ACTIVE session & bumps session_generation
    const revokedDetail = await admin.call('bot_grant_user_sections', { bot_id: inv.bot.bot_id, sections: [] });
    assert.ok(revokedDetail.bot.session_generation > inv.bot.session_generation);
    assert.equal(
      hub.db.prepare('SELECT status FROM provider_sessions WHERE provider_session_id = ?').get(firstSessionUuid).status,
      'INVALIDATED'
    );

    // P1-06 Trusted-Source Gate
    const failedTask = await mcp.call(
      'submit_task',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_run_fail', toolName: 'pod_submit',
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
      (e) => e.code === 'UNTRUSTED_MEMORY_SOURCE'
    );

    // SQLite failure rollback on memory_append restores disk MEMORY.md byte-for-byte
    // F-03: Large (>600 KiB) legal MEMORY.md rollback test (proves separate per-file blobs NEVER hit 1 MiB JSON read limit!)
    const memBeforeLarge = readFileSync(memPath, 'utf8');
    const largeNotesPad = '- LARGE_USER_NOTE_' + 'A'.repeat(615 * 1024);
    const largeMemContent = memBeforeLarge.replace(
      '- MY_HANDWRITTEN_PORTFOLIO_NOTE_DO_NOT_TOUCH',
      `- MY_HANDWRITTEN_PORTFOLIO_NOTE_DO_NOT_TOUCH\n${largeNotesPad}`
    );
    assert.ok(Buffer.byteLength(largeMemContent, 'utf8') > 614 * 1024);
    writeFileSync(memPath, largeMemContent, { mode: 0o600 });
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
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_append_rb_large', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'must rollback from 615 KiB disk' },
        workspacePaths: [workspaceDir],
      })),
      (err) => err.code !== 'FILE_TOO_LARGE' && err.code !== 'FS_COMPENSATION_FAILED',
      '615 KiB MEMORY.md rollback MUST succeed cleanly without FILE_TOO_LARGE!'
    );
    hub.db.exec('DROP TRIGGER fail_mem_rev_once;');
    assert.equal(readFileSync(memPath, 'utf8'), largeMemContent, '615 KiB MEMORY.md MUST roll back byte-for-byte');
    // Restore compact seeded memory for remaining assertions
    writeFileSync(memPath, memBeforeLarge, { mode: 0o600 });

    // F-04 + F-07: Append -> verify provenance tag + fenced fake fact stays INSIDE `~~~` -> append2 + normal undo -> forget + undo!
    const append1 = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_ing_ok1', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: '## User Notes\nPrefer quarterly index rebalancing', source_run_id: runSnap.runs[0].run_id },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(append1.status, 'COMMITTED');
    const afterAppend1 = readFileSync(memPath, 'utf8');
    assert.equal(afterAppend1.startsWith(exactProtectedPrefix), true, '## User Notes MUST be preserved BYTE-FOR-BYTE');
    assert.equal(afterAppend1.includes('verified_run:' + runSnap.runs[0].run_id), true, 'F-07: Provenance tag verified_run:<run_id> MUST be recorded');
    assert.equal(afterAppend1.includes(fencedDemoBlock), true, 'F-04: Fenced demo fact block inside ## Learned Facts MUST stay verbatim inside ~~~!');

    // F-07 Restored Regression: Normal append -> undo restores exact pre-append disk content!
    const append2 = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_ing_ok2', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'Second fact for append-undo verification' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(append2.status, 'COMMITTED');
    const undoAppend2 = await mcp.call(
      'bot_memory_undo',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_undo_append2', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor' }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(undoAppend2.status, 'UNDONE');
    assert.equal(readFileSync(memPath, 'utf8'), afterAppend1, 'Normal append -> undo MUST restore exact prior content');

    // F-04 Exact CRLF preservation + Fact-BEFORE-Fence `forget` + `undo` relative position preservation!
    const crlfSeed = [
      '# Investor Bot (@investor) Memory',
      '',
      '## User Notes',
      '<!-- Human-only section. Automated memory writes NEVER modify this section. -->',
      '- CRLF_NOTE_KEEP',
      '',
      '## Learned Facts',
      '- [fact:f_before1 | 2026-01-01T00:00:00Z | user_direct] Fact placed BEFORE fence',
      '~~~',
      '- [fact:demo | sample] example',
      '~~~',
      '- [fact:f_after1 | 2026-01-01T00:00:01Z | user_direct] Fact placed AFTER fence',
      '',
    ].join('\r\n');
    writeFileSync(memPath, crlfSeed, { mode: 0o600 });
    const forgetBeforeFence = await mcp.call(
      'bot_memory_forget',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_crlf_forget', toolName: 'pod_bot_manage',
        args: { action: 'memory_forget', slug: '@investor', fact_id: 'f_before1' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(forgetBeforeFence.status, 'COMMITTED');
    const afterCrlfForget = readFileSync(memPath, 'utf8');
    assert.equal(afterCrlfForget.includes('\r\n'), true, 'F-04: CRLF line endings MUST be preserved on forget');
    assert.equal(afterCrlfForget.includes('Fact placed BEFORE fence'), false);
    const undoBeforeFence = await mcp.call(
      'bot_memory_undo',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_crlf_undo', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor' }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(undoBeforeFence.status, 'UNDONE');
    assert.equal(
      readFileSync(memPath, 'utf8'),
      crlfSeed,
      'F-04: Undo MUST restore CRLF byte-for-byte AND keep fact BEFORE ~~~ fence in exact original position!'
    );

    // F-04 Edge Cases: Mixed LF + CRLF + NO trailing EOF newline + non-canonical fact whitespace -> forget + undo MUST be byte-for-byte identical!
    const mixedNoEofSeed =
      '# Investor Bot (@investor) Memory\r\n' +
      '\n' +
      '## User Notes\r\n' +
      '- MIXED_EOL_NOTE\n' +
      '\r\n' +
      '## Learned Facts\r\n' +
      '- [fact:f_mix1  |  2026-01-01T00:00:00Z | user_direct ]   Non-canonical spacing before fence\n' +
      '~~~\r\n' +
      '- [fact:demo | sample] example\n' +
      '~~~\r\n' +
      '- [fact:f_mix2 | 2026-01-01T00:00:01Z | user_direct] No trailing newline at EOF';
    writeFileSync(memPath, mixedNoEofSeed, { mode: 0o600 });
    const forgetMix = await mcp.call(
      'bot_memory_forget',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_mix_forget', toolName: 'pod_bot_manage',
        args: { action: 'memory_forget', slug: '@investor', fact_id: 'f_mix1' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(forgetMix.status, 'COMMITTED');
    const afterForgetMix = readFileSync(memPath, 'utf8');
    assert.equal(afterForgetMix.endsWith('No trailing newline at EOF'), true, 'F-04: Must NOT append spurious EOF newline on forget');
    const undoMix = await mcp.call(
      'bot_memory_undo',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_mix_undo', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor' }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(undoMix.status, 'UNDONE');
    assert.equal(
      readFileSync(memPath, 'utf8'),
      mixedNoEofSeed,
      'F-04: Undo MUST restore mixed LF/CRLF, missing EOF newline, and non-canonical fact whitespace BYTE-FOR-BYTE!'
    );

    // Restore LF memory state afterAppend1 (commit via clean write + re-append) for subsequent assertions
    writeFileSync(memPath, afterAppend1, { mode: 0o600 });
    const appendSync = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_resync_lf', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'LF sync fact' },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(appendSync.status, 'COMMITTED');

    // Verify `memory_forget` CANNOT touch fake `demo` fact inside fenced code block!
    await assert.rejects(
      async () => mcp.call('bot_memory_forget', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_forget_fenced', toolName: 'pod_bot_manage',
        args: { action: 'memory_forget', slug: '@investor', fact_id: 'demo' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'FACT_NOT_FOUND',
      'Fake fact inside ~~~ code block MUST NOT be parsed as a managed fact'
    );

    // F-07 Restored Regression: `memory_forget` real fact + `memory_undo` restoring it!
    const forgetRes = await mcp.call(
      'bot_memory_forget',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_forget_real', toolName: 'pod_bot_manage',
        args: { action: 'memory_forget', slug: '@investor', fact_id: append1.fact_id, expected_sha256: appendSync.memory_sha256 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(forgetRes.status, 'COMMITTED');
    assert.equal(readFileSync(memPath, 'utf8').includes('Prefer quarterly index rebalancing'), false);
    assert.equal(readFileSync(memPath, 'utf8').includes(fencedDemoBlock), true);

    const undoForgetRes = await mcp.call(
      'bot_memory_undo',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_undo_forget', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor' }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(undoForgetRes.status, 'UNDONE');
    const afterUndoForget = readFileSync(memPath, 'utf8');
    assert.equal(afterUndoForget.startsWith(exactProtectedPrefix), true);
    assert.equal(afterUndoForget.includes(fencedDemoBlock), true, 'F-04: Undo MUST keep ~~~ fenced fake fact verbatim in place!');
    assert.equal(afterUndoForget.includes('Prefer quarterly index rebalancing'), true);

    // P0-03: Reject explicit 'init' and non-latest revisions on memory_undo
    const allRevs = await mcp.call(
      'bot_memory_revisions',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_revs', toolName: 'pod_bot_manage',
        args: { action: 'memory_revisions', slug: '@investor' }, workspacePaths: [workspaceDir],
      })
    );
    const initMemRev = allRevs.revisions.find((r) => r.file_kind === 'MEMORY' && r.operation === 'init');
    await assert.rejects(
      async () => mcp.call('bot_memory_undo', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_undo_init', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor', revision_id: initMemRev.revision_id },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'REVISION_NOT_REVERSIBLE'
    );
    await assert.rejects(
      async () => mcp.call('bot_memory_undo', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_undo_old', toolName: 'pod_bot_manage',
        args: { action: 'memory_undo', slug: '@investor', revision_id: append1.revision_id },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'NON_LATEST_REVISION_UNDO_DENIED'
    );

    // F-07 Restored Regression: Concurrent human edit -> memory_append conflict creates conflict file + action_required Inbox notification!
    const staleSha = undoForgetRes.memory_sha256;
    const humanEdited = afterUndoForget.replace('MY_HANDWRITTEN_PORTFOLIO_NOTE_DO_NOT_TOUCH', 'HUMAN_NEWER_EDIT_999');
    writeFileSync(memPath, humanEdited, { mode: 0o600 });

    const appendConflict = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_app_conflict', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@investor', fact: 'concurrent append must not overwrite', expected_sha256: staleSha },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(appendConflict.status, 'CONFLICT_PRESERVED');
    assert.equal(existsSync(appendConflict.conflict_path), true, 'Append conflict artifact MUST exist on disk');
    assert.equal(readFileSync(memPath, 'utf8'), humanEdited, 'Human edit MUST stay untouched byte-for-byte');
    const inboxConflict = await mcp.call(
      'inbox_list',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_m_ibx_conflict', toolName: 'pod_bot_manage',
        args: { action: 'inbox_list', unread_only: true }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(
      inboxConflict.inbox.some((i) => i.inbox_id === appendConflict.inbox_id && i.severity === 'action_required'),
      true,
      'Append conflict MUST trigger action_required Inbox alert'
    );

    // P0-03: Passing current human-edited SHA-256 to memory_undo MUST STILL trigger CONFLICT_PRESERVED!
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
    assert.equal(undoBypassAttempt.status, 'CONFLICT_PRESERVED');
    assert.equal(readFileSync(memPath, 'utf8'), humanEdited);
    assert.equal(readFileSync(undoBypassAttempt.conflict_path, 'utf8').includes('HUMAN_NEWER_EDIT_999'), true);

    // P2-02: Duplicate real `## Learned Facts` heading outside code fences -> fail-closed MALFORMED_MEMORY_STRUCTURE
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

test('P2-3 & P2-4 (Phase 2.1.1): Full-exit + failure-path canary proof (F-06), ancestor lineage + concurrent immediate RUNNING audit (F-07), persisted system_delivery, pinned items CRUD, and executable Workbench UI async switch test (F-07)', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p2-ask-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  let hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    await admin.call('user_md_set_section', { section: 'Brokerage', content: 'CANARY_USER_MD_ACCOUNT_7741' });

    for (const [slug, allowAsk, soul, pubSummary] of [
      ['@sched', true, 'SOUL_SCHED_SECRET', 'Public scheduler profile'],
      ['@inv', true, 'CANARY_SOUL_SECRET_1122', 'PUBLIC_INV_SAFE_SUMMARY_OK ' + 'P'.repeat(700)],
      ['@tax', true, 'SOUL_TAX_SECRET', 'Public tax profile'],
      ['@legal', true, 'SOUL_LEGAL_SECRET', 'Public legal profile'],
      ['@audit', true, 'SOUL_AUDIT_SECRET', 'Public audit profile'],
      ['@vault', false, 'SOUL_VAULT_SECRET', 'Vault disabled'],
    ]) {
      await mcp.call(
        'bot_create',
        await mintViaHook({
          dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_cb_' + slug, toolName: 'pod_bot_manage',
          args: { action: 'create', slug, display_name: slug.slice(1).toUpperCase(), provider: 'mock', soul, public_summary: pubSummary, allow_cross_bot_ask: allowAsk },
          workspacePaths: [workspaceDir],
        })
      );
    }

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
    const canaryAppendRes = await mcp.call(
      'bot_memory_append',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_inv_canary_fact', toolName: 'pod_bot_manage',
        args: { action: 'memory_append', slug: '@inv', fact: 'CANARY_LEARNED_FACT_SECRET_5566' },
        workspacePaths: [workspaceDir],
      })
    );
    // F-06: Assert canary fact was ACTUALLY committed to disk!
    assert.equal(canaryAppendRes.status, 'COMMITTED');
    assert.equal(readFileSync(invMemPath, 'utf8').includes('CANARY_LEARNED_FACT_SECRET_5566'), true);

    const PRIVATE_CANARIES = [
      'CANARY_SOUL_SECRET_1122',
      'CANARY_USER_NOTES_SECRET_3344',
      'CANARY_LEARNED_FACT_SECRET_5566',
      'CANARY_USER_MD_ACCOUNT_7741',
    ];

    // 1. F-06 Success-path pod_bot_ask anti-echo canary proof with POSITIVE existence checks + multi-page traversal!
    const ask1 = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_1', toolName: 'pod_bot_ask',
        args: { requester_slug: '@sched', target_slug: '@inv', question: '__ECHO_PREAMBLE__ Any deadlines today?', cwd: workspaceDir, idempotency_key: 'ask-k1', wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(ask1.status, 'SUCCEEDED');
    assert.equal(ask1.answer.includes('CROSS-BOT CONSULTATION PRIVACY CONTRACT'), true);
    assert.equal(ask1.answer.includes('PUBLIC_INV_SAFE_SUMMARY_OK'), true);

    const askTaskRow = hub.db.prepare('SELECT thread_id FROM tasks WHERE task_id = ?').get(ask1.task_id);
    const threadDetail = await admin.call('get_thread', { thread_id: askTaskRow.thread_id, include_untrusted: true });
    assert.equal(
      threadDetail.messages.some((m) => m.role === 'bot' && m.author_slug === '@inv' && m.content.includes('PUBLIC_INV_SAFE_SUMMARY_OK')),
      true,
      'F-06: Positive assertion that @inv reply message exists in thread_messages'
    );

    const inboxAll = await admin.call('inbox_list', { limit: 50 });
    const ask1InboxRow = inboxAll.inbox.find((i) => i.task_id === ask1.task_id);
    assert.ok(ask1InboxRow && ask1InboxRow.summary.length > 0, 'F-06: Positive assertion that bot_inbox contains row for ask1.task_id');

    // Multi-page traversal of get_run_page (limit=512 -> multiple pages!)
    let offset = 0;
    let pageCount = 0;
    let fullReconstructed = '';
    let expectedTotalChars = 0;
    while (offset !== null) {
      const page = await admin.call('get_run_page', { run_id: ask1.run_id, offset, limit: 512 });
      expectedTotalChars = page.total_chars;
      fullReconstructed += page.chunk;
      pageCount += 1;
      offset = page.next_offset;
    }
    assert.ok(pageCount >= 2, `F-06: Expected multi-page traversal (>=2 pages), got ${pageCount}`);
    assert.equal(fullReconstructed.length, expectedTotalChars);
    assert.equal(fullReconstructed.includes('PUBLIC_INV_SAFE_SUMMARY_OK'), true);

    // 2. F-06 Real FAILURE-path pod_bot_ask canary test!
    const askFail = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_fail', toolName: 'pod_bot_ask',
        args: { requester_slug: '@sched', target_slug: '@inv', question: '__ECHO_PREAMBLE__ __EXIT_FAIL__ trigger error path', cwd: workspaceDir, wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(askFail.status, 'FAILED');
    assert.ok(askFail.error_message && askFail.error_message.includes('exited with code 2'));
    const askFailTaskRow = hub.db.prepare('SELECT thread_id FROM tasks WHERE task_id = ?').get(askFail.task_id);
    const failThreadDetail = await admin.call('get_thread', { thread_id: askFailTaskRow.thread_id, include_untrusted: true });
    const failRunPage = await admin.call('get_run_page', { run_id: askFail.run_id, offset: 0, limit: 16000 });
    const inboxAfterFail = await admin.call('inbox_list', { limit: 50 });
    assert.ok(inboxAfterFail.inbox.some((i) => i.task_id === askFail.task_id), 'F-06: Failed ask must also produce inbox row');

    const allExitsBlob = JSON.stringify({
      ask1,
      threadDetail,
      fullReconstructed,
      askFail,
      failThreadDetail,
      failRunPage,
      inboxAfterFail,
    });
    for (const canary of PRIVATE_CANARIES) {
      assert.equal(allExitsBlob.includes(canary), false, `CRITICAL PRIVACY LEAK: "${canary}" leaked through exits!`);
    }

    // 3. Idempotency + conflict + disabled requester/target + anti-spoof + sibling branches + rename cycle + hop limit
    const ask1Dup = await mcp.call(
      'bot_ask',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_1_dup', toolName: 'pod_bot_ask',
        args: { requester_slug: '@sched', target_slug: '@inv', question: '__ECHO_PREAMBLE__ Any deadlines today?', cwd: workspaceDir, idempotency_key: 'ask-k1', wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })
    );
    assert.equal(ask1Dup.deduplicated, true);
    assert.equal(ask1Dup.ask_id, ask1.ask_id);

    await assert.rejects(
      async () => mcp.call('bot_ask', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_1_conflict', toolName: 'pod_bot_ask',
        args: { requester_slug: '@tax', target_slug: '@inv', question: '__ECHO_PREAMBLE__ Any deadlines today?', cwd: workspaceDir, idempotency_key: 'ask-k1', wait_seconds: 5 },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'IDEMPOTENCY_CONFLICT'
    );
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
        args: { requester_slug: '@vault', target_slug: '@inv', question: 'disabled req', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_ASK_FORBIDDEN'
    );
    await assert.rejects(
      async () => mcp.call('bot_ask', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ask_spoof', toolName: 'pod_bot_ask',
        args: { requester_slug: '@tax', target_slug: '@legal', parent_task_id: ask1.task_id, question: 'spoofed parent', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'BOT_ASK_REQUESTER_MISMATCH'
    );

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
      (e) => e.code === 'BOT_ASK_CYCLE_DETECTED'
    );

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

    // 4. P1-03 + F-07 Concurrent 8-way atomic root-budget test proving IMMEDIATE `RUNNING` audit rows BEFORE workers finish!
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
        dataDir, conversationId: 'conv-alpha', toolCallId: `tc_burst_${i}`, toolName: 'pod_bot_ask',
        args: { requester_slug: '@calendar', target_slug: '@inv', parent_task_id: budgetRoot.task_id, question: `__SLEEP_MS=450__ burst ${i}`, cwd: workspaceDir, wait_seconds: 0 },
        workspacePaths: [workspaceDir],
      });
      burstPromises.push(
        mcp.call('bot_ask', inj).then((val) => ({ ok: true, val }), (err) => ({ ok: false, code: err.code }))
      );
    }
    const burstResults = await Promise.all(burstPromises);
    const accepted = burstResults.filter((r) => r.ok);
    const budgetDenied = burstResults.filter((r) => !r.ok && r.code === 'BOT_ASK_BUDGET_EXCEEDED');
    assert.equal(accepted.length, 6);
    assert.equal(budgetDenied.length, 2);

    // F-07: Assert RUNNING status is IMMEDIATELY persisted in bot_ask_audit while workers are still sleeping!
    const immediateAudits = hub.db
      .prepare("SELECT status FROM bot_ask_audit WHERE root_task_id = ? AND status != 'DENIED'")
      .all(budgetRoot.task_id);
    assert.equal(immediateAudits.length, 6);
    assert.ok(
      immediateAudits.filter((a) => a.status === 'RUNNING').length >= 1,
      'F-07: bot_ask_audit MUST contain RUNNING rows immediately before workers complete!'
    );

    for (const a of accepted) {
      await admin.call('get_task', { task_id: a.val.task_id, wait_seconds: 5 });
    }
    const settledAudits = hub.db
      .prepare("SELECT status FROM bot_ask_audit WHERE root_task_id = ? AND status != 'DENIED'")
      .all(budgetRoot.task_id);
    assert.equal(settledAudits.filter((a) => a.status === 'SUCCEEDED').length, 6);

    // Orphan RUNNING audit recovery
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

    // 5. P2-03 Persisted system_delivery re-entrancy window survives Hub restart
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
      assert.equal(h.parsed?.decision, 'deny');
    }

    // 6. P2-04 + F-07 Read-only pod_workbench split + REAL executable node:vm async context-switch test on workbench.mjs!
    const deniedWbWrite = await runHookSubprocess(
      {
        conversationId: 'conv-alpha',
        workspacePaths: [workspaceDir],
        toolCall: { id: 'tc_wb_write_deny', name: 'call_mcp_tool', args: { ServerName: 'agent-pod_hub', ToolName: 'pod_workbench', Arguments: { action: 'inbox_ack_all' } } },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(deniedWbWrite.parsed?.decision, 'deny');

    const wbHtml = renderWorkbenchHtml();
    const scriptMatch = wbHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Workbench HTML must contain executable script');
    const postedToParent = [];
    const messageListeners = [];
    const makeEl = (tag = 'div', dataset = {}) => {
      const listeners = {};
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        style: { setProperty() {} },
        dataset,
        children: [],
        classList: { add() {}, remove() {} },
        appendChild(c) { this.children.push(c); return c; },
        addEventListener(ev, fn) { listeners[ev] = fn; },
        click() { if (listeners.click) listeners.click(); if (el.onclick) el.onclick(); },
      };
      return el;
    };
    const hubMetaEl = makeEl('span');
    const viewEl = makeEl('div');
    const refreshBtnEl = makeEl('button');
    const sandboxWin = {
      parent: { postMessage(payload) { postedToParent.push(payload); } },
      addEventListener(ev, fn) { if (ev === 'message') messageListeners.push(fn); },
    };
    const sandboxCtx = vm.createContext({
      window: sandboxWin,
      document: {
        documentElement: { style: { setProperty() {} } },
        getElementById(id) {
          if (id === 'hub-meta') return hubMetaEl;
          if (id === 'view') return viewEl;
          if (id === 'refresh-btn') return refreshBtnEl;
          return makeEl();
        },
        querySelectorAll() { return []; },
        createElement(tag) { return makeEl(tag); },
      },
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(scriptMatch[1], sandboxCtx);
    const dispatchHostMsg = (data, origin = 'https://host.test') => {
      for (const fn of messageListeners) fn({ source: sandboxWin.parent, origin, data });
    };
    // Complete handshake
    dispatchHostMsg({ jsonrpc: '2.0', id: 1, result: { hostContext: {} } });
    // Context A loaded with tok-A
    dispatchHostMsg({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { hub_pid: 1111, ui_read_token: 'tok-A', recent_tasks: [{ task_id: 'tsk_A', status: 'SUCCEEDED', mode: 'single', runs: [] }] } },
    });
    assert.equal(hubMetaEl.textContent, 'PID 1111');
    // Trigger async refresh under Context A (leaves request pending!)
    refreshBtnEl.click();
    const reqA = postedToParent.find((m) => m.method === 'tools/call' && m.params?.name === 'pod_app_overview');
    assert.equal(reqA?.params?.arguments?.ui_read_token, 'tok-A');
    // Switch to Context B BEFORE reqA resolves!
    dispatchHostMsg({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { hub_pid: 2222, ui_read_token: 'tok-B', recent_tasks: [] } },
    });
    assert.equal(hubMetaEl.textContent, 'PID 2222');
    // Now deliver STALE delayed response for reqA -> MUST BE IGNORED by viewGeneration check!
    dispatchHostMsg({
      jsonrpc: '2.0',
      id: reqA.id,
      result: { structuredContent: { hub_pid: 1111, recent_tasks: [{ task_id: 'tsk_STALE_SECRET', status: 'SUCCEEDED', mode: 'single', runs: [] }] } },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hubMetaEl.textContent, 'PID 2222', 'F-07: Stale async response from prior context MUST be discarded!');
    assert.equal(viewEl.textContent.includes('tsk_STALE_SECRET'), false);
    // Switch to tokenless context -> refresh MUST NOT reuse stale tok-B!
    const countBefore = postedToParent.length;
    dispatchHostMsg({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { hub_pid: 3333, recent_tasks: [] } },
    });
    refreshBtnEl.click();
    assert.equal(postedToParent.length, countBefore, 'F-07: Missing ui_read_token on new tool-result MUST clear previous token!');

    // 7. F-07 Restored Regression: Full Pinned Items CRUD + Cross-Conversation & NULL-owner isolation + Inbox isolation
    const addedItem = await mcp.call(
      'item_add',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_itm_add', toolName: 'pod_bot_manage',
        args: { action: 'item_add', bot_slug: '@inv', title: 'Rebalance Q4 ETF allocation', priority: 'high' },
        workspacePaths: [workspaceDir],
      })
    );
    const itemId = addedItem.item.item_id;
    assert.equal(addedItem.item.status, 'OPEN');
    const adminNullItem = await admin.call('item_add', { title: 'Admin NULL-owner todo', priority: 'urgent' });

    const betaItems = await mcp.call(
      'item_list',
      await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'tc_beta_itm_list', toolName: 'pod_bot_manage',
        args: { action: 'item_list' }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(betaItems.items.length, 0);
    for (const targetItemId of [itemId, adminNullItem.item.item_id]) {
      await assert.rejects(
        async () => mcp.call('item_update', await mintViaHook({
          dataDir, conversationId: 'conv-beta', toolCallId: 'tc_beta_upd_' + targetItemId, toolName: 'pod_bot_manage',
          args: { action: 'item_complete', item_id: targetItemId }, workspacePaths: [workspaceDir],
        })),
        (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
      );
    }

    // F-07 Restored Regression: Workbench overview MUST expose owner's pinned_items AND hide NULL-owner admin items & raw MEMORY.md!
    const ovAlpha = await mcp.call(
      'workbench_overview',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_ov_alpha_pinned', toolName: 'pod_workbench',
        args: { action: 'overview' }, workspacePaths: [workspaceDir],
      })
    );
    assert.ok(ovAlpha.bots.length >= 6);
    assert.equal(ovAlpha.bots[0].memory_markdown, undefined, 'Workbench overview must never dump raw MEMORY.md');
    assert.equal(ovAlpha.pinned_items.some((i) => i.item_id === itemId), true, 'Owner must see own pinned item in workbench overview');
    assert.equal(ovAlpha.pinned_items.some((i) => i.item_id === adminNullItem.item.item_id), false, 'Workbench overview MUST hide NULL-owner admin pinned item');

    const completed = await mcp.call(
      'item_update',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_itm_comp', toolName: 'pod_bot_manage',
        args: { action: 'item_complete', item_id: itemId }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(completed.item.status, 'DONE');
    assert.ok(completed.item.completed_at > 0);
    const deleted = await mcp.call(
      'item_delete',
      await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'tc_itm_del', toolName: 'pod_bot_manage',
        args: { action: 'item_delete', item_id: itemId }, workspacePaths: [workspaceDir],
      })
    );
    assert.equal(deleted.deleted, true);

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
