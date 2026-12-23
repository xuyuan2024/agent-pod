import { resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { HubRpcClient } from '../mcp/client.mjs';
import { computeTicketArgsHash } from '../core/crypto.mjs';
import { pathCompareKey } from '../core/platform.mjs';

function extractAgentPodTarget(toolCall) {
  const name = toolCall?.name || '';
  const args = toolCall?.args || {};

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
  if (toolName === 'pod_agents') {
    return { requiresTicket: false };
  }
  if (toolName === 'pod_workbench') {
    const action = innerArgs?.action || 'overview';
    if (action === 'overview') {
      return { requiresTicket: true, expectedAction: 'workbench_overview', targetResourceId: null };
    }
    return {
      invalid: true,
      reason: `pod_workbench is strictly read-only ("overview"); use pod_bot_manage for inbox actions (got: ${String(action)})`,
    };
  }
  if (toolName === 'pod_submit') {
    return { requiresTicket: true, expectedAction: 'submit_task', targetResourceId: null };
  }
  if (toolName === 'pod_task') {
    const action = innerArgs?.action;
    const taskId = innerArgs?.task_id ? String(innerArgs.task_id) : '';
    if (action === 'status' || action === 'result') {
      return { requiresTicket: true, expectedAction: 'read_task', targetResourceId: taskId };
    }
    if (action === 'queue_followup') {
      return { requiresTicket: true, expectedAction: 'queue_followup_task', targetResourceId: taskId };
    }
    if (action === 'followup') {
      return { requiresTicket: true, expectedAction: 'followup_task', targetResourceId: taskId };
    }
    if (action === 'cancel') {
      return { requiresTicket: true, expectedAction: 'cancel_task', targetResourceId: taskId };
    }
    return { invalid: true, reason: `Unsupported pod_task action: ${String(action)}` };
  }
  if (toolName === 'pod_thread') {
    const action = innerArgs?.action;
    if (action === 'list') {
      return { requiresTicket: true, expectedAction: 'list_threads', targetResourceId: null };
    }
    if (action === 'get') {
      return {
        requiresTicket: true,
        expectedAction: 'read_thread',
        targetResourceId: innerArgs?.thread_id ? String(innerArgs.thread_id) : '',
      };
    }
    if (action === 'create') {
      return { requiresTicket: true, expectedAction: 'create_thread', targetResourceId: null };
    }
    return { invalid: true, reason: `Unsupported pod_thread action: ${String(action)}` };
  }
  if (toolName === 'pod_bot_manage') {
    const action = innerArgs?.action;
    const botTarget = innerArgs?.bot_id
      ? String(innerArgs.bot_id)
      : (innerArgs?.slug ? String(innerArgs.slug) : '');
    const itemTarget = innerArgs?.item_id ? String(innerArgs.item_id) : '';

    if (action === 'list') return { requiresTicket: true, expectedAction: 'bot_list', targetResourceId: null };
    if (action === 'get') return { requiresTicket: true, expectedAction: 'bot_get', targetResourceId: botTarget };
    if (action === 'create') return { requiresTicket: true, expectedAction: 'bot_create', targetResourceId: null };
    if (action === 'update') return { requiresTicket: true, expectedAction: 'bot_update', targetResourceId: botTarget };
    if (action === 'memory_append') return { requiresTicket: true, expectedAction: 'bot_memory_append', targetResourceId: botTarget };
    if (action === 'memory_forget') return { requiresTicket: true, expectedAction: 'bot_memory_forget', targetResourceId: botTarget };
    if (action === 'memory_revisions') return { requiresTicket: true, expectedAction: 'bot_memory_revisions', targetResourceId: botTarget };
    if (action === 'memory_undo') return { requiresTicket: true, expectedAction: 'bot_memory_undo', targetResourceId: botTarget };
    if (action === 'item_list') return { requiresTicket: true, expectedAction: 'item_list', targetResourceId: null };
    if (action === 'item_add') return { requiresTicket: true, expectedAction: 'item_add', targetResourceId: null };
    if (action === 'item_update' || action === 'item_complete') {
      return { requiresTicket: true, expectedAction: 'item_update', targetResourceId: itemTarget };
    }
    if (action === 'item_delete') return { requiresTicket: true, expectedAction: 'item_delete', targetResourceId: itemTarget };
    if (action === 'inbox_list') return { requiresTicket: true, expectedAction: 'inbox_list', targetResourceId: null };
    if (action === 'inbox_mark_read') {
      return {
        requiresTicket: true,
        expectedAction: 'inbox_mark_read',
        targetResourceId: innerArgs?.all ? null : (innerArgs?.inbox_id ? String(innerArgs.inbox_id) : ''),
      };
    }
    if (action === 'inbox_ack_all') return { requiresTicket: true, expectedAction: 'inbox_mark_read', targetResourceId: null };
    if (action === 'ask_audit') return { requiresTicket: true, expectedAction: 'bot_ask_audit_list', targetResourceId: null };
    return { invalid: true, reason: `Unsupported pod_bot_manage action: ${String(action)}` };
  }
  if (toolName === 'pod_bot_ask') {
    const targetId = innerArgs?.target_bot_id
      ? String(innerArgs.target_bot_id)
      : (innerArgs?.target_slug ? String(innerArgs.target_slug) : '');
    return { requiresTicket: true, expectedAction: 'bot_ask', targetResourceId: targetId };
  }
  if (toolName === 'pod_schedule_manage') {
    const action = innerArgs?.action;
    if (!['list', 'get', 'create', 'update', 'pause', 'resume', 'delete', 'run_now', 'runs', 'checks_list'].includes(action)) {
      return { invalid: true, reason: `Unsupported pod_schedule_manage action: ${String(action)}` };
    }
    const unbound = ['list', 'create', 'checks_list'].includes(action);
    return {
      requiresTicket: true,
      expectedAction: action === 'checks_list' ? 'check_list' : `schedule_${action}`,
      targetResourceId: unbound ? null : String(innerArgs.schedule_id || ''),
    };
  }
  if (toolName === 'pod_group_manage') {
    const action = innerArgs?.action;
    const groupTarget = innerArgs?.group_id
      ? String(innerArgs.group_id)
      : (innerArgs?.slug ? String(innerArgs.slug) : '');
    if (action === 'list') return { requiresTicket: true, expectedAction: 'group_list', targetResourceId: null };
    if (action === 'get') return { requiresTicket: true, expectedAction: 'group_get', targetResourceId: groupTarget };
    if (action === 'create') return { requiresTicket: true, expectedAction: 'group_create', targetResourceId: null };
    if (action === 'update') return { requiresTicket: true, expectedAction: 'group_update', targetResourceId: groupTarget };
    if (action === 'add_member') return { requiresTicket: true, expectedAction: 'group_add_member', targetResourceId: groupTarget };
    if (action === 'remove_member') return { requiresTicket: true, expectedAction: 'group_remove_member', targetResourceId: groupTarget };
    if (action === 'memory_append') return { requiresTicket: true, expectedAction: 'group_memory_append', targetResourceId: groupTarget };
    if (action === 'memory_forget') return { requiresTicket: true, expectedAction: 'group_memory_forget', targetResourceId: groupTarget };
    if (action === 'memory_revisions') return { requiresTicket: true, expectedAction: 'group_memory_revisions', targetResourceId: groupTarget };
    if (action === 'memory_undo') return { requiresTicket: true, expectedAction: 'group_memory_undo', targetResourceId: groupTarget };
    return { invalid: true, reason: `Unsupported pod_group_manage action: ${String(action)}` };
  }
  if (toolName === 'pod_send') {
    const sendTarget = innerArgs?.thread_id
      ? String(innerArgs.thread_id)
      : (innerArgs?.group_id ? String(innerArgs.group_id) : (innerArgs?.group_slug ? String(innerArgs.group_slug) : ''));
    return { requiresTicket: true, expectedAction: 'group_send', targetResourceId: sendTarget };
  }
  return { invalid: true, reason: `Tool "${toolName}" is not permitted for direct LLM invocation` };
}

function normalizeHostWorkspaceRoot(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  if (!value) return '';
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value.replace(/^file:\/\/\/([a-zA-Z])%3[aA](?=\/|$)/, 'file:///$1:'));
    } catch {
      return '';
    }
  }
  return resolve(value);
}

let stdinText = '';
try {
  stdinText = await text(process.stdin);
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

if (!classification.requiresTicket) {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
  process.exit(0);
}

const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
const toolCallId = typeof payload.toolCall?.id === 'string' ? payload.toolCall.id.trim() : '';

// Extract trusted host-injected workspace roots from Antigravity PreToolUse payload (workspacePaths + cwd).
// These cannot be forged by MCP/LLM arguments!
const seenWorkspaceKeys = new Set();
const trustedWorkspaceRoots = [];
const addTrustedWorkspaceRoot = (raw) => {
  const normalized = normalizeHostWorkspaceRoot(raw);
  if (!normalized) return;
  const key = pathCompareKey(normalized);
  if (seenWorkspaceKeys.has(key)) return;
  seenWorkspaceKeys.add(key);
  trustedWorkspaceRoots.push(normalized);
};
if (Array.isArray(payload.workspacePaths)) {
  for (const p of payload.workspacePaths) {
    addTrustedWorkspaceRoot(p);
  }
}
addTrustedWorkspaceRoot(payload.cwd);

if (!conversationId || !toolCallId) {
  process.stdout.write(
    JSON.stringify({
      decision: 'deny',
      reason: 'Agent Pod requires trusted host conversationId and toolCall.id for authorization.',
    })
  );
  process.exit(0);
}

if (classification.targetResourceId !== null && !classification.targetResourceId) {
  process.stdout.write(
    JSON.stringify({
      decision: 'deny',
      reason: `Agent Pod ${classification.expectedAction} requires a non-empty target resource ID.`,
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
      trusted_workspace_roots: trustedWorkspaceRoots,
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

  const updatedInner = {
    ...target.innerArgs,
    _pod_ticket: ticketRes.ticket_id,
    _pod_tool_call_id: toolCallId,
  };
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
