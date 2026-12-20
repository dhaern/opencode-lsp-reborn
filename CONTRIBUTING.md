# Contributing

## Setup

The test suite uses a scripted stdio language server, so no real language
server is required. Install Bun and Node.js, then install the development
dependencies with npm:

```bash
npm ci --include=dev --ignore-scripts
```

## Common commands

```bash
bun run typecheck
bun test test
bun run build
```

`bun run build` writes `dist/index.mjs` and `dist/tui.mjs`. OpenCode provides
OpenTUI and Solid at runtime.

## Scope

- Keep changes focused on the plugin in `index.ts`, `src/` and `test/`.
- Do not introduce OpenCode core changes here.
- Keep runtime imports to `zod` and Node built-ins; use `@opencode/plugin` for
  types only.
- Keep the tests on the scripted stdio server. For changes to navigation,
  diagnostics or the watcher, load the plugin in OpenCode with a real language
  server and check the affected operation.
- Keep code and log messages in English.
- The project is licensed under [MITNC-1.0](./LICENSE).
