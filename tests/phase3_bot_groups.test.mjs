import test from 'node:test';
import assert from 'node:assert/strict';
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

    // Replay uncommitted crash + partial dir on disk -> Hub startup MUST roll back cleanly & be idempotent on 2nd reopen
    cpSync(join(capRbDir, capRbName), join(hub.paths.groupFsTxnDir, capRbName), { recursive: true });
    mkdirSync(join(dataDir, 'groups', 'rb_group'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, 'groups', 'rb_group', 'RULES.md'), 'partial', { mode: 0o600 });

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

    // 6. system_delivery re-entrancy block MUST deny pod_send AND Group pod_submit!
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

    // 7. Read-only Workbench overview includes conversation-scoped Groups & HTML renders safely
    const ov = await mcp.call('workbench_overview', await mintViaHook({
      dataDir, conversationId: 'conv-alpha', toolCallId: 'p3c_wb_ov', toolName: 'pod_workbench',
      args: { action: 'overview' },
      workspacePaths: [workspaceDir],
    }));
    assert.ok(Array.isArray(ov.groups));
    assert.equal(ov.groups.some((g) => g.slug === '@lab_chat'), true);
    assert.equal(ov.groups.some((g) => g.slug === '@relay_test'), true);
    const html = renderWorkbenchHtml();
    assert.equal(html.includes('Bot 协作群组'), true);
  } finally {
    await hub.stop().catch(() => {});
    rmSync(baseDir, { recursive: true, force: true });
  }
});
