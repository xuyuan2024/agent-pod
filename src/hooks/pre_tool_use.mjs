import { readFileSync } from 'node:fs';
import { HubRpcClient } from '../mcp/client.mjs';
import { computeTicketArgsHash } from '../core/crypto.mjs';

function extractAgentPodTarget(toolCall) {
  const name = toolCall?.name || '';
  const args = toolCall?.args || {};

  // Case 1: Lazy-loaded MCP wrapper `call_mcp_tool`
  if (name === 'call_mcp_tool') {
    if (args?.ServerName !== 'agent-pod_hub') return null;
    return {
      isWrapper: true,
      toolName: String(args?.ToolName || ''),
      innerArgs: args?.Arguments && typeof args.Arguments === 'object' && !Array.isArray(args.Arguments)
        ? args.Arguments
        : {},
    };
  }

  // Case 2: Eager / direct namespaced MCP tool call
  const prefixes = ['mcp_agent-pod_hub_', 'agent-pod_hub_', 'agent-pod_hub/'];
  for (const p of prefixes) {
    if (name.startsWith(p)) {
      return {
        isWrapper: false,
        toolName: name.slice(p.length),
        innerArgs: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
      };
    }
  }

  return null;
}

function classifyAgentPodAction(toolName, innerArgs) {
  if (toolName === 'pod_agents' || toolName === 'pod_workbench') {
    return { mutating: false };
  }
  if (toolName === 'pod_submit') {
    return { mutating: true, expectedAction: 'submit_task', targetResourceId: null };
  }
  if (toolName === 'pod_task') {
    const action = innerArgs?.action;
    if (action === 'status' || action === 'result') {
      return { mutating: false };
    }
    if (action === 'followup') {
      return {
        mutating: true,
        expectedAction: 'followup_task',
        targetResourceId: innerArgs?.task_id ? String(innerArgs.task_id) : '',
      };
    }
    if (action === 'cancel') {
      return {
        mutating: true,
        expectedAction: 'cancel_task',
        targetResourceId: innerArgs?.task_id ? String(innerArgs.task_id) : '',
      };
    }
    return { invalid: true, reason: `Unsupported pod_task action: ${String(action)}` };
  }
  if (toolName === 'pod_thread') {
    const action = innerArgs?.action;
    if (action === 'list' || action === 'get') {
      return { mutating: false };
    }
    if (action === 'create') {
      return { mutating: true, expectedAction: 'create_thread', targetResourceId: null };
    }
    return { invalid: true, reason: `Unsupported pod_thread action: ${String(action)}` };
  }
  // Default-deny any unrecognized or app-only tool invoked from model tool call
  return { invalid: true, reason: `Tool "${toolName}" is not permitted for direct LLM invocation` };
}

let stdinText = '';
try {
  stdinText = readFileSync(0, 'utf8');
} catch {}

let payload = {};
try {
  payload = JSON.parse(stdinText || '{}');
} catch {
  if (stdinText.includes('agent-pod_hub')) {
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'Malformed PreToolUse payload for agent-pod_hub' }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
  process.exit(0);
}

const target = extractAgentPodTarget(payload.toolCall);
if (!target) {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
  process.exit(0);
}

const classification = classifyAgentPodAction(target.toolName, target.innerArgs);
if (classification.invalid) {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: classification.reason }));
  process.exit(0);
}

if (!classification.mutating) {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
  process.exit(0);
}

const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
const toolCallId = typeof payload.toolCall?.id === 'string' ? payload.toolCall.id.trim() : '';

// Strict fail-closed requirement: never fabricate fallback IDs using Date.now()!
if (!conversationId || !toolCallId) {
  process.stdout.write(
    JSON.stringify({
      decision: 'deny',
      reason: 'Agent Pod requires trusted host conversationId and toolCall.id for mutating tool authorization.',
    })
  );
  process.exit(0);
}

if (classification.targetResourceId !== null && !classification.targetResourceId) {
  process.stdout.write(
    JSON.stringify({
      decision: 'deny',
      reason: `Agent Pod ${classification.expectedAction} requires a non-empty target task_id.`,
    })
  );
  process.exit(0);
}

try {
  const argsSha256 = computeTicketArgsHash(target.innerArgs);
  const client = new HubRpcClient({ role: 'hook' });
  const ticketRes = await client.call(
    'mint_ticket',
    {
      conversation_id: conversationId,
      tool_call_id: toolCallId,
      expected_action: classification.expectedAction,
      target_resource_id: classification.targetResourceId,
      args_sha256: argsSha256,
    },
    { timeoutMs: 3000 }
  );

  if (!ticketRes?.allow) {
    process.stdout.write(
      JSON.stringify({
        decision: 'deny',
        reason: ticketRes?.reason || 'Denied by Agent Pod ExecutionContext policy',
      })
    );
    process.exit(0);
  }

  const updatedInner = { ...target.innerArgs, _pod_ticket: ticketRes.ticket_id };
  const overwrite = target.isWrapper
    ? { Arguments: updatedInner }
    : updatedInner;

  process.stdout.write(
    JSON.stringify({
      decision: 'allow',
      overwrite,
    })
  );
} catch (err) {
  process.stdout.write(
    JSON.stringify({
      decision: 'deny',
      reason: String(err?.message || 'Agent Pod Hub unavailable for authorization check'),
    })
  );
}
