import { ReadonlyCliAdapter } from './stream_json.mjs';

export class CodeBuddyAdapter extends ReadonlyCliAdapter {
  id = 'codebuddy';
  displayName = 'CodeBuddy CLI';
  candidates = ['codebuddy', 'cbc'];

  buildArgs() {
    return ['-p', '--output-format', 'stream-json', '--permission-mode', 'default',
      '--tools', 'Read,Glob,Grep', '--disallowedTools',
      'Write,Edit,Bash,PowerShell,NotebookEdit,EnterWorktree,CronCreate,CronDelete',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  }
}
