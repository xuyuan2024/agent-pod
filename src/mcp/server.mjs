import readline from 'node:readline';
import { HubRpcClient } from './client.mjs';
import { TASK_CARD_URI, renderTaskCardHtml } from './ui/task_card.mjs';
import { WORKBENCH_URI, renderWorkbenchHtml } from './ui/workbench.mjs';

const hubClient = new HubRpcClient();

const TOOLS = [
  {
    name: 'pod_agents',
    title: 'List Agent Pod Engines',
    description: 'Lists local CLI engines (e.g. codex) with their verified isolation mode, native session storage status, and capabilities.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'pod_submit',
    title: 'Submit Async Consultation or Advisor Task',
    description: 'Submits a read-only consultation or code/architecture review to external advisor(s) (default ["@codex"]). Uses bounded fast-wait (default 45s, max 90s) and returns task_id immediately if still running.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Self-contained review or consultation question.' },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: 'Advisor Bot slugs to consult (default: ["@codex"]).',
        },
        mode: {
          type: 'string',
          enum: ['independent', 'single'],
          description: '"independent" starts a clean isolated session for unbiased audit; "single" continues or starts a stateful Thread session.',
        },
        thread_id: { type: 'string', description: 'Optional logical Thread ID to continue.' },
        title: { type: 'string', description: 'Optional short title when creating a new Thread.' },
        cwd: { type: 'string', description: 'Absolute workspace directory for read-only inspection.' },
        idempotency_key: { type: 'string', description: 'Optional client idempotency key preventing duplicate runs.' },
        wait_seconds: { type: 'number', description: 'Seconds to wait inline before returning RUNNING (0..90, default 45).' },
        ephemeral: { type: 'boolean', description: 'If true, avoids persisting underlying provider session file.' },
      },
      required: ['prompt'],
    },
    _meta: {
      ui: { resourceUri: TASK_CARD_URI, visibility: ['model', 'app'] },
    },
  },
  {
    name: 'pod_task',
    title: 'Inspect, Read, Follow Up, or Cancel Task',
    description: 'Queries async task progress ("status"), reads results or paginated full output ("result"), sends a multi-turn follow-up on the task thread ("followup"), or cancels running processes ("cancel").',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'result', 'followup', 'cancel'] },
        task_id: { type: 'string' },
        run_id: { type: 'string', description: 'Optional specific TaskRun ID for paginated full text read.' },
        offset: { type: 'number', description: 'Character offset when reading paginated full output.' },
        prompt: { type: 'string', description: 'Follow-up prompt when action="followup".' },
        wait_seconds: { type: 'number', description: 'Optional wait time in seconds (0..90) when polling status/result or followup.' },
        idempotency_key: { type: 'string' },
      },
      required: ['action', 'task_id'],
    },
    _meta: {
      ui: { resourceUri: TASK_CARD_URI, visibility: ['model', 'app'] },
    },
  },
  {
    name: 'pod_thread',
    title: 'Manage Logical Threads',
    description: 'Creates, lists, or inspects logical Agent Pod Threads and their bound Provider Sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'create'] },
        thread_id: { type: 'string' },
        title: { type: 'string' },
        limit: { type: 'number' },
        offset: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'pod_workbench',
    title: 'Agent Pod Workbench',
    description: 'Opens the Agent Pod Workbench in the right-hand Aux Pane or Global view and returns current Hub, task, and thread summary.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { resourceUri: WORKBENCH_URI, visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Agent Pod' },
          { type: 'global', title: 'Agent Pod' },
        ],
      },
    },
  },
  // App-only tools (hidden from LLM tool list, strictly read-only or single-task cancel!)
  {
    name: 'pod_app_poll_task',
    title: 'Poll Task Snapshot (App Only)',
    description: 'Internal MCP App tool to poll task progress.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pod_app_read_page',
    title: 'Read Run Output Page (App Only)',
    description: 'Internal MCP App tool to paginate large outputs safely below 1 MiB.',
    inputSchema: {
      type: 'object',
      properties: { run_id: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } },
      required: ['run_id'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pod_app_cancel_task',
    title: 'Cancel Task (App Only)',
    description: 'Internal MCP App tool to cancel an active task.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pod_app_overview',
    title: 'Workbench Overview (App Only)',
    description: 'Internal MCP App tool to load workbench overview.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
];

function sendJsonRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleToolCall(name, args) {
  const isAppOnly = name.startsWith('pod_app_');
  const meta = {
    surface: isAppOnly ? 'app_ui' : 'mcp_model',
    ticketId: typeof args?._pod_ticket === 'string' ? args._pod_ticket : null,
  };

  switch (name) {
    case 'pod_agents':
      return await hubClient.call('list_agents', {}, meta);

    case 'pod_submit':
      return await hubClient.call('submit_task', args, meta);

    case 'pod_task': {
      const action = args.action;
      if (action === 'cancel') {
        return await hubClient.call('cancel_task', { task_id: args.task_id }, meta);
      }
      if (action === 'followup') {
        if (!args.prompt) throw new Error('pod_task(action="followup") requires prompt');
        const snap = await hubClient.call('get_task', { task_id: args.task_id }, meta);
        const members = [...new Set((snap.runs || []).map((r) => r.bot_slug))];
        return await hubClient.call(
          'submit_task',
          {
            prompt: args.prompt,
            thread_id: snap.thread_id,
            mode: 'single',
            members: members.length > 0 ? members : ['@codex'],
            wait_seconds: args.wait_seconds ?? 45,
            idempotency_key: args.idempotency_key,
            _pod_ticket: args._pod_ticket,
          },
          meta
        );
      }
      if (action === 'result' && args.run_id) {
        return await hubClient.call(
          'get_run_page',
          { run_id: args.run_id, offset: args.offset || 0, limit: 24000 },
          meta
        );
      }
      return await hubClient.call(
        'get_task',
        {
          task_id: args.task_id,
          wait_seconds: args.wait_seconds || 0,
          preview_chars: action === 'result' ? 16000 : 3000,
        },
        meta
      );
    }

    case 'pod_thread': {
      if (args.action === 'create') {
        return await hubClient.call('create_thread', { title: args.title }, meta);
      }
      if (args.action === 'get') {
        return await hubClient.call(
          'get_thread',
          { thread_id: args.thread_id, limit: args.limit || 30, offset: args.offset || 0 },
          meta
        );
      }
      return await hubClient.call('list_threads', { limit: args.limit || 20 }, meta);
    }

    case 'pod_workbench':
    case 'pod_app_overview':
      return await hubClient.call('workbench_overview', {}, meta);

    case 'pod_app_poll_task':
      return await hubClient.call('get_task', { task_id: args.task_id, preview_chars: 3000 }, meta);

    case 'pod_app_read_page':
      return await hubClient.call(
        'get_run_page',
        { run_id: args.run_id, offset: args.offset || 0, limit: args.limit || 16000 },
        meta
      );

    case 'pod_app_cancel_task':
      return await hubClient.call('cancel_task', { task_id: args.task_id }, meta);

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === 'initialize') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'agent-pod-hub', version: '0.1.0' },
      },
    });
    return;
  }

  if (!('id' in msg)) {
    return;
  }

  if (msg.method === 'tools/list') {
    sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    return;
  }

  if (msg.method === 'resources/list') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        resources: [
          {
            uri: TASK_CARD_URI,
            name: 'Agent Pod Task Execution Card',
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { prefersBorder: true } },
          },
          {
            uri: WORKBENCH_URI,
            name: 'Agent Pod Workbench',
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'resources/read') {
    const uri = msg.params?.uri;
    if (uri !== TASK_CARD_URI && uri !== WORKBENCH_URI) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: `Unknown UI resource URI: ${uri}` },
      });
      return;
    }
    const html = uri === WORKBENCH_URI ? renderWorkbenchHtml() : renderTaskCardHtml();
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: html }],
      },
    });
    return;
  }

  if (msg.method === 'tools/call') {
    try {
      const data = await handleToolCall(msg.params?.name, msg.params?.arguments || {});
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        },
      });
    } catch (err) {
      const errPayload = {
        error: String(err?.message || err),
        code: err?.code || 'TOOL_ERROR',
      };
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(errPayload, null, 2) }],
          structuredContent: errPayload,
        },
      });
    }
    return;
  }

  sendJsonRpc({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  });
});
