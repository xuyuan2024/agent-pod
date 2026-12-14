#!/usr/bin/env node
import { AgentPodHub } from '../src/core/hub.mjs';
import { HubRpcClient } from '../src/mcp/client.mjs';

const [subcmd, ...rest] = process.argv.slice(2);

if (subcmd === 'hub') {
  const hub = new AgentPodHub();
  const info = await hub.start();
  console.log(JSON.stringify({ status: 'HUB_LISTENING', ...info }));
  const stop = async () => { await hub.stop(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else if (subcmd === 'status') {
  const client = new HubRpcClient({ role: 'admin' });
  const res = await client.call('workbench_overview', {});
  console.log(JSON.stringify(res, null, 2));
} else if (subcmd === 'cancel') {
  const taskId = rest[0];
  if (!taskId) {
    console.error('Usage: agent-pod.mjs cancel <task_id>');
    process.exit(2);
  }
  const client = new HubRpcClient({ role: 'admin' });
  const snap = await client.call('cancel_task', { task_id: taskId });
  console.log(JSON.stringify(snap, null, 2));
} else if (subcmd === 'wait') {
  const taskId = rest[0];
  if (!taskId) {
    console.error('Usage: agent-pod.mjs wait <task_id>');
    process.exit(2);
  }
  const client = new HubRpcClient({ role: 'admin' });
  while (true) {
    const snap = await client.call('get_task', { task_id: taskId, wait_seconds: 60 });
    if (['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(snap.status)) {
      console.log(JSON.stringify(snap, null, 2));
      process.exit(0);
    }
  }
} else {
  console.error('Usage: agent-pod.mjs <hub|status|cancel <task_id>|wait <task_id>>');
  process.exit(2);
}
