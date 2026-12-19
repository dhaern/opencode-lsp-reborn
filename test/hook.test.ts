import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createAfterToolHook, touchedFiles, type AfterToolEvent } from "../src/hook.js";
import type { ServerReports } from "../src/diagnostics.ts";
import type { LspPool } from "../src/pool.js";
import type { Settings } from "../src/settings.js";
import { makeTempDir } from "./tmp.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string> = { "src/app.ts": "export const x = 1\n" }): string {
  const root = makeTempDir("opencode-lsp-hook-");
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

function diagnostic(message: string, severity = 1) {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity,
    message,
  };
}

function stubPool(overrides: Partial<LspPool> = {}): LspPool {
  return {
    serversFor: () => [{ id: "fake" }],
    batch: async (files: string[]) => ({ results: files.map((file) => overrides.snapshot?.(file)), others: new Map() }),
    reports: (file: string) => [overrides.snapshot?.(file) ?? []],
    currentOthers: (_uri: string, reports: ServerReports) => [...reports.values()].flatMap((item) => item.diagnostics),
    close: async () => undefined,
    sync: async () => [],
    ...overrides,
  } as unknown as LspPool;
}

function event(partial: Partial<AfterToolEvent> & Pick<AfterToolEvent, "tool" | "input">): AfterToolEvent {
  return {
    status: "completed",
    result: { content: "edited", metadata: {} },
    ...partial,
  };
}

describe("touchedFiles", () => {
  test("collects write targets from the result and the input", () => {
    const root = project();
    const result = touchedFiles(
      event({ tool: "write", input: { path: "src/app.ts" }, result: { output: { target: "src/app.ts" } } }),
      root,
    );
    expect(result.changed).toEqual([join(root, "src/app.ts")]);
    expect(result.deleted).toEqual([]);
  });

  test("splits patch deletes and moves", () => {
    const root = project();
    const result = touchedFiles(
      event({
        tool: "patch",
        input: { patchText: "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch" },
        result: {
          output: {
            applied: [
              { type: "delete", target: "src/gone.ts" },
              { type: "update", target: "src/new.ts" },
            ],
          },
        },
      }),
      root,
    );
    expect(result.changed).toEqual([join(root, "src/new.ts")]);
    expect(result.deleted).toEqual([join(root, "src/gone.ts"), join(root, "src/old.ts")]);
    const recreated = touchedFiles({
      input: { patchText: "*** Update File: a.ts\n*** Move to: b.ts\n*** Add File: a.ts\n+new\n" },
      result: { metadata: { files: [{ file: "b.ts", status: "modified" }, { file: "a.ts", status: "added" }] } },
    }, root);
    expect(recreated.deleted).toEqual([]);
    expect(recreated.changed).toContain(join(root, "a.ts"));
  });
});

describe("createAfterToolHook", () => {
  test("appends errors and sets metadata for the terminal UI", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = stubPool({ snapshot: () => [diagnostic("boom")] });
    const hook = createAfterToolHook(pool, root, settings());
    const target = event({ tool: "edit", input: { path: "src/app.ts" } });

    await hook(target);

    expect(target.result?.content).toContain("LSP errors detected in this file, please fix:");
    expect(target.result?.content).toContain(`<diagnostics file="${file}">`);
    expect(target.result?.content).toContain("ERROR [1:1] boom");
    const diagnostics = target.result?.metadata?.diagnostics as Record<string, unknown>;
    expect(diagnostics["src/app.ts"]).toEqual([diagnostic("boom")]);
    expect(diagnostics[file]).toEqual([diagnostic("boom")]);
  });

  test("appends to an array result", async () => {
    const root = project();
    const pool = stubPool({ snapshot: () => [diagnostic("boom")] });
    const hook = createAfterToolHook(pool, root, settings());
    const target = event({
      tool: "write",
      input: { path: "src/app.ts" },
      result: { content: [{ type: "text", text: "edited" }] },
    });

    await hook(target);
    expect(Array.isArray(target.result?.content)).toBe(true);
    expect((target.result?.content as any[]).at(-1)).toEqual({
      type: "text",
      text: expect.stringContaining("ERROR [1:1] boom"),
    });
  });

  test("uses final patch statuses and shows the current Code Mode snapshot without replacing output", async () => {
    const root = project({ "@types/index.ts": "" });
    const file = join(root, "@types/index.ts");
    const items = [{ ...diagnostic("careful", 2), source: "ts", code: 123 }, diagnostic("later", 2)];
    const closed: string[] = [];
    let checks = 0;
    const hook = createAfterToolHook(stubPool({
      close: async (file) => { closed.push(file); },
      batch: async (_, mode) => {
        if (mode === "sync") checks++;
        return { results: [items], others: new Map() };
      },
      snapshot: () => items,
    }), root, settings({ severities: [2], maxErrorsPerFile: 1 }));
    const metadata = { files: [
      { file: "old.ts", status: "modified" },
      { file: "@types/index.ts", status: "deleted" }, { file: "@types/index.ts", status: "added" },
      { file: "gpu:/remote.ts", status: "deleted" },
    ] };
    const patch = event({
      tool: "patch", input: { patchText: "*** Update File: old.ts\n@@\n-x\n+y\n*** Update File: old.ts\n*** Move to: @types/index.ts\n" },
      result: { output: {}, metadata },
    });
    await hook(patch);
    expect(patch.result?.output).toEqual({});
    expect(closed).toEqual([join(root, "old.ts")]);
    expect(patch.result?.metadata?.diagnostics[file]).toHaveLength(1);
    const outer = event({ tool: "execute", input: {}, result: { content: "ok", metadata } });
    await hook(outer);
    expect(checks).toBe(1);
    expect(outer.result?.content).toContain("WARN [1:1] [ts:123] careful");
    expect(outer.result?.content).not.toContain("please fix");
  });

  test("ignores warnings when only errors are selected", async () => {
    const root = project();
    const pool = stubPool({
      snapshot: () => [diagnostic("careful", 2)],
    });
    const hook = createAfterToolHook(pool, root, settings());
    const target = event({ tool: "edit", input: { path: "src/app.ts" } });

    await hook(target);
    expect(target.result?.content).toBe("edited");
    expect(target.result?.metadata).toEqual({});
  });

  test("drops reports invalidated while the rest of a patch finishes", async () => {
    const root = project({ "a.ts": "", "b.ts": "", "other.ts": "" });
    const other = pathToFileURL(join(root, "other.ts")).href;
    const old = [diagnostic("stale")];
    const others = new Map([[other, new Map([["fake", { at: 1, revision: 1, diagnostics: old }]])]]);
    const pool = stubPool({
      batch: async () => ({ results: [old, old], others }),
      snapshot: (file) => file.endsWith("b.ts") ? [diagnostic("current")] : undefined,
      currentOthers: () => [],
    });
    const files = [{ file: "a.ts", status: "modified" }, { file: "b.ts", status: "modified" }];
    const patch = event({ tool: "patch", input: {}, result: { output: {}, metadata: { files } } });
    await createAfterToolHook(pool, root, settings())(patch);
    expect(patch.result?.content).toContain("current");
    expect(patch.result?.content).toContain(`<diagnostics file="${join(root, "b.ts")}">`);
    expect(patch.result?.content).not.toContain("stale");
    expect(patch.result?.metadata?.diagnostics["a.ts"]).toBeUndefined();
  });

  test("shares a patch header and groups only homogeneous overflowing reports from one provider", async () => {
    const paths = ["api/index.ts", "web/index.ts", "lib/index.ts"];
    const root = project(Object.fromEntries(paths.map((path) => [path, ""])));
    const warning = { ...diagnostic("careful", 2), source: "ts", code: 123 };
    const repeated = [warning, warning, diagnostic("hidden")];
    const pool = stubPool({
      snapshot: () => repeated,
      reports: (file) => file.endsWith("api/index.ts") ? [repeated]
        : file.endsWith("web/index.ts") ? [[warning, { ...warning, code: "123" }, warning]]
        : [[warning], [warning, warning]],
    });
    const files = paths.map((file) => ({ file, status: "modified" }));
    const patch = event({ tool: "execute", input: {}, result: { output: {}, metadata: { files } } });
    await createAfterToolHook(pool, root, settings({ severities: [1, 2], maxErrorsPerFile: 2 }))(patch);
    const text = String(patch.result?.content);
    expect(text).toStartWith(`LSP diagnostics in these files:\nRoot: ${root}\n`);
    expect([...text.matchAll(/<diagnostics file="(.*?)">/g)].map((match) => match[1])).toEqual(paths);
    expect(text).toContain("WARN [ts:123] careful\n2 occurrences at [1:1], [1:1]\n... and 1 more");
    expect(text.match(/WARN \[1:1\]/g)).toHaveLength(4);
    expect(patch.result?.metadata?.diagnostics["api/index.ts"]).toEqual([warning, warning]);
    expect(patch.result?.output).toEqual({});
  });

  test("ignores tools that do not mutate files", async () => {
    const root = project();
    let called = 0;
    const pool = stubPool({
      batch: async () => {
        called++;
        return { results: [], others: new Map() };
      },
    });
    const hook = createAfterToolHook(pool, root, settings());
    await hook(event({ tool: "bash", input: {} }));
    expect(called).toBe(0);
  });

  test("warms the server on read", async () => {
    const root = project();
    const synced: string[] = [];
    const pool = stubPool({
      sync: async (file: string) => {
        synced.push(file);
        return [];
      },
    });
    const hook = createAfterToolHook(pool, root, settings());

    await hook(event({ tool: "read", input: { path: "src/app.ts" }, result: { content: "" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(synced).toEqual([join(root, "src/app.ts")]);
  });

  test("closes deleted files without asking for diagnostics", async () => {
    const root = project();
    const closed: string[] = [];
    let diagnosed = 0;
    const pool = stubPool({
      close: async (file: string) => {
        closed.push(file);
      },
      batch: async () => {
        diagnosed++;
        return { results: [], others: new Map() };
      },
    });
    const hook = createAfterToolHook(pool, root, settings());

    await hook(
      event({
        tool: "write",
        input: {},
        result: { output: { applied: [{ type: "delete", target: "src/app.ts" }] } },
      }),
    );
    expect(closed).toEqual([join(root, "src/app.ts")]);
    expect(diagnosed).toBe(0);
  });

  test("caps the other-file blocks", async () => {
    const root = project({
      "src/app.ts": "",
      "src/a.ts": "",
      "src/b.ts": "",
      "src/c.ts": "",
    });
    const others = new Map(["a", "b", "c"].map((name) => [
      pathToFileURL(join(root, `src/${name}.ts`)).href,
      new Map([["fake", { at: 1, revision: 1, diagnostics: [diagnostic(name)] }]]),
    ]));
    const pool = stubPool({
      batch: async () => ({ results: [[diagnostic("here")]], others }),
      snapshot: () => [diagnostic("here")],
    });
    const hook = createAfterToolHook(pool, root, settings({ maxOtherFiles: 2 }));
    const target = event({ tool: "write", input: { path: "src/app.ts" } });

    await hook(target);
    const text = String(target.result?.content);
    expect(text).toContain("LSP errors detected in other files:");
    expect(text).toContain("src/a.ts");
    expect(text).toContain("src/b.ts");
    expect(text).not.toContain("src/c.ts");
  });

  test("does nothing when the tool failed", async () => {
    const root = project();
    let called = 0;
    const pool = stubPool({
      batch: async () => {
        called++;
        return { results: [], others: new Map() };
      },
    });
    const hook = createAfterToolHook(pool, root, settings());
    await hook(event({ tool: "edit", input: { path: "src/app.ts" }, status: "error" }));
    expect(called).toBe(0);
  });
});
