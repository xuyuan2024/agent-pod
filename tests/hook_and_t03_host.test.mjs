import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EVIDENCE_FILE = join(__dirname, '..', 'docs', 'evidence', 't02_t03_host_delivery.json');

const LS_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF = process.env.ANTIGRAVITY_CSRF_TOKEN;
const PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID;
const APP_DATA = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
const AGENTAPI = process.env.AGENTAPI_BIN || join(APP_DATA, 'bin', 'agentapi');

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

/**
 * Extracts only assistant/model response text from a parsed transcript step,
 * explicitly excluding user-input / request fields so prompt echoing can never produce a false positive.
 */
function extractAssistantText(node, depth = 0) {
  if (depth > 8 || node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    return node.map((item) => extractAssistantText(item, depth + 1)).join('\n');
  }
  if (typeof node === 'object') {
    const parts = [];
    for (const [k, v] of Object.entries(node)) {
      const kl = k.toLowerCase();
      if (kl.includes('user_input') || kl.includes('userinput') || kl === 'prompt' || kl === 'request') {
        continue;
      }
      if (
        kl === 'response' ||
        kl === 'text' ||
        kl === 'content' ||
        kl === 'message' ||
        kl === 'output' ||
        kl === 'assistant_response' ||
        kl === 'planner_response' ||
        kl === 'plannerresponse' ||
        kl === 'notify_user' ||
        kl === 'notifyuser' ||
        kl === 'parts' ||
        kl === 'items'
      ) {
        parts.push(extractAssistantText(v, depth + 1));
      }
    }
    return parts.join('\n');
  }
  return '';
}

function inspectTranscriptSinceLine(transcriptPath, startLineIndex, expectedComputedAnswer) {
  if (!existsSync(transcriptPath)) {
    return { totalLines: 0, newAssistantLines: 0, computedAnswerInAssistantStep: false };
  }
  const lines = readFileSync(transcriptPath, 'utf8').split('\n').filter((l) => l.trim());
  const slice = lines.slice(startLineIndex);
  let newAssistantLines = 0;
  let computedAnswerInAssistantStep = false;

  for (const raw of slice) {
    let step;
    try {
      step = JSON.parse(raw);
    } catch {
      continue;
    }
    const typeStr = String(step?.type || step?.role || step?.step_type || '').toLowerCase();
    const isUserStep =
      typeStr.includes('user') ||
      Boolean(step?.user_input) ||
      Boolean(step?.userInput);
    if (!isUserStep) {
      newAssistantLines += 1;
      const assistantText = extractAssistantText(step);
      if (assistantText.includes(expectedComputedAnswer)) {
        computedAnswerInAssistantStep = true;
      }
    }
  }
  return {
    totalLines: lines.length,
    newAssistantLines,
    computedAnswerInAssistantStep,
  };
}

test('T02 & T03 (Phase 1.2): Non-echo computed-math verification of plain send-message on IDLE, RUNNING, and ARCHIVED conversations', async (t) => {
  if (!LS_ADDR || !CSRF || !existsSync(AGENTAPI)) {
    t.skip('HOST_ENV_ABSENT: Requires active Antigravity Language Server environment to run empirical host probe');
    return;
  }

  let convId = null;
  const evidence = {
    timestamp: new Date().toISOString(),
    lsVersion: process.env.ANTIGRAVITY_LS_VERSION || 'unknown',
  };

  try {
    // 1. Create conversation with a multi-paragraph Turn 1 so we observe RUN_STATE_RUNNING reliably
    const createRes = await convRpc('CreateConversation', {
      projectId: PROJECT_ID,
      title: '[AgentPod-Test] T02/T03 Non-Echo Delivery Matrix',
      tags: ['agent-pod-autotest'],
      model: 'flash',
      prompt: [{ text: 'Write a 200-word explanation of how Write-Ahead Logging and checkpointing work in SQLite. Call no tools.' }],
    });
    assert.equal(createRes.status, 200);
    convId = (createRes.data?.conversation || createRes.data)?.id;
    assert.ok(convId, 'Must obtain created conversationId');

    const transcriptPath = join(APP_DATA, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

    let confirmedBusy = false;
    for (let i = 0; i < 40; i++) {
      const g = await convRpc('GetConversation', { conversationId: convId });
      const rs = (g.data?.conversation || g.data)?.state?.runState;
      if (rs === 'RUN_STATE_RUNNING') {
        confirmedBusy = true;
        break;
      }
      await sleep(60);
    }
    assert.equal(confirmedBusy, true, 'Must empirically observe RUN_STATE_RUNNING before executing T03 busy delivery probe');

    // Notice "437" NEVER appears anywhere in the sent prompt!
    const linesBeforeBusy = existsSync(transcriptPath)
      ? readFileSync(transcriptPath, 'utf8').split('\n').filter((l) => l.trim()).length
      : 0;

    const busySendRes = sendPlainAgentApi(
      convId,
      'Busy probe BUSY_P12: compute 19 multiplied by 23 and output the exact string ANS_BUSY_ followed immediately by that integer. Call no tools.'
    );
    assert.equal(busySendRes.code, 0);

    let settledAfterBusy = false;
    for (let i = 0; i < 160; i++) {
      const g = await convRpc('GetConversation', { conversationId: convId });
      const rs = (g.data?.conversation || g.data)?.state?.runState;
      if (rs === 'RUN_STATE_IDLE') {
        await sleep(900);
        const g2 = await convRpc('GetConversation', { conversationId: convId });
        if (((g2.data?.conversation || g2.data)?.state?.runState) === 'RUN_STATE_IDLE') {
          settledAfterBusy = true;
          break;
        }
      }
      await sleep(400);
    }
    assert.equal(settledAfterBusy, true, 'Conversation must settle back to RUN_STATE_IDLE');

    const busyCheck = inspectTranscriptSinceLine(transcriptPath, linesBeforeBusy, 'ANS_BUSY_437');
    evidence.T03_busy_delivery = {
      confirmedRunningAtSendTime: confirmedBusy,
      cliSendExitCode: busySendRes.code,
      computedAnswer437InAssistantStep: busyCheck.computedAnswerInAssistantStep,
    };
    assert.equal(busyCheck.computedAnswerInAssistantStep, true, 'Queued busy message must be evaluated by model to ANS_BUSY_437');

    // 2. T02 Idle Wakeup: compute 17 * 29 = 493 ("493" NEVER appears in the prompt!)
    const linesBeforeIdle = busyCheck.totalLines;
    const idleSendRes = sendPlainAgentApi(
      convId,
      'Idle probe IDLE_P12: compute 17 multiplied by 29 and output the exact string ANS_IDLE_ followed immediately by that integer. Call no tools.'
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
    await sleep(500);

    const idleCheck = inspectTranscriptSinceLine(transcriptPath, linesBeforeIdle, 'ANS_IDLE_493');
    evidence.T02_idle_wakeup = {
      observedRunningTransition: sawRunningOnIdle,
      newAssistantStepsAfterSend: idleCheck.newAssistantLines,
      computedAnswer493InAssistantStep: idleCheck.computedAnswerInAssistantStep,
    };
    assert.equal(idleCheck.computedAnswerInAssistantStep, true, 'Idle conversation MUST wake and compute ANS_IDLE_493 in assistant step');

    // 3. T03 Archived Conversation Delivery Behavior: compute 13 * 31 = 403 ("403" NEVER appears in the prompt!)
    const archUpdate = await convRpc('UpdateConversation', {
      conversationId: convId,
      annotations: { archived: true },
    });
    assert.equal(archUpdate.status, 200);

    const checkArch = await convRpc('GetConversation', { conversationId: convId });
    assert.equal((checkArch.data?.conversation || checkArch.data)?.annotations?.archived, true);

    const linesBeforeArch = idleCheck.totalLines;
    const archSendRes = sendPlainAgentApi(
      convId,
      'Archived probe ARCH_P12: compute 13 multiplied by 31 and output the exact string ANS_ARCH_ followed immediately by that integer. Call no tools.'
    );
    assert.equal(archSendRes.code, 0);

    let sawRunningOnArchived = false;
    for (let i = 0; i < 55; i++) {
      const g = await convRpc('GetConversation', { conversationId: convId });
      const rs = (g.data?.conversation || g.data)?.state?.runState;
      if (rs === 'RUN_STATE_RUNNING') sawRunningOnArchived = true;
      if (sawRunningOnArchived && rs === 'RUN_STATE_IDLE') break;
      await sleep(300);
    }
    await sleep(500);

    const afterArchState = await convRpc('GetConversation', { conversationId: convId });
    const archFlagAfter = (afterArchState.data?.conversation || afterArchState.data)?.annotations?.archived;
    const archCheck = inspectTranscriptSinceLine(transcriptPath, linesBeforeArch, 'ANS_ARCH_403');

    evidence.T03_archived_delivery = {
      cliSendExitCode: archSendRes.code,
      observedRunningTransition: sawRunningOnArchived,
      archivedFlagAfterDelivery: archFlagAfter,
      computedAnswer403InAssistantStep: archCheck.computedAnswerInAssistantStep,
      policyDecision:
        archCheck.computedAnswerInAssistantStep || sawRunningOnArchived
          ? 'AUTO_WAKEUP_MUST_STAY_DISABLED_BY_DEFAULT (archived conversations execute inference silently)'
          : 'ARCHIVED_IGNORED',
    };

    assert.equal(archFlagAfter, true, 'Archived annotation remains true even after background send-message');
    assert.equal(
      archCheck.computedAnswerInAssistantStep,
      true,
      'Host empirically wakes archived conversation and computes ANS_ARCH_403, proving auto-wakeup MUST stay OFF by default'
    );

    writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2) + '\n');
  } finally {
    if (convId) {
      await sleep(500);
      await convRpc('DeleteConversation', { conversationId: convId }).catch(() => {});
    }
  }
});
