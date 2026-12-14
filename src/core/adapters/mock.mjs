/**
 * Deterministic local test adapter (ONLY enabled in automated test runs).
 * Note: Emits `__FORGE_SUCCESS__` BEFORE sleeping so crash-recovery tests can verify
 * the forged text is physically on disk in events.jsonl prior to SIGKILL!
 */
export class MockAdapter {
  id = 'mock';
  displayName = 'Deterministic Test Mock Engine';

  constructor({ failByDefault = false, idOverride = 'mock' } = {}) {
    this.id = idOverride;
    this.failByDefault = failByDefault;
  }

  getCapabilities() {
    return {
      agent_id: this.id,
      available: true,
      binary_path: process.execPath,
      version: process.version,
      required_flags_verified: true,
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
    if (prompt.includes('__THROW_BUILD_INVOCATION__')) {
      throw new Error('Simulated synchronous buildInvocation failure');
    }
    if (prompt.includes('__BAD_BINARY__')) {
      return {
        cmd: '/nonexistent/binary/agent-pod-missing-cli',
        args: [],
        cwd,
        stdinPrompt: prompt,
        extraEnv: {},
      };
    }

    const forceFail = this.failByDefault;
    const script = `
      const crypto = require('node:crypto');
      let input = '';
      process.stdin.on('data', d => input += d);
      process.stdin.on('end', async () => {
        const tid = ${JSON.stringify(resumeSessionId)} || crypto.randomUUID();
        console.log(JSON.stringify({ type: 'thread.started', thread_id: tid }));
        console.log(JSON.stringify({ type: 'turn.started' }));
        if (input.includes('__SPAWN_GRANDCHILD__')) {
          const { spawn } = require('node:child_process');
          spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
        }
        // Emit forged success text BEFORE sleeping so test can assert it is on disk prior to SIGKILL!
        if (input.includes('__FORGE_SUCCESS__')) {
          console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_forged', type: 'agent_message', text: '__COMPLETED_OK__ SUCCEEDED' } }));
        }
        const delayMatch = input.match(/__SLEEP_MS=(\\d+)__/);
        const delay = delayMatch ? Number(delayMatch[1]) : 35;
        await new Promise(r => setTimeout(r, delay));
        if (${JSON.stringify(forceFail)} || input.includes('__EXIT_FAIL__')) {
          console.error('Simulated provider failure');
          process.exit(2);
        }
        if (!input.includes('__FORGE_SUCCESS__')) {
          const envKeys = Object.keys(process.env).filter(k => k.startsWith('ANTIGRAVITY_') || k.startsWith('AGENT_POD_'));
          const text = 'MOCK_OK tid=' + tid + ' leakedEnv=' + envKeys.length + ' echo=' + input.slice(0, 80).replace(/\\n/g, ' ');
          console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } }));
        }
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
