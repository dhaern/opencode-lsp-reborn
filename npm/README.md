# opencode-lsp-reborn

See errors below file diffs in the OpenCode V2 terminal and navigate code
with your local language servers.

Merge these settings into `opencode.json` or `opencode.jsonc`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-lsp-reborn@latest"],
  "lsp": true
}
```

OpenCode installs the plugin from npm. Keep your other plugins and any
existing `lsp` object. Install the language servers you need separately.

[Setup, supported servers and examples](https://github.com/dhaern/opencode-lsp-reborn#quick-start)
