import { ReadonlyCliAdapter } from './stream_json.mjs';

export class QoderAdapter extends ReadonlyCliAdapter {
  id = 'qoder';
  displayName = 'Qoder CLI';
  // On Windows, avoid matching the Qoder Desktop GUI executable (`qoder.exe`).
  candidates = process.platform === 'win32'
    ? ['qoderclicn', 'qodercli']
    : ['qoderclicn', 'qodercli', 'qoder'];

  buildArgs(cwd) {
    return ['-p', '-o', 'stream-json', '--cwd', cwd, '--permission-mode', 'default',
      '--mcp-config', '{"mcpServers":{}}', '--tools', 'Read', 'Glob', 'Grep'];
  }
}
