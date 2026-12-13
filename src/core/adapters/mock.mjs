/**
 * Deterministic local test adapter (ONLY enabled in automated test runs).
 * Never registered in production Sidecar Hub unless AGENT_POD_ENABLE_TEST_MOCK=1.
 */
export class MockAdapter {
  id = 'mock';
  displayName = 'Deterministic Test Mock Engine';

  getCapabilities() {
    return {
      agent_id: 'mock',
      available: true,
      binary_path: process.execPath,
      version: process.version,
      session_storage: 'native',
      supports_resume: true,
      supports_ephemeral: true,
      supports_progress_events: true,
      supports_readonly_sandbox: true,
      supports_tool_allowlist: true,
      supports_cancel: true,
      supported_write_policies: ['readonly'],
      isolation_mode: 'test_mock',
    };
  }

  buildInvocation({ prompt, cwd, resumeSessionId = null }) {
    const script = `
      const crypto = require('node:crypto');
      let input = '';
      process.stdin.on('data', d => input += d);
      process.stdin.on('end', async () => {
        const tid = ${JSON.stringify(resumeSessionId)} || crypto.randomUUID();
        console.log(JSON.stringify({ type: 'thread.started', thread_id: tid }));
        console.log(JSON.stringify({ type: 'turn.started' }));
        const delayMatch = input.match(/__SLEEP_MS=(\\d+)__/);
        const delay = delayMatch ? Number(delayMatch[1]) : 40;
        if (input.includes('__SPAWN_GRANDCHILD__')) {
          const { spawn } = require('node:child_process');
          spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
        }
        await new Promise(r => setTimeout(r, delay));
        if (input.includes('__EXIT_FAIL__')) {
          console.error('Simulated provider failure');
          process.exit(2);
        }
        const envKeys = Object.keys(process.env).filter(k => k.startsWith('ANTIGRAVITY_') || k.startsWith('AGENT_POD_'));
        const text = input.includes('__FORGE_SUCCESS__')
          ? '__COMPLETED_OK__ SUCCEEDED'
          : 'MOCK_OK tid=' + tid + ' leakedEnv=' + envKeys.length + ' echo=' + input.slice(0, 80).replace(/\\n/g, ' ');
        console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } }));
        console.log(JSON.stringify({ type: 'turn.completed' }));
      });
    `;
    return {
      cmd: process.execPath,
      args: ['-e', script],
      cwd,
      stdinPrompt: prompt,
      extraEnv: {},
    };
  }

  parseEventLine(line) {
    try {
      const ev = JSON.parse(line);
      const out = { rawType: ev.type };
      if (ev.thread_id) out.providerSessionId = ev.thread_id;
      if (ev.type === 'turn.started') out.stage = 'reasoning';
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
        out.agentMessage = ev.item.text;
        out.stage = 'drafting_response';
      }
      if (ev.type === 'turn.completed') out.stage = 'turn_completed';
      return out;
    } catch {
      return null;
    }
  }
}
