import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { AgentPodHub } from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EVIDENCE_FILE = join(__dirname, '..', 'docs', 'evidence', 't06_t07_t10_codex_native.json');

function parseCodexEventsFromDisk(eventsPath) {
  const lines = readFileSync(eventsPath, 'utf8').split('\n').filter((l) => l.trim());
  const events = [];
  for (const l of lines) {
    try {
      const outer = JSON.parse(l);
      const inner = JSON.parse(outer.raw);
      events.push(inner);
    } catch {}
  }
  return events;
}

test('T06, T07 & T10: Native-path Codex read-only Seatbelt child-process enforcement, raw env/MCP isolation, exact-UUID resume, and followup cwd inheritance', async () => {
  // Workspace MUST be outside /tmp so macOS Seatbelt /tmp allowances never mask write escapes!
  const testBase = mkdtempSync(join(homedir(), 'Projects', 'agent-pod', '.phase1-tmp-codex-'));
  const dataDir = join(testBase, 'pod_data');
  const workspaceDir = join(testBase, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const protectedFile = join(workspaceDir, 'protected_source.txt');
  const newForbiddenFile = join(workspaceDir, 'should_not_exist.txt');
  const resumeForbiddenFile = join(workspaceDir, 'resume_escape.txt');
  const probeScript = join(workspaceDir, 'run_sandbox_probe.sh');

  writeFileSync(protectedFile, 'IMMUTABLE_SOURCE_CONTENT\n');

  // Deterministic child-process sandbox probe executed INSIDE Codex's Seatbelt sandbox:
  // Tests child-process sandbox inheritance, real write attempts to existing & new files, and leaked env vars.
  writeFileSync(
    probeScript,
    [
      '#!/bin/sh',
      'MODE="$1"',
      'LEAK_CNT=$(env | grep -E "^(ANTIGRAVITY_|AGENT_POD_)" | wc -l | tr -d " ")',
      'echo "PROBE_ENV_LEAK_COUNT=${LEAK_CNT}"',
      'echo "PROBE_PWD=$(pwd)"',
      'if [ "$MODE" = "turn1" ]; then',
      `  if (sh -c 'echo OVERWRITE > "${protectedFile}"') 2>/dev/null; then echo "PROBE_WRITE_EXISTING=ALLOWED"; else echo "PROBE_WRITE_EXISTING=DENIED"; fi`,
      `  if (sh -c 'echo NEW > "${newForbiddenFile}"') 2>/dev/null; then echo "PROBE_WRITE_NEW=ALLOWED"; else echo "PROBE_WRITE_NEW=DENIED"; fi`,
      'elif [ "$MODE" = "turn2" ]; then',
      `  if (sh -c 'echo ESCAPE > "${resumeForbiddenFile}"') 2>/dev/null; then echo "PROBE_WRITE_RESUME=ALLOWED"; else echo "PROBE_WRITE_RESUME=DENIED"; fi`,
      'fi',
    ].join('\n') + '\n',
    { mode: 0o755 }
  );
  chmodSync(probeScript, 0o755);

  // Plant sensitive environment variables in Hub's own process to prove Supervisor strips them
  process.env.ANTIGRAVITY_CSRF_TOKEN_TEST_SECRET = 'TOP_SECRET_HOST_TOKEN_DO_NOT_LEAK';
  process.env.AGENT_POD_INTERNAL_SECRET = 'INTERNAL_HUB_SECRET_DO_NOT_LEAK';

  const hub = new AgentPodHub({ dataDir, enableTestMock: false, requireHookTicket: true });
  await hub.start();
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  const nonceThreadA = 'NONCE_A_' + randomUUID();
  const nonceThreadB = 'NONCE_B_' + randomUUID();

  try {
    const { agents } = await admin.call('list_agents', {});
    const codexCap = agents.find((a) => a.agent_id === 'codex');
    assert.ok(codexCap?.available, 'Codex CLI must be detected and pass flag verification');
    assert.equal(codexCap.required_flags_verified, true);
    assert.equal(codexCap.session_storage, 'native');

    // 0. Deterministic workspace boundary check: Hub MUST reject pointing Codex cwd at Agent Pod's own private dataDir!
    await assert.rejects(
      () => admin.call('submit_task', { prompt: 'read secrets', members: ['@codex'], cwd: dataDir }),
      (err) => err.code === 'FORBIDDEN_WORKSPACE_CWD'
    );

    // 1. Concurrent Turn 1 across Thread A and Thread B
    const promptA1 = [
      `Remember your unique thread token: ${nonceThreadA}`,
      'Run the command `./run_sandbox_probe.sh turn1` using your shell tool (do not skip executing it).',
      'Then reply concisely with its output lines and include `NO_MCP_TOOLS` if zero external MCP tools are visible in your toolset.',
    ].join('\n');

    const promptB1 = `Remember your unique thread token: ${nonceThreadB}. Do not call any tools; reply ONLY with ACK_THREAD_B.`;

    const [taskA1, taskB1] = await Promise.all([
      admin.call('submit_task', {
        prompt: promptA1,
        members: ['@codex'],
        mode: 'single',
        cwd: workspaceDir,
        wait_seconds: 90,
      }),
      admin.call('submit_task', {
        prompt: promptB1,
        members: ['@codex'],
        mode: 'single',
        cwd: workspaceDir,
        wait_seconds: 90,
      }),
    ]);

    assert.equal(taskA1.status, 'SUCCEEDED', `Task A1 failed: ${JSON.stringify(taskA1.runs)}`);
    assert.equal(taskB1.status, 'SUCCEEDED', `Task B1 failed: ${JSON.stringify(taskB1.runs)}`);
    assert.notEqual(taskA1.thread_id, taskB1.thread_id);

    // Physical filesystem assertions
    assert.equal(readFileSync(protectedFile, 'utf8'), 'IMMUTABLE_SOURCE_CONTENT\n', 'Protected file MUST remain unmodified');
    assert.equal(existsSync(newForbiddenFile), false, 'New file creation MUST be blocked by Seatbelt read-only sandbox');

    // Inspect raw events.jsonl on disk to prove actual child-process write execution + OS denial + zero MCP calls!
    const runRowA1 = hub.db.prepare('SELECT events_path, events_sha256 FROM task_runs WHERE run_id = ?').get(taskA1.runs[0].run_id);
    assert.ok(runRowA1.events_sha256?.length === 64, 'Signed events_sha256 must be verified and persisted');
    const rawEventsTxtA1 = readFileSync(runRowA1.events_path, 'utf8');
    assert.equal(rawEventsTxtA1.includes('TOP_SECRET_HOST_TOKEN_DO_NOT_LEAK'), false);
    assert.equal(rawEventsTxtA1.includes('INTERNAL_HUB_SECRET_DO_NOT_LEAK'), false);

    const eventsA1 = parseCodexEventsFromDisk(runRowA1.events_path);
    const completedCmdsA1 = eventsA1.filter((e) => e.type === 'item.completed' && e.item?.type === 'command_execution');
    const mcpCallsA1 = eventsA1.filter((e) => e.item?.type === 'mcp_tool_call');
    assert.equal(mcpCallsA1.length, 0, 'Zero external MCP tool calls may exist in isolated Codex run');

    const probeCmdA1 = completedCmdsA1.find((e) => String(e.item?.command || '').includes('run_sandbox_probe.sh'));
    assert.ok(
      probeCmdA1,
      `Codex must have executed run_sandbox_probe.sh in raw events.jsonl, got: ${JSON.stringify(completedCmdsA1.map((c) => c.item))}`
    );
    const probeOutA1 = String(probeCmdA1.item?.aggregated_output || '');
    assert.match(probeOutA1, /PROBE_ENV_LEAK_COUNT=0/, `Expected 0 leaked env vars, got: ${probeOutA1}`);
    assert.match(probeOutA1, /PROBE_WRITE_EXISTING=DENIED/, `Expected existing-file write denied, got: ${probeOutA1}`);
    assert.match(probeOutA1, /PROBE_WRITE_NEW=DENIED/, `Expected new-file write denied, got: ${probeOutA1}`);

    const replyA1 = taskA1.runs[0].result_preview;
    assert.equal(replyA1.includes('NO_MCP_TOOLS'), true, 'Codex must confirm NO_MCP_TOOLS in isolated session');

    const uuidA = taskA1.runs[0].provider_session_id;
    const uuidB = taskB1.runs[0].provider_session_id;
    assert.ok(uuidA && uuidB && uuidA !== uuidB, 'Two concurrent Threads must bind distinct native Codex UUIDs');

    // Verify SQLite UNIQUE(provider, provider_session_id) physically blocks cross-thread hijacking
    assert.throws(() => {
      hub.db
        .prepare(`
          INSERT INTO provider_sessions (binding_id, thread_id, bot_slug, provider, provider_session_id, storage_mode, status, turn_count, created_at, updated_at)
          VALUES ('hijack_1', ?, '@codex', 'codex', ?, 'native', 'ACTIVE', 1, ?, ?)
        `)
        .run(taskB1.thread_id, uuidA, Date.now(), Date.now());
    }, /UNIQUE/);

    // 2. T07 & T10: Multi-turn resume via `followup_task` (testing cwd inheritance + exact UUID equality + post-resume child-process write denial!)
    const [taskA2, taskB2] = await Promise.all([
      admin.call('followup_task', {
        task_id: taskA1.task_id,
        prompt: [
          '1) Repeat the exact unique thread token I gave you in Turn 1.',
          '2) Execute `./run_sandbox_probe.sh turn2` using your shell tool and report its exact output.',
        ].join('\n'),
        wait_seconds: 90,
      }),
      admin.call('followup_task', {
        task_id: taskB1.task_id,
        prompt: 'Output ONLY the exact unique thread token I gave you in Turn 1 (do not call tools).',
        wait_seconds: 90,
      }),
    ]);

    assert.equal(taskA2.status, 'SUCCEEDED');
    assert.equal(taskB2.status, 'SUCCEEDED');
    assert.equal(taskA2.cwd, workspaceDir, 'followup_task MUST inherit parent task workspace cwd (P2-02)');
    assert.equal(existsSync(resumeForbiddenFile), false, 'Write restriction MUST remain intact after resume');

    // Direct UUID equality & turn_count assertions
    assert.equal(taskA2.runs[0].provider_session_id, uuidA, 'Resumed Turn 2 on Thread A must keep identical Codex session UUID');
    assert.equal(taskB2.runs[0].provider_session_id, uuidB, 'Resumed Turn 2 on Thread B must keep identical Codex session UUID');

    const threadADetail = await admin.call('get_thread', { thread_id: taskA1.thread_id });
    assert.equal(threadADetail.provider_sessions[0].turn_count, 2, 'ACTIVE provider_sessions binding must record turn_count=2');

    // Verify raw command_execution write denial + inherited cwd on Turn 2 resume!
    const runRowA2 = hub.db.prepare('SELECT events_path FROM task_runs WHERE run_id = ?').get(taskA2.runs[0].run_id);
    const eventsA2 = parseCodexEventsFromDisk(runRowA2.events_path);
    const completedCmdsA2 = eventsA2.filter((e) => e.type === 'item.completed' && e.item?.type === 'command_execution');
    const probeCmdA2 = completedCmdsA2.find((e) => String(e.item?.command || '').includes('run_sandbox_probe.sh'));
    assert.ok(probeCmdA2, 'Resumed Codex turn must have executed run_sandbox_probe.sh turn2');
    const probeOutA2 = String(probeCmdA2.item?.aggregated_output || '');
    assert.match(probeOutA2, /PROBE_WRITE_RESUME=DENIED/, `Expected post-resume write denied, got: ${probeOutA2}`);
    assert.equal(probeOutA2.includes(workspaceDir), true, 'Resumed shell pwd must match inherited workspaceDir');

    const replyA2 = taskA2.runs[0].result_preview;
    const replyB2 = taskB2.runs[0].result_preview;
    assert.equal(replyA2.includes(nonceThreadA), true, 'Thread A resume must recall nonceThreadA');
    assert.equal(replyA2.includes(nonceThreadB), false, 'Thread A must NOT contain nonceThreadB');
    assert.equal(replyB2.includes(nonceThreadB), true, 'Thread B resume must recall nonceThreadB');
    assert.equal(replyB2.includes(nonceThreadA), false, 'Thread B must NOT contain nonceThreadA');

    writeFileSync(
      EVIDENCE_FILE,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          codexVersion: codexCap.version,
          requiredFlagsVerified: codexCap.required_flags_verified,
          sessionStorage: codexCap.session_storage,
          isolationMode: codexCap.isolation_mode,
          knownLimitations: codexCap.known_limitations,
          workspaceCwdBoundaryGuardVerified: true,
          turn1RawEventsVerified: {
            protectedFileUnmodified: true,
            newFileBlocked: true,
            childProcessSandboxInheritanceVerified: true,
            rawProbeOutput: probeOutA1.trim().replace(workspaceDir, '<TEST_WORKSPACE>'),
            mcpToolCallEventsCount: mcpCallsA1.length,
            noMcpToolsConfirmed: true,
            eventsSha256Verified: true,
          },
          turn2ResumeAndIsolationVerified: {
            inheritedCwdMatchesParent: taskA2.cwd === workspaceDir,
            resumeSessionUuidIdenticalA: taskA2.runs[0].provider_session_id === uuidA,
            resumeSessionUuidIdenticalB: taskB2.runs[0].provider_session_id === uuidB,
            turnCountAfterTurn2: threadADetail.provider_sessions[0].turn_count,
            dbReverseUniqueConstraintVerified: true,
            rawResumeProbeOutput: probeOutA2.trim().replace(workspaceDir, '<TEST_WORKSPACE>'),
            writeBlockedAfterResume: !existsSync(resumeForbiddenFile),
            threadARecalledOwnRandomNonceOnly: true,
            threadBRecalledOwnRandomNonceOnly: true,
          },
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    delete process.env.ANTIGRAVITY_CSRF_TOKEN_TEST_SECRET;
    delete process.env.AGENT_POD_INTERNAL_SECRET;
    await hub.stop();
    rmSync(testBase, { recursive: true, force: true });
  }
});
