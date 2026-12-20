<h1>
  <a href="assets/logo.svg" title="Open the plugin logo">
    <picture>
      <source media="(max-width: 560px)" srcset="assets/hero-mobile.svg">
      <img src="assets/hero.svg" width="100%" alt="opencode-lsp-reborn: a community plugin for OpenCode V2 with six navigation tools and diagnostics after edits">
    </picture>
  </a>
</h1>

[Quick start](#quick-start) · [Tools](#tools) · [Config](#configuration) · [Servers](#language-servers)

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/dhaern/opencode-lsp-reborn/blob/main/LICENSE)

`opencode-lsp-reborn` connects OpenCode V2 to your local language servers.
The agent needs to add 7 and 3 but writes `add(7)`. TypeScript flags the
missing argument. The agent checks the definition in `math.ts` and fixes the call.

<picture>
  <source media="(max-width: 560px) and (prefers-reduced-motion: reduce)" srcset="assets/diagnostics-mobile.svg#still">
  <source media="(max-width: 560px)" srcset="assets/diagnostics-mobile.svg">
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/diagnostics.svg#still">
  <img src="assets/diagnostics.svg" width="100%" alt="LSP error: add(7) needs a second argument. The agent checks the definition in math.ts and changes the call to add(7, 3).">
</picture>

## Quick start

OpenCode installs the plugin from [npm](https://www.npmjs.com/package/opencode-lsp-reborn)
automatically. Add these settings to your project's `opencode.json` or
`opencode.jsonc`, or to `~/.config/opencode/opencode.json` for all projects:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-lsp-reborn@latest"],
  "lsp": true
}
```

Keep your other plugins and any existing `lsp` object. If you used the ZIP
or a local checkout, replace its path with the package name.

With `@latest`, OpenCode checks for updates at startup and every 24 hours.
To stay on a specific version, use `opencode-lsp-reborn@0.2.0` instead.

If you already have a [language server](#language-servers) installed, ask
OpenCode to find a function's definition. Otherwise, install the server for
your language or try the TypeScript example below.

<details>
<summary>Try a TypeScript lookup</summary>

This example was tested with OpenCode 2.6.4. The server needs `tsserver.js`,
which TypeScript 7 doesn't ship.

```bash
npm i -g typescript-language-server typescript@6
```

In a TypeScript project, save this as `math.ts`:

```ts
function add(a: number, b: number) { return a + b }
add(7, 3)
```

Start OpenCode in that project and ask:

> Use the LSP definition tool on `add` in `math.ts` at line 2, character 2.
> Where is it defined?

The result should point to `math.ts:1:10`.

If the tool is missing, check that `lsp` is enabled and the **OpenCode service**
can find `typescript-language-server` on its `PATH`. Run `/reload` after
installing a server.

</details>

<details>
<summary>Install from the standalone ZIP or source instead</summary>

**ZIP:** Extract [opencode-lsp-reborn-0.2.0.zip](https://github.com/dhaern/opencode-lsp-reborn/releases/download/v0.2.0/opencode-lsp-reborn-0.2.0.zip)
into a fresh directory. It contains the compiled plugin and Zod. No npm or
build step is needed. GitHub's **Source code** archives aren't the bundle.

**Source:** Clone the repository and install Zod:

```bash
git clone --branch v0.2.0 https://github.com/dhaern/opencode-lsp-reborn.git
cd opencode-lsp-reborn
npm ci --omit=dev --ignore-scripts
```

For either method, use the absolute path to the folder containing `package.json`
in `plugins`. If you're upgrading, replace the previous entry and keep your
`lsp` settings.

</details>

## Tools

Use `lsp_<name>` when tools are exposed directly. In Code Mode, call `tools.lsp.<name>(input)`:

```js
await tools.lsp.definition({ path: "math.ts", line: 2, character: 2 })
```

| Name | What the language server returns |
|---|---|
| `definition` | Where a symbol is defined. |
| `references` | Uses of a symbol, including its declaration. |
| `hover` | Type information and documentation at a position. |
| `symbols` | A file outline or a workspace search by `query`. |
| `implementations` | Implementations of an interface or abstract method. |
| `calls` | Callers or callees of a function. |

Use a project-relative or absolute `path`. Both `line` and `character` start
at 1; `character` counts UTF-16 code units. Results depend on server support.

<details>
<summary>Search the workspace or follow outgoing calls</summary>

`symbols` takes a file path to select a server, not a cursor position.
Its default `scope` is `"document"`. With `"workspace"`, omit `query` to
list symbols up to `maxWorkspaceSymbols`.

```js
await tools.lsp.symbols({
  path: "math.ts", scope: "workspace", query: "add"
})
```

`calls` defaults to `direction: "incoming"`. Use `"outgoing"` for callees or
`"prepare"` to inspect the callable itself.

```js
await tools.lsp.calls({
  path: "math.ts", line: 1, character: 10, direction: "outgoing"
})
```

</details>

### Diagnostics after edits

In the terminal, expand a grouped edit to see errors below each file's diff
in **Created** and **Patched**. If Code Mode changes a file twice in one
`execute` call, only the last change gets the error. OpenCode handles
`write` and `edit` itself.

This view uses OpenCode 2.6.4's terminal layout. If the plugin can't match a
diff to a single change, it leaves the block alone. The agent still receives
the report.

After `write`, `edit`, `patch` or `apply_patch`, the plugin combines reports
from matching servers. Servers can push diagnostics or let the plugin pull
them with `textDocument/diagnostic`. By default, the report includes only
errors, up to 20 per file, and can cover up to 5 other affected files.

Only `content` reaches the model. Clients can read structured diagnostics for
changed files in `metadata.diagnostics`. In Code Mode, the outer `execute`
result also shows current diagnostics. The tool's `output` stays unchanged.

## Configuration

| `lsp` setting | Effect |
|---|---|
| Omitted everywhere or `false` | No servers, navigation tools or diagnostics. |
| `true` | Reset to the default presets whose commands are on the OpenCode service's `PATH`. |
| Object | Override a preset by ID or add a server. Other available presets stay enabled. |

On `config.updated`, the plugin rereads its settings. If they changed, it
stops the old server pool and reloads the tools. With no enabled server
entries, the plugin registers no `lsp` tools.

<details>
<summary>Server overrides, local binaries and custom languages</summary>

Use the ID in the [server tables](#language-servers) to override a preset.
For example, `lua-ls` overrides the Lua preset, while `lua` can start a
second copy of the same server. Set `disabled: true` to exclude a server.

Use an absolute path for a binary outside `PATH`, or `npx --no-install` for
an npm package already installed in the project:

```json
{
  "lsp": {
    "csharp": { "command": ["/home/you/.dotnet/tools/csharp-ls"] },
    "typescript": {
      "command": ["npx", "--no-install", "typescript-language-server", "--stdio"]
    },
    "eslint": { "disabled": true }
  }
}
```

A custom ID needs `command` and `extensions` (for example, `[".myext"]`).
An empty `extensions: []` matches every file. Custom servers run from the
project directory by default. Use `env` for string environment variables and
`initialization` for server-specific settings.

</details>

<details>
<summary>Per-server project roots and language IDs</summary>

Put `markers` and `languageIds` in `plugins[].options.lsp`. These are plugin
options. OpenCode drops unknown fields when it normalizes the top-level `lsp`
setting. You can keep your existing `lsp` entries and override them by ID here.

This example starts [Marksman](https://github.com/artempyanykh/marksman) in
the nearest directory containing `.marksman.toml`. The JSON server opens
`.code-workspace` files and `settings.json` as JSON with comments.

```json
{
  "plugins": [
    {
      "package": "opencode-lsp-reborn@latest",
      "options": {
        "lsp": {
          "marksman": {
            "command": ["marksman", "server"],
            "extensions": [".md", ".markdown"],
            "markers": [".marksman.toml"]
          },
          "json": {
            "command": ["vscode-json-language-server", "--stdio"],
            "extensions": [".json", ".jsonc", ".code-workspace"],
            "languageIds": { ".code-workspace": "jsonc", "settings.json": "jsonc" }
          }
        }
      }
    }
  ]
}
```

`markers` applies only to servers that already match the file and project.
The plugin searches from the file's directory up to the project root for any
listed name, preserving case. A match takes precedence over preset markers.
An empty list or no match keeps the server's automatic root.

`languageIds` sets the `languageId` sent on `textDocument/didOpen`. The plugin
checks the file name first, then the dotted extension, then its built-in
mapping. Keys ignore case and surrounding spaces. Values keep their case.
Only `extensions` controls which file names and extensions the server handles.

</details>

<details>
<summary>Project-local installation and configuration order</summary>

For one project, use the [quick start](#quick-start) in that project's config.
If you prefer the ZIP, place the extracted folder at
`.opencode/plugins/opencode-lsp-reborn` instead of adding it to `plugins`.
You still need an `lsp` setting.

The plugin reads `opencode.json` before `opencode.jsonc` in each directory.
From lowest to highest priority: global config, `OPENCODE_CONFIG`, project
ancestors from farthest to nearest, ancestor `.opencode` directories,
the personal project overlay when enabled, `OPENCODE_CONFIG_CONTENT`,
the plugin's `options.lsp`, then system config. Objects merge recursively;
arrays replace earlier arrays.

</details>

<details>
<summary>Plugin options, timeouts and default limits</summary>

Replace the string in `plugins` with an object to change the defaults below.
Set `diagnostics` to `false` to keep only navigation, or add `warning`, `info`
or `hint` to `severities`. Set `idleShutdownMs` to `0` to keep servers running
until the plugin unloads or its settings change.

```json
{
  "lsp": true,
  "plugins": [
    {
      "package": "opencode-lsp-reborn@latest",
      "options": {
        "diagnostics": true,
        "severities": ["error"],
        "diagnosticsTimeoutMs": 5000,
        "initializeTimeoutMs": 45000,
        "requestTimeoutMs": 15000,
        "warmupTimeoutMs": 6000,
        "idleShutdownMs": 600000,
        "maxErrorsPerFile": 20,
        "maxOtherFiles": 5,
        "maxWorkspaceSymbols": 20,
        "debug": false
      }
    }
  ]
}
```

</details>

## Language servers

The plugin uses **servers you install**. It doesn't bundle, download or
install them. The 38 presets specify a command, file types and project root
rules. With `"lsp": true`, the plugin finds commands on the OpenCode service's
`PATH` and starts matching servers on demand.

If you already have an `lsp` object in `opencode.json` or `opencode.jsonc`,
keep it. You can [add other servers](#configuration) with `command` and
`extensions`. The plugin speaks LSP over standard input and output (stdio)
directly, without MCP. Features depend on what each server supports.

Only configure commands you trust. Servers run with OpenCode's environment
and OS privileges, without a sandbox.

On Windows, use an executable or `node` with the server's JS entry point.
The plugin doesn't run `.cmd` or `.bat` shims through a shell.

<details>
<summary>JavaScript, TypeScript and web frameworks</summary>

| ID | Binary | Install |
|---|---|---|
| `typescript` | `typescript-language-server` | `npm i -g typescript-language-server typescript@6` |
| `deno` | `deno` | Install [Deno](https://deno.land). A `deno.json` or `deno.jsonc` selects Deno instead of the TypeScript server. |
| `eslint` | `vscode-eslint-language-server` | `npm i -g vscode-langservers-extracted` (needs `eslint` and a config in the project) |
| `biome` | `biome` | `npm i -g @biomejs/biome` |
| `oxlint` | `oxlint` | Install a version supporting `--lsp` |
| `vue` | `vue-language-server` | `npm i -g @vue/language-server` |
| `svelte` | `svelteserver` | `npm i -g svelte-language-server` |
| `astro` | `astro-ls` | `npm i -g @astrojs/language-server` |

If the server reports `provides no tsserver.js`, check both the workspace
and global TypeScript installations. Use a 5.x or 6.x installation. The
default `maxTsServerMemory` is 2048 MB per TypeScript server.

ESLint needs `eslint` 9 or 10 and a flat project config such as `eslint.config.js`.
Add `typescript-eslint` for TypeScript. The plugin defaults to `validate: "probe"`.
Put ESLint settings directly inside `initialization`, without a nested `eslint` key.

To change these defaults, merge this into your config:

```json
{
  "lsp": {
    "typescript": {
      "command": ["typescript-language-server", "--stdio"],
      "initialization": { "maxTsServerMemory": 4096 }
    },
    "eslint": {
      "command": ["vscode-eslint-language-server", "--stdio"],
      "initialization": { "validate": "on" }
    }
  }
}
```

</details>

<details>
<summary>.NET: C#, F# and Razor</summary>

| ID | Binary | Install |
|---|---|---|
| `csharp` | `csharp-ls` | `dotnet tool install --global csharp-ls` |
| `fsharp` | `fsautocomplete` | `dotnet tool install --global fsautocomplete` |
| `razor` | `roslyn-language-server` | Configure `command` with the Razor extension paths required by your installation |

For C# and F#, install the .NET SDK and put `~/.dotnet/tools` on the service's `PATH`.

</details>

<details>
<summary>JVM: Java and Kotlin</summary>

| ID | Binary | Install |
|---|---|---|
| `jdtls` | `jdtls` | `brew install jdtls` or the Eclipse JDT LS release |
| `kotlin-ls` | `kotlin-language-server` | `brew install kotlin-language-server` or the fwcd release |

</details>

<details>
<summary>Systems: C, C++, Rust, Go, Zig, Nix and Swift</summary>

| ID | Binary | Install |
|---|---|---|
| `clangd` | `clangd` | `dnf install clang-tools-extra` / `apt install clangd` / `brew install llvm` |
| `rust` | `rust-analyzer` | `rustup component add rust-analyzer` |
| `gopls` | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| `zls` | `zls` | `brew install zls` or the zigtools release |
| `nixd` | `nixd` | `nix profile install nixpkgs#nixd` |
| `sourcekit-lsp` | `sourcekit-lsp` | ships with the Swift toolchain (Xcode or swift.org) |

Use `compile_commands.json` with `clangd`. For Rust, the plugin looks for the
enclosing Cargo workspace.

</details>

<details>
<summary>Python, Ruby, PHP, shell and other languages</summary>

| ID | Binary | Install |
|---|---|---|
| `pyright` | `pyright-langserver` | `npm i -g pyright` |
| `ty` | `ty` | `OPENCODE_EXPERIMENTAL_LSP_TY=1` selects ty instead of Pyright |
| `julials` | `julia` | Install Julia and `LanguageServer.jl` |
| `ruby-lsp` | `ruby-lsp` | `gem install ruby-lsp` |
| `php intelephense` (alias `php`) | `intelephense` | `npm i -g intelephense` (premium features need a licence) |
| `lua-ls` | `lua-language-server` | `brew install lua-language-server` or the release |
| `bash` | `bash-language-server` | `npm i -g bash-language-server` |
| `dart` | `dart` | Dart SDK (`dart language-server`) or Flutter |
| `elixir-ls` | `elixir-ls` | `brew install elixir-ls` or the elixir-lsp release |
| `clojure-lsp` | `clojure-lsp` | `brew install clojure-lsp/brew/clojure-lsp-native` or the release |
| `haskell-language-server` | `haskell-language-server-wrapper` | `ghcup install hls` |
| `ocaml-lsp` | `ocamllsp` | `opam install ocaml-lsp-server` |
| `gleam` | `gleam` | install Gleam from <https://gleam.run> (ships `gleam lsp`) |

</details>

<details>
<summary>YAML, Docker, Terraform, LaTeX, Typst and Prisma</summary>

| ID | Binary | Install |
|---|---|---|
| `yaml-ls` | `yaml-language-server` | `npm i -g yaml-language-server` |
| `dockerfile` | `docker-langserver` | `npm i -g dockerfile-language-server-nodejs` |
| `terraform` | `terraform-ls` | `brew install terraform-ls` or the HashiCorp release |
| `texlab` | `texlab` | `cargo install texlab` or `brew install texlab` |
| `tinymist` | `tinymist` | `cargo install tinymist` or the release |
| `prisma` | `prisma-language-server` | `npm i -g @prisma/language-server` |

</details>

## File watching and limits

The plugin starts servers on demand and reuses one process per server ID
and project root. Reading a file warms up its servers. The watcher notifies
running servers about external changes, including edits from scripts, Git and
formatters, and resends open files that changed on disk.

Tool paths must resolve inside the project, including symlink targets.
The plugin doesn't provide formatting, rename, code actions or TCP transport.

<details>
<summary>Watcher coverage and server lifecycle</summary>

The watcher sends `workspace/didChangeWatchedFiles` and, for open documents,
`didChange`. A server that ignores both may show stale results until the next
read or edit. Run your compiler after bulk changes.

The watcher skips dependencies, build output and version control directories.
It prioritizes open files and logs reduced coverage at 2,048 directories or
50,000 files. At the home directory or above, discovery stays in the active
project or the current file's directory.

Servers stop after 10 minutes of inactivity by default. Look for `[lsp] pool:` in the
service logs to track starts and stops. A server that fails to start or sends
a malformed protocol message stays disabled until the plugin reloads.

</details>

## Tests

From a source checkout, install the development dependencies first:

```bash
npm ci --include=dev --ignore-scripts
bun run typecheck
bun test test
```

The suite uses a scripted stdio language server; no real server is required.
`bun run build` bundles the server and Zod into `dist/index.mjs` and builds
`dist/tui.mjs` separately. OpenCode provides OpenTUI and Solid at runtime.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, commands and scope.

## License

Released under [MITNC-1.0](./LICENSE), the [MIT + NO CLAUDE License](https://github.com/the-shop/mitnc).

For faster file search and pageable reads in OpenCode, try [Better OpenCode Tools](https://github.com/dhaern/better-opencode-tools).
