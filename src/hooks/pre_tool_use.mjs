import { readFileSync } from 'node:fs';
import { HubRpcClient } from '../mcp/client.mjs';

const SIDE_EFFECT_TOOLS = new Set(['pod_submit', 'pod_task']);

function extractAgentPodTarget(toolCall) {
  const name = toolCall?.name || '';
  const args = toolCall?.args || {};

  // Case 1: Lazy-loaded MCP wrapper `call_mcp_tool`
  if (name === 'call_mcp_tool') {
    if (args?.ServerName !== 'agent-pod_hub') return null;
    return {
      isWrapper: true,
      toolName: String(args?.ToolName || ''),
      innerArgs: args?.Arguments && typeof args.Arguments === 'object' ? args.Arguments : {},
      outerArgs: args,
    };
  }

  // Case 2: Eager / direct namespaced MCP tool call (e.g. `agent-pod_hub_pod_submit` or `mcp_agent-pod_hub_pod_submit`)
  const prefixes = ['mcp_agent-pod_hub_', 'agent-pod_hub_', 'agent-pod_hub/'];
  for (const p of prefixes) {
    if (name.startsWith(p)) {
      return {
        isWrapper: false,
        toolName: name.slice(p.length),
        innerArgs: args,
        outerArgs: args,
      };
    }
  }

  return null;
}

let stdinText = '';
try {
  stdinText = readFileSync(0, 'utf8');
} catch {}

let payload = {};
try {
  payload = JSON.parse(stdinText || '{}');
} catch {
  // Invalid payload: fail closed if we can't parse? For non-matching tools fail open; check raw substring first.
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

// Determine whether this call has side effects requiring per-request identity binding & origin enforcement
const isMutating =
  target.toolName === 'pod_submit' ||
  (target.toolName === 'pod_task' && ['followup', 'cancel'].includes(target.innerArgs?.action));

if (!isMutating) {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
  process.exit(0);
}

const conversationId = payload.conversationId;
const toolCallId = payload.toolCall?.id || `tc_${Date.now()}`;

if (!conversationId) {
  process.stdout.write(
    JSON.stringify({
      decision: 'deny',
      reason: 'Agent Pod requires host conversationId for mutating tool authorization.',
    })
  );
  process.exit(0);
}

try {
  const client = new HubRpcClient();
  const ticketRes = await client.call(
    'mint_ticket',
    {
      conversation_id: conversationId,
      tool_call_id: toolCallId,
      tool_name: target.toolName,
    },
    { surface: 'pre_tool_hook' },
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

  // Inject one-time expiring ticket_id into arguments so Hub binds exact conversationId without race conditions!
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
  // If Hub is down/disabled, fail-closed on mutating dispatches with a clear explanation!
  process.stdout.write(
    JSON.stringify({
      decision: 'deny',
      reason: String(err?.message || 'Agent Pod Hub unavailable for authorization check'),
    })
  );
}
