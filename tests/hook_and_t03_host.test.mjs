import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EVIDENCE_FILE = join(__dirname, '..', 'docs', 'evidence', 't02_t03_host_delivery.json');

const LS_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF = process.env.ANTIGRAVITY_CSRF_TOKEN;
const PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID;
const APP_DATA = process.env.ANTIGRAVITY_APP_DATA_DIR || '/Users/yang/.gemini/antigravity';
const AGENTAPI = '/Users/yang/.gemini/antigravity/bin/agentapi';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function convRpc(method, body) {
  const res = await fetch(`http://${LS_ADDR}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': CSRF,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, ok: res.ok, data: await res.json() };
}

function sendPlainAgentApi(convId, content) {
  try {
    const stdout = execFileSync(AGENTAPI, ['send-message', convId, content], {
      encoding: 'utf8',
      timeout: 10000,
    }).trim();
    return { code: 0, stdout: JSON.parse(stdout) };
  } catch (err) {
    return {
      code: err.status ?? 1,
      stderr: String(err.stderr || err.stdout || err.message).trim(),
    };
  }
}

test('T02 & T03 (Phase 0.1): Empirical plain send-message behavior on idle, genuinely RUNNING, and ARCHIVED conversations', async (t) => {
  if (!LS_ADDR || !CSRF || !existsSync(AGENTAPI)) {
    t.skip('INCONCLUSIVE: Not running inside an active Antigravity Language Server environment');
    return;
  }

  let convId = null;
  const evidence = { timestamp: new Date().toISOString(), lsVersion: process.env.ANTIGRAVITY_LS_VERSION || 'unknown' };

  try {
    // 1. Create conversation with a multi-sentence generation Turn 1 so we catch it genuinely in RUN_STATE_RUNNING!
    const createRes = await convRpc('CreateConversation', {
      projectId: PROJECT_ID,
      title: '[AgentPod-Test] T02/T03 Delivery Matrix',
      tags: ['agent-pod-autotest'],
      model: 'flash',
      prompt: [{ text: 'Write a 250-word explanation of how B-trees work in SQLite. Call no tools.' }],
    });
    assert.equal(createRes.status, 200);
    convId = (createRes.data?.conversation || createRes.data)?.id;
    assert.ok(convId, 'Must obtain created conversationId');

    // Wait until GetConversation explicitly confirms RUN_STATE_RUNNING
    let confirmedBusy = false;
    for (let i = 0; i < 30; i++) {
      const g = await convRpc('GetConversation', { conversationId: convId });
      const rs = (g.data?.conversation || g.data)?.state?.runState;
      if (rs === 'RUN_STATE_RUNNING') {
        confirmedBusy = true;
        break;
      }
      await sleep(80);
    }

    // Send plain `agentapi send-message` (NO --as-user!) WHILE confirmedBusy!
    let busySendRes = null;
    if (confirmedBusy) {
      busySendRes = sendPlainAgentApi(
        convId,
        'Busy-queue probe token BUSY_PROBE_991: once you finish the B-tree explanation, reply with token BUSY_ACK_991 and call no tools.'
      );
    }

    // Wait for conversation to settle to RUN_STATE_IDLE
    let settledAfterBusy = false;
    for (let i = 0; i < 90; i++) {
      const g = await convRpc('GetConversation', { conversationId: convId });
      const rs = (g.data?.conversation || g.data)?.state?.runState;
      if (rs === 'RUN_STATE_IDLE') {
        // Wait an extra 800ms to confirm it didn't just transition between queued turns
        await sleep(800);
        const g2 = await convRpc('GetConversation', { conversationId: convId });
        if (((g2.data?.conversation || g2.data)?.state?.runState) === 'RUN_STATE_IDLE') {
          settledAfterBusy = true;
          break;
        }
      }
      await sleep(400);
    }
    assert.equal(settledAfterBusy, true, 'Conversation must settle back to RUN_STATE_IDLE');

    const transcriptPath = join(APP_DATA, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    const transcriptAfterBusy = existsSync(transcriptPath) ? readFileSync(transcriptPath, 'utf8') : '';
    evidence.T03_busy_delivery = {
      confirmedRunningAtSendTime: confirmedBusy,
      cliSendExitCode: busySendRes?.code ?? null,
      probeTokenRecordedInTranscript: transcriptAfterBusy.includes('BUSY_PROBE_991'),
      modelProcessedBusyAck: transcriptAfterBusy.includes('BUSY_ACK_991'),
    };

    if (confirmedBusy) {
      assert.equal(busySendRes.code, 0, 'Plain send-message during RUN_STATE_RUNNING must not fail');
      assert.equal(
        evidence.T03_busy_delivery.probeTokenRecordedInTranscript,
        true,
        'Busy message payload must be recorded in target transcript'
      );
    }

    // 2. T02 Idle Wakeup with content verification in transcript!
    const idleSendRes = sendPlainAgentApi(
      convId,
      'Idle-wake probe token IDLE_PROBE_552: reply with exact token IDLE_ACK_552 and call no tools.'
    );
    assert.equal(idleSendRes.code, 0);

    let sawRunningOnIdle = false;
    for (let i = 0; i < 60; i++) {
      const g = await convRpc('GetConversation', { conversationId: convId });
      const rs = (g.data?.conversation || g.data)?.state?.runState;
      if (rs === 'RUN_STATE_RUNNING') sawRunningOnIdle = true;
      if (sawRunningOnIdle && rs === 'RUN_STATE_IDLE') break;
      await sleep(300);
    }
    await sleep(400);
    const transcriptAfterIdle = readFileSync(transcriptPath, 'utf8');
    evidence.T02_idle_wakeup = {
      observedRunningTransition: sawRunningOnIdle,
      probeTokenInTranscript: transcriptAfterIdle.includes('IDLE_PROBE_552'),
      modelRepliedWithIdleAck: transcriptAfterIdle.includes('IDLE_ACK_552'),
    };
    assert.equal(evidence.T02_idle_wakeup.probeTokenInTranscript, true);
    assert.equal(evidence.T02_idle_wakeup.modelRepliedWithIdleAck, true, 'Target model must actually consume message and emit IDLE_ACK_552');

    // 3. T03 Archived Conversation Delivery Behavior (using plain send-message, NOT rejected --as-user!)
    const archUpdate = await convRpc('UpdateConversation', {
      conversationId: convId,
      annotations: { archived: true },
    });
    assert.equal(archUpdate.status, 200);

    const checkArch = await convRpc('GetConversation', { conversationId: convId });
    assert.equal((checkArch.data?.conversation || checkArch.data)?.annotations?.archived, true);

    const archSendRes = sendPlainAgentApi(
      convId,
      'Archived-wake probe token ARCH_PROBE_334: reply with ARCH_ACK_334 and call no tools.'
    );
    let sawRunningOnArchived = false;
    for (let i = 0; i < 50; i++) {
      const g = await convRpc('GetConversation', { conversationId: convId });
      const rs = (g.data?.conversation || g.data)?.state?.runState;
      if (rs === 'RUN_STATE_RUNNING') sawRunningOnArchived = true;
      if (sawRunningOnArchived && rs === 'RUN_STATE_IDLE') break;
      await sleep(300);
    }
    await sleep(400);
    const afterArchState = await convRpc('GetConversation', { conversationId: convId });
    const transcriptAfterArch = readFileSync(transcriptPath, 'utf8');

    evidence.T03_archived_delivery = {
      cliSendExitCode: archSendRes.code,
      observedRunningTransition: sawRunningOnArchived,
      archivedFlagAfterDelivery: (afterArchState.data?.conversation || afterArchState.data)?.annotations?.archived,
      modelRepliedWithArchAck: transcriptAfterArch.includes('ARCH_ACK_334'),
    };

    writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2) + '\n');
  } finally {
    if (convId) {
      await sleep(500);
      await convRpc('DeleteConversation', { conversationId: convId }).catch(() => {});
    }
  }
});
