import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import {
  mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, cpSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { AgentPodHub } from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';
import { extractMentions, combineBotAndGroupPreamble } from '../src/core/memory.mjs';
import { signSupervisorReceipt } from '../src/core/crypto.mjs';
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

test('P3-1: Persistent Group CRUD, bot_id rename survival, protected Group MEMORY.md, visibility isolation, and durable Group FS txn crash/quarantine recovery', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p3-crud-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  let hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });

  try {
    // 1. Create 3 persistent Bots sharing the same underlying engine (`mock` / `mock2`)
    const bResearch = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_c_b1', toolName: 'pod_bot_manage',
      args: {
        action: 'create', slug: '@researcher', display_name: 'Research Lead', provider: 'mock',
        soul: 'Lead researcher coordinating empirical hypotheses.',
        public_summary: 'Public summary: Research Lead.',
      },
      workspacePaths: [workspaceDir],
    }));
    const bStat = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_c_b2', toolName: 'pod_bot_manage',
      args: {
        action: 'create', slug: '@stat_expert', display_name: 'Biostatistician', provider: 'mock2',
        soul: 'Statistician focusing on power analysis and stratification.',
        public_summary: 'Public summary: Biostatistician.',
      },
      workspacePaths: [workspaceDir],
    }));
    const bObs = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_c_b3', toolName: 'pod_bot_manage',
      args: {
        action: 'create', slug: '@observer', display_name: 'Silent Archivist', provider: 'mock',
        soul: 'Passive observer who only speaks when explicitly @mentioned by the user.',
      },
      workspacePaths: [workspaceDir],
    }));

    // Built-in engine slug MUST be rejected as a persistent Group member
    await assert.rejects(
      async () => mcp.call('group_create', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_c_builtin_fail', toolName: 'pod_group_manage',
        args: { action: 'create', slug: '@bad_grp', members: ['@mock'] },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'GROUP_MEMBER_MUST_BE_PERSISTENT_BOT'
    );

    // 2. Create Group @research with initial members + lead + passive observer
    const grpCreated = await mcp.call('group_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_c_g1', toolName: 'pod_group_manage',
      args: {
        action: 'create',
        slug: '@research',
        display_name: 'Research Team',
        default_mode: 'independent',
        routing_policy: 'mention',
        lead_bot: '@researcher',
        max_rounds: 2,
        max_auto_turns: 3,
        rules: 'Always cite concrete assumptions and challenge sample size bias.',
        members: [
          { bot_slug: '@researcher', role: 'lead', response_policy: 'default' },
          { bot_slug: '@stat_expert', role: 'member', response_policy: 'default' },
          { bot_slug: '@observer', role: 'member', response_policy: 'passive' },
        ],
      },
      workspacePaths: [workspaceDir],
    }));
    const groupId = grpCreated.group.group_id;
    assert.ok(groupId.startsWith('grp_'));
    assert.equal(grpCreated.group.lead_bot_id, bResearch.bot.bot_id);
    assert.equal(grpCreated.group.member_count, 3);
    assert.equal(existsSync(join(dataDir, 'groups', 'research', 'group.json')), true);
    assert.equal(existsSync(join(dataDir, 'groups', 'research', 'RULES.md')), true);
    assert.equal(existsSync(join(dataDir, 'groups', 'research', 'MEMORY.md')), true);

    // 3. Rename member Bot @stat_expert -> @biostat -> Group membership MUST stay intact via immutable bot_id!
    await mcp.call('bot_update', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_ren_b2', toolName: 'pod_bot_manage',
      args: { action: 'update', slug: '@stat_expert', rename_slug: '@biostat' },
      workspacePaths: [workspaceDir],
    }));
    const grpAfterBotRename = await mcp.call('group_get', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_get_after_bot_ren', toolName: 'pod_group_manage',
      args: { action: 'get', group_id: groupId },
      workspacePaths: [workspaceDir],
    }));
    assert.deepEqual(
      grpAfterBotRename.group.members.map((m) => m.slug),
      ['@researcher', '@biostat', '@observer'],
      'Group membership keyed by immutable bot_id must reflect renamed Bot slug seamlessly'
    );

    // 4. Rename Group @research -> @science_team + optimistic RULES.md SHA-256 check
    await assert.rejects(
      async () => mcp.call('group_update', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_rules_conflict', toolName: 'pod_group_manage',
        args: { action: 'update', group_id: groupId, rules: 'new rules', expected_rules_sha256: '0'.repeat(64) },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'RULES_CONFLICT'
    );

    const grpRenamed = await mcp.call('group_update', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_ren_g1', toolName: 'pod_group_manage',
      args: {
        action: 'update',
        group_id: groupId,
        rename_slug: '@science_team',
        rules: 'Updated Charter: verify statistical power first.',
        expected_rules_sha256: grpAfterBotRename.rules_sha256,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(grpRenamed.group.slug, '@science_team');
    assert.equal(existsSync(join(dataDir, 'groups', 'research')), false);
    assert.equal(existsSync(join(dataDir, 'groups', 'science_team', 'RULES.md')), true);
    assert.equal(grpRenamed.rules_markdown.includes('Updated Charter: verify statistical power first.'), true);

    // 5. Protected Group MEMORY.md: human User Notes preservation + conflict copy + forget + exact undo
    const grpMemPath = join(dataDir, 'groups', 'science_team', 'MEMORY.md');
    const customUserNote = 'MANUAL_TEAM_POLICY_DO_NOT_OVERWRITE_7788';
    const injectedMem = grpRenamed.memory_markdown.replace(
      '<!-- Manual team decisions & conventions; NEVER modified by automated Agent Pod writes -->',
      `<!-- Manual team decisions & conventions; NEVER modified by automated Agent Pod writes -->\n- ${customUserNote}`
    );
    writeFileSync(grpMemPath, injectedMem, { mode: 0o600 });

    const staleAppend = await mcp.call('group_memory_append', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_gmem_conflict', toolName: 'pod_group_manage',
      args: { action: 'memory_append', group_id: groupId, fact: 'Conflict fact', expected_sha256: grpRenamed.memory_sha256 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(staleAppend.status, 'CONFLICT_PRESERVED');
    assert.equal(existsSync(staleAppend.conflict_path), true);
    assert.equal(readFileSync(grpMemPath, 'utf8'), injectedMem, 'Human-edited Group MEMORY.md must not be clobbered');

    const freshDetail = await mcp.call('group_get', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_get_fresh', toolName: 'pod_group_manage',
      args: { action: 'get', group_id: groupId },
      workspacePaths: [workspaceDir],
    }));
    const appended = await mcp.call('group_memory_append', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_gmem_append', toolName: 'pod_group_manage',
      args: {
        action: 'memory_append',
        group_id: groupId,
        fact: 'Consensus: adopt stratified sampling for Study A',
        expected_sha256: freshDetail.memory_sha256,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(appended.status, 'COMMITTED');
    const memAfterAppend = readFileSync(grpMemPath, 'utf8');
    assert.equal(memAfterAppend.includes(customUserNote), true);
    assert.equal(memAfterAppend.includes('stratified sampling for Study A'), true);

    // Undo latest managed Group memory revision -> exact byte-for-byte restore while keeping User Notes!
    const undone = await mcp.call('group_memory_undo', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_gmem_undo', toolName: 'pod_group_manage',
      args: { action: 'memory_undo', group_id: groupId, revision_id: appended.revision_id, expected_sha256: appended.next_sha256 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(undone.status, 'UNDONE');
    assert.equal(readFileSync(grpMemPath, 'utf8'), injectedMem, 'Group memory_undo must restore exact pre-append bytes');

    // Untrusted / nonexistent source_task_id MUST be rejected on group_memory_append!
    await assert.rejects(
      async () => mcp.call('group_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_gmem_bad_src', toolName: 'pod_group_manage',
        args: { action: 'memory_append', group_id: groupId, fact: 'forged source', source_task_id: 'tsk_nonexistent_fake' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'UNTRUSTED_MEMORY_SOURCE'
    );

    // 6. Visibility isolation: owner_only denied to conv-beta; personal_global read-only to conv-beta
    await assert.rejects(
      async () => mcp.call('group_get', await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'p3_beta_deny_read', toolName: 'pod_group_manage',
        args: { action: 'get', group_id: groupId },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    await mcp.call('group_update', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_set_pg', toolName: 'pod_group_manage',
      args: { action: 'update', group_id: groupId, visibility: 'personal_global' },
      workspacePaths: [workspaceDir],
    }));
    const betaRead = await mcp.call('group_get', await mintViaHook({
      dataDir, conversationId: 'conv-beta', toolCallId: 'p3_beta_pg_read', toolName: 'pod_group_manage',
      args: { action: 'get', group_id: groupId },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(betaRead.group.can_write, false);
    await assert.rejects(
      async () => mcp.call('group_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'p3_beta_pg_write', toolName: 'pod_group_manage',
        args: { action: 'memory_append', group_id: groupId, fact: 'unauthorized write' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'GROUP_WRITE_DENIED'
    );

    // Non-owner attempting to RUN a personal_global Group containing owner_only Bots MUST fail closed!
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-beta', toolCallId: 'p3_beta_run_owner_bots', toolName: 'pod_submit',
        args: { group_id: groupId, mode: 'independent', prompt: 'try running owner_only member bots', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'RESOURCE_OWNERSHIP_DENIED'
    );

    // Non-owner running a personal_global Group whose member Bot is ALSO personal_global MUST withhold private SOUL/MEMORY!
    const bPub = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_c_bpub', toolName: 'pod_bot_manage',
      args: {
        action: 'create', slug: '@pub_advisor', display_name: 'Public Advisor', provider: 'mock',
        visibility: 'personal_global',
        soul: 'SECRET_OWNER_SOUL_DO_NOT_LEAK_7744',
        public_summary: 'PUBLIC_PROFILE_SAFE_7744',
      },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('bot_memory_append', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_c_bpub_mem', toolName: 'pod_bot_manage',
      args: { action: 'memory_append', bot_id: bPub.bot.bot_id, fact: 'SECRET_OWNER_MEM_DO_NOT_LEAK_7744' },
      workspacePaths: [workspaceDir],
    }));
    const pubGrp = await mcp.call('group_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_c_gpub', toolName: 'pod_group_manage',
      args: {
        action: 'create', slug: '@pub_team', display_name: 'Public Team',
        visibility: 'personal_global', rules: 'SHARED_PUBLIC_RULES_7744',
        members: [{ bot_slug: '@pub_advisor', role: 'lead' }],
      },
      workspacePaths: [workspaceDir],
    }));
    const betaPubRun = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-beta', toolCallId: 'p3_beta_run_pub_grp', toolName: 'pod_submit',
      args: { group_id: pubGrp.group.group_id, mode: 'independent', prompt: '__ECHO_PREAMBLE__ public team check', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(betaPubRun.status, 'SUCCEEDED');
    assert.equal(betaPubRun.runs[0].result_preview.includes('PUBLIC_PROFILE_SAFE_7744'), true);
    assert.equal(betaPubRun.runs[0].result_preview.includes('SHARED_PUBLIC_RULES_7744'), true);
    assert.equal(betaPubRun.runs[0].result_preview.includes('SECRET_OWNER_SOUL_DO_NOT_LEAK_7744'), false);
    assert.equal(betaPubRun.runs[0].result_preview.includes('SECRET_OWNER_MEM_DO_NOT_LEAK_7744'), false);

    // 7. Durable Group FS Transaction Crash Recovery: real `group_create` rollback, roll-forward, corrupt manifest fail-closed, AND real live quarantine!
    const capRbDir = join(baseDir, 'cap_grp_rb');
    mkdirSync(capRbDir, { recursive: true });
    let capRbName = null;
    hub.db.function('capture_grp_create_rb', () => {
      for (const e of readdirSync(hub.paths.groupFsTxnDir)) {
        if (!e.startsWith('.')) {
          capRbName = e;
          cpSync(join(hub.paths.groupFsTxnDir, e), join(capRbDir, e), { recursive: true });
        }
      }
      return 1;
    });
    hub.db.exec(`
      CREATE TEMP TRIGGER trig_grp_create_rb
      BEFORE INSERT ON committed_group_fs_txns
      WHEN NEW.kind = 'group_create'
      BEGIN
        SELECT capture_grp_create_rb();
        SELECT RAISE(ABORT, 'SIMULATE_GROUP_CREATE_ABORT');
      END;
    `);
    await assert.rejects(
      async () => mcp.call('group_create', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_grp_rb', toolName: 'pod_group_manage',
        args: { action: 'create', slug: '@rb_group', display_name: 'Rollback Group' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code !== 'GROUP_FS_COMPENSATION_FAILED' && String(e.message).includes('SIMULATE_GROUP_CREATE_ABORT')
    );
    hub.db.exec('DROP TRIGGER trig_grp_create_rb;');
    assert.ok(capRbName);
    assert.equal(existsSync(join(dataDir, 'groups', 'rb_group')), false);

    // Replay uncommitted crash + genuine partial dir on disk (exact journal next_0.blob + strict temp prefix) ->
    // Hub startup MUST roll back cleanly & be idempotent on 2nd reopen!
    cpSync(join(capRbDir, capRbName), join(hub.paths.groupFsTxnDir, capRbName), { recursive: true });
    const rbManifest = JSON.parse(readFileSync(join(capRbDir, capRbName, 'manifest.json'), 'utf8'));
    const rbRulesEntry = rbManifest.files.find((f) => f.rel_name === 'RULES.md');
    const rbMemEntry = rbManifest.files.find((f) => f.rel_name === 'MEMORY.md');
    const rbRulesBytes = readFileSync(join(capRbDir, capRbName, rbRulesEntry.next_blob));
    const rbMemBytes = readFileSync(join(capRbDir, capRbName, rbMemEntry.next_blob));
    mkdirSync(join(dataDir, 'groups', 'rb_group'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, 'groups', 'rb_group', 'RULES.md'), rbRulesBytes, { mode: 0o600 });
    writeFileSync(join(dataDir, 'groups', 'rb_group', 'MEMORY.md.tmp.4242.a1b2c3d4'), rbMemBytes.subarray(0, 12), { mode: 0o600 });

    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    assert.equal(existsSync(join(dataDir, 'groups', 'rb_group')), false);
    assert.equal(readdirSync(hub.paths.groupFsTxnDir).filter((f) => !f.startsWith('.')).length, 0);

    // Real committed `group_create` roll-forward + 2nd reopen idempotency
    const capRfDir = join(baseDir, 'cap_grp_rf');
    mkdirSync(capRfDir, { recursive: true });
    let capRfName = null;
    hub.db.function('capture_grp_create_rf', () => {
      for (const e of readdirSync(hub.paths.groupFsTxnDir)) {
        if (!e.startsWith('.')) {
          capRfName = e;
          cpSync(join(hub.paths.groupFsTxnDir, e), join(capRfDir, e), { recursive: true });
        }
      }
      return 1;
    });
    hub.db.exec(`
      CREATE TEMP TRIGGER trig_grp_create_rf
      AFTER INSERT ON committed_group_fs_txns
      WHEN NEW.kind = 'group_create'
      BEGIN
        SELECT capture_grp_create_rf();
      END;
    `);
    const createdRf = await mcp.call('group_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_grp_rf', toolName: 'pod_group_manage',
      args: { action: 'create', slug: '@rf_group', display_name: 'Rollforward Group', rules: 'RF Charter' },
      workspacePaths: [workspaceDir],
    }));
    hub.db.exec('DROP TRIGGER trig_grp_create_rf;');
    assert.equal(createdRf.group.slug, '@rf_group');
    assert.ok(capRfName);

    const rfDir = join(dataDir, 'groups', 'rf_group');
    const expRules = readFileSync(join(rfDir, 'RULES.md'), 'utf8');
    const expMem = readFileSync(join(rfDir, 'MEMORY.md'), 'utf8');
    const expJson = readFileSync(join(rfDir, 'group.json'), 'utf8');
    rmSync(rfDir, { recursive: true, force: true });
    cpSync(join(capRfDir, capRfName), join(hub.paths.groupFsTxnDir, capRfName), { recursive: true });

    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    assert.equal(readFileSync(join(rfDir, 'RULES.md'), 'utf8'), expRules);
    assert.equal(readFileSync(join(rfDir, 'MEMORY.md'), 'utf8'), expMem);
    assert.equal(readFileSync(join(rfDir, 'group.json'), 'utf8'), expJson);

    // Corrupt Group FS manifest missing `files` MUST fail-closed on boot (`GROUP_FS_TXN_RECOVERY_FAILED`)
    const badTxDir = join(hub.paths.groupFsTxnDir, 'gfstx_bad_missing_files');
    mkdirSync(badTxDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(badTxDir, 'manifest.json'), JSON.stringify({
      tx_id: 'gfstx_bad_missing_files',
      kind: 'group_memory_mutate',
      group_id: groupId,
      base_revision: 1,
      committed_revision: 2,
      old_slug: '@science_team',
      new_slug: '@science_team',
      is_rename: false,
      created_at: Date.now(),
    }) + '\n', { mode: 0o600 });

    await hub.stop();
    const failHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await assert.rejects(
      () => failHub.start(),
      (e) => e.code === 'GROUP_FS_TXN_RECOVERY_FAILED' && String(e.message).includes('manifest.files must be a non-empty array')
    );
    assert.equal(existsSync(badTxDir), true);
    rmSync(badTxDir, { recursive: true, force: true });

    // Real live compensation failure -> GROUP_FS_COMPENSATION_FAILED + auto-quarantine (GROUP_RECOVERY_QUARANTINED)
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    hub.db.function('sabotage_grp_prev_blob', () => {
      for (const e of readdirSync(hub.paths.groupFsTxnDir)) {
        const p = join(hub.paths.groupFsTxnDir, e, 'prev_0.blob');
        if (existsSync(p)) writeFileSync(p, 'CORRUPTED_GROUP_PREV', { mode: 0o600 });
      }
      return 1;
    });
    hub.db.exec(`
      CREATE TEMP TRIGGER trig_grp_comp_fail
      BEFORE INSERT ON group_memory_revisions
      WHEN NEW.operation = 'append'
      BEGIN
        SELECT sabotage_grp_prev_blob();
        SELECT RAISE(ABORT, 'FORCE_GRP_COMP_FAILURE');
      END;
    `);
    await assert.rejects(
      async () => mcp.call('group_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_grp_comp_fail', toolName: 'pod_group_manage',
        args: { action: 'memory_append', group_id: groupId, fact: 'trigger group comp fail' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'GROUP_FS_COMPENSATION_FAILED'
    );
    hub.db.exec('DROP TRIGGER trig_grp_comp_fail;');
    assert.equal(hub.groupManager.quarantinedGroups.has(groupId), true);
    await assert.rejects(
      async () => mcp.call('group_memory_append', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3_grp_quar_blocked', toolName: 'pod_group_manage',
        args: { action: 'memory_append', group_id: groupId, fact: 'blocked while quarantined' },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'GROUP_RECOVERY_QUARANTINED'
    );
  } finally {
    await hub.stop().catch(() => {});
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P3-2: Structured Group modes (independent isolation & privacy boundary, lead 2-stage synthesis, debate multi-round cross-critique, cancellation, and restart interruption)', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p3-modes-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  let hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });

  try {
    const bLead = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_b1', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@lead_arch', display_name: 'Lead Architect', provider: 'mock', soul: 'Synthesize architecture tradeoffs.' },
      workspacePaths: [workspaceDir],
    }));
    const bSec = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_b2', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@sec_rev', display_name: 'Security Reviewer', provider: 'mock2', soul: 'Audit security boundaries.' },
      workspacePaths: [workspaceDir],
    }));
    const bObs = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_b3', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@quiet_obs', display_name: 'Quiet Observer', provider: 'mock', soul: 'Observe quietly.' },
      workspacePaths: [workspaceDir],
    }));

    // Plant private memory canaries in BOTH bots to prove zero cross-Bot private leakage inside Group runs!
    const canaryLead = 'PRIVATE_LEAD_CANARY_9911';
    const canarySec = 'PRIVATE_SEC_CANARY_8822';
    await mcp.call('bot_memory_append', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_m1', toolName: 'pod_bot_manage',
      args: { action: 'memory_append', bot_id: bLead.bot.bot_id, fact: canaryLead },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('bot_memory_append', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_m2', toolName: 'pod_bot_manage',
      args: { action: 'memory_append', bot_id: bSec.bot.bot_id, fact: canarySec },
      workspacePaths: [workspaceDir],
    }));

    const grp = await mcp.call('group_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_g1', toolName: 'pod_group_manage',
      args: {
        action: 'create',
        slug: '@arch_board',
        display_name: 'Architecture Board',
        lead_bot: '@lead_arch',
        rules: 'GROUP_RULE_TOKEN_4455: prioritize zero-trust boundaries.',
        members: [
          { bot_slug: '@lead_arch', role: 'lead', response_policy: 'default' },
          { bot_slug: '@sec_rev', role: 'member', response_policy: 'default' },
          { bot_slug: '@quiet_obs', role: 'member', response_policy: 'passive' },
        ],
      },
      workspacePaths: [workspaceDir],
    }));
    const groupId = grp.group.group_id;
    await mcp.call('group_memory_append', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_gm1', toolName: 'pod_group_manage',
      args: { action: 'memory_append', group_id: groupId, fact: 'GROUP_DECISION_TOKEN_6677' },
      workspacePaths: [workspaceDir],
    }));

    // 1. INDEPENDENT mode: skips passive observer, runs clean ephemeral sessions (0 provider_sessions bound!),
    //    injects Group RULES.md + Group MEMORY.md + each Bot's OWN private memory ONLY (zero peer private leak!)
    const indTask = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_ind', toolName: 'pod_submit',
      args: {
        group_slug: '@arch_board',
        mode: 'independent',
        prompt: '__ECHO_PREAMBLE__ evaluate auth architecture',
        cwd: workspaceDir,
        idempotency_key: 'idem_ind_1',
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(indTask.status, 'SUCCEEDED');
    assert.equal(indTask.group_id, groupId);
    assert.equal(indTask.runs.length, 2, 'Passive observer MUST be excluded from independent panel');
    assert.deepEqual(indTask.runs.map((r) => r.bot_slug).sort(), ['@lead_arch', '@sec_rev']);

    const leadRun = indTask.runs.find((r) => r.bot_slug === '@lead_arch');
    const secRun = indTask.runs.find((r) => r.bot_slug === '@sec_rev');
    assert.equal(leadRun.result_preview.includes('GROUP_RULE_TOKEN_4455'), true);
    assert.equal(leadRun.result_preview.includes('GROUP_DECISION_TOKEN_6677'), true);
    assert.equal(leadRun.result_preview.includes(canaryLead), true, 'Owner Bot sees its OWN private memory');
    assert.equal(leadRun.result_preview.includes(canarySec), false, 'Bot A MUST NEVER receive Bot B private memory!');
    assert.equal(secRun.result_preview.includes(canarySec), true, 'Owner Bot B sees its OWN private memory');
    assert.equal(secRun.result_preview.includes(canaryLead), false, 'Bot B MUST NEVER receive Bot A private memory!');

    const boundAfterInd = hub.db.prepare('SELECT COUNT(*) as c FROM provider_sessions WHERE thread_id = ?').get(indTask.thread_id).c;
    assert.equal(boundAfterInd, 0, 'Independent panel MUST NOT bind reusable provider_sessions');

    // Idempotency deduplication & conflict
    const indDup = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_ind_dup', toolName: 'pod_submit',
      args: {
        group_slug: '@arch_board',
        mode: 'independent',
        prompt: '__ECHO_PREAMBLE__ evaluate auth architecture',
        cwd: workspaceDir,
        idempotency_key: 'idem_ind_1',
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(indDup.deduplicated, true);
    assert.equal(indDup.task_id, indTask.task_id);

    // 2. LEAD mode: Round 1 runs specialist(s) ONLY (@sec_rev), Round 2 auto-launches Lead (@lead_arch) with Round 1 contribution!
    const leadTask = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_lead', toolName: 'pod_submit',
      args: {
        group_id: groupId,
        mode: 'lead',
        prompt: '__ECHO_PREAMBLE__ review token rotation plan',
        cwd: workspaceDir,
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(leadTask.status, 'SUCCEEDED');
    assert.equal(leadTask.orchestration.orchestration_kind, 'lead');
    assert.equal(leadTask.orchestration.current_round, 2);
    assert.equal(leadTask.orchestration.stop_reason, 'LEAD_SYNTHESIS_COMPLETED');
    assert.equal(leadTask.runs.length, 2);
    const leadR1 = leadTask.runs.filter((r) => r.round_num === 1);
    const leadR2 = leadTask.runs.filter((r) => r.round_num === 2);
    assert.deepEqual(leadR1.map((r) => r.bot_slug), ['@sec_rev']);
    assert.deepEqual(leadR2.map((r) => r.bot_slug), ['@lead_arch']);
    assert.equal(leadR2[0].result_preview.includes('[GROUP LEAD SYNTHESIS — ROUND 2]'), true);
    assert.equal(leadR2[0].result_preview.includes('<member_contribution round="1" slug="@sec_rev" status="SUCCEEDED">'), true);

    // 3. DEBATE mode (2 rounds): Round 1 independent positions -> Round 2 cross-critique receiving BOTH Round 1 outputs!
    const debateTask = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_debate', toolName: 'pod_submit',
      args: {
        group_id: groupId,
        mode: 'debate',
        max_rounds: 2,
        prompt: '__ECHO_PREAMBLE__ monolith vs sidecar tradeoff',
        cwd: workspaceDir,
        wait_seconds: 20,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(debateTask.status, 'SUCCEEDED');
    assert.equal(debateTask.orchestration.orchestration_kind, 'debate');
    assert.equal(debateTask.orchestration.current_round, 2);
    assert.equal(debateTask.orchestration.max_rounds, 2);
    assert.equal(debateTask.orchestration.stop_reason, 'MAX_ROUNDS_COMPLETED');
    assert.equal(debateTask.runs.length, 4, '2 members x 2 rounds = 4 runs');
    const debR1 = debateTask.runs.filter((r) => r.round_num === 1);
    const debR2 = debateTask.runs.filter((r) => r.round_num === 2);
    assert.equal(debR1.length, 2);
    assert.equal(debR2.length, 2);
    for (const r2 of debR2) {
      assert.equal(r2.result_preview.includes('[GROUP STRUCTURED DEBATE — ROUND 2 OF 2]'), true);
      assert.equal(r2.result_preview.includes('slug="@lead_arch"'), true);
      assert.equal(r2.result_preview.includes('slug="@sec_rev"'), true);
    }

    // 4. Cancellation mid-Round-1 MUST prevent Round 2 from ever spawning!
    const cancelDebate = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_cancel_sub', toolName: 'pod_submit',
      args: {
        group_id: groupId,
        mode: 'debate',
        max_rounds: 3,
        prompt: '__SLEEP_MS=4000__ slow debate to cancel',
        cwd: workspaceDir,
        wait_seconds: 0,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(cancelDebate.status, 'RUNNING');
    await new Promise((r) => setTimeout(r, 150));
    const cancelledSnap = await mcp.call('cancel_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_cancel_exec', toolName: 'pod_task',
      args: { action: 'cancel', task_id: cancelDebate.task_id },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(cancelledSnap.status, 'CANCELLED');
    assert.equal(cancelledSnap.orchestration.phase, 'cancelled');
    await new Promise((r) => setTimeout(r, 300));
    const runsAfterCancel = hub.db.prepare('SELECT round_num FROM task_runs WHERE task_id = ?').all(cancelDebate.task_id);
    assert.equal(runsAfterCancel.every((r) => r.round_num === 1), true, 'Cancelled debate MUST NEVER spawn Round 2');

    // 5. Hub restart while multi-round orchestration is mid-flight MUST settle to INTERRUPTED (never falsely SUCCEEDED!)
    const crashDebate = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_crash_sub', toolName: 'pod_submit',
      args: {
        group_id: groupId,
        mode: 'debate',
        max_rounds: 2,
        prompt: '__SLEEP_MS=6000__ debate interrupted by hub restart',
        cwd: workspaceDir,
        wait_seconds: 0,
      },
      workspacePaths: [workspaceDir],
    }));
    await new Promise((r) => setTimeout(r, 150));
    await hub.stop();

    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();
    const recoveredCrash = hub.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(crashDebate.task_id);
    const recoveredOrch = hub.db.prepare('SELECT phase FROM group_orchestration_state WHERE task_id = ?').get(crashDebate.task_id);
    assert.equal(recoveredCrash.status, 'INTERRUPTED', 'Interrupted multi-round debate MUST settle to INTERRUPTED on restart');
    assert.equal(recoveredOrch.phase, 'interrupted');

    // 6. Removing Lead Bot automatically clears lead_bot_id -> mode="lead" fails closed with GROUP_LEAD_REQUIRED!
    await mcp.call('group_remove_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_rm_lead', toolName: 'pod_group_manage',
      args: { action: 'remove_member', group_id: groupId, bot_slug: '@lead_arch' },
      workspacePaths: [workspaceDir],
    }));
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_no_lead', toolName: 'pod_submit',
        args: { group_id: groupId, mode: 'lead', prompt: 'need lead', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'GROUP_LEAD_REQUIRED'
    );
    // Only 1 active non-passive member left (@sec_rev) -> debate rejects with GROUP_MIN_MEMBERS_REQUIRED
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3m_min_deb', toolName: 'pod_submit',
        args: { group_id: groupId, mode: 'debate', prompt: 'need two members', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'GROUP_MIN_MEMBERS_REQUIRED'
    );
  } finally {
    await hub.stop().catch(() => {});
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P3-3: Continuous Group Chat (pod_send), 4-tier routing, multi-Thread isolation, stateful cross-member digest, Bot-to-Bot @mention auto-relay circuit breaker, system_delivery block, and Workbench UI', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p3-chat-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  try {
    await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_b1', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@alice', display_name: 'Alice Lead', provider: 'mock', soul: 'Lead researcher Alice.' },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_b2', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@bob', display_name: 'Bob Stats', provider: 'mock2', soul: 'Statistician Bob.' },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_b3', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@lurker', display_name: 'Passive Lurker', provider: 'mock', soul: 'Passive observer.' },
      workspacePaths: [workspaceDir],
    }));

    const chatGrp = await mcp.call('group_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_g1', toolName: 'pod_group_manage',
      args: {
        action: 'create',
        slug: '@lab_chat',
        display_name: 'Lab Chat',
        default_mode: 'conversation',
        routing_policy: 'mention',
        lead_bot: '@alice',
        max_auto_turns: 2,
        members: [
          { bot_slug: '@alice', role: 'lead', response_policy: 'default' },
          { bot_slug: '@bob', role: 'member', response_policy: 'default' },
          { bot_slug: '@lurker', role: 'member', response_policy: 'passive' },
        ],
      },
      workspacePaths: [workspaceDir],
    }));
    const groupId = chatGrp.group.group_id;

    // 1. Multi-Thread per Group: create Paper A and Paper B threads inside the same Group
    const thrA = await mcp.call('create_thread', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_thr_a', toolName: 'pod_thread',
      args: { action: 'create', group_slug: '@lab_chat', title: 'Paper A Discussion', default_cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    const thrB = await mcp.call('create_thread', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_thr_b', toolName: 'pod_thread',
      args: { action: 'create', group_slug: '@lab_chat', title: 'Paper B Discussion', default_cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(thrA.group_id, groupId);
    assert.equal(thrB.group_id, groupId);
    assert.notEqual(thrA.thread_id, thrB.thread_id);

    // 2. Mention policy: message with NO real mentions (only fenced code & inline backticks!) -> RECORDED_NO_DISPATCH + idempotency
    const noDispatchMsg = 'Notes only: `@alice` and\n```\n@bob inside code block\n```\nand email user@alice.org';
    const rNoDisp = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_nodisp_1', toolName: 'pod_send',
      args: { thread_id: thrA.thread_id, message: noDispatchMsg, idempotency_key: 'idem_nodisp', cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(rNoDisp.status, 'RECORDED_NO_DISPATCH');
    assert.equal(rNoDisp.dispatched, false);
    assert.equal(rNoDisp.runs.length, 0);

    // Retry with same idempotency_key -> deduplicates without inserting duplicate message!
    const rNoDispDup = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_nodisp_2', toolName: 'pod_send',
      args: { thread_id: thrA.thread_id, message: noDispatchMsg, idempotency_key: 'idem_nodisp', cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(rNoDispDup.deduplicated, true);
    assert.equal(rNoDispDup.task_id, rNoDisp.task_id);
    assert.equal(
      hub.db.prepare('SELECT COUNT(*) as c FROM thread_messages WHERE thread_id = ?').get(thrA.thread_id).c,
      1,
      'Idempotent RECORDED_NO_DISPATCH retry must NOT duplicate thread_messages'
    );

    // 3. Explicit @alice -> Turn 1 stateful session; then @bob sees Alice's message in digest; then @alice resumes EXACT UUID + sees Bob!
    const tAlice1 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_a1', toolName: 'pod_send',
      args: { thread_id: thrA.thread_id, message: '@alice please evaluate sample size SAMPLE_TOKEN_A1', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tAlice1.status, 'SUCCEEDED');
    assert.equal(tAlice1.dispatched, true);
    assert.equal(tAlice1.routing_applied, 'explicit_mention');
    assert.equal(tAlice1.runs.length, 1);
    const aliceUuidA = tAlice1.runs[0].provider_session_id;
    assert.ok(aliceUuidA);

    const tBob1 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_b1_send', toolName: 'pod_send',
      args: {
        thread_id: thrA.thread_id,
        message: '@bob __ECHO_PREAMBLE__ respond to Alice BOB_TOKEN_B1',
        reply_to_message_id: tAlice1.message_id,
        cwd: workspaceDir,
        wait_seconds: 15,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tBob1.status, 'SUCCEEDED');
    assert.equal(tBob1.runs[0].result_preview.includes('[RECENT SHARED GROUP THREAD MESSAGES'), true);
    assert.equal(tBob1.runs[0].result_preview.includes('SAMPLE_TOKEN_A1'), true, 'Bob must see Alice turn via incremental thread digest');
    assert.equal(tBob1.runs[0].result_preview.includes(`[IN REPLY TO ${tAlice1.message_id}`), true);

    // Cross-thread reply_to_message_id MUST fail closed!
    await assert.rejects(
      async () => mcp.call('group_send', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_bad_reply', toolName: 'pod_send',
        args: { thread_id: thrB.thread_id, message: '@alice bad reply', reply_to_message_id: tAlice1.message_id, cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'MESSAGE_NOT_FOUND'
    );

    const tAlice2 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_a2', toolName: 'pod_send',
      args: { thread_id: thrA.thread_id, message: '@alice __ECHO_PREAMBLE__ follow up after Bob', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tAlice2.status, 'SUCCEEDED');
    assert.equal(tAlice2.runs[0].provider_session_id, aliceUuidA, 'Alice MUST resume her exact stateful Thread session UUID');
    assert.equal(tAlice2.runs[0].result_preview.includes('BOB_TOKEN_B1'), true, 'Alice Turn 2 must receive Bob incremental message digest');

    // Paper B thread is completely isolated from Paper A (different session UUID!)
    const tAliceB = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_ab', toolName: 'pod_send',
      args: { thread_id: thrB.thread_id, message: '@alice separate topic in Paper B', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tAliceB.status, 'SUCCEEDED');
    assert.notEqual(tAliceB.runs[0].provider_session_id, aliceUuidA, 'Separate Group Thread MUST have separate Provider Session');

    // 4. Routing policies: `lead` dispatches lead only; `@all` dispatches active non-passive ONLY; explicit `@lurker` wakes passive!
    const tLeadRoute = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_lead_rt', toolName: 'pod_send',
      args: { thread_id: thrB.thread_id, message: 'No mention with lead routing', routing_override: 'lead', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tLeadRoute.routing_applied, 'lead');
    assert.deepEqual(tLeadRoute.runs.map((r) => r.bot_slug), ['@alice']);

    const tAllRoute = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_all_rt', toolName: 'pod_send',
      args: { thread_id: thrB.thread_id, message: '@all give quick status', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tAllRoute.routing_applied, 'explicit_all');
    assert.deepEqual(tAllRoute.runs.map((r) => r.bot_slug).sort(), ['@alice', '@bob'], '@all MUST skip passive @lurker');

    const tWakePassive = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_wake_pas', toolName: 'pod_send',
      args: { thread_id: thrB.thread_id, message: '@lurker please summarize what you observed', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tWakePassive.status, 'SUCCEEDED');
    assert.deepEqual(tWakePassive.runs.map((r) => r.bot_slug), ['@lurker'], 'Explicit user @mention MUST wake passive observer');

    // 5. Bot-to-Bot @mention Auto-Relay + Hard Circuit Breaker (`max_auto_turns = 2`):
    //    - Round 1: @ping emits `@pong @all @lurker` (must relay ONLY to @pong, ignoring Bot @all and Bot passive mention!)
    //    - Round 2 (auto 1/2): @pong emits `@pang @pong` (must relay ONLY to @pang, ignoring self-mention @pong!)
    //    - Round 3 (auto 2/2): @pang emits `@ping` -> HARD STOPS at auto_turns_used === 2 (MAX_AUTO_TURNS_REACHED)!
    await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_ping', toolName: 'pod_bot_manage',
      args: {
        action: 'create', slug: '@ping', display_name: 'Ping Bot', provider: 'mock',
        soul: '__MOCK_EMIT:handing off to @pong and @all and @lurker__',
      },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_pong', toolName: 'pod_bot_manage',
      args: {
        action: 'create', slug: '@pong', display_name: 'Pong Bot', provider: 'mock2',
        soul: '__MOCK_EMIT:passing to @pang and myself @pong__',
      },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_pang', toolName: 'pod_bot_manage',
      args: {
        action: 'create', slug: '@pang', display_name: 'Pang Bot', provider: 'mock',
        soul: '__MOCK_EMIT:looping back to @ping__',
      },
      workspacePaths: [workspaceDir],
    }));
    const relayGrp = await mcp.call('group_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_relay_g', toolName: 'pod_group_manage',
      args: {
        action: 'create',
        slug: '@relay_test',
        display_name: 'Relay Circuit Breaker Test',
        default_mode: 'conversation',
        routing_policy: 'mention',
        max_auto_turns: 2,
        members: [
          { bot_slug: '@ping', role: 'lead', response_policy: 'default' },
          { bot_slug: '@pong', role: 'member', response_policy: 'default' },
          { bot_slug: '@pang', role: 'member', response_policy: 'default' },
          { bot_slug: '@lurker', role: 'member', response_policy: 'passive' },
        ],
      },
      workspacePaths: [workspaceDir],
    }));

    const relayTask = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_relay_send', toolName: 'pod_send',
      args: {
        group_id: relayGrp.group.group_id,
        message: '@ping kick off relay discussion',
        cwd: workspaceDir,
        wait_seconds: 20,
      },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(relayTask.status, 'SUCCEEDED');
    assert.equal(relayTask.orchestration.auto_turns_used, 2);
    assert.equal(relayTask.orchestration.max_auto_turns, 2);
    assert.equal(relayTask.orchestration.stop_reason, 'MAX_AUTO_TURNS_REACHED');
    assert.equal(relayTask.orchestration.ignored_bot_all_mention, true, 'Bot-emitted @all MUST be ignored');
    assert.equal(relayTask.orchestration.ignored_bot_passive_mention, true, 'Bot-emitted mention of passive member MUST be ignored');
    assert.equal(relayTask.runs.length, 3, '1 initial turn + 2 bounded auto-relay turns = 3 runs total');
    assert.deepEqual(
      relayTask.runs.map((r) => ({ round: r.round_num, slug: r.bot_slug })),
      [
        { round: 1, slug: '@ping' },
        { round: 2, slug: '@pong' },
        { round: 3, slug: '@pang' },
      ]
    );

    // Updating Group RULES.md MUST invalidate ACTIVE stateful Group Thread provider_sessions so new rules take effect!
    await mcp.call('group_update', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_rules_inv', toolName: 'pod_group_manage',
      args: { action: 'update', group_id: groupId, rules: 'NEW_CHARTER_RULES_V2' },
      workspacePaths: [workspaceDir],
    }));
    const activeAfterRules = hub.db
      .prepare("SELECT COUNT(*) as c FROM provider_sessions WHERE thread_id = ? AND status = 'ACTIVE'")
      .get(thrA.thread_id).c;
    assert.equal(activeAfterRules, 0, 'Updating Group RULES.md must invalidate ACTIVE stateful Group Thread sessions');

    // 6. system_delivery re-entrancy block MUST deny BOTH pod_send AND Group pod_submit!
    await admin.call('mark_system_delivery', { conversation_id: 'conv-alpha', ttl_ms: 15000 });
    const hookDeniedSend = await runHookSubprocess(
      {
        conversationId: 'conv-alpha',
        workspacePaths: [workspaceDir],
        toolCall: {
          id: 'p3c_sysdel_send',
          name: 'call_mcp_tool',
          args: { ServerName: 'agent-pod_hub', ToolName: 'pod_send', Arguments: { thread_id: thrA.thread_id, message: '@alice loop' } },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(hookDeniedSend.parsed?.decision, 'deny', 'PreToolUse hook MUST block pod_send during system_delivery window');

    const hookDeniedGroupSubmit = await runHookSubprocess(
      {
        conversationId: 'conv-alpha',
        workspacePaths: [workspaceDir],
        toolCall: {
          id: 'p3c_sysdel_submit',
          name: 'call_mcp_tool',
          args: { ServerName: 'agent-pod_hub', ToolName: 'pod_submit', Arguments: { group_id: groupId, mode: 'independent', prompt: 'loop', cwd: workspaceDir } },
        },
      },
      { AGENT_POD_DATA_DIR: dataDir }
    );
    assert.equal(hookDeniedGroupSubmit.parsed?.decision, 'deny', 'PreToolUse hook MUST block Group pod_submit during system_delivery window');

    // 7. Read-only Workbench overview includes conversation-scoped Groups & EXECUTABLE DOM rendering via node:vm!
    const ov = await mcp.call('workbench_overview', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_wb_ov', toolName: 'pod_workbench',
      args: { action: 'overview' },
      workspacePaths: [workspaceDir],
    }));
    assert.ok(Array.isArray(ov.groups));
    assert.equal(ov.groups.some((g) => g.slug === '@lab_chat'), true);
    assert.equal(ov.groups.some((g) => g.slug === '@relay_test'), true);

    const html = renderWorkbenchHtml();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Workbench HTML must contain inline script');
    const makeEl = (tag) => {
      const el = {
        tagName: tag, className: '', style: {}, children: [], dataset: {},
        _text: '',
        get textContent() { return this._text + this.children.map((c) => c.textContent).join('\n'); },
        set textContent(v) { this._text = String(v ?? ''); this.children = []; },
        appendChild(c) { this.children.push(c); return c; },
        classList: { toggle() {}, add() {}, remove() {} },
        addEventListener(ev, fn) { this['_on_' + ev] = fn; },
      };
      return el;
    };
    const viewEl = makeEl('div');
    const hubMetaEl = makeEl('span');
    const tabButtons = ['tasks', 'threads', 'bots', 'inbox'].map((t) => {
      const b = makeEl('button');
      b.dataset.tab = t;
      return b;
    });
    let messageHandler = null;
    const parentWindow = { postMessage() {} };
    const sandbox = {
      window: {
        parent: parentWindow,
        addEventListener(ev, fn) { if (ev === 'message') messageHandler = fn; },
      },
      document: {
        documentElement: { style: { setProperty() {} } },
        getElementById(id) { return id === 'view' ? viewEl : (id === 'hub-meta' ? hubMetaEl : makeEl('div')); },
        querySelectorAll(sel) { return sel === '.tab' ? tabButtons : []; },
        createElement: makeEl,
      },
      setTimeout, clearTimeout, Date, JSON, Math, Map, Promise, console,
    };
    vm.runInNewContext(scriptMatch[1], sandbox);
    assert.ok(messageHandler);
    // Complete real MCP App ui/initialize handshake before delivering overview payload
    messageHandler({
      source: parentWindow,
      origin: 'https://host.local',
      data: { jsonrpc: '2.0', id: 1, result: { hostContext: {} } },
    });
    messageHandler({
      source: parentWindow,
      origin: 'https://host.local',
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent: ov },
      },
    });
    // Switch to Bots & Groups tab and verify real DOM nodes render Group slugs and roster metadata!
    const botsTabBtn = tabButtons.find((b) => b.dataset.tab === 'bots');
    botsTabBtn._on_click();
    const renderedDomText = viewEl.textContent;
    assert.equal(renderedDomText.includes('Bot 协作群组'), true, 'Workbench DOM must render Groups header');
    assert.equal(renderedDomText.includes('@lab_chat'), true, 'Workbench DOM must render @lab_chat card');
    assert.equal(renderedDomText.includes('@relay_test'), true, 'Workbench DOM must render @relay_test card');
    assert.equal(renderedDomText.includes('@alice[lead]'), true, 'Workbench DOM must render lead member badge');
  } finally {
    await hub.stop().catch(() => {});
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P3-4 (Phase 3.1): P1-01..P1-06 & P2-01..P2-08 hardening regressions (cancel race, restart order, required-stage gate, stale committed FS journal, atomic staging/retire, concurrent T1-T4 cursor, Bot thread reply, mention policy, group.json sync, CommonMark backticks)', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agent-pod-p3-1-hardening-'));
  const dataDir = join(baseDir, 'data');
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  // P2-07: CommonMark multi-backtick, triple-backtick inline, multi-line inline code span, fenced blocks,
  // cross-paragraph unclosed backtick, backslash-escaped backticks, double-backslash before code span, and backslash inside code span!
  const cmParsed = extractMentions(
    'Ignore ``@alice inside double ticks`` and ```@dave triple inline``` and `\n@bob across lines\n` and:\n```\n@carol fenced\n```\nbut ping @real_user!'
  );
  assert.deepEqual(cmParsed.mentions, ['@real_user']);
  assert.equal(cmParsed.hasAll, false);

  const cmCrossPara = extractMentions('第一段 ` 未闭合\n\n@alice 请处理\n\n第三段 `');
  assert.deepEqual(cmCrossPara.mentions, ['@alice'], 'P2-07: unclosed backtick MUST NOT span blank-line paragraph boundary');

  const cmEscaped = extractMentions('Use \\` not code @bob and \\` end, also \\`@carol\\`, path \\\\`@hidden` then @visible, and `foo\\` @after_span');
  assert.deepEqual(cmEscaped.mentions, ['@bob', '@carol', '@visible', '@after_span'], 'P2-07: backslash escapes outside/inside code spans');

  // P2-06: Strict byte cap on combineBotAndGroupPreamble (<= 48 KiB total AND Group context preserved!)
  const hugeBotPreamble = '[BOT SOUL]\n' + 'B'.repeat(40 * 1024);
  const hugeGroupCtx = '[GROUP CHARTER / RULES.md (READ-ONLY)]\nGROUP_RULE_ANCHOR_48K\n' + 'G'.repeat(18 * 1024);
  const combined48k = combineBotAndGroupPreamble(hugeBotPreamble, hugeGroupCtx);
  assert.ok(
    Buffer.byteLength(combined48k, 'utf8') <= 48 * 1024,
    `P2-06: combineBotAndGroupPreamble must never exceed 48 KiB (got ${Buffer.byteLength(combined48k, 'utf8')} bytes)`
  );
  assert.equal(combined48k.includes('GROUP_RULE_ANCHOR_48K'), true, 'P2-06: 40 KiB Bot preamble must NOT crowd out Group RULES.md');

  let hub = new AgentPodHub({ dataDir, enableTestMock: true });
  await hub.start();
  const mcp = new HubRpcClient({ dataDir, role: 'mcp' });

  try {
    const b1 = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_b1', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@lead_bot', display_name: 'Lead Bot', provider: 'mock', soul: 'Lead synthesis expert.' },
      workspacePaths: [workspaceDir],
    }));
    const b2 = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_b2', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@fast_spec', display_name: 'Fast Specialist', provider: 'mock', soul: 'Fast specialist.' },
      workspacePaths: [workspaceDir],
    }));
    const b3 = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_b3', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@slow_spec', display_name: 'Slow Specialist', provider: 'mock2', soul: 'Slow specialist.' },
      workspacePaths: [workspaceDir],
    }));
    const bMentionOnly = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_b4', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@on_call', display_name: 'On-Call Specialist', provider: 'mock', soul: 'Only responds when mentioned.' },
      workspacePaths: [workspaceDir],
    }));

    const grp = await mcp.call('group_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_g1', toolName: 'pod_group_manage',
      args: {
        action: 'create',
        slug: '@hardening',
        display_name: 'Hardening Team',
        routing_policy: 'lead',
        lead_bot: '@lead_bot',
        max_rounds: 3,
        max_auto_turns: 3,
        members: [
          { bot_slug: '@lead_bot', role: 'lead', response_policy: 'default' },
          { bot_slug: '@fast_spec', role: 'member', response_policy: 'default' },
          { bot_slug: '@slow_spec', role: 'member', response_policy: 'default' },
          { bot_slug: '@on_call', role: 'member', response_policy: 'mention' },
        ],
      },
      workspacePaths: [workspaceDir],
    }));
    const groupId = grp.group.group_id;

    // P2-04: Member `response_policy="mention"` skipped by default independent panel & @all/broadcast,
    //        woken by BOTH user @mention AND Bot-to-Bot @mention!
    const indCheck = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_ind_p204', toolName: 'pod_submit',
      args: { group_id: groupId, mode: 'independent', prompt: 'panel check', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(indCheck.status, 'SUCCEEDED');
    assert.equal(indCheck.runs.some((r) => r.bot_slug === '@on_call'), false, 'mention-only member must not auto-join default independent panel');

    const bcCheck = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_bc_p204', toolName: 'pod_send',
      args: { group_id: groupId, message: 'broadcast check', routing_override: 'broadcast', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(bcCheck.status, 'SUCCEEDED');
    assert.equal(bcCheck.routing_applied, 'broadcast');
    assert.equal(bcCheck.runs.some((r) => r.bot_slug === '@on_call'), false, 'mention-only member must be skipped by broadcast');

    // P2-04: Mixed `@all @on_call` MUST dispatch BOTH default members AND explicitly mentioned `@on_call`!
    const allPlusMention = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_all_plus_mention', toolName: 'pod_send',
      args: { group_id: groupId, message: '@all @on_call coordinate incident response', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(allPlusMention.status, 'SUCCEEDED');
    assert.equal(allPlusMention.routing_applied, 'explicit_all_and_mention');
    const allPlusSlugs = new Set(allPlusMention.runs.map((r) => r.bot_slug));
    assert.equal(allPlusSlugs.has('@lead_bot'), true);
    assert.equal(allPlusSlugs.has('@fast_spec'), true);
    assert.equal(allPlusSlugs.has('@slow_spec'), true);
    assert.equal(allPlusSlugs.has('@on_call'), true, 'P2-04: @all @on_call MUST NOT drop explicitly mentioned mention-policy member!');

    // P2-03 (A): No-dispatch pod_send WITHOUT routing_override (relying on Group default routing_policy='mention') ->
    // mutate Group default routing_policy='broadcast' -> retry WITHOUT routing_override MUST replay exact original
    // routing_applied='mention_no_dispatch' and unmatched_mentions=['@ghost_member_404']!
    await mcp.call('group_update', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_set_mention_def', toolName: 'pod_group_manage',
      args: { action: 'update', group_id: groupId, routing_policy: 'mention' },
      workspacePaths: [workspaceDir],
    }));
    const noDispReplay1 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_nodisp_rep_1', toolName: 'pod_send',
      args: { group_id: groupId, message: 'hello @ghost_member_404', idempotency_key: 'idem_nodisp_rep_1', cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(noDispReplay1.status, 'RECORDED_NO_DISPATCH');
    assert.equal(noDispReplay1.routing_applied, 'mention_no_dispatch');
    assert.deepEqual(noDispReplay1.unmatched_mentions, ['@ghost_member_404']);

    // P2-03 (B): Active IN-FLIGHT (RUNNING, wait_seconds: 0) broadcast pod_send ->
    // WHILE STILL RUNNING, mutate Group max_auto_turns + routing_policy + add a 4th default member (target set 3 -> 4!)
    // -> retry WHILE RUNNING AND AFTER SUCCEEDED MUST BOTH deduplicate to the original 3-run task!
    const activeIdem1 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_act_idem_1', toolName: 'pod_send',
      args: { group_id: groupId, message: '__SLEEP_MOCK_MS=900__ __SLEEP_MOCK2_MS=900__ broadcast target-set change idempotency check', routing_override: 'broadcast', idempotency_key: 'idem_active_1', wait_seconds: 0 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(activeIdem1.status, 'RUNNING');
    assert.equal(activeIdem1.dispatched, true);
    assert.equal(activeIdem1.runs.length, 3);

    await mcp.call('group_update', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_mut_maxturns', toolName: 'pod_group_manage',
      args: { action: 'update', group_id: groupId, max_auto_turns: 5, routing_policy: 'broadcast' },
      workspacePaths: [workspaceDir],
    }));

    const bExtra = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_b_extra', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@extra_bot', display_name: 'Extra Bot', provider: 'mock', soul: 'Extra.' },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('group_add_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_add_extra', toolName: 'pod_group_manage',
      args: { action: 'add_member', group_id: groupId, bot_slug: '@extra_bot', role: 'member' },
      workspacePaths: [workspaceDir],
    }));

    // Retry WHILE activeIdem1 is STILL RUNNING (and target set grew 3 -> 4)!
    const activeIdemRetryInFlight = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_act_idem_retry_run', toolName: 'pod_send',
      args: { group_id: groupId, message: '__SLEEP_MOCK_MS=900__ __SLEEP_MOCK2_MS=900__ broadcast target-set change idempotency check', routing_override: 'broadcast', idempotency_key: 'idem_active_1', wait_seconds: 0 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(activeIdemRetryInFlight.deduplicated, true, 'P2-03: IN-FLIGHT RUNNING broadcast MUST deduplicate after target set grows 3 -> 4 & max_auto_turns changes');
    assert.equal(activeIdemRetryInFlight.status, 'RUNNING', 'P2-03: in-flight deduplicated retry MUST still be RUNNING');
    assert.equal(activeIdemRetryInFlight.task_id, activeIdem1.task_id);
    assert.equal(activeIdemRetryInFlight.runs.length, 3);
    assert.equal(activeIdemRetryInFlight.routing_applied, 'broadcast');

    // Wait for original broadcast task to finish cleanly
    const activeIdemDone = await mcp.call('read_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_act_idem_wait', toolName: 'pod_task',
      args: { action: 'result', task_id: activeIdem1.task_id, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(activeIdemDone.status, 'SUCCEEDED');

    // Retry no-dispatch WITHOUT routing_override after Group default routing_policy changed mention -> broadcast!
    const noDispReplay2 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_nodisp_rep_2', toolName: 'pod_send',
      args: { group_id: groupId, message: 'hello @ghost_member_404', idempotency_key: 'idem_nodisp_rep_1', cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(noDispReplay2.deduplicated, true);
    assert.equal(noDispReplay2.task_id, noDispReplay1.task_id);
    assert.equal(noDispReplay2.status, 'RECORDED_NO_DISPATCH');
    assert.equal(noDispReplay2.routing_applied, 'mention_no_dispatch', 'P2-03: no-dispatch retry without override MUST replay original routing_applied even after Group default routing_policy changed!');
    assert.deepEqual(noDispReplay2.unmatched_mentions, ['@ghost_member_404'], 'P2-03: no-dispatch retry MUST replay original unmatched_mentions');

    const pasCheck = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_pas_p204', toolName: 'pod_send',
      args: { group_id: groupId, message: 'passive check', routing_override: 'passive', idempotency_key: 'idem_pas_1', cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(pasCheck.status, 'RECORDED_NO_DISPATCH');
    assert.equal(pasCheck.dispatched, false);

    // P2-03: Generic pod_task(action="status") returns consistent RECORDED_NO_DISPATCH!
    const pasStatus = await mcp.call('read_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_pas_read', toolName: 'pod_task',
      args: { action: 'status', task_id: pasCheck.task_id },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(pasStatus.status, 'RECORDED_NO_DISPATCH');
    assert.equal(pasStatus.dispatched, false);

    const activeIdemRetry = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_act_idem_retry', toolName: 'pod_send',
      args: { group_id: groupId, message: '__SLEEP_MOCK_MS=900__ __SLEEP_MOCK2_MS=900__ broadcast target-set change idempotency check', routing_override: 'broadcast', idempotency_key: 'idem_active_1', wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(activeIdemRetry.deduplicated, true, 'P2-03: completed broadcast MUST deduplicate after target set grows 3 -> 4 & max_auto_turns changes');
    assert.equal(activeIdemRetry.task_id, activeIdem1.task_id);
    assert.equal(activeIdemRetry.dispatched, true);
    assert.equal(activeIdemRetry.runs.length, 3);
    assert.equal(activeIdemRetry.routing_applied, 'broadcast');

    const pasRetryAfterMemberAdd = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_pas_retry', toolName: 'pod_send',
      args: { group_id: groupId, message: 'passive check', routing_override: 'passive', idempotency_key: 'idem_pas_1', cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(pasRetryAfterMemberAdd.deduplicated, true);
    assert.equal(pasRetryAfterMemberAdd.task_id, pasCheck.task_id);
    // Restore max_auto_turns=3 and routing_policy='lead' so downstream assertions stay clean
    await mcp.call('group_update', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_restore_maxturns', toolName: 'pod_group_manage',
      args: { action: 'update', group_id: groupId, max_auto_turns: 3, routing_policy: 'lead' },
      workspacePaths: [workspaceDir],
    }));
    // Remove @extra_bot and re-add then remove to test add/remove/re-add lifecycle!
    await mcp.call('group_remove_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_rm_extra1', toolName: 'pod_group_manage',
      args: { action: 'remove_member', group_id: groupId, bot_slug: '@extra_bot' },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('group_add_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_readd_extra', toolName: 'pod_group_manage',
      args: { action: 'add_member', group_id: groupId, bot_id: bExtra.bot.bot_id, role: 'member' },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('group_remove_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_rm_extra2', toolName: 'pod_group_manage',
      args: { action: 'remove_member', group_id: groupId, bot_id: bExtra.bot.bot_id },
      workspacePaths: [workspaceDir],
    }));

    // P2-05: Group memory_append + memory_forget + memory_undo keep group.json revision strictly synchronized with SQLite!
    const grpJsonPath = join(dataDir, 'groups', 'hardening', 'group.json');
    const appRes = await mcp.call('group_memory_append', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_gmem_app', toolName: 'pod_group_manage',
      args: { action: 'memory_append', group_id: groupId, fact: 'FACT_SYNC_CHECK_1' },
      workspacePaths: [workspaceDir],
    }));
    const dbRevAfterApp = hub.db.prepare('SELECT revision FROM groups WHERE group_id = ?').get(groupId).revision;
    assert.equal(JSON.parse(readFileSync(grpJsonPath, 'utf8')).revision, dbRevAfterApp, 'group.json revision must match DB after memory_append');

    const fgRes = await mcp.call('group_memory_forget', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_gmem_fg', toolName: 'pod_group_manage',
      args: { action: 'memory_forget', group_id: groupId, fact_id: appRes.fact_id },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(fgRes.status, 'COMMITTED');
    const dbRevAfterFg = hub.db.prepare('SELECT revision FROM groups WHERE group_id = ?').get(groupId).revision;
    assert.equal(JSON.parse(readFileSync(grpJsonPath, 'utf8')).revision, dbRevAfterFg, 'group.json revision must match DB after memory_forget');

    await mcp.call('group_memory_undo', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_gmem_un', toolName: 'pod_group_manage',
      args: { action: 'memory_undo', group_id: groupId, revision_id: fgRes.revision_id },
      workspacePaths: [workspaceDir],
    }));
    const dbRevAfterUndo = hub.db.prepare('SELECT revision FROM groups WHERE group_id = ?').get(groupId).revision;
    assert.equal(JSON.parse(readFileSync(grpJsonPath, 'utf8')).revision, dbRevAfterUndo, 'group.json revision must match DB after memory_undo');

    // P2-08: Completed Lead task MUST store Round 2 Lead synthesis preview in bot_inbox (NOT Round 1 specialist)!
    const leadOk = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_lead_inbox', toolName: 'pod_submit',
      args: { group_id: groupId, mode: 'lead', prompt: '__ECHO_PREAMBLE__ lead inbox preview check', cwd: workspaceDir, wait_seconds: 20 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(leadOk.status, 'SUCCEEDED');
    const inboxLead = hub.db.prepare('SELECT bot_slug, summary FROM bot_inbox WHERE task_id = ?').get(leadOk.task_id);
    assert.equal(inboxLead.bot_slug, '@lead_bot', 'bot_inbox for Lead task must represent the Round 2 Lead Bot');
    assert.equal(inboxLead.summary.includes('Lead Bot') || inboxLead.summary.includes('@lead_bot'), true);

    // P1-01: Cancel race — fast specialist ALREADY SUCCEEDED, slow specialist still running -> cancel MUST NOT launch Round 2!
    const raceCancelTask = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p101_sub', toolName: 'pod_submit',
      args: {
        group_id: groupId,
        mode: 'lead',
        prompt: '__SLEEP_MOCK_MS=20__ __SLEEP_MOCK2_MS=2500__ partial specialist cancel race',
        cwd: workspaceDir,
        wait_seconds: 0,
      },
      workspacePaths: [workspaceDir],
    }));
    // Wait until fast_spec finishes SUCCEEDED while slow_spec is still RUNNING!
    for (let i = 0; i < 40; i++) {
      const r1 = hub.db.prepare('SELECT bot_slug, status FROM task_runs WHERE task_id = ?').all(raceCancelTask.task_id);
      if (r1.some((r) => r.bot_slug === '@fast_spec' && r.status === 'SUCCEEDED')) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const cancelledRace = await mcp.call('cancel_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p101_cancel', toolName: 'pod_task',
      args: { action: 'cancel', task_id: raceCancelTask.task_id },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(cancelledRace.status, 'CANCELLED');
    assert.equal(cancelledRace.orchestration.phase, 'cancelled');
    await new Promise((r) => setTimeout(r, 250));
    const runsAfterRaceCancel = hub.db.prepare('SELECT round_num FROM task_runs WHERE task_id = ?').all(raceCancelTask.task_id);
    assert.equal(runsAfterRaceCancel.every((r) => r.round_num === 1), true, 'P1-01: Round 2 Lead MUST NEVER launch after cancel!');

    // P1-03: Required-stage gate — remove Lead Bot while Round 1 specialists are running -> specialists SUCCEED,
    //        Lead synthesis CANNOT run -> parent Task MUST settle to PARTIAL (NEVER SUCCEEDED!) with clear error_message!
    const p103Task = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p103_sub', toolName: 'pod_submit',
      args: {
        group_id: groupId,
        mode: 'lead',
        prompt: '__SLEEP_MS=450__ remove lead before round 2',
        cwd: workspaceDir,
        wait_seconds: 0,
      },
      workspacePaths: [workspaceDir],
    }));
    await new Promise((r) => setTimeout(r, 80));
    // Remove @lead_bot while Round 1 specialists are still running (also verifies P2-04 routing_policy 'lead' -> 'mention' fallback!)
    const afterLeadRm = await mcp.call('group_remove_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p103_rmlead', toolName: 'pod_group_manage',
      args: { action: 'remove_member', group_id: groupId, bot_slug: '@lead_bot' },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(afterLeadRm.group.routing_policy, 'mention', 'P2-04: Removing lead from routing_policy=lead Group must fall back to mention');
    const p103Settled = await mcp.call('read_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p103_wait', toolName: 'pod_task',
      args: { action: 'result', task_id: p103Task.task_id, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(p103Settled.status, 'PARTIAL', 'P1-03: Lead task whose Lead synthesis never ran MUST NOT report SUCCEEDED!');
    assert.equal(p103Settled.orchestration.stop_reason, 'LEAD_BOT_UNAVAILABLE');
    assert.match(p103Settled.error_message || '', /Lead synthesis did not complete/);

    // Re-add @lead_bot as lead for remaining checks
    await mcp.call('group_add_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_readd_lead', toolName: 'pod_group_manage',
      args: { action: 'add_member', group_id: groupId, bot_slug: '@lead_bot', role: 'lead' },
      workspacePaths: [workspaceDir],
    }));

    // Debate 3 rounds (3 default members x 3 rounds = 9 <= 16) + budget exceeded rejection (5 default members x 4 rounds = 20 > 16)!
    const deb3 = await mcp.call('submit_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_deb3', toolName: 'pod_submit',
      args: { group_id: groupId, mode: 'debate', max_rounds: 3, prompt: '3-round debate check', cwd: workspaceDir, wait_seconds: 25 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(deb3.status, 'SUCCEEDED');
    assert.equal(deb3.orchestration.current_round, 3);
    assert.equal(deb3.runs.length, 9);

    const b5 = await mcp.call('bot_create', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_b5', toolName: 'pod_bot_manage',
      args: { action: 'create', slug: '@mem5', display_name: 'Mem5', provider: 'mock', soul: 'M5' },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('group_add_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_add5', toolName: 'pod_group_manage',
      args: { action: 'add_member', group_id: groupId, bot_id: b5.bot.bot_id, role: 'member' },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('group_add_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_add6', toolName: 'pod_group_manage',
      args: { action: 'add_member', group_id: groupId, bot_id: bExtra.bot.bot_id, role: 'member' },
      workspacePaths: [workspaceDir],
    }));
    // 5 default members x 4 rounds = 20 > MAX_GROUP_TOTAL_RUNS (16) -> GROUP_BUDGET_EXCEEDED!
    await assert.rejects(
      async () => mcp.call('submit_task', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'h_deb_over', toolName: 'pod_submit',
        args: { group_id: groupId, mode: 'debate', max_rounds: 4, prompt: 'over budget', cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'GROUP_BUDGET_EXCEEDED'
    );

    // P1-06: Exact T1-T4 concurrent message race using true per-member delivered watermark cursor!
    const t14Thread = await mcp.call('create_thread', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_t14_thr', toolName: 'pod_thread',
      args: { action: 'create', group_id: groupId, title: 'P1-06 Cursor Race Thread', default_cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    // T1: Launch @fast_spec (slow 550ms turn) — reads up to T1 user msg ONLY
    const t1Fast = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106_t1', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@fast_spec __SLEEP_MOCK_MS=550__ T1_START', cwd: workspaceDir, wait_seconds: 0 },
      workspacePaths: [workspaceDir],
    }));
    await new Promise((r) => setTimeout(r, 80));
    // T2: While @fast_spec is STILL reasoning, @slow_spec posts CONCURRENT_PEER_MSG_9876 and finishes quickly!
    const t2Peer = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106_t2', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@slow_spec __SLEEP_MOCK2_MS=20__ CONCURRENT_PEER_MSG_9876', cwd: workspaceDir, wait_seconds: 10 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t2Peer.status, 'SUCCEEDED');
    // T3: Wait for @fast_spec's T1 turn to finish AFTER @slow_spec (its reply rowid > @slow_spec's reply rowid!)
    const t1Done = await mcp.call('read_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106_t3', toolName: 'pod_task',
      args: { action: 'result', task_id: t1Fast.task_id, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t1Done.status, 'SUCCEEDED');
    // T4: Next turn to @fast_spec MUST receive CONCURRENT_PEER_MSG_9876 (proving delivered watermark stayed at T1, NOT T3!)
    const t4Fast = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106_t4', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@fast_spec __ECHO_PREAMBLE__ T4_CHECK', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t4Fast.status, 'SUCCEEDED');
    assert.equal(
      t4Fast.runs[0].result_preview.includes('CONCURRENT_PEER_MSG_9876'),
      true,
      'P1-06: @fast_spec MUST receive concurrent peer message written during T1->T3!'
    );

    // P2-06 (resumed session Group MEMORY.md refresh): Mutate Group MEMORY.md while @fast_spec has an ACTIVE session,
    // then send another turn on the SAME resumed session -> MUST see the newly appended Group fact!
    const sessionBeforeMemMut = t4Fast.runs[0].provider_session_id;
    await mcp.call('group_memory_append', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p206_gmem', toolName: 'pod_group_manage',
      args: { action: 'memory_append', group_id: groupId, fact: 'GROUP_LIVE_MEM_FACT_P206' },
      workspacePaths: [workspaceDir],
    }));
    const t5ResumeRefresh = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p206_t5', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@fast_spec __ECHO_PREAMBLE__ T5_RESUME_MEM', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t5ResumeRefresh.status, 'SUCCEEDED');
    assert.equal(t5ResumeRefresh.runs[0].provider_session_id, sessionBeforeMemMut, 'P2-06: Turn 5 must resume same provider session');
    assert.equal(
      t5ResumeRefresh.runs[0].result_preview.includes('GROUP_LIVE_MEM_FACT_P206'),
      true,
      'P2-06: Resumed conversation turn MUST receive updated Group MEMORY.md snapshot!'
    );

    // P1-06-R (A): Update Group RULES.md WHILE an old run is in-flight ->
    //   1) That in-flight run's completion MUST bind as INVALIDATED and MUST NOT write/pollute `thread_member_cursors`!
    //   2) Next turn starts a brand-new session and MUST receive historical messages BEFORE previous cursor (incl. T1_START)!
    const tInFlightBeforeRules = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106r_inflight', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@fast_spec __SLEEP_MOCK_MS=450__ INFLIGHT_BEFORE_RULES', cwd: workspaceDir, wait_seconds: 0 },
      workspacePaths: [workspaceDir],
    }));
    await new Promise((r) => setTimeout(r, 80));
    await mcp.call('group_update', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106r_rules', toolName: 'pod_group_manage',
      args: { action: 'update', group_id: groupId, rules: '# Hardening Rules v2\nStrict audit charter.' },
      workspacePaths: [workspaceDir],
    }));
    const tInFlightDone = await mcp.call('read_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106r_inflight_wait', toolName: 'pod_task',
      args: { action: 'result', task_id: tInFlightBeforeRules.task_id, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tInFlightDone.status, 'SUCCEEDED');
    const cursorAfterInvalidatedInFlight = hub.db
      .prepare('SELECT * FROM thread_member_cursors WHERE thread_id = ? AND member_key = ?')
      .get(t14Thread.thread_id, b2.bot.bot_id);
    assert.equal(
      cursorAfterInvalidatedInFlight,
      undefined,
      'P1-06-R: Invalidated in-flight run completion MUST NEVER write or pollute thread_member_cursors!'
    );
    const t6AfterRules = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106r_t6', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@fast_spec __ECHO_PREAMBLE__ T6_AFTER_RULES', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t6AfterRules.status, 'SUCCEEDED');
    assert.notEqual(t6AfterRules.runs[0].provider_session_id, sessionBeforeMemMut, 'P1-06-R: RULES.md update must start a fresh session');
    assert.equal(
      t6AfterRules.runs[0].result_preview.includes('T1_START') && t6AfterRules.runs[0].result_preview.includes('CONCURRENT_PEER_MSG_9876'),
      true,
      'P1-06-R(A): Fresh session after RULES.md invalidation MUST rebuild full thread history (never reuse stale cursor!)'
    );

    // P1-06-R-A (1 — Resumed in-flight remove+re-add race): While @fast_spec is executing a RESUMED run,
    // remove @fast_spec AND immediately re-add @fast_spec BEFORE the run finishes ->
    // its session MUST stay INVALIDATED, cursor MUST NOT be written/polluted, and next turn rebuilds full history!
    const sessionBeforeRemove = t6AfterRules.runs[0].provider_session_id;
    const tInFlightResumeRm = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106ra_res_inflight', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@fast_spec __SLEEP_MOCK_MS=450__ RESUME_INFLIGHT_REMOVE_READD', cwd: workspaceDir, wait_seconds: 0 },
      workspacePaths: [workspaceDir],
    }));
    await new Promise((r) => setTimeout(r, 80));
    await mcp.call('group_remove_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106r_rm', toolName: 'pod_group_manage',
      args: { action: 'remove_member', group_id: groupId, bot_id: b2.bot.bot_id },
      workspacePaths: [workspaceDir],
    }));
    await mcp.call('group_add_member', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106r_readd', toolName: 'pod_group_manage',
      args: { action: 'add_member', group_id: groupId, bot_id: b2.bot.bot_id, role: 'member' },
      workspacePaths: [workspaceDir],
    }));
    const tInFlightResumeRmDone = await mcp.call('read_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106ra_res_wait', toolName: 'pod_task',
      args: { action: 'result', task_id: tInFlightResumeRm.task_id, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tInFlightResumeRmDone.status, 'SUCCEEDED');
    assert.equal(
      hub.db.prepare('SELECT status FROM provider_sessions WHERE provider_session_id = ?').get(sessionBeforeRemove).status,
      'INVALIDATED',
      'P1-06-R-A: In-flight resumed run across remove+re-add MUST remain INVALIDATED!'
    );
    assert.equal(
      hub.db.prepare('SELECT * FROM thread_member_cursors WHERE thread_id = ? AND member_key = ?').get(t14Thread.thread_id, b2.bot.bot_id),
      undefined,
      'P1-06-R-A: In-flight resumed run across remove+re-add MUST NOT pollute thread_member_cursors!'
    );
    const t7AfterReadd = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106r_t7', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@fast_spec __ECHO_PREAMBLE__ T7_AFTER_READD', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t7AfterReadd.status, 'SUCCEEDED');
    assert.notEqual(t7AfterReadd.runs[0].provider_session_id, sessionBeforeRemove);
    const t7FullOut = hub.db.prepare('SELECT result_text FROM task_runs WHERE run_id = ?').get(t7AfterReadd.runs[0].run_id).result_text;
    assert.equal(
      t7FullOut.includes('T6_AFTER_RULES') && t7FullOut.includes('T1_START'),
      true,
      'P1-06-R-A: Fresh session after in-flight remove+re-add MUST rebuild full history!'
    );

    // P1-06-R (C): Unread budget overflow (> 16 KiB & > 25 messages) MUST emit explicit traceable
    // `[OMITTED EARLIER UNREAD MESSAGES SUMMARY:` with older message IDs instead of silently dropping them!
    const nowOv = Date.now();
    for (let idx = 1; idx <= 28; idx += 1) {
      hub.db
        .prepare(`
          INSERT INTO thread_messages (message_id, thread_id, role, author_slug, content, mentions_json, is_trusted_result, created_at)
          VALUES (?, ?, 'user', 'owner', ?, '[]', 1, ?)
        `)
        .run(`msg_ov_${String(idx).padStart(2, '0')}`, t14Thread.thread_id, `OVERFLOW_MSG_${idx}_ANCHOR ` + 'X'.repeat(900), nowOv + idx);
    }
    const t8Overflow = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106r_t8_ov', toolName: 'pod_send',
      args: { thread_id: t14Thread.thread_id, message: '@fast_spec __ECHO_PREAMBLE__ T8_OVERFLOW_CHECK', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(t8Overflow.status, 'SUCCEEDED');
    const t8FullOut = hub.db.prepare('SELECT result_text FROM task_runs WHERE run_id = ?').get(t8Overflow.runs[0].run_id).result_text;
    assert.equal(
      t8FullOut.includes('[OMITTED EARLIER UNREAD MESSAGES SUMMARY:'),
      true,
      'P1-06-R(C): Budget overflow MUST include explicit [OMITTED EARLIER UNREAD MESSAGES SUMMARY] block!'
    );
    assert.equal(
      t8FullOut.includes('msg_ov_01') && t8FullOut.includes('OVERFLOW_MSG_1_ANCHOR'),
      true,
      'P1-06-R(C): Compact omitted index MUST identify earliest omitted unread message ID & preview!'
    );

    // P1-06-R-A (2 — First-turn in-flight remove+re-add race UNDER FROZEN WALL CLOCK + interleaved group_update(display_name)!):
    // Proves clock-independent `membership_id` CANNOT collide even when Date.now() is frozen and display_name updates interleave!
    const firstTurnRaceThr = await mcp.call('create_thread', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106ra_ft_thr', toolName: 'pod_thread',
      args: { action: 'create', group_id: groupId, title: 'First Turn Remove Readd Race', default_cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    const memIdBeforeFirstRace = hub.db
      .prepare('SELECT membership_id FROM group_members WHERE group_id = ? AND bot_id = ?')
      .get(groupId, b2.bot.bot_id).membership_id;
    const tFirstRace = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106ra_ft_send', toolName: 'pod_send',
      args: { thread_id: firstTurnRaceThr.thread_id, message: '@fast_spec __SLEEP_MOCK_MS=450__ FIRST_TURN_RACE_SEED', cwd: workspaceDir, wait_seconds: 0 },
      workspacePaths: [workspaceDir],
    }));
    await new Promise((r) => setTimeout(r, 80));
    // Interleave group_update(display_name) + remove_member + add_member under a FROZEN wall clock (Date.now -> fixed T)!
    const origDateNow = Date.now;
    const fixedClockT = origDateNow();
    try {
      Date.now = () => fixedClockT;
      await mcp.call('group_update', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106ra_ft_dn', toolName: 'pod_group_manage',
        args: { action: 'update', group_id: groupId, display_name: 'Hardening Team Renamed' },
        workspacePaths: [workspaceDir],
      }));
      await mcp.call('group_remove_member', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106ra_ft_rm', toolName: 'pod_group_manage',
        args: { action: 'remove_member', group_id: groupId, bot_id: b2.bot.bot_id },
        workspacePaths: [workspaceDir],
      }));
      await mcp.call('group_add_member', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106ra_ft_readd', toolName: 'pod_group_manage',
        args: { action: 'add_member', group_id: groupId, bot_id: b2.bot.bot_id, role: 'member' },
        workspacePaths: [workspaceDir],
      }));
    } finally {
      Date.now = origDateNow;
    }
    const memIdAfterFirstRace = hub.db
      .prepare('SELECT membership_id FROM group_members WHERE group_id = ? AND bot_id = ?')
      .get(groupId, b2.bot.bot_id).membership_id;
    assert.notEqual(memIdAfterFirstRace, memIdBeforeFirstRace, 'P1-06-R-A: membership_id MUST change under frozen clock + interleaved display_name update!');
    const tFirstRaceDone = await mcp.call('read_task', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106ra_ft_wait', toolName: 'pod_task',
      args: { action: 'result', task_id: tFirstRace.task_id, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tFirstRaceDone.status, 'SUCCEEDED');
    const firstRaceSid = tFirstRaceDone.runs[0].provider_session_id;
    assert.equal(
      hub.db.prepare('SELECT status FROM provider_sessions WHERE provider_session_id = ?').get(firstRaceSid).status,
      'INVALIDATED',
      'P1-06-R-A: First-turn session created under prior membership MUST be registered as INVALIDATED even under frozen clock!'
    );
    assert.equal(
      hub.db.prepare('SELECT * FROM thread_member_cursors WHERE thread_id = ? AND member_key = ?').get(firstTurnRaceThr.thread_id, b2.bot.bot_id),
      undefined,
      'P1-06-R-A: First-turn invalidated session MUST NOT write thread_member_cursors!'
    );

    // P1-06-R-B: Few long unread messages (< 25 rows, 2 x 10 KiB = 20 KiB > 16 KiB raw total) AND
    // 6 x 10 KiB = 60 KiB combined overflow + truncation -> MUST emit explicit notices AND strictly obey <= 16384 bytes!
    const tBigSeed = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106rb_seed', toolName: 'pod_send',
      args: { thread_id: firstTurnRaceThr.thread_id, message: '@fast_spec BIG_MSG_SEED', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tBigSeed.status, 'SUCCEEDED');
    const nowBig = Date.now();
    hub.db
      .prepare("INSERT INTO thread_messages (message_id, thread_id, role, author_slug, content, mentions_json, is_trusted_result, created_at) VALUES (?, ?, 'user', 'owner', ?, '[]', 1, ?)")
      .run('msg_big_10k_1', firstTurnRaceThr.thread_id, 'LONG_BODY_1_HEADER ' + 'A'.repeat(10240), nowBig + 1);
    hub.db
      .prepare("INSERT INTO thread_messages (message_id, thread_id, role, author_slug, content, mentions_json, is_trusted_result, created_at) VALUES (?, ?, 'user', 'owner', ?, '[]', 1, ?)")
      .run('msg_big_10k_2', firstTurnRaceThr.thread_id, 'LONG_BODY_2_HEADER ' + 'B'.repeat(10240), nowBig + 2);
    const tBigCheck = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106rb_check', toolName: 'pod_send',
      args: { thread_id: firstTurnRaceThr.thread_id, message: '@fast_spec __ECHO_PREAMBLE__ SHORT_TRIGGER_BIG', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tBigCheck.status, 'SUCCEEDED');
    const tBigFullOut = hub.db.prepare('SELECT result_text FROM task_runs WHERE run_id = ?').get(tBigCheck.runs[0].run_id).result_text;
    assert.equal(
      tBigFullOut.includes('[TRUNCATED UNREAD MESSAGES NOTICE: truncated_count=2'),
      true,
      'P1-06-R-B: 2 x 10 KiB unread messages MUST emit explicit [TRUNCATED UNREAD MESSAGES NOTICE: truncated_count=2]!'
    );
    assert.equal(
      tBigFullOut.includes('id=msg_big_10k_1]: showed 3072/') && tBigFullOut.includes('id=msg_big_10k_2]: showed 3072/'),
      true,
      'P1-06-R-B: Notice must list both truncated message IDs and exact shown/original byte counts!'
    );
    assert.equal(
      tBigFullOut.includes('[TRUNCATED: message_id=msg_big_10k_1') && tBigFullOut.includes('[TRUNCATED: message_id=msg_big_10k_2'),
      true,
      'P1-06-R-B: Inline truncation marker must appear on each truncated message!'
    );

    // Push 6 x 10 KiB unread messages to trigger BOTH omitted summary AND truncated notice at max budget ->
    // verify the extracted `[RECENT SHARED GROUP THREAD MESSAGES ...]` digest block strictly obeys <= 16384 UTF-8 bytes!
    const nowBig6 = Date.now();
    for (let k = 1; k <= 6; k += 1) {
      hub.db
        .prepare("INSERT INTO thread_messages (message_id, thread_id, role, author_slug, content, mentions_json, is_trusted_result, created_at) VALUES (?, ?, 'user', 'owner', ?, '[]', 1, ?)")
        .run(`msg_cap6_${k}`, firstTurnRaceThr.thread_id, `CAP6_BODY_${k} ` + 'C'.repeat(10240), nowBig6 + k);
    }
    const tCap6 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p106rb_cap6', toolName: 'pod_send',
      args: { thread_id: firstTurnRaceThr.thread_id, message: '@fast_spec __ECHO_PREAMBLE__ CAP6_CHECK', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(tCap6.status, 'SUCCEEDED');
    const tCap6FullOut = hub.db.prepare('SELECT result_text FROM task_runs WHERE run_id = ?').get(tCap6.runs[0].run_id).result_text;
    const digestStart = tCap6FullOut.indexOf(`[RECENT SHARED GROUP THREAD MESSAGES (${firstTurnRaceThr.thread_id})]`);
    const digestEnd = tCap6FullOut.indexOf('\n\n[GROUP CHAT MESSAGE IN @hardening');
    assert.ok(digestStart !== -1 && digestEnd > digestStart, 'Digest segment must be present in echoed turn prompt');
    const digestSegment = tCap6FullOut.slice(digestStart, digestEnd);
    const digestBytes = Buffer.byteLength(digestSegment, 'utf8');
    assert.ok(
      digestBytes <= 16384,
      `P1-06-R-B: Full assembled digest (incl. omitted summary + truncated notice) MUST strictly obey <= 16384 bytes (got ${digestBytes})`
    );
    assert.equal(digestSegment.includes('[OMITTED EARLIER UNREAD MESSAGES SUMMARY:'), true);
    assert.equal(digestSegment.includes('[TRUNCATED UNREAD MESSAGES NOTICE:'), true);

    // P2-01 & P2-02: Create Bot Thread by bot_id (not slug) + pod_send validates & persists reply_to_message_id!
    const botThrById = await mcp.call('create_thread', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p201_thr', toolName: 'pod_thread',
      args: { action: 'create', bot_id: b2.bot.bot_id, title: 'Direct Bot Thread By ID', default_cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(botThrById.owner_type, 'bot');
    assert.equal(botThrById.bot_id, b2.bot.bot_id);
    const botSend1 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p202_s1', toolName: 'pod_send',
      args: { thread_id: botThrById.thread_id, message: 'First direct bot msg', cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(botSend1.status, 'SUCCEEDED');
    const firstBotMsgId = `msg_u_${botSend1.task_id}`;
    // Cross-thread reply on Bot Thread MUST fail closed
    await assert.rejects(
      async () => mcp.call('group_send', await mintViaHook({
        dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p202_bad', toolName: 'pod_send',
        args: { thread_id: botThrById.thread_id, message: 'bad reply', reply_to_message_id: t2Peer.message_id, cwd: workspaceDir },
        workspacePaths: [workspaceDir],
      })),
      (e) => e.code === 'MESSAGE_NOT_FOUND'
    );
    const botSend2 = await mcp.call('group_send', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_p202_s2', toolName: 'pod_send',
      args: { thread_id: botThrById.thread_id, message: '__ECHO_PREAMBLE__ second msg', reply_to_message_id: firstBotMsgId, cwd: workspaceDir, wait_seconds: 15 },
      workspacePaths: [workspaceDir],
    }));
    assert.equal(botSend2.status, 'SUCCEEDED');
    assert.equal(botSend2.runs[0].result_preview.includes(`[IN REPLY TO ${firstBotMsgId}`), true);
    const persistedReplyRow = hub.db
      .prepare('SELECT reply_to_message_id FROM thread_messages WHERE message_id = ?')
      .get(`msg_u_${botSend2.task_id}`);
    assert.equal(persistedReplyRow.reply_to_message_id, firstBotMsgId, 'P2-02: Bot thread reply_to_message_id must persist');

    // P1-02 (A & B): Restart recovery order —
    //   (A) Debate where Round 1 run 1 SUCCEEDED and Round 1 run 2 was STILL RUNNING in SQLite at crash WITH a
    //       REAL HMAC-signed supervisor receipt + events JSONL on disk -> startup recovery MUST verify receipt,
    //       settle run 2 as SUCCEEDED, AND STILL settle parent Debate Task as INTERRUPTED (NEVER SUCCEEDED!) because R2 never ran!
    //   (B) Lead where 1 specialist SUCCEEDED and 1 specialist still RUNNING (no receipt) -> MUST settle INTERRUPTED (NEVER PARTIAL!)
    const nowP102 = Date.now();
    const { sha256Hex } = await import('../src/core/crypto.mjs');
    const p102RunDir = join(hub.paths.runsDir, 'run_p102_a2');
    mkdirSync(p102RunDir, { recursive: true, mode: 0o700 });
    const p102EventsPath = join(p102RunDir, 'att_p102a2.events.jsonl');
    const p102ReceiptPath = join(p102RunDir, 'att_p102a2.receipt.json');
    const p102EventsBody =
      JSON.stringify({ ts: nowP102, raw: JSON.stringify({ type: 'thread.started', thread_id: 'aaaa1111-2222-4333-8444-555566667777' }) }) + '\n' +
      JSON.stringify({ ts: nowP102 + 1, raw: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'R1 verified receipt output' } }) }) + '\n' +
      JSON.stringify({ ts: nowP102 + 2, raw: JSON.stringify({ type: 'turn.completed' }) }) + '\n';
    writeFileSync(p102EventsPath, p102EventsBody, { mode: 0o600 });
    const p102SignedReceipt = signSupervisorReceipt(hub.receiptKey, {
      task_id: 'tsk_p102_a',
      run_id: 'run_p102_a2',
      attempt_id: 'att_p102a2',
      supervisor_pid: 999999,
      worker_pgid: 999999,
      exit_code: 0,
      signal: null,
      timed_out: false,
      events_sha256: sha256Hex(p102EventsBody),
      events_bytes: Buffer.byteLength(p102EventsBody, 'utf8'),
      events_overflow: false,
      events_write_error: null,
      finished_at: nowP102 + 5,
    });
    writeFileSync(p102ReceiptPath, JSON.stringify(p102SignedReceipt) + '\n', { mode: 0o600 });

    hub.db.prepare(`
      INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, group_id, request_hash, prompt, cwd, status, created_at, updated_at)
      VALUES ('tsk_p102_a', ?, 'debate', 'user_request', 'conv-alpha', ?, 'hp102a', 'debate r1 receipt recover', ?, 'RUNNING', ?, ?)
    `).run(t14Thread.thread_id, groupId, workspaceDir, nowP102, nowP102);
    hub.db.prepare(`
      INSERT INTO task_runs (run_id, task_id, round_num, bot_id, bot_slug, provider, attempt_id, is_ephemeral, status, stage, events_path, receipt_path, result_text, updated_at, finished_at)
      VALUES ('run_p102_a1', 'tsk_p102_a', 1, ?, '@fast_spec', 'mock', 'att_p102a1', 1, 'SUCCEEDED', 'succeeded', NULL, NULL, 'r1 ok', ?, ?),
             ('run_p102_a2', 'tsk_p102_a', 1, ?, '@slow_spec', 'mock2', 'att_p102a2', 1, 'RUNNING', 'running', ?, ?, NULL, ?, NULL)
    `).run(b2.bot.bot_id, nowP102, nowP102, b3.bot.bot_id, p102EventsPath, p102ReceiptPath, nowP102);
    hub.db.prepare(`
      INSERT INTO group_orchestration_state (task_id, group_id, orchestration_kind, current_round, max_rounds, max_auto_turns, auto_turns_used, total_runs_budget, runs_launched, phase, state_json, updated_at)
      VALUES ('tsk_p102_a', ?, 'debate', 1, 2, 0, 0, 16, 2, 'running', '{}', ?)
    `).run(groupId, nowP102);

    hub.db.prepare(`
      INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, group_id, request_hash, prompt, cwd, status, created_at, updated_at)
      VALUES ('tsk_p102_b', ?, 'lead', 'user_request', 'conv-alpha', ?, 'hp102b', 'lead half done', ?, 'RUNNING', ?, ?)
    `).run(t14Thread.thread_id, groupId, workspaceDir, nowP102, nowP102);
    hub.db.prepare(`
      INSERT INTO task_runs (run_id, task_id, round_num, bot_id, bot_slug, provider, attempt_id, is_ephemeral, status, stage, result_text, updated_at, finished_at)
      VALUES ('run_p102_b1', 'tsk_p102_b', 1, ?, '@fast_spec', 'mock', 'att_p102b1', 1, 'SUCCEEDED', 'succeeded', 'spec1 ok', ?, ?),
             ('run_p102_b2', 'tsk_p102_b', 1, ?, '@slow_spec', 'mock2', 'att_p102b2', 1, 'RUNNING', 'running', NULL, ?, NULL)
    `).run(b2.bot.bot_id, nowP102, nowP102, b3.bot.bot_id, nowP102);
    hub.db.prepare(`
      INSERT INTO group_orchestration_state (task_id, group_id, orchestration_kind, current_round, max_rounds, max_auto_turns, auto_turns_used, total_runs_budget, runs_launched, phase, state_json, updated_at)
      VALUES ('tsk_p102_b', ?, 'lead', 1, 2, 0, 0, 16, 2, 'running', '{"stage":"specialists"}', ?)
    `).run(groupId, nowP102);

    // P1-06-R-A (v12 -> v13 residual successful conversation Run recovery without `run_membership_id` in state_json):
    // Missing expected membership_id MUST fail closed -> session binds as INVALIDATED (NEVER ACTIVE!) & cursor NEVER written!
    const v12ResidThr = await mcp.call('create_thread', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'h_v12_resid_thr', toolName: 'pod_thread',
      args: { action: 'create', group_id: groupId, title: 'V12 Residual Recovery Thread', default_cwd: workspaceDir },
      workspacePaths: [workspaceDir],
    }));
    const v12ResidRunDir = join(hub.paths.runsDir, 'run_v12_resid_1');
    mkdirSync(v12ResidRunDir, { recursive: true, mode: 0o700 });
    const v12ResidEventsPath = join(v12ResidRunDir, 'att_v12_r1.events.jsonl');
    const v12ResidReceiptPath = join(v12ResidRunDir, 'att_v12_r1.receipt.json');
    const v12ResidSid = 'bbbb1111-2222-4333-8444-555566669999';
    const v12ResidEventsBody =
      JSON.stringify({ ts: nowP102, raw: JSON.stringify({ type: 'thread.started', thread_id: v12ResidSid }) }) + '\n' +
      JSON.stringify({ ts: nowP102 + 1, raw: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'v12 legacy residual reply' } }) }) + '\n' +
      JSON.stringify({ ts: nowP102 + 2, raw: JSON.stringify({ type: 'turn.completed' }) }) + '\n';
    writeFileSync(v12ResidEventsPath, v12ResidEventsBody, { mode: 0o600 });
    const v12ResidSignedReceipt = signSupervisorReceipt(hub.receiptKey, {
      task_id: 'tsk_v12_resid_1',
      run_id: 'run_v12_resid_1',
      attempt_id: 'att_v12_r1',
      supervisor_pid: 999998,
      worker_pgid: 999998,
      exit_code: 0,
      signal: null,
      timed_out: false,
      events_sha256: sha256Hex(v12ResidEventsBody),
      events_bytes: Buffer.byteLength(v12ResidEventsBody, 'utf8'),
      events_overflow: false,
      events_write_error: null,
      finished_at: nowP102 + 5,
    });
    writeFileSync(v12ResidReceiptPath, JSON.stringify(v12ResidSignedReceipt) + '\n', { mode: 0o600 });
    const b2GenNow = hub.db.prepare('SELECT session_generation FROM bots WHERE bot_id = ?').get(b2.bot.bot_id).session_generation;
    const grpRulesGenNow = hub.db.prepare('SELECT rules_generation FROM groups WHERE group_id = ?').get(groupId).rules_generation;
    hub.db.prepare(`
      INSERT INTO tasks (task_id, thread_id, mode, origin, caller_conversation_id, group_id, request_hash, prompt, cwd, status, created_at, updated_at)
      VALUES ('tsk_v12_resid_1', ?, 'conversation', 'user_request', 'conv-alpha', ?, 'hv12r1', 'v12 residual chat', ?, 'RUNNING', ?, ?)
    `).run(v12ResidThr.thread_id, groupId, workspaceDir, nowP102, nowP102);
    hub.db.prepare(`
      INSERT INTO task_runs (run_id, task_id, round_num, bot_id, bot_session_generation, delivered_msg_rowid, bot_slug, provider, attempt_id, is_ephemeral, status, stage, events_path, receipt_path, updated_at)
      VALUES ('run_v12_resid_1', 'tsk_v12_resid_1', 1, ?, ?, 42, '@fast_spec', 'mock', 'att_v12_r1', 0, 'RUNNING', 'running', ?, ?, ?)
    `).run(b2.bot.bot_id, b2GenNow, v12ResidEventsPath, v12ResidReceiptPath, nowP102);
    // Legacy v12 state_json: has group_rules_generation & legacy run_member_added_at, MISSING v13 run_membership_id!
    hub.db.prepare(`
      INSERT INTO group_orchestration_state (task_id, group_id, orchestration_kind, current_round, max_rounds, max_auto_turns, auto_turns_used, total_runs_budget, runs_launched, phase, state_json, updated_at)
      VALUES ('tsk_v12_resid_1', ?, 'conversation', 1, 2, 1, 0, 16, 1, 'running', ?, ?)
    `).run(groupId, JSON.stringify({ group_rules_generation: grpRulesGenNow, run_member_added_at: { run_v12_resid_1: nowP102 } }), nowP102);

    // P1-04 & P1-05: Stale committed FS journal MUST NOT overwrite newer rev + `.staging_*`/`.retired_*` auto-cleaned!
    const currentDbRev = hub.db.prepare('SELECT revision FROM groups WHERE group_id = ?').get(groupId).revision;
    const currentRulesBytes = readFileSync(join(dataDir, 'groups', 'hardening', 'RULES.md'), 'utf8');
    const staleTxId = 'gfstx_stale_committed_rev1';
    hub.db.prepare('INSERT INTO committed_group_fs_txns (tx_id, group_id, kind, created_at) VALUES (?, ?, ?, ?)').run(
      staleTxId, groupId, 'group_update', nowP102
    );
    const staleDir = join(hub.paths.groupFsTxnDir, staleTxId);
    mkdirSync(staleDir, { recursive: true, mode: 0o700 });
    const oldBadRules = '# STALE_OLD_RULES_MUST_NEVER_OVERWRITE\n';
    const oldBadJson = JSON.stringify({ group_id: groupId, slug: '@hardening', revision: 1 }) + '\n';
    writeFileSync(join(staleDir, 'prev_0.blob'), oldBadRules, { mode: 0o600 });
    writeFileSync(join(staleDir, 'next_0.blob'), oldBadRules, { mode: 0o600 });
    writeFileSync(join(staleDir, 'prev_1.blob'), oldBadJson, { mode: 0o600 });
    writeFileSync(join(staleDir, 'next_1.blob'), oldBadJson, { mode: 0o600 });
    writeFileSync(join(staleDir, 'manifest.json'), JSON.stringify({
      tx_id: staleTxId,
      kind: 'group_update',
      group_id: groupId,
      base_revision: 1,
      committed_revision: Math.max(1, currentDbRev - 1),
      old_slug: '@hardening',
      new_slug: '@hardening',
      is_rename: false,
      files: [
        { rel_name: 'RULES.md', prev_blob: 'prev_0.blob', prev_sha256: sha256Hex(oldBadRules), next_blob: 'next_0.blob', next_sha256: sha256Hex(oldBadRules) },
        { rel_name: 'group.json', prev_blob: 'prev_1.blob', prev_sha256: sha256Hex(oldBadJson), next_blob: 'next_1.blob', next_sha256: sha256Hex(oldBadJson) },
      ],
      created_at: nowP102,
    }) + '\n', { mode: 0o600 });

    // P1-05: Leftover unpublished `.staging_*` (missing manifest.json!) & `.retired_*` dirs must NOT break Hub boot!
    const stagingCrashDir = join(hub.paths.groupFsTxnDir, '.staging_gfstx_half_written');
    mkdirSync(stagingCrashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stagingCrashDir, 'next_0.blob'), 'partial blob without manifest', { mode: 0o600 });
    const retiredCrashDir = join(hub.paths.groupFsTxnDir, '.retired_gfstx_cleanup_crash');
    mkdirSync(retiredCrashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(retiredCrashDir, 'manifest.json'), '{broken retired}', { mode: 0o600 });

    await hub.stop();
    hub = new AgentPodHub({ dataDir, enableTestMock: true });
    await hub.start();

    assert.equal(hub.db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_p102_a2'").get().status, 'SUCCEEDED', 'P1-02A: Residual R1 run with valid HMAC receipt MUST recover to SUCCEEDED');
    assert.equal(hub.db.prepare("SELECT status FROM tasks WHERE task_id = 'tsk_p102_a'").get().status, 'INTERRUPTED', 'P1-02A: Debate with R1 valid receipt recovered & R2 unlaunched MUST be INTERRUPTED, NEVER SUCCEEDED!');
    assert.equal(hub.db.prepare("SELECT status FROM tasks WHERE task_id = 'tsk_p102_b'").get().status, 'INTERRUPTED', 'P1-02B: Lead with 1 specialist done & 1 interrupted MUST be INTERRUPTED, NEVER PARTIAL!');
    assert.equal(hub.db.prepare("SELECT status FROM task_runs WHERE run_id = 'run_v12_resid_1'").get().status, 'SUCCEEDED', 'P1-06-R-A: v12 residual run with valid receipt recovers to SUCCEEDED');
    assert.equal(
      hub.db.prepare('SELECT status FROM provider_sessions WHERE provider_session_id = ?').get(v12ResidSid).status,
      'INVALIDATED',
      'P1-06-R-A: v12->v13 residual run missing run_membership_id MUST fail closed to INVALIDATED (NEVER ACTIVE!)'
    );
    assert.equal(
      hub.db.prepare('SELECT * FROM thread_member_cursors WHERE thread_id = ? AND member_key = ?').get(v12ResidThr.thread_id, b2.bot.bot_id),
      undefined,
      'P1-06-R-A: v12->v13 residual run missing run_membership_id MUST NEVER write thread_member_cursors!'
    );
    assert.equal(readFileSync(join(dataDir, 'groups', 'hardening', 'RULES.md'), 'utf8'), currentRulesBytes, 'P1-04: Stale committed journal MUST NEVER overwrite newer RULES.md!');
    assert.equal(existsSync(staleDir), false, 'Stale committed journal must be retired cleanly');
    assert.equal(existsSync(stagingCrashDir), false, 'P1-05: Unpublished .staging_* dir must be cleaned on boot');
    assert.equal(existsSync(retiredCrashDir), false, 'P1-05: Leftover .retired_* dir must be cleaned on boot');

    // P1-04: Uncommitted group_create rollback pointing at a slug owned by a DIFFERENT group_id MUST fail closed & preserve dir!
    const foreignCreateTx = join(hub.paths.groupFsTxnDir, 'gfstx_foreign_create_rb');
    mkdirSync(foreignCreateTx, { recursive: true, mode: 0o700 });
    writeFileSync(join(foreignCreateTx, 'next_0.blob'), 'r', { mode: 0o600 });
    writeFileSync(join(foreignCreateTx, 'next_1.blob'), 'm', { mode: 0o600 });
    writeFileSync(join(foreignCreateTx, 'next_2.blob'), 'j', { mode: 0o600 });
    writeFileSync(join(foreignCreateTx, 'manifest.json'), JSON.stringify({
      tx_id: 'gfstx_foreign_create_rb',
      kind: 'group_create',
      group_id: 'grp_different_owner_999',
      base_revision: 0,
      committed_revision: 1,
      old_slug: '@hardening',
      new_slug: '@hardening',
      is_rename: false,
      files: [
        { rel_name: 'RULES.md', prev_blob: null, prev_sha256: null, next_blob: 'next_0.blob', next_sha256: sha256Hex('r') },
        { rel_name: 'MEMORY.md', prev_blob: null, prev_sha256: null, next_blob: 'next_1.blob', next_sha256: sha256Hex('m') },
        { rel_name: 'group.json', prev_blob: null, prev_sha256: null, next_blob: 'next_2.blob', next_sha256: sha256Hex('j') },
      ],
      created_at: nowP102,
    }) + '\n', { mode: 0o600 });

    await hub.stop();
    const foreignFailHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await assert.rejects(
      () => foreignFailHub.start(),
      (e) => e.code === 'GROUP_FS_TXN_RECOVERY_FAILED' && String(e.message).includes('GROUP_FS_ROLLBACK_FOREIGN_SLUG')
    );
    assert.equal(existsSync(join(dataDir, 'groups', 'hardening', 'group.json')), true, 'P1-04: Foreign Group directory MUST NEVER be deleted!');
    rmSync(foreignCreateTx, { recursive: true, force: true });

    // P1-04-R: Uncommitted group_create rollback where NO DB row owns the slug AND NO group.json exists,
    // yet an unrelated pre-existing directory holds RULES.md with DIFFERENT content -> MUST fail closed & preserve dir!
    const foreignUnownedDir = join(dataDir, 'groups', 'unowned_foreign');
    mkdirSync(foreignUnownedDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(foreignUnownedDir, 'RULES.md'), '# USER PRECIOUS FOREIGN NOTES\nDO NOT DELETE!\n', { mode: 0o600 });
    const foreignUnownedTx = join(hub.paths.groupFsTxnDir, 'gfstx_foreign_unowned_rb');
    mkdirSync(foreignUnownedTx, { recursive: true, mode: 0o700 });
    const expectedR = '# Journal Rules Content\n';
    const expectedM = '# Journal Memory Content\n';
    const expectedJ = JSON.stringify({ group_id: 'grp_unowned_tx_1', slug: '@unowned_foreign' }) + '\n';
    writeFileSync(join(foreignUnownedTx, 'next_0.blob'), expectedR, { mode: 0o600 });
    writeFileSync(join(foreignUnownedTx, 'next_1.blob'), expectedM, { mode: 0o600 });
    writeFileSync(join(foreignUnownedTx, 'next_2.blob'), expectedJ, { mode: 0o600 });
    writeFileSync(join(foreignUnownedTx, 'manifest.json'), JSON.stringify({
      tx_id: 'gfstx_foreign_unowned_rb',
      kind: 'group_create',
      group_id: 'grp_unowned_tx_1',
      base_revision: 0,
      committed_revision: 1,
      old_slug: '@unowned_foreign',
      new_slug: '@unowned_foreign',
      is_rename: false,
      files: [
        { rel_name: 'RULES.md', prev_blob: null, prev_sha256: null, next_blob: 'next_0.blob', next_sha256: sha256Hex(expectedR) },
        { rel_name: 'MEMORY.md', prev_blob: null, prev_sha256: null, next_blob: 'next_1.blob', next_sha256: sha256Hex(expectedM) },
        { rel_name: 'group.json', prev_blob: null, prev_sha256: null, next_blob: 'next_2.blob', next_sha256: sha256Hex(expectedJ) },
      ],
      created_at: nowP102,
    }) + '\n', { mode: 0o600 });

    const foreignUnownedHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await assert.rejects(
      () => foreignUnownedHub.start(),
      (e) => e.code === 'GROUP_FS_TXN_RECOVERY_FAILED' && String(e.message).includes('GROUP_FS_ROLLBACK_FOREIGN_FILE')
    );
    assert.equal(
      readFileSync(join(foreignUnownedDir, 'RULES.md'), 'utf8'),
      '# USER PRECIOUS FOREIGN NOTES\nDO NOT DELETE!\n',
      'P1-04-R: Foreign directory without group.json or DB owner MUST NEVER be deleted when content SHA-256 differs!'
    );

    // P1-04-R (temp file mismatch): Even with valid RULES.md, a `.tmp.<pid>.<8hex>` file with non-prefix bytes MUST fail closed!
    writeFileSync(join(foreignUnownedDir, 'RULES.md'), expectedR, { mode: 0o600 });
    writeFileSync(join(foreignUnownedDir, 'MEMORY.md.tmp.1234.deadbeef'), 'FOREIGN_TEMP_PAYLOAD', { mode: 0o600 });
    const foreignTmpHub = new AgentPodHub({ dataDir, enableTestMock: true });
    await assert.rejects(
      () => foreignTmpHub.start(),
      (e) => e.code === 'GROUP_FS_TXN_RECOVERY_FAILED' && String(e.message).includes('GROUP_FS_ROLLBACK_FOREIGN_FILE')
    );
    assert.equal(existsSync(join(foreignUnownedDir, 'MEMORY.md.tmp.1234.deadbeef')), true, 'P1-04-R: Foreign temp file must prevent auto-deletion!');
    rmSync(foreignUnownedTx, { recursive: true, force: true });
    rmSync(foreignUnownedDir, { recursive: true, force: true });
  } finally {
    await hub.stop().catch(() => {});
    rmSync(baseDir, { recursive: true, force: true });
  }
});
