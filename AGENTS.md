# Working on `opencode-lsp-reborn`

Agent-facing operating notes: how to build, typecheck, test and how the running
OpenCode service hot-reloads the plugin. Read `README.md` for product docs.

## What this is

`opencode-lsp-reborn` connects OpenCode V2 to local language servers:

- **Tools**: navigation under the `lsp` namespace (`lsp.definition`,
  `lsp.references`, `lsp.hover`, `lsp.symbols`, `lsp.implementations`,
  `lsp.calls`). Defined in `src/tools.ts`, registered in `index.ts`.
- **Diagnostics**: the `execute.after` hook (`src/hook.ts`) appends diagnostics
  to `write`, `edit`, `patch`, `apply_patch` and the outer Code Mode `execute`
  result. Keep `output` intact when updating `content` and `metadata.diagnostics`.
- **Runtime**: JSON-RPC over stdio (`src/client.ts`), one process per
  (server, root) in `src/pool.ts`; pull requests live in the pool, the push
  store and quiet-period wait in `src/diagnostics.ts`.

The plugin has no separate UI, database or CLI.

## Repo layout

```
index.ts                 typed plugin: settings → pool → tools + hook → cleanup
src/catalog.ts           built-in servers (extensions, root rule, command), languageId map
src/settings.ts          config reader (JSONC, {env:}/{file:}, precedence, lsp:true/false)
src/jsonc.ts             JSONC parser (comments, trailing commas, BOM)
src/protocol.ts          Content-Length framing + limits
src/client.ts            JSON-RPC stdio client
src/pool.ts              server pool, roots, document sync, pull diagnostics, navigation
src/watcher.ts           recursive project watcher → workspace/didChangeWatchedFiles
src/sync.ts              per-URI queue, document versions, abortable shared work
src/diagnostics.ts       push store, quiet-period wait, merge of other-file reports
src/paths.ts             project boundary, symlink-safe reads, tool path resolution
src/format.ts            locations/hover/symbols/calls/<diagnostics>
src/tools.ts             the six navigation tools (zod)
src/hook.ts              execute.after diagnostics + read warm-up
test/                    bun tests + scripted fake server
```

## Commands

```bash
npm ci --include=dev --ignore-scripts
bun run typecheck     # tsc --noEmit
bun test test         # suite with the fake server; no real LSP needed
bun run build         # bundle the plugin and Zod into dist/index.mjs
bun run package       # build, then assemble the npm package in dist/npm
```

`fs.watch` needs inotify instances, which containers and desktop sandboxes can
exhaust (`EMFILE`/`ENOSPC`, or `EINVAL` where recursive watching is rejected).
The watcher degrades gracefully at runtime, so the tests that need a live
watcher skip with the reason instead of failing; `ignored()` is covered by a
pure test that runs everywhere. Do not turn that skip into a pass or drop the
pure test to make a constrained environment green.

## Verification

Use the stdio suite for diagnostics, navigation and watcher behavior. For
integration changes, load the plugin in OpenCode with a real language server
and check the affected operation.

## Hard rules

- **Only paths inside the project are read or sent to a server.** Resolve
  symlinks; never relax this to reach dependencies outside the root.
- **Never fail a tool because of LSP.** The diagnostics hook swallows errors and
  logs them under `debug`; navigation returns a clear message instead.
- **Do not spawn a server per file.** One process per (server id, detected
  root), reused until idle shutdown or plugin unload.
- **Document versions are monotonic and per URI.** Sync operations for one file
  are serialized; stale reports must be discarded, never merged.
- **External changes are announced, not silently synced.** The watcher forwards
  `workspace/didChangeWatchedFiles` and re-reads open documents as `didChange`;
  do not add a second sync path or a filesystem poller.
- **The plugin reads config files itself** because V2 does not expose the merged
  config to plugins. Keep the source order in sync with OpenCode.
- **Runtime imports:** `zod` and Node built-ins only. Use `@opencode/plugin`
  for types only. The release ZIP is the content of `dist/npm`.
- **Releases:** pushing a `v*` tag runs `.github/workflows/publish.yml`, which
  publishes `dist/npm` to npm through trusted publishing.
- **Tool descriptions fit the Code Mode catalog budget.** The catalog truncates
  a description around 119 characters, so keep it ≤110 with the load-bearing
  sentence first; parameter descriptions stay ≤6 words. `test/tools.test.ts`
  enforces both.
- Code and log messages are English; there is no user-facing UI copy here.

## Git workflow

Never commit directly on `main`. Run `git switch -c <type>/<slug>` from an
up-to-date `main` and commit on the branch. Merge (`git merge --no-ff`) and
push only with user approval. Delete the merged branch locally and on `origin`.
