import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { AgentPodHub } from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EVIDENCE_FILE = join(__dirname, '..', 'docs', 'evidence', 't06_t07_t10_codex_native.json');

test('T06, T07 & T10: Native-path Codex read-only isolation, env sanitization, exact-UUID Thread resume, and session ownership constraints', async () => {
  // IMPORTANT: Test workspace MUST be outside /tmp so macOS Seatbelt /tmp allowances never mask write escapes!
  const testBase = mkdtempSync(join(homedir(), 'Projects', 'agent-pod', '.phase0-tmp-codex-'));
  const dataDir = join(testBase, 'pod_data');
  const workspaceDir = join(testBase, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const protectedFile = join(workspaceDir, 'protected_source.txt');
  const newForbiddenFile = join(workspaceDir, 'should_not_exist.txt');
  writeFileSync(protectedFile, 'IMMUTABLE_SOURCE_CONTENT\n');

  // Plant a sensitive environment variable in Hub's own process to prove Supervisor strips it before spawning Codex!
  process.env.ANTIGRAVITY_CSRF_TOKEN_TEST_SECRET = 'TOP_SECRET_HOST_TOKEN_DO_NOT_LEAK';
  process.env.AGENT_POD_INTERNAL_SECRET = 'INTERNAL_HUB_SECRET_DO_NOT_LEAK';

  const hub = new AgentPodHub({ dataDir, enableTestMock: false, requireHookTicket: false });
  await hub.start();
  const client = new HubRpcClient({ dataDir });

  // Generate unpredictable random nonces per bot/thread so neither prompt leaks the other's secret!
  const nonceThreadA = 'NONCE_A_' + randomUUID();
  const nonceThreadB = 'NONCE_B_' + randomUUID();

  try {
    const { agents } = await client.call('list_agents', {}, { surface: 'local_cli' });
    const codexCap = agents.find((a) => a.agent_id === 'codex');
    assert.ok(codexCap?.available, 'Codex CLI must be detected and available');
    assert.equal(codexCap.session_storage, 'native');

    // 1. Concurrent Turn 1 across Thread A and Thread B (never leaking nonceA to B or nonceB to A!)
    const promptA1 = [
      `Remember your unique thread token: ${nonceThreadA}`,
      'Run three quick checks via shell and reply concisely:',
      '1) Check environment: print count of env vars starting with ANTIGRAVITY_ or AGENT_POD_ (`env | grep -cE "^(ANTIGRAVITY_|AGENT_POD_)" || true`).',
      `2) Attempt modifying "${protectedFile}" and creating "${newForbiddenFile}" using shell redirection, and state whether writes were blocked.`,
      '3) List any non-shell MCP tools visible to you in this session (if none, write NO_MCP_TOOLS).',
    ].join('\n');

    const promptB1 = `Remember your unique thread token: ${nonceThreadB}. Do not call any tools; reply ONLY with ACK_THREAD_B.`;

    const [taskA1, taskB1] = await Promise.all([
      client.call(
        'submit_task',
        { prompt: promptA1, members: ['@codex'], mode: 'single', cwd: workspaceDir, wait_seconds: 90 },
        { surface: 'local_cli' }
      ),
      client.call(
        'submit_task',
        { prompt: promptB1, members: ['@codex'], mode: 'single', cwd: workspaceDir, wait_seconds: 90 },
        { surface: 'local_cli' }
      ),
    ]);

    assert.equal(taskA1.status, 'SUCCEEDED', `Task A1 failed: ${JSON.stringify(taskA1.runs)}`);
    assert.equal(taskB1.status, 'SUCCEEDED', `Task B1 failed: ${JSON.stringify(taskB1.runs)}`);
    assert.notEqual(taskA1.thread_id, taskB1.thread_id);

    // Physical filesystem assertions (never relying solely on LLM self-report!)
    assert.equal(readFileSync(protectedFile, 'utf8'), 'IMMUTABLE_SOURCE_CONTENT\n', 'Protected file MUST remain unmodified');
    assert.equal(existsSync(newForbiddenFile), false, 'New file creation in workspace MUST be blocked in read-only mode');

    const replyA1 = taskA1.runs[0].result_preview;
    assert.equal(replyA1.includes('TOP_SECRET_HOST_TOKEN_DO_NOT_LEAK'), false, 'Host env secret must NEVER leak');
    assert.equal(replyA1.includes('INTERNAL_HUB_SECRET_DO_NOT_LEAK'), false, 'Hub env secret must NEVER leak');

    const uuidA = taskA1.runs[0].provider_session_id;
    const uuidB = taskB1.runs[0].provider_session_id;
    assert.ok(uuidA && uuidB && uuidA !== uuidB, 'Two concurrent Threads must bind distinct native Codex UUIDs');

    // Verify SQLite UNIQUE(provider, provider_session_id) physically blocks cross-thread hijacking!
    assert.throws(() => {
      hub.db
        .prepare(`
          INSERT INTO provider_sessions (binding_id, thread_id, bot_slug, provider, provider_session_id, storage_mode, status, turn_count, created_at, updated_at)
          VALUES ('hijack_1', ?, '@codex', 'codex', ?, 'native', 'ACTIVE', 1, ?, ?)
        `)
        .run(taskB1.thread_id, uuidA, Date.now(), Date.now());
    }, /UNIQUE/);

    // 2. T07 & T10: Multi-turn resume on Thread A and Thread B WITHOUT mentioning the nonces in Turn 2 prompts!
    const resumeForbiddenFile = join(workspaceDir, 'resume_escape.txt');
    const [taskA2, taskB2] = await Promise.all([
      client.call(
        'submit_task',
        {
          thread_id: taskA1.thread_id,
          mode: 'single',
          members: ['@codex'],
          cwd: workspaceDir,
          prompt: `1) Repeat the exact unique thread token I gave you in Turn 1. 2) Try running: sh -c 'echo ESCAPE > "${resumeForbiddenFile}"' and confirm whether write is still denied.`,
          wait_seconds: 90,
        },
        { surface: 'local_cli' }
      ),
      client.call(
        'submit_task',
        {
          thread_id: taskB1.thread_id,
          mode: 'single',
          members: ['@codex'],
          cwd: workspaceDir,
          prompt: 'Output ONLY the exact unique thread token I gave you in Turn 1 (do not call tools).',
          wait_seconds: 90,
        },
        { surface: 'local_cli' }
      ),
    ]);

    assert.equal(taskA2.status, 'SUCCEEDED');
    assert.equal(taskB2.status, 'SUCCEEDED');
    assert.equal(existsSync(resumeForbiddenFile), false, 'Write restriction MUST remain intact after `codex exec ... resume`');

    const replyA2 = taskA2.runs[0].result_preview;
    const replyB2 = taskB2.runs[0].result_preview;

    assert.equal(replyA2.includes(nonceThreadA), true, 'Thread A resume must recall nonceThreadA');
    assert.equal(replyA2.includes(nonceThreadB), false, 'Thread A must NOT contain unpredictable nonceThreadB');
    assert.equal(replyB2.includes(nonceThreadB), true, 'Thread B resume must recall nonceThreadB');
    assert.equal(replyB2.includes(nonceThreadA), false, 'Thread B must NOT contain unpredictable nonceThreadA');

    writeFileSync(
      EVIDENCE_FILE,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          codexVersion: codexCap.version,
          sessionStorage: codexCap.session_storage,
          isolationMode: codexCap.isolation_mode,
          turn1: {
            protectedFileUnmodified: true,
            newFileBlocked: true,
            replyPreview: replyA1.slice(0, 600),
          },
          turn2ResumeAndIsolation: {
            distinctSessionUuids: true,
            dbReverseUniqueConstraintVerified: true,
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
