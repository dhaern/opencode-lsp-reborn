import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LspPool } from "../src/pool.js";
import type { Settings } from "../src/settings.js";
import { LSP_NAMESPACE, lspTools } from "../src/tools.js";
import { makeTempDir } from "./tmp.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string> = { "src/app.ts": "export const x = 1\n" }): string {
  const root = makeTempDir("opencode-lsp-tools-");
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function settings(extra: Partial<Settings> = {}): Settings {
  return {
    servers: [],
    diagnostics: true,
    severities: [1],
    diagnosticsTimeoutMs: 500,
    initializeTimeoutMs: 5_000,
    requestTimeoutMs: 1_000,
    warmupTimeoutMs: 100,
    idleShutdownMs: 0,
    maxErrorsPerFile: 20,
    maxOtherFiles: 5,
    maxWorkspaceSymbols: 20,
    debug: false,
    ...extra,
  };
}

function tool(name: string, pool: LspPool, root: string, extra: Partial<Settings> = {}) {
  const found = lspTools(pool, root, settings(extra)).find((item) => item.name === name);
  if (!found) throw new Error(`tool ${name} not registered`);
  return found as any;
}

const ctx = { signal: new AbortController().signal } as any;

function stubPool(result: (capability: string) => unknown): LspPool {
  return {
    request: async (_file: string, capability: string) => {
      const value = result(capability);
      return Array.isArray(value) ? value : [value];
    },
  } as unknown as LspPool;
}

describe("lsp tools", () => {
  test("rejects positions below 1", () => {
    const root = project();
    const definition = tool("definition", stubPool(() => null), root);
    expect(() => definition.input.parse({ path: "src/app.ts", line: 0, character: 1 })).toThrow();
    expect(definition.input.parse({ path: "src/app.ts", line: 1, character: 1 })).toEqual({
      path: "src/app.ts",
      line: 1,
      character: 1,
    });
  });

  test("formats definition locations as path:line:character", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const definition = tool(
      "definition",
      stubPool(() => [
        {
          uri: pathToFileURL(file).href,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        },
        { uri: pathToFileURL(file).href, range: { start: { line: 2, character: 3 } } },
      ]),
      root,
    );

    const result = await definition.execute({ path: "@src/app.ts", line: 1, character: 1 }, ctx);
    expect(result.content).toBe("src/app.ts:1:1\nsrc/app.ts:3:4");
    expect(result.metadata).toEqual({ operation: "goToDefinition", path: "src/app.ts" });
  });

  test("refuses paths outside the project", async () => {
    const root = project();
    const outside = project({ "secret.ts": "" });
    const definition = tool("definition", stubPool(() => null), root);

    const result = await definition.execute(
      { path: join(outside, "secret.ts"), line: 1, character: 1 },
      ctx,
    );
    expect(result.content).toStartWith("LSP error:");
    expect(result.content).toContain("outside the project");
    expect(result.metadata).toEqual({ operation: "goToDefinition", error: true });
  });

  test("renders hover markdown for a literal @ path even when both files exist", async () => {
    const root = project({ "@types/index.ts": "", "types/index.ts": "" });
    const hover = tool(
      "hover",
      stubPool(() => [{ contents: { kind: "markdown", value: "**const** x: number" } }]),
      root,
    );

    const result = await hover.execute({ path: "@types/index.ts", line: 1, character: 1 }, ctx);
    expect(result.metadata.path).toBe("@types/index.ts");
    expect(result.content).toBe("**const** x: number");
  });

  test("caps workspace symbols and points at a narrower query", async () => {
    const root = project();
    const symbols = Array.from({ length: 25 }, (_, index) => ({
      name: `symbol${index}`,
      kind: 12,
      location: {
        uri: pathToFileURL(join(root, "src/app.ts")).href,
        range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },
      },
    }));
    const workspace = tool("symbols", stubPool(() => symbols), root);

    const result = await workspace.execute(
      { path: "src/app.ts", scope: "workspace", query: "" },
      ctx,
    );
    const lines = result.content.split("\n");
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toBe("... and 5 more; use a more specific query");
  });

  test("returns the server error instead of throwing", async () => {
    const root = project();
    const definition = tool(
      "definition",
      {
        request: async () => {
          throw new Error("No LSP server for this file could start.");
        },
      } as unknown as LspPool,
      root,
    );

    const result = await definition.execute({ path: "src/app.ts", line: 1, character: 1 }, ctx);
    expect(result.content).toContain("No LSP server for this file could start.");
    expect(result.metadata).toEqual({ operation: "goToDefinition", error: true });
  });
});

describe("catalog descriptions", () => {
  // Code Mode truncates a tool description with an ellipsis around 119
  // characters; anything past that never reaches the model.
  const BUDGET = 110;

  function registered() {
    return lspTools({} as LspPool, "/tmp/project", settings());
  }

  test("every tool and the namespace fit the budget", () => {
    expect(LSP_NAMESPACE.description.length).toBeLessThanOrEqual(BUDGET);
    for (const item of registered()) {
      expect(item.description.length, item.name).toBeLessThanOrEqual(BUDGET);
    }
  });

  test("keeps every parameter description short enough for the catalog", () => {
    for (const item of registered()) {
      for (const [name, property] of Object.entries(item.input.shape)) {
        const description = property.description ?? "";
        expect(description.length, `${item.name}.${name}`).toBeGreaterThan(0);
        expect(
          description.split(/\s+/).filter(Boolean).length,
          `${item.name}.${name}`,
        ).toBeLessThanOrEqual(6);
      }
    }
  });
});
