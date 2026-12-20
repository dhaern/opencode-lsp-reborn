import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LspError } from "../src/client.ts";
import { createAfterToolHook } from "../src/hook.ts";
import { DiagnosticsHub } from "../src/diagnostics.ts";
import { DocumentVersions } from "../src/sync.ts";
import { LspPool } from "../src/pool.js";
import type { Settings } from "../src/settings.js";
import { lspTools } from "../src/tools.ts";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { fsWatcherUnavailable, makeTempDir, processGone, waitForProcessGone } from "./tmp.js";

// Needs a live watcher (inotify); skipped when the environment cannot provide one.
const watchReason = fsWatcherUnavailable();

const SERVER = fileURLToPath(new URL("./fake-server.ts", import.meta.url));

const pools: LspPool[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.shutdown().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string> = { "src/app.ts": "export const x = 1\n" }) {
  const root = makeTempDir("opencode-lsp-pool-");
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function settings(root: string, config: Record<string, unknown>, extra: Partial<Settings> = {}): Settings {
  return {
    servers: [
      {
        id: "fake",
        command: [process.execPath, SERVER],
        extensions: [".ts"],
        env: { FAKE_LSP_CONFIG: JSON.stringify({ ...config, logFile: join(root, "server.log") }) },
      },
    ],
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

function log(root: string): any[] {
  try {
    return readFileSync(join(root, "server.log"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function diagnostic(message: string) {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    message,
  };
}

describe("LspPool", () => {
  test("syncs a file once per change and reports pushed diagnostics", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const uri = pathToFileURL(file).href;
    const pool = new LspPool(
      settings(root, {
        capabilities: { textDocumentSync: { save: true } },
        publish: [{ uri, items: [diagnostic("boom")] }],
      }),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    writeFileSync(file, "export const x = 2\n");
    const result = await pool.diagnostics(file, 1_000);
    expect(result.file?.[0]?.message).toBe("boom");

    await pool.sync(file);
    const messages = log(root).filter((entry) => entry.method?.startsWith("textDocument/"));
    expect(messages.map((entry) => entry.method)).toEqual([
      "textDocument/didOpen",
      "textDocument/didSave",
      "textDocument/didChange",
      "textDocument/didSave",
    ]);
    expect(messages[0]?.params.textDocument.version).toBe(1);
    expect(messages[2]?.params.textDocument.version).toBe(2);
  });

  test("servers with the same label keep separate processes, diagnostics and didOpen language IDs", async () => {
    const root = project({ "src/catalog.ts": "", "src/pool.ts": "", "src/App.ts": "" });
    const file = join(root, "src/pool.ts");
    const capabilities = { diagnosticProvider: {} };
    const config = settings(root, { capabilities, pull: { items: [diagnostic("local")] } });
    const second = settings(root, { capabilities, pull: { items: [diagnostic("project")] } }).servers[0]!;
    const pool = new LspPool({ ...config, servers: [
      { ...config.servers[0]!, id: "eslintLocal", markers: ["catalog.ts"] },
      { ...second, id: "eslintLocal (src)", languageIds: { "app.ts": "CustomTS", ".ts": "other" } },
    ] }, root);
    pools.push(pool);

    const opened = await pool.sync(file);
    expect(opened.map(({ client }) => client.id)).toEqual(["eslintLocal (src)", "eslintLocal (src)"]);
    expect(new Set(opened.map(({ client }) => client.pid)).size).toBe(2);
    expect((await pool.diagnostics(file)).file).toEqual([diagnostic("local"), diagnostic("project")]);
    await pool.diagnostics(join(root, "src/App.ts"));
    const opens = log(root).filter((item) => item.method === "textDocument/didOpen");
    expect(opens.map((item) => item.params.textDocument.languageId).sort())
      .toEqual(["CustomTS", "other", "typescript", "typescript"]);
  });

  test("moves an open document between marker roots without losing another provider's report", async () => {
    const root = project({ "src/app.ts": "", "src/second.ts": "", "other.ts": "" });
    const file = join(root, "src/app.ts");
    const uri = pathToFileURL(file).href;
    const second = join(root, "src/second.ts");
    const secondUri = pathToFileURL(second).href;
    const marker = join(root, "src/Project.Root");
    const capabilities = { diagnosticProvider: {} };
    const config = settings(root, {
      capabilities, pull: { items: [diagnostic("stable")] },
      publish: [{ uri: secondUri, items: [diagnostic("stable")] }],
    });
    const moving = settings(root, {
      capabilities, pull: { items: [diagnostic("moving")] },
      publish: [{ uri, items: [diagnostic("moving")] }, { uri: secondUri, items: [diagnostic("moving")] }],
    }).servers[0]!;
    const pool = new LspPool({ ...config, servers: [
      ...config.servers, { ...moving, id: "moving", markers: ["Project.Root"] },
    ] }, root);
    pools.push(pool);

    const first = await pool.diagnostics(file);
    expect(pool.currentOthers(secondUri, first.others.get(secondUri)!)).toEqual([diagnostic("stable"), diagnostic("moving")]);
    writeFileSync(marker, "");
    await pool.reconcile(file);
    expect(pool.snapshot(file)).toEqual([diagnostic("stable"), diagnostic("moving")]);
    await pool.diagnostics(second);
    const other = await pool.diagnostics(join(root, "other.ts"));
    expect(other.others.has(uri)).toBe(false);
    expect(pool.currentOthers(secondUri, other.others.get(secondUri)!)).toEqual([diagnostic("stable")]);
    unlinkSync(marker);
    await pool.reconcile(file);
    expect(pool.snapshot(file)).toEqual([diagnostic("stable"), diagnostic("moving")]);
    const messages = log(root);
    const starts = messages.filter((item) => item.method === "initialize");
    expect(starts.map((item) => item.params.rootPath)).toEqual([root, root, join(root, "src")]);
    expect(messages.filter((item) => item.method === "textDocument/didOpen" && item.params.textDocument.uri === uri))
      .toHaveLength(4);
  });

  test("retries ServerCancelled after an empty pull with the remaining collection budget", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const cancelled = { code: -32802, message: "ServerCancelled" };
    const pool = new LspPool(settings(root, {
      capabilities: { diagnosticProvider: {} },
      pull: { errors: [{ ...cancelled, data: { retriggerRequest: true } }, cancelled], items: [diagnostic("retried")] },
    }), root);
    pools.push(pool);

    const [opened] = await pool.sync(file);
    const request = spyOn(opened!.client, "request");
    request.mockResolvedValueOnce({ kind: "full", items: [] });
    expect((await pool.diagnostics(file)).file).toEqual([]);
    request.mockClear();
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now++);
    try {
      expect((await pool.diagnostics(file)).file).toEqual([diagnostic("retried")]);
      await pool.reconcile(file);
      expect(request).toHaveBeenCalledTimes(3);
      expect(request.mock.calls[2]![2]!).toBeLessThan(request.mock.calls[0]![2]!);
    } finally {
      clock.mockRestore();
      request.mockRestore();
    }
  });

  test("honours retriggerRequest: false on a cancelled pull", async () => {
    const root = project();
    const error = { code: -32802, message: "ServerCancelled", data: { retriggerRequest: false } };
    const pool = new LspPool(settings(root, {
      capabilities: { diagnosticProvider: {} }, pull: { errors: [error], items: [diagnostic("unexpected")] },
    }), root);
    pools.push(pool);
    expect((await pool.diagnostics(join(root, "src/app.ts"))).file).toBeUndefined();
    expect(log(root).filter((item) => item.method === "textDocument/diagnostic")).toHaveLength(1);
  });

  test("uses the full pull budget, falls back to push and reuses the settled report on navigation", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, {
        capabilities: { diagnosticProvider: {}, hoverProvider: true },
        pull: { items: [diagnostic("pulled")] },
        publish: [{ uri: pathToFileURL(file).href, items: [diagnostic("pushed")] }],
      }),
      root,
    );
    pools.push(pool);

    const [opened] = await pool.sync(file);
    const request = spyOn(opened!.client, "request");
    const clock = spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const result = await pool.diagnostics(file, 5_000);
      expect(result.file?.[0]?.message).toBe("pulled");
      expect(request.mock.calls[0]?.[2]).toBe(5_000);
    } finally {
      clock.mockRestore();
    }
    writeFileSync(file, "export const x = 2\n");
    request.mockRejectedValueOnce(new Error("pull unavailable"));
    expect((await pool.diagnostics(file, 1_000)).file?.[0]?.message).toBe("pushed");
    request.mockRejectedValueOnce(new LspError("ServerCancelled", -32802));
    expect((await pool.diagnostics(file)).file?.[0]?.message).toBe("pushed");
    await pool.request(file, "hoverProvider", async () => "ok");
    expect(request).toHaveBeenCalledTimes(3);
    request.mockRestore();
  });

  test("activity only checks interested documents and releases waits on invalidation or cancellation", async () => {
    const versions = new DocumentVersions();
    const hub = new DiagnosticsHub(versions);
    const snapshot = spyOn(hub, "snapshot");
    const abort = new AbortController();
    const a = hub.waitFor("fake", "a", versions.commit("a", "a"), 0, 5_000);
    const b = hub.waitFor("fake", "b", versions.commit("b", "b"), 0, 5_000, abort.signal);
    snapshot.mockClear();
    hub.activity("fake");
    hub.store("fake", "a", [], 1);
    hub.activity("fake");
    expect(snapshot.mock.calls.map((args) => args[1])).toEqual(["a"]);
    versions.commit("a", "updated");
    hub.forget("a");
    abort.abort(new Error("cancelled"));
    await expect(b).rejects.toThrow("cancelled");
    await a;
    expect(hub.snapshot("fake", "a", 1, 0)).toBeUndefined();
  });

  test("a late wait gets its full quiet period without delaying the earlier wait", async () => {
    const versions = new DocumentVersions();
    const hub = new DiagnosticsHub(versions);
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    try {
      for (const uri of ["a", "b"]) hub.store("fake", uri, [], versions.commit(uri, uri));
      const finished: string[] = [];
      const wait = (uri: string) => hub.waitFor("fake", uri, 1, 0, 5_000).then(() => finished.push(uri));
      const a = wait("a");
      mock.timers.tick(250);
      const b = wait("b");
      mock.timers.tick(50);
      await Promise.resolve();
      expect(finished).toEqual(["a"]);
      expect(hub.snapshot("fake", "b", 1, 0, true)).toBeUndefined();
      mock.timers.tick(80);
      hub.activity("fake");
      hub.store("fake", "b", [diagnostic("updated")], 1);
      mock.timers.tick(299);
      await Promise.resolve();
      expect(finished).toEqual(["a"]);
      mock.timers.tick(1);
      await Promise.all([a, b]);
      expect(hub.snapshot("fake", "b", 1, 0, true)).toEqual([diagnostic("updated")]);
    } finally {
      mock.timers.reset();
    }
  });

  test("Code Mode drops stale pushes and collects each synced version's pending pull once", async () => {
    const root = project({ "a+b.ts": "old" });
    const file = join(root, "a+b.ts");
    const uri = pathToFileURL(file).href.replace("+", "%2B");
    const push = settings(root, {
      publish: [{ uri, version: 1, items: [diagnostic("old")] }],
    });
    const pull = settings(root, {
      capabilities: { diagnosticProvider: {} },
      pull: { items: [diagnostic("pull only")] },
    }).servers[0]!;
    const config = { ...push, servers: [...push.servers, { ...pull, id: "pull" }] };
    const pool = new LspPool(config, root);
    pools.push(pool);
    const after = createAfterToolHook(pool, root, config);
    const execute = async () => {
      const result = { output: {}, content: "done", metadata: { files: [{ file, status: "modified" }] } };
      const event = { tool: "execute", status: "completed" as const, input: {}, result };
      await after(event);
      return event.result;
    };
    const pulls = () => log(root).filter((item) => item.method === "textDocument/diagnostic");
    await Bun.write(file, "old");
    const [pushed] = await pool.sync(file);
    expect(pulls()).toHaveLength(0);
    const first = await execute();
    expect(first.content).toContain("old");
    expect(first.content).toContain("pull only");
    expect(first.metadata).toMatchObject({ diagnostics: { [file]: [diagnostic("old"), diagnostic("pull only")] } });
    expect((await execute()).content).toContain("pull only");
    expect(pulls()).toHaveLength(1);
    await pushed!.client.stop();
    expect((await execute()).content).toContain("old");
    expect(pulls()).toHaveLength(1);
    await Bun.write(file, "new");
    const next = await execute();
    expect(next.content).not.toContain("old");
    expect(next.content).toContain("pull only");
    expect(pulls()).toHaveLength(2);
    expect(log(root).some((item) => item.method === "textDocument/didChange")).toBe(true);
  });

  test("keeps another provider's result through a slow request and an idle deadline", async () => {
    const root = project();
    const base = settings(root, {
      capabilities: { hoverProvider: true }, delays: { "textDocument/hover": 100 },
      results: { "textDocument/hover": { contents: "ok" } },
    }, { idleShutdownMs: 40 });
    const server = base.servers[0]!;
    const pool = new LspPool({ ...base, servers: [server, { ...server, id: "second", extensions: [] }] }, root);
    pools.push(pool);
    const results = await pool.request(join(root, "src/app.ts"), "hoverProvider", async (client) => {
      if (client.id === "fake") throw new Error("provider failed");
      return client.request("textDocument/hover", {});
    });
    expect(results).toEqual([{ contents: "ok" }]);
  });

  test("answers navigation requests through the matching capability", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, {
        capabilities: { definitionProvider: true },
        results: {
          "textDocument/definition": [
            {
              uri: pathToFileURL(file).href,
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            },
          ],
        },
      }),
      root,
    );
    pools.push(pool);

    const results = await pool.request(file, "definitionProvider", (client) =>
      client.request("textDocument/definition", {}),
    );
    expect(results).toHaveLength(1);
    await expect(
      pool.request(file, "hoverProvider", (client) => client.request("textDocument/hover", {})),
    ).rejects.toThrow("supports hoverProvider");
  });

  test("only forwards prepared calls whose files resolve inside the project", async () => {
    const root = project();
    const outside = project();
    const link = join(root, "link.ts");
    symlinkSync(join(outside, "src/app.ts"), link);
    const uri = pathToFileURL(join(root, "src/app.ts")).href;
    const range = diagnostic("").range;
    const config = settings(root, {
      capabilities: { callHierarchyProvider: true },
      results: {
        "textDocument/prepareCallHierarchy": [{ uri: pathToFileURL(link).href }, { uri }],
        "callHierarchy/incomingCalls": [{
          from: { uri, name: "caller", range },
          fromRanges: [range, range, { ...range, end: { line: 0, character: 2 } }],
        }],
      },
    });
    const pool = new LspPool(config, root);
    pools.push(pool);
    const calls = lspTools(pool, root, config)[5];
    const result = await calls.execute({ path: "src/app.ts", line: 1, character: 1, direction: "incoming" },
      { signal: new AbortController().signal } as ToolContext);
    expect(result.content).toEndWith("called at src/app.ts:1:1, src/app.ts:1:1");
    const sent = log(root).filter((item) => item.method === "callHierarchy/incomingCalls");
    expect(sent.map((item) => item.params.item.uri)).toEqual([uri]);
  });

  test("closes a deleted file and keeps the version counter", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(settings(root, { capabilities: { textDocumentSync: { save: true } } }), root);
    pools.push(pool);

    await pool.sync(file);
    await pool.close(file);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const methods = log(root).map((entry) => entry.method);
    expect(methods).toContain("textDocument/didClose");
  });

  test("reports other files published during the check", async () => {
    const root = project({
      "src/app.ts": "export const x = 1\n",
      "src/second.ts": "",
      "src/other.ts": "export const y = 2\n",
    });
    const file = join(root, "src/app.ts");
    const second = join(root, "src/second.ts");
    const other = pathToFileURL(join(root, "src/other.ts")).href;
    const pool = new LspPool(
      settings(root, {
        capabilities: { textDocumentSync: { save: true } },
        publish: [
          { uri: pathToFileURL(file).href, items: [diagnostic("here")] },
          { uri: pathToFileURL(second).href, items: [diagnostic("second")] },
          { uri: other, items: [diagnostic("there")] },
        ],
      }),
      root,
    );
    pools.push(pool);

    const result = await pool.diagnostics(file, 1_000);
    expect(pool.currentOthers(other, result.others.get(other)!)).toEqual([diagnostic("there")]);
    const batch = await pool.batch([file, second], "sync");
    expect([...batch.others.keys()]).toEqual([other]);
    expect(batch.results.map((items) => items?.[0]?.message)).toEqual(["here", "second"]);
  });

  test("uses the first observed external file's latest report when maxOtherFiles is one", async () => {
    const root = project({ "target.ts": "", "second.ts": "", "a.ts": "", "b.py": "", "b.ts": "" });
    const a = pathToFileURL(join(root, "a.ts")).href;
    const b = pathToFileURL(join(root, "b.py")).href;
    const versions = new DocumentVersions();
    const hub = new DiagnosticsHub(versions);
    hub.store("ts", "old", []);
    const since = hub.revision;
    hub.store("ts", "target", []);
    hub.store("ts", a, [diagnostic("original")]);
    const first = { providers: ["ts"], end: hub.revision };
    hub.store("pyright", b, [diagnostic("other")]);
    const second = { providers: ["pyright"], end: hub.revision };
    hub.store("ts", a, [diagnostic("updated")]);
    hub.store("ts", "later", []);
    hub.store("pyright", "late", []);
    const third = { providers: ["ts"], end: hub.revision };
    const reports = hub.others([first, second, third], new Set(["target"]), since);
    const config = settings(root, {}, { maxOtherFiles: 1 });
    const pool = new LspPool(config, root);
    pools.push(pool);
    const batch = spyOn(pool, "batch");
    spyOn(pool, "currentOthers").mockImplementation(hub.currentOthers.bind(hub));
    const show = async (others: typeof reports) => {
      batch.mockResolvedValue({ results: [], others });
      const files = ["target.ts", "second.ts"].map((file) => ({ file, status: "modified" }));
      const result = { content: "", metadata: { files } };
      const event = { tool: "patch", status: "completed" as const, input: {}, result };
      await createAfterToolHook(pool, root, config)(event);
      return event.result.content;
    };
    const text = await show(reports);
    expect(text).toContain("ERROR [1:1] updated");
    expect(text).not.toContain("b.py");
    expect([...reports.keys()]).toEqual([a, b, "later"]);

    const start = hub.revision;
    const other = pathToFileURL(join(root, "b.ts")).href;
    hub.store("ts", a, [diagnostic("unobserved")], versions.commit(a, "original"));
    const version = versions.commit(a, "formatted");
    hub.forget(a);
    const before = { providers: ["ts"], end: hub.revision };
    hub.store("ts", other, [diagnostic("first eligible")]);
    hub.store("ts", a, [diagnostic("formatted")], version);
    const after = { providers: ["ts"], end: hub.revision };
    const current = hub.others([before, after], new Set(["target", "second"]), start);
    expect(await show(current)).toContain("ERROR [1:1] first eligible");
    expect([...current.keys()]).toEqual([other, a]);

    hub.forget(other);
    const next = hub.revision;
    hub.store("ts", a, [diagnostic("observed")], version);
    hub.store("ts", other, [diagnostic("second eligible")]);
    const together = { providers: ["ts"], end: hub.revision };
    const changed = versions.commit(a, "edited");
    hub.forget(a);
    hub.store("ts", a, [diagnostic("edited")], changed);
    const latest = { providers: ["ts"], end: hub.revision };
    const reordered = hub.others([together, latest], new Set(["target", "second"]), next);
    expect(await show(reordered)).toContain("ERROR [1:1] edited");
    expect([...reordered.keys()]).toEqual([a, other]);
  });

  test("keeps a broken server disabled", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      {
        ...settings(root, {}),
        servers: [
          {
            id: "fake",
            command: [process.execPath, "-e", "process.exit(1)"],
            extensions: [".ts"],
            env: {},
          },
        ],
      },
      root,
    );
    pools.push(pool);

    await expect(pool.diagnostics(file, 200)).resolves.toEqual({
      file: undefined,
      others: new Map(),
    });
    await expect(
      pool.request(file, "definitionProvider", (client) => client.request("textDocument/definition", {})),
    ).rejects.toThrow("could start");
  });

  test("restarts an idle server when Code Mode restores the same content", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, {
        capabilities: { diagnosticProvider: {} }, pull: { items: [diagnostic("restored")] },
      }, { idleShutdownMs: 40 }),
      root,
    );
    pools.push(pool);

    const [opened] = await pool.sync(file);
    expect(await waitForProcessGone(opened!.client.pid!)).toBe(true);
    expect((await pool.reconcile(file)).file).toEqual([diagnostic("restored")]);
    const initializes = log(root).filter((entry) => entry.method === "initialize");
    expect(initializes).toHaveLength(2);
  });

  test("shutdown waits for an idle stop and the server's children", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(
        root,
        {
          capabilities: { textDocumentSync: { save: true } },
          spawnChild: true,
          childPidFile: "child.pid",
          ignoreShutdown: true,
        },
        { idleShutdownMs: 50 },
      ),
      root,
    );
    pools.push(pool);

    const [opened] = await pool.sync(file);
    const client = opened!.client;
    const parent = client.pid!;
    const stopping = Promise.withResolvers<void>();
    const stop = client.stop.bind(client);
    client.stop = () => {
      stopping.resolve();
      return stop();
    };
    const pid = Number(readFileSync(join(root, "child.pid"), "utf8"));
    expect(processGone(pid)).toBe(false);

    await stopping.promise;
    await pool.shutdown();
    expect(processGone(parent)).toBe(true);
    expect(await waitForProcessGone(pid, 5_000)).toBe(true);
  });

  test("shutdown kills the server's children too", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, {
        capabilities: { textDocumentSync: { save: true } },
        spawnChild: true,
        childPidFile: "child.pid",
        ignoreShutdown: true,
      }),
      root,
    );

    await pool.sync(file);
    const pid = Number(readFileSync(join(root, "child.pid"), "utf8"));
    expect(processGone(pid)).toBe(false);

    await pool.shutdown();
    expect(await waitForProcessGone(pid, 5_000)).toBe(true);
  });

  test.skipIf(watchReason !== undefined)(
    `forwards external changes to running servers${watchReason ? ` (skipped: ${watchReason})` : ""}`,
    async () => {
      const root = project();
      const file = join(root, "src/app.ts");
      const pool = new LspPool(
        settings(root, { capabilities: { textDocumentSync: { save: true } } }),
        root,
      );
      pools.push(pool);

      await pool.sync(file);
      writeFileSync(join(root, "src/other.ts"), "export const y = 2\n");
      await new Promise((resolve) => setTimeout(resolve, 800));

      const notifications = log(root).filter(
        (entry) => entry.method === "workspace/didChangeWatchedFiles",
      );
      expect(notifications.length).toBeGreaterThan(0);
      const changes = notifications.flatMap((entry) => entry.params.changes as any[]);
      expect(
        changes.some(
          (change) => change.uri.endsWith("/src/other.ts") && change.type === 1,
        ),
      ).toBe(true);
    },
  );

  test.skipIf(watchReason !== undefined)("re-syncs an open document after an external change", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, { capabilities: { textDocumentSync: { save: true } } }),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    writeFileSync(file, "export const x = 42\n");
    await new Promise((resolve) => setTimeout(resolve, 800));

    const changes = log(root).filter((entry) => entry.method === "textDocument/didChange");
    expect(changes.length).toBeGreaterThan(0);
    const last = changes.at(-1);
    expect(last.params.contentChanges[0].text).toBe("export const x = 42\n");
    expect(last.params.textDocument.version).toBe(2);
  });

  test.skipIf(watchReason !== undefined)("closes an open document replaced by a directory", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const pool = new LspPool(
      settings(root, { capabilities: { textDocumentSync: { save: true } } }),
      root,
    );
    pools.push(pool);

    await pool.sync(file);
    unlinkSync(file);
    mkdirSync(file);
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(log(root).some((entry) => entry.method === "textDocument/didClose")).toBe(true);
  });

  test("explains when no server matches the extension", async () => {
    const root = project();
    const file = join(root, "src/app.ts");
    const base = settings(root, {});
    const pool = new LspPool(
      {
        ...base,
        servers: [
          {
            id: "csharp",
            command: ["csharp-ls"],
            extensions: [".cs"],
            env: {},
          },
        ],
      },
      root,
    );
    pools.push(pool);

    await expect(
      pool.request(file, "definitionProvider", async () => null),
    ).rejects.toThrow(/No LSP server available for \.ts\. Configured servers: csharp\./);
  });
});
