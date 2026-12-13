#!/bin/sh
# Ensures Node.js >= 22.5 (with built-in node:sqlite) is resolved even when launched from macOS GUI Dock/Spotlight.
export PATH="/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"

for candidate in \
  "/opt/homebrew/opt/node@22/bin/node" \
  "/opt/homebrew/bin/node" \
  "/usr/local/bin/node" \
  "$(command -v node 2>/dev/null)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    major="$("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [ "$major" -ge 22 ] 2>/dev/null; then
      exec "$candidate" --no-warnings "$@"
    fi
  fi
done

echo "agent-pod: Node.js >= 22.5 (required for built-in node:sqlite) not found." >&2
exit 1
