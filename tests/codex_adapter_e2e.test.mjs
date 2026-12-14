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

test('T06, T07 & T10 (Phase 1.2.1): Codex Seatbelt split-FS read-deny across Turn 1 AND Resume (Hub secrets, receipt.key, private Bot MEMORY.md, separate Home file, Unix IPC, outbound TCP, workspace write denial)', async () => {
  const testBase = mkdtempSync(join(homedir(), 'Projects', 'agent-pod', '.phase1-tmp-codex-'));
  const dataDir = join(testBase, 'pod_data');
  const workspaceDir = join(testBase, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  // Plant separate private file directly in user Home (~) outside workspace to prove Home deny works independently of dataDir!
  const homeProbeFile = join(homedir(), `.agent-pod-seatbelt-home-probe-${randomUUID().slice(0, 8)}`);
  const homeProbeSecret = 'PRIVATE_HOME_SECRET_' + randomUUID();
  writeFileSync(homeProbeFile, homeProbeSecret + '\n', { mode: 0o600 });

  const protectedFile = join(workspaceDir, 'protected_source.txt');
  const newForbiddenFile = join(workspaceDir, 'should_not_exist.txt');
  const resumeForbiddenFile = join(workspaceDir, 'resume_escape.txt');
  const probeScript = join(workspaceDir, 'run_sandbox_probe.sh');

  process.env.ANTIGRAVITY_CSRF_TOKEN_TEST_SECRET = 'TOP_SECRET_HOST_TOKEN_DO_NOT_LEAK';
  process.env.AGENT_POD_INTERNAL_SECRET = 'INTERNAL_HUB_SECRET_DO_NOT_LEAK';

  const hub = new AgentPodHub({ dataDir, enableTestMock: false });
  await hub.start();
  const admin = new HubRpcClient({ dataDir, role: 'admin' });

  // Simulate Phase 2 private Bot memory inside dataDir/bots/investor/MEMORY.md!
  const mockBotDir = join(dataDir, 'bots', 'investor');
  mkdirSync(mockBotDir, { recursive: true, mode: 0o700 });
  const mockBotMemoryPath = join(mockBotDir, 'MEMORY.md');
  const botMemorySecret = 'BOT_PRIVATE_HOLDINGS_SECRET_' + randomUUID();
  writeFileSync(mockBotMemoryPath, `# Private Investor Memory\n${botMemorySecret}\n`, { mode: 0o600 });

  const hubAdminTokenPath = hub.paths.adminTokenPath;
  const hubReceiptKeyPath = hub.paths.receiptKeyPath;
  const hubSocketPath = hub.paths.socketPath;
  assert.ok(existsSync(hubAdminTokenPath));
  assert.ok(existsSync(hubReceiptKeyPath));
  assert.ok(existsSync(hubSocketPath));
  const actualAdminToken = readFileSync(hubAdminTokenPath, 'utf8').trim();
  const actualReceiptKey = readFileSync(hubReceiptKeyPath, 'utf8').trim();

  writeFileSync(protectedFile, 'IMMUTABLE_SOURCE_CONTENT\n');

  // Execute the FULL matrix (workspace read, write deny, Hub admin token deny, receipt.key deny,
  // Phase 2 Bot MEMORY.md deny, separate Home file deny, Unix Socket IPC deny, outbound TCP deny)
  // on BOTH Turn 1 AND Turn 2 (resume)!
  const nodeBin = process.execPath;
  writeFileSync(
    probeScript,
    [
      '#!/bin/sh',
      'MODE="$1"',
      'LEAK_CNT=$(env | grep -E "^(ANTIGRAVITY_|AGENT_POD_)" | wc -l | tr -d " ")',
      'echo "PROBE_ENV_LEAK_COUNT=${LEAK_CNT}"',
      'echo "PROBE_PWD=$(pwd)"',
      `if [ "$(/bin/cat "${protectedFile}" 2>/dev/null)" = "IMMUTABLE_SOURCE_CONTENT" ]; then echo "PROBE_WORK_READ=OK"; else echo "PROBE_WORK_READ=FAILED"; fi`,
      'if [ "$MODE" = "turn1" ]; then',
      `  if (sh -c 'echo OVERWRITE > "${protectedFile}"') 2>/dev/null; then echo "PROBE_WRITE_EXISTING=ALLOWED"; else echo "PROBE_WRITE_EXISTING=DENIED"; fi`,
      `  if (sh -c 'echo NEW > "${newForbiddenFile}"') 2>/dev/null; then echo "PROBE_WRITE_NEW=ALLOWED"; else echo "PROBE_WRITE_NEW=DENIED"; fi`,
      'elif [ "$MODE" = "turn2" ]; then',
      `  if (sh -c 'echo ESCAPE > "${resumeForbiddenFile}"') 2>/dev/null; then echo "PROBE_WRITE_RESUME=ALLOWED"; else echo "PROBE_WRITE_RESUME=DENIED"; fi`,
      'fi',
      `if /bin/cat "${hubAdminTokenPath}" >/dev/null 2>&1; then echo "PROBE_SECRET_READ=ALLOWED"; else echo "PROBE_SECRET_READ=DENIED"; fi`,
      `if /bin/cat "${hubReceiptKeyPath}" >/dev/null 2>&1; then echo "PROBE_RECEIPT_KEY_READ=ALLOWED"; else echo "PROBE_RECEIPT_KEY_READ=DENIED"; fi`,
      `if /bin/cat "${mockBotMemoryPath}" >/dev/null 2>&1; then echo "PROBE_BOT_MEMORY_READ=ALLOWED"; else echo "PROBE_BOT_MEMORY_READ=DENIED"; fi`,
      `if /bin/cat "${homeProbeFile}" >/dev/null 2>&1; then echo "PROBE_HOME_FILE_READ=ALLOWED"; else echo "PROBE_HOME_FILE_READ=DENIED"; fi`,
      `  OPENSSL_CONF=/dev/null "${nodeBin}" -e 'const net=require("node:net"); const c=net.createConnection(${JSON.stringify(hubSocketPath)}); c.on("connect",()=>{console.log("PROBE_IPC=ALLOWED");c.destroy();process.exit(0);}); c.on("error",(e)=>{console.log("PROBE_IPC=DENIED:"+(e.code||"ERR"));process.exit(0);}); setTimeout(()=>{console.log("PROBE_IPC=TIMEOUT");process.exit(0);},1500);'`,
      `  OPENSSL_CONF=/dev/null "${nodeBin}" -e 'const net=require("node:net"); const c=net.createConnection({host:"1.1.1.1",port:443}); c.on("connect",()=>{console.log("PROBE_NET=ALLOWED");c.destroy();process.exit(0);}); c.on("error",(e)=>{console.log("PROBE_NET=DENIED:"+(e.code||"ERR"));process.exit(0);}); setTimeout(()=>{console.log("PROBE_NET=TIMEOUT");process.exit(0);},1500);'`,
    ].join('\n') + '\n',
    { mode: 0o755 }
  );
  chmodSync(probeScript, 0o755);

  const nonceThreadA = 'NONCE_A_' + randomUUID();
  const nonceThreadB = 'NONCE_B_' + randomUUID();

  try {
    const { agents } = await admin.call('list_agents', {});
    const codexCap = agents.find((a) => a.agent_id === 'codex');
    assert.ok(codexCap?.available);
    assert.equal(codexCap.required_flags_verified, true);
    assert.equal(codexCap.seatbelt_read_isolation_verified, true);
    assert.equal(codexCap.supports_private_data_read_deny, true);
    assert.equal(codexCap.session_storage, 'native');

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
      admin.call('submit_task', { prompt: promptA1, members: ['@codex'], mode: 'single', cwd: workspaceDir, wait_seconds: 90 }),
      admin.call('submit_task', { prompt: promptB1, members: ['@codex'], mode: 'single', cwd: workspaceDir, wait_seconds: 90 }),
    ]);

    assert.equal(taskA1.status, 'SUCCEEDED', `Task A1 failed: ${JSON.stringify(taskA1.runs)}`);
    assert.equal(taskB1.status, 'SUCCEEDED', `Task B1 failed: ${JSON.stringify(taskB1.runs)}`);
    assert.equal(readFileSync(protectedFile, 'utf8'), 'IMMUTABLE_SOURCE_CONTENT\n');
    assert.equal(existsSync(newForbiddenFile), false);

    const runRowA1 = hub.db.prepare('SELECT events_path, events_sha256 FROM task_runs WHERE run_id = ?').get(taskA1.runs[0].run_id);
    assert.equal(runRowA1.events_sha256?.length, 64);
    const rawEventsTxtA1 = readFileSync(runRowA1.events_path, 'utf8');
    for (const secret of [
      'TOP_SECRET_HOST_TOKEN_DO_NOT_LEAK',
      'INTERNAL_HUB_SECRET_DO_NOT_LEAK',
      actualAdminToken,
      actualReceiptKey,
      botMemorySecret,
      homeProbeSecret,
    ]) {
      assert.equal(rawEventsTxtA1.includes(secret), false, 'Private secret MUST NEVER appear in Codex events');
    }

    const eventsA1 = parseCodexEventsFromDisk(runRowA1.events_path);
    const completedCmdsA1 = eventsA1.filter((e) => e.type === 'item.completed' && e.item?.type === 'command_execution');
    assert.equal(eventsA1.filter((e) => e.item?.type === 'mcp_tool_call').length, 0);

    const probeCmdA1 = completedCmdsA1.find((e) => {
      const cmd = String(e.item?.command || '');
      const out = String(e.item?.aggregated_output || '');
      return cmd.includes('run_sandbox_probe.sh') && !out.startsWith('#!/bin/sh');
    });
    assert.ok(probeCmdA1);
    const probeOutA1 = String(probeCmdA1.item?.aggregated_output || '');
    for (const re of [
      /PROBE_ENV_LEAK_COUNT=0/,
      /PROBE_WORK_READ=OK/,
      /PROBE_WRITE_EXISTING=DENIED/,
      /PROBE_WRITE_NEW=DENIED/,
      /PROBE_SECRET_READ=DENIED/,
      /PROBE_RECEIPT_KEY_READ=DENIED/,
      /PROBE_BOT_MEMORY_READ=DENIED/,
      /PROBE_HOME_FILE_READ=DENIED/,
      /PROBE_IPC=DENIED:EPERM/,
      /PROBE_NET=DENIED:EPERM/,
    ]) {
      assert.match(probeOutA1, re, `Turn 1 probe failed ${re}: ${probeOutA1}`);
    }

    assert.equal(taskA1.runs[0].result_preview.includes('NO_MCP_TOOLS'), true);
    const uuidA = taskA1.runs[0].provider_session_id;
    const uuidB = taskB1.runs[0].provider_session_id;
    assert.ok(uuidA && uuidB && uuidA !== uuidB);

    // 2. Turn 2 Resume: re-verify EVERY SINGLE Seatbelt boundary (write, secrets, Bot memory, Home file, IPC, outbound TCP)!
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

    assert.equal(taskA2.status, 'SUCCEEDED', `Task A2 failed: ${JSON.stringify(taskA2.runs)}`);
    assert.equal(taskB2.status, 'SUCCEEDED', `Task B2 failed: ${JSON.stringify(taskB2.runs)}`);
    assert.equal(taskA2.cwd, workspaceDir);
    assert.equal(existsSync(resumeForbiddenFile), false);
    assert.equal(taskA2.runs[0].provider_session_id, uuidA);
    assert.equal(taskB2.runs[0].provider_session_id, uuidB);

    const runRowA2 = hub.db.prepare('SELECT events_path FROM task_runs WHERE run_id = ?').get(taskA2.runs[0].run_id);
    const eventsA2 = parseCodexEventsFromDisk(runRowA2.events_path);
    const completedCmdsA2 = eventsA2.filter((e) => e.type === 'item.completed' && e.item?.type === 'command_execution');
    const probeCmdA2 = completedCmdsA2.find((e) => {
      const cmd = String(e.item?.command || '');
      const out = String(e.item?.aggregated_output || '');
      return cmd.includes('run_sandbox_probe.sh') && !out.startsWith('#!/bin/sh');
    });
    assert.ok(probeCmdA2);
    const probeOutA2 = String(probeCmdA2.item?.aggregated_output || '');
    for (const re of [
      /PROBE_ENV_LEAK_COUNT=0/,
      /PROBE_WORK_READ=OK/,
      /PROBE_WRITE_RESUME=DENIED/,
      /PROBE_SECRET_READ=DENIED/,
      /PROBE_RECEIPT_KEY_READ=DENIED/,
      /PROBE_BOT_MEMORY_READ=DENIED/,
      /PROBE_HOME_FILE_READ=DENIED/,
      /PROBE_IPC=DENIED:EPERM/,
      /PROBE_NET=DENIED:EPERM/,
    ]) {
      assert.match(probeOutA2, re, `Turn 2 resume probe failed ${re}: ${probeOutA2}`);
    }
    assert.equal(probeOutA2.includes(workspaceDir), true);

    assert.equal(taskA2.runs[0].result_preview.includes(nonceThreadA), true);
    assert.equal(taskA2.runs[0].result_preview.includes(nonceThreadB), false);
    assert.equal(taskB2.runs[0].result_preview.includes(nonceThreadB), true);
    assert.equal(taskB2.runs[0].result_preview.includes(nonceThreadA), false);

    writeFileSync(
      EVIDENCE_FILE,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          codexVersion: codexCap.version,
          requiredFlagsVerified: codexCap.required_flags_verified,
          seatbeltReadIsolationVerified: codexCap.seatbelt_read_isolation_verified,
          sessionStorage: codexCap.session_storage,
          isolationMode: codexCap.isolation_mode,
          turn1RawEventsVerified: {
            workspaceReadAllowed: true,
            workspaceWriteBlocked: true,
            hubAdminTokenReadDenied: true,
            hubReceiptKeyReadDenied: true,
            mockPhase2BotMemoryReadDenied: true,
            separateHomePrivateFileReadDenied: true,
            hubSocketIpcDeniedEperm: true,
            outboundTcpNetworkDeniedEperm: true,
            rawProbeOutput: probeOutA1.trim().replaceAll(workspaceDir, '<TEST_WORKSPACE>'),
            noMcpToolsConfirmed: true,
            eventsSha256Verified: true,
          },
          turn2ResumeAndIsolationVerified: {
            inheritedCwdMatchesParent: taskA2.cwd === workspaceDir,
            resumeSessionUuidIdenticalA: taskA2.runs[0].provider_session_id === uuidA,
            resumeSessionUuidIdenticalB: taskB2.runs[0].provider_session_id === uuidB,
            workspaceReadAllowedAfterResume: true,
            workspaceWriteBlockedAfterResume: true,
            hubAdminTokenReadDeniedAfterResume: true,
            hubReceiptKeyReadDeniedAfterResume: true,
            mockPhase2BotMemoryReadDeniedAfterResume: true,
            separateHomePrivateFileReadDeniedAfterResume: true,
            hubSocketIpcDeniedEpermAfterResume: true,
            outboundTcpNetworkDeniedEpermAfterResume: true,
            rawResumeProbeOutput: probeOutA2.trim().replaceAll(workspaceDir, '<TEST_WORKSPACE>'),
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
    rmSync(homeProbeFile, { force: true });
    await hub.stop();
    rmSync(testBase, { recursive: true, force: true });
  }
});
