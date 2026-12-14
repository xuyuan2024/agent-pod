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
} else if (subcmd === 'workspaces') {
  const action = rest[0] || 'list';
  const client = new HubRpcClient({ role: 'admin' });
  if (action === 'list') {
    const res = await client.call('list_trusted_workspaces', {});
    console.log(JSON.stringify(res, null, 2));
  } else if (action === 'add' && rest[1]) {
    const res = await client.call('add_trusted_workspace', { path: rest[1] });
    console.log(JSON.stringify(res, null, 2));
  } else if (action === 'remove' && rest[1]) {
    const res = await client.call('remove_trusted_workspace', { path: rest[1] });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('Usage: agent-pod.mjs workspaces <list|add <dir>|remove <dir>>');
    process.exit(2);
  }
} else if (subcmd === 'bots') {
  const action = rest[0] || 'list';
  const client = new HubRpcClient({ role: 'admin' });
  if (action === 'list') {
    const res = await client.call('bot_list', { include_archived: true });
    console.log(JSON.stringify(res, null, 2));
  } else if (action === 'grant-user-sections' && rest[1]) {
    const target = rest[1];
    const sections = rest.slice(2);
    const payload = target.startsWith('bot_')
      ? { bot_id: target, sections }
      : { slug: target, sections };
    const res = await client.call('bot_grant_user_sections', payload);
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('Usage: agent-pod.mjs bots <list|grant-user-sections <bot_id|slug> [sections...]>');
    process.exit(2);
  }
} else if (subcmd === 'groups') {
  const action = rest[0] || 'list';
  const client = new HubRpcClient({ role: 'admin' });
  if (action === 'list') {
    const res = await client.call('group_list', { include_archived: true });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('Usage: agent-pod.mjs groups <list>');
    process.exit(2);
  }
} else if (subcmd === 'user-md') {
  const action = rest[0] || 'show';
  const client = new HubRpcClient({ role: 'admin' });
  if (action === 'show') {
    const res = await client.call('user_md_get', {});
    console.log(JSON.stringify(res, null, 2));
  } else if (action === 'set-section' && rest[1]) {
    const section = rest[1];
    const content = rest.slice(2).join(' ');
    const res = await client.call('user_md_set_section', { section, content });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('Usage: agent-pod.mjs user-md <show|set-section <section> <content...>>');
    process.exit(2);
  }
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
  console.error('Usage: agent-pod.mjs <hub|status|workspaces|bots|groups|user-md|cancel <task_id>|wait <task_id>>');
  process.exit(2);
}
