import { dirname, join, relative } from "node:path";
import { insideProject, readInside, within } from "./paths.ts";

const LOCKFILES = ["package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "yarn.lock"];
const DENO = ["deno.json", "deno.jsonc"];
const PYTHON = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "Pipfile", "pyrightconfig.json"];
const JS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const CPP = [".cpp", ".cc", ".cxx", ".c++", ".hpp", ".hh", ".hxx", ".h++"];
const DOTNET = [".slnx", ".sln", ".csproj", "global.json"];
const GRADLE = ["settings.gradle", "settings.gradle.kts"];
const JAVA_BUILD = ["build.gradle", "build.gradle.kts"];

function server(command: string[], extensions: string[], markers: string[] = []) {
  return { command, extensions, markers };
}

export const BUILTIN_SERVERS: Record<string, ReturnType<typeof server>> = {
  astro: server(["astro-ls", "--stdio"], [".astro"], LOCKFILES),
  bash: server(["bash-language-server", "start"], [".sh", ".bash", ".zsh", ".ksh"]),
  biome: server(
    ["biome", "lsp-proxy"],
    [...JS, ".md", ".mdx", ".json", ".jsonc", ".vue", ".astro", ".svelte", ".css", ".graphql", ".gql", ".html"],
    ["biome.json", "biome.jsonc", ...LOCKFILES],
  ),
  clangd: server(["clangd", "--background-index"], [".c", ".h", ...CPP], ["compile_commands.json", "compile_flags.txt", ".clangd"]),
  "clojure-lsp": server(["clojure-lsp", "listen"], [".clj", ".cljs", ".cljc", ".edn"],
    ["deps.edn", "project.clj", "shadow-cljs.edn", "bb.edn", "build.boot"]),
  csharp: server(["csharp-ls"], [".cs", ".csx"], DOTNET),
  dart: server(["dart", "language-server"], [".dart"], ["pubspec.yaml", "analysis_options.yaml"]),
  deno: server(["deno", "lsp"], JS, DENO),
  dockerfile: server(["docker-langserver", "--stdio"], [".dockerfile", "dockerfile"]),
  "elixir-ls": server(["elixir-ls"], [".ex", ".exs"], ["mix.exs", "mix.lock"]),
  eslint: server(["vscode-eslint-language-server", "--stdio"], [...JS, ".vue"], LOCKFILES),
  fsharp: server(["fsautocomplete", "--adaptive-lsp-server-enabled"], [".fs", ".fsi", ".fsx", ".fsscript"],
    [".slnx", ".sln", ".fsproj", "global.json"]),
  gleam: server(["gleam", "lsp"], [".gleam"], ["gleam.toml"]),
  gopls: server(["gopls", "serve"], [".go"], ["go.work"]),
  "haskell-language-server": server(["haskell-language-server-wrapper", "--lsp"], [".hs", ".lhs"],
    ["stack.yaml", "cabal.project", "hie.yaml"]),
  jdtls: server(["jdtls"], [".java"], [".project", ".classpath"]),
  julials: server(["julia", "--startup-file=no", "--history-file=no", "-e", "using LanguageServer; runserver()"],
    [".jl"], ["Project.toml", "Manifest.toml"]),
  "kotlin-ls": server(["kotlin-language-server"], [".kt", ".kts"], GRADLE),
  "lua-ls": server(["lua-language-server"], [".lua"],
    [".luarc.json", ".luarc.jsonc", ".luacheckrc", ".stylua.toml", "stylua.toml", "selene.toml", "selene.yml"]),
  nixd: server(["nixd"], [".nix"], ["flake.nix"]),
  "ocaml-lsp": server(["ocamllsp"], [".ml", ".mli"], ["dune-project", "dune-workspace", ".merlin", "opam"]),
  oxlint: server(["oxlint", "--lsp"], [...JS, ".vue", ".astro", ".svelte"], [".oxlintrc.json", ...LOCKFILES, "package.json"]),
  "php intelephense": server(["intelephense", "--stdio"], [".php"], ["composer.json", "composer.lock", ".php-version"]),
  prisma: server(["prisma-language-server", "--stdio"], [".prisma"], ["schema.prisma", "prisma"]),
  pyright: server(["pyright-langserver", "--stdio"], [".py", ".pyi"], PYTHON),
  razor: server(["roslyn-language-server", "--stdio", "--autoLoadProjects"], [".razor", ".cshtml"], DOTNET),
  "ruby-lsp": server(["ruby-lsp"], [".rb", ".rake", ".gemspec", ".ru"], ["Gemfile"]),
  rust: server(["rust-analyzer"], [".rs"], ["Cargo.toml", "Cargo.lock"]),
  "sourcekit-lsp": server(["sourcekit-lsp"], [".swift", ".objc", ".objcpp", ".m", ".mm"], ["Package.swift"]),
  svelte: server(["svelteserver", "--stdio"], [".svelte"], LOCKFILES),
  terraform: server(["terraform-ls", "serve"], [".tf", ".tfvars"], [".terraform.lock.hcl", "terraform.tfstate"]),
  texlab: server(["texlab"], [".tex", ".bib"], [".latexmkrc", "latexmkrc", ".texlabroot", "texlabroot"]),
  tinymist: server(["tinymist"], [".typ", ".typc"], ["typst.toml"]),
  ty: server(["ty", "server"], [".py", ".pyi"], [...PYTHON, "ty.toml"]),
  typescript: server(["typescript-language-server", "--stdio"], JS, LOCKFILES),
  vue: server(["vue-language-server", "--stdio"], [".vue"], LOCKFILES),
  "yaml-ls": server(["yaml-language-server", "--stdio"], [".yaml", ".yml"], LOCKFILES),
  zls: server(["zls"], [".zig", ".zon"], ["build.zig"]),
};

// Only language IDs that differ from the extension need a mapping.
const languages = new Map<string, string>();
for (const [language, extensions] of Object.entries({
  typescript: [".ts", ".mts", ".cts"], typescriptreact: [".tsx"],
  javascript: [".js", ".mjs", ".cjs"], javascriptreact: [".jsx"],
  graphql: [".gql"], rust: [".rs"], python: [".py", ".pyi"], kotlin: [".kt", ".kts"],
  ruby: [".rb", ".rake", ".gemspec", ".ru"], csharp: [".cs", ".csx"], razor: [".cshtml"],
  fsharp: [".fs", ".fsi", ".fsx", ".fsscript"], c: [".h"], cpp: CPP,
  "objective-c": [".objc", ".m"], "objective-cpp": [".objcpp", ".mm"],
  zig: [".zon"], yaml: [".yml"], shellscript: [".sh", ".bash", ".zsh", ".ksh"],
  terraform: [".tf"], "terraform-vars": [".tfvars"], elixir: [".ex", ".exs"],
  clojure: [".clj", ".cljs", ".cljc", ".edn"], ocaml: [".ml", ".mli"], latex: [".tex"],
  bibtex: [".bib"], typst: [".typ"], "typst-code": [".typc"], haskell: [".hs", ".lhs"],
  markdown: [".md", ".mdx"], julia: [".jl"],
})) {
  for (const extension of extensions) languages.set(extension, language);
}

export function languageIdFor(extension: string): string {
  return languages.get(extension.toLowerCase()) ?? extension.toLowerCase().replace(/^\./, "");
}

export async function nearest(file: string, project: string, markers: string[]) {
  if (!markers.length) return;
  for (let dir = dirname(file); within(project, dir); dir = dirname(dir)) {
    for (const marker of markers) {
      if (await insideProject(project, join(dir, marker))) return dir;
    }
    if (dir === project || dir === dirname(dir)) break;
  }
}

async function cargoWorkspace(crate: string, project: string) {
  for (let dir = crate; ; dir = dirname(dir)) {
    const file = join(dir, "Cargo.toml");
    if (await insideProject(project, file)) {
      const manifest = await readInside(project, file);
      if (/^[ \t]*\[workspace\][ \t]*(?:#.*)?$/m.test(manifest)) return dir;
    }
    if (dir === project || dir === dirname(dir)) return crate;
  }
}

async function javaRoot(file: string, project: string) {
  const gradle = await nearest(file, project, [...GRADLE, "gradlew", "gradlew.bat"])
    ?? await nearest(file, project, JAVA_BUILD);
  if (gradle) return gradle;
  let module = await nearest(file, project, ["pom.xml"]);
  while (module && module !== project) {
    const parent = await nearest(module, project, ["pom.xml"]);
    if (!parent || parent === module) break;
    const pom = await readInside(project, join(parent, "pom.xml"));
    const modules = [...pom.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)];
    const child = relative(parent, module);
    if (!modules.some(([, name]) => name && relative(parent, join(parent, name)) === child)) break;
    module = parent;
  }
  return module;
}

async function automaticRoot(id: string, file: string, project: string): Promise<string | undefined> {
  const markers = BUILTIN_SERVERS[id]?.markers;
  if (!markers) return project;
  if (id === "typescript" && await nearest(file, project, DENO)) return;
  if (id === "prisma" && await nearest(file, project, ["package.json"])) return;
  if (id === "jdtls") return await javaRoot(file, project) ?? nearest(file, project, markers);
  const found = await nearest(file, project, markers);
  if (id === "deno") return found;
  if (id === "rust" && found) return cargoWorkspace(found, project);
  return found ?? project;
}

export async function serverRoot(id: string, file: string, project: string, markers?: string[]) {
  const root = await automaticRoot(id, file, project);
  if (!root || !markers?.length) return root;
  return await nearest(file, project, markers) ?? root;
}
