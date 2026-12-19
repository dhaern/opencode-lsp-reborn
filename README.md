<h1>
  <a href="assets/logo.svg" title="Open the plugin logo">
    <picture>
      <source media="(max-width: 560px)" srcset="assets/hero-mobile.svg">
      <img src="assets/hero.svg" width="100%" alt="opencode-lsp-reborn: a community plugin for OpenCode V2 with six navigation tools and diagnostics after edits">
    </picture>
  </a>
</h1>

[Quick start](#quick-start) · [Tools](#tools) · [Config](#configuration) · [Servers](#language-servers)

`opencode-lsp-reborn` connects OpenCode V2 to your local language servers.
In this example, the server flags a missing argument in `add(7)`. The agent
looks up `add` in `math.ts` and supplies the second argument in a new edit.

<picture>
  <source media="(max-width: 560px) and (prefers-reduced-motion: reduce)" srcset="assets/diagnostics-mobile.svg#still">
  <source media="(max-width: 560px)" srcset="assets/diagnostics-mobile.svg">
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/diagnostics.svg#still">
  <img src="assets/diagnostics.svg" width="100%" alt="Example: an edit calls add(7). The language server expects two arguments. lsp_definition returns math.ts:4:17, and a second edit changes the call to add(7, 3).">
</picture>

## Quick start

**1. Download [opencode-lsp-reborn-0.1.1.zip](https://github.com/dhaern/opencode-lsp-reborn/releases/download/v0.1.1/opencode-lsp-reborn-0.1.1.zip)**
and extract it. The `opencode-lsp-reborn` folder contains the compiled plugin
and its dependencies. No npm install or build is needed for the plugin.
Use this ZIP rather than GitHub's **Source code** archives.

If you're upgrading from 0.1.0, extract into a fresh folder and point OpenCode
at it. Keep your existing `lsp` settings.

Install the language servers you need separately. This example uses TypeScript
on macOS or Linux with OpenCode 2.6.4. The server needs `tsserver.js`, which
TypeScript 7 doesn't ship.

```bash
npm i -g typescript-language-server typescript@6
```

<details>
<summary>Run from source instead</summary>

```bash
git clone --branch v0.1.1 https://github.com/dhaern/opencode-lsp-reborn.git
cd opencode-lsp-reborn
npm ci --omit=dev --ignore-scripts
```

This installs only Zod. OpenCode loads `index.ts` directly from the checkout.
Use the checkout directory in step 2.

</details>

**2. Enable the plugin and LSP together.** Merge these keys into
`~/.config/opencode/opencode.json` or `opencode.jsonc`. Replace the example path
with the absolute path to the [plugin directory](https://opencode.ai/docs/build/plugins)
containing `package.json`. Keep any other entries in `plugins`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/home/you/opencode-lsp-reborn"],
  "lsp": true
}
```

If you already have an `lsp` object, keep your [server overrides](#configuration)
and make sure `typescript` isn't disabled.

**3. Check the installation.** In a TypeScript project, save this as `math.ts`:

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
| `true` | Reset to built-in servers available on the service's `PATH`. |
| Object | Override servers by ID or add custom ones. Other available built-ins stay enabled. |

On `config.updated`, the plugin rereads its settings. If they changed, it
stops the old server pool and reloads the tools. With no enabled server
entries, the plugin registers no `lsp` tools.

<details>
<summary>Server overrides, local binaries and custom languages</summary>

Use an absolute path for a binary outside `PATH`, or `npx --no-install` for
an npm package already installed in the project. Set `disabled: true` to
exclude one server.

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
project directory. Use `env` for string environment variables and
`initialization` for server-specific settings.

</details>

<details>
<summary>Project-local installation and configuration order</summary>

For one project, place the extracted folder at
`.opencode/plugins/opencode-lsp-reborn` and omit the global `plugins` entry.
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
      "package": "/home/you/opencode-lsp-reborn",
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

The plugin includes **38 server presets**. Install only the servers you need.
They run over **stdio** with OpenCode's environment and OS privileges, without
a sandbox. Only configure commands you trust.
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
`bun run build` bundles the plugin and Zod into `dist/index.mjs`.
