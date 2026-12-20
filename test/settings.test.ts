import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveSettings } from "../src/settings.js";
import { makeTempDir } from "./tmp.js";

const roots: string[] = [];

function temp(): string {
  const root = makeTempDir("opencode-lsp-settings-");
  roots.push(root);
  return root;
}

function write(root: string, name: string, content: unknown): string {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

function project(files: Record<string, unknown> = {}): string {
  const root = temp();
  for (const [name, content] of Object.entries(files)) write(root, name, content);
  return root;
}

function env(globalDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: "", OPENCODE_CONFIG_DIR: globalDir, ...extra };
}

function cleanup() {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

describe("resolveSettings", () => {
  test("merges the global and project lsp blocks", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", { lsp: { typescript: { command: ["tsls", "--stdio"] } } });
    const root = project({
      "opencode.json": { lsp: { typescript: { env: { X: "1" } } } },
    });

    const settings = resolveSettings(root, {}, env(globalDir));
    cleanup();
    expect(settings.servers).toHaveLength(1);
    expect(settings.servers[0]?.command).toEqual(["tsls", "--stdio"]);
    expect(settings.servers[0]?.extensions).toContain(".ts");
    expect(settings.servers[0]?.env).toEqual({ X: "1" });
  });

  test("plugin options override earlier layers by normalized language ID key", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", { lsp: { typescript: { command: ["global"], markers: ["old"] } } });
    const explicit = write(globalDir, "explicit.json", { lsp: { typescript: { languageIds: { ".ts": "typescript" } } } });
    const root = project({ "opencode.json": { lsp: { pyright: { command: ["project"] } } } });

    const settings = resolveSettings(
      root,
      { lsp: { typescript: {
        command: ["options"], markers: ["Project.Root"], languageIds: { ".ts": "typescript" },
      } } },
      env(globalDir, {
        OPENCODE_CONFIG: explicit,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          lsp: { typescript: { languageIds: { ".TS": "typescriptreact", " APP.TS ": "CustomTS" } } },
        }),
      }),
    );
    cleanup();
    expect(settings.servers.find((server) => server.id === "typescript")).toMatchObject({
      command: ["options"], markers: ["Project.Root"], languageIds: { ".ts": "typescript", "app.ts": "CustomTS" },
    });
    expect(settings.servers.some((server) => server.id === "pyright")).toBe(true);
  });

  test("lsp:false disables every server", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", { lsp: { typescript: { command: ["tsls"] } } });
    const root = project({ "opencode.json": { lsp: false } });
    const settings = resolveSettings(root, {}, env(globalDir));
    cleanup();
    expect(settings.servers).toEqual([]);
  });

  test("true resets overrides; an object still selects the other installed built-ins", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", { lsp: { typescript: { disabled: true }, rust: { command: ["old"] } } });
    const bin = temp();
    const executable = join(bin, "typescript-language-server");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    chmodSync(executable, 0o755);
    const root = project({ "opencode.json": { lsp: true } });

    const settings = resolveSettings(root, {}, env(globalDir, { PATH: bin }));
    write(root, ".opencode/opencode.jsonc", { lsp: { custom: { command: ["ls"], extensions: [] } } });
    const merged = resolveSettings(root, {}, env(globalDir, { PATH: bin }));
    cleanup();
    expect(settings.servers.map((server) => server.id)).toEqual(["typescript"]);
    expect(merged.servers.map((server) => server.id)).toEqual(["typescript", "custom"]);
    expect(merged.servers[1]?.extensions).toEqual([]);
  });

  test("lsp:true keeps explicit entries for built-ins that are not on PATH", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", { lsp: true });
    const root = project({
      "opencode.json": { lsp: { rust: { command: ["/opt/rust-analyzer"] } } },
    });
    const settings = resolveSettings(root, {}, env(globalDir, { PATH: "" }));
    cleanup();
    expect(settings.servers.map((server) => server.id)).toEqual(["rust"]);
    expect(settings.servers[0]?.command).toEqual(["/opt/rust-analyzer"]);
  });

  test("honours disabled and drops custom ids without extensions", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", {
      lsp: {
        typescript: { command: ["tsls"], disabled: true },
        pyright: { command: ["pyright-langserver"] },
        custom: { command: ["custom-ls"] },
      },
    });
    const settings = resolveSettings(project(), {}, env(globalDir));
    cleanup();
    expect(settings.servers.map((server) => server.id)).toEqual(["pyright"]);
  });

  test("accepts a UTF-8 BOM", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", `\uFEFF${JSON.stringify({ lsp: { gopls: { command: ["gopls"] } } })}`);
    const settings = resolveSettings(project(), {}, env(globalDir));
    cleanup();
    expect(settings.servers.map((server) => server.id)).toEqual(["gopls"]);
  });

  test("substitutes {env:} and {file:} before parsing", () => {
    const globalDir = temp();
    write(globalDir, "command.txt", "my-ls\n");
    write(globalDir, "opencode.json", {
      lsp: {
        typescript: { command: ["{env:LSP_COMMAND}", "--from", "{file:command.txt}"] },
      },
    });
    const settings = resolveSettings(project(), {}, env(globalDir, { LSP_COMMAND: "env-ls" }));
    cleanup();
    expect(settings.servers[0]?.command).toEqual(["env-ls", "--from", "my-ls"]);
  });

  test("recovers quoted environment values and a missing file in a personal overlay", () => {
    const globalDir = temp();
    write(globalDir, "project/demo/opencode.jsonc", {
      lsp: { php: { command: ["{env:CMD}", "{file:missing.txt}"] } },
    });
    const root = project({ "opencode.json": { experimental: { project_overlay: true }, lsp: false } });
    const values = env(globalDir, { CMD: 'a "quoted" path' });
    const settings = resolveSettings(root, {}, values, { projectID: "demo" });
    expect(settings.servers[0]).toMatchObject({ id: "php intelephense", command: [values.CMD, ""], extensions: [".php"] });
    values.OPENCODE_FLAGS = "all,-project_overlay";
    expect(resolveSettings(root, {}, values, { projectID: "demo" }).servers).toEqual([]);
    cleanup();
  });

  test("OPENCODE_CONFIG_CONTENT overrides project files", () => {
    const globalDir = temp();
    const root = project({ "opencode.json": { lsp: { typescript: { command: ["project"] } } } });
    const settings = resolveSettings(
      root,
      {},
      env(globalDir, {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          lsp: { typescript: { command: ["content"] } },
        }),
      }),
    );
    cleanup();
    expect(settings.servers[0]?.command).toEqual(["content"]);
  });

  test("skips project config when disabled", () => {
    const globalDir = temp();
    const root = project({ "opencode.json": { lsp: { typescript: { command: ["project"] } } } });
    const settings = resolveSettings(
      root,
      {},
      env(globalDir, { OPENCODE_CONFIG_PROJECT_DISABLE: "true" }),
    );
    cleanup();
    expect(settings.servers).toEqual([]);
  });

  test("gives the eslint server the settings its language server needs", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", { lsp: { eslint: { command: ["eslint-ls"] } } });
    const settings = resolveSettings(project(), {}, env(globalDir));
    cleanup();
    const eslint = settings.servers.find((server) => server.id === "eslint");
    expect(eslint?.initialization).toMatchObject({
      nodePath: null,
      validate: "probe",
      problems: { shortenToSingleLine: false },
      useFlatConfig: true,
      experimental: { useFlatConfig: false },
      workingDirectory: { mode: "location" },
    });
  });

  test("user initialization deep-merges over the eslint defaults", () => {
    const globalDir = temp();
    write(globalDir, "opencode.json", {
      lsp: {
        eslint: {
          command: ["eslint-ls"],
          initialization: {
            validate: "on",
            problems: { shortenToSingleLine: true },
            experimental: { useFlatConfig: true },
          },
        },
      },
    });
    const settings = resolveSettings(project(), {}, env(globalDir));
    cleanup();
    const eslint = settings.servers.find((server) => server.id === "eslint");
    expect(eslint?.initialization).toMatchObject({
      nodePath: null,
      validate: "on",
      problems: { shortenToSingleLine: true },
      experimental: { useFlatConfig: true },
    });
  });

  test("caps the typescript server's heap and lets the user raise it", () => {
    const defaults = temp();
    write(defaults, "opencode.json", { lsp: { typescript: { command: ["tsls"] } } });
    const capped = resolveSettings(project(), {}, env(defaults));
    cleanup();
    const typescript = capped.servers.find((server) => server.id === "typescript");
    expect(typescript?.initialization).toMatchObject({ maxTsServerMemory: 2048 });

    const custom = temp();
    write(custom, "opencode.json", {
      lsp: { typescript: { command: ["tsls"], initialization: { maxTsServerMemory: 4096 } } },
    });
    const raised = resolveSettings(project(), {}, env(custom));
    cleanup();
    const overridden = raised.servers.find((server) => server.id === "typescript");
    expect(overridden?.initialization).toMatchObject({ maxTsServerMemory: 4096 });
  });

  test("resolves options and defaults", () => {
    const settings = resolveSettings(
      project(),
      {
        diagnostics: false,
        severities: ["error", "warning", 3],
        diagnosticsTimeoutMs: 123,
        warmupTimeoutMs: 456,
        idleShutdownMs: 0,
        maxErrorsPerFile: 2,
        debug: true,
      },
      env(temp()),
    );
    cleanup();
    expect(settings.diagnostics).toBe(false);
    expect(settings.severities).toEqual([1, 2, 3]);
    expect(settings.diagnosticsTimeoutMs).toBe(123);
    expect(settings.warmupTimeoutMs).toBe(456);
    expect(settings.idleShutdownMs).toBe(0);
    expect(settings.maxErrorsPerFile).toBe(2);
    expect(settings.debug).toBe(true);
    expect(settings.initializeTimeoutMs).toBe(45_000);
  });
});
