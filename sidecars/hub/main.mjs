import { AgentPodHub } from '../../src/core/hub.mjs';

const hub = new AgentPodHub();

try {
  const info = await hub.start();
  console.log(`[agent-pod-hub] listening on ${info.socketPath} (pid=${info.pid}, boot=${info.bootId})`);
} catch (err) {
  if (err?.code === 'HUB_ALREADY_RUNNING') {
    console.log(`[agent-pod-hub] active instance already holds lock; exiting standby process.`);
    process.exit(0);
  }
  console.error('[agent-pod-hub] fatal startup error:', err);
  process.exit(1);
}

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await hub.stop();
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGBREAK', shutdown);
