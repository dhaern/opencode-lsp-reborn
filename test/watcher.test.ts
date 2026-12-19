import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHANGED,
  CREATED,
  DELETED,
  ignored,
  ProjectWatcher,
  type WatchedFileChange,
} from "../src/watcher.js";
import { fsWatcherUnavailable, makeTempDir } from "./tmp.js";

// A live watcher needs inotify instances; a sandbox can exhaust them. The
// runtime degrades gracefully, so these tests skip with the reason instead of
// reporting an environment limit as a failure.
const watchReason = fsWatcherUnavailable();
const withWatcher = test.skipIf(watchReason !== undefined);
const title = (name: string) => (watchReason ? `${name} (skipped: ${watchReason})` : name);

const roots: string[] = [];
const watchers: ProjectWatcher[] = [];

afterEach(() => {
  for (const watcher of watchers.splice(0)) watcher.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(prepare?: (root: string) => void) {
  const root = makeTempDir("opencode-lsp-watch-");
  roots.push(root);
  prepare?.(root);
  const changes: WatchedFileChange[] = [];
  const watcher = new ProjectWatcher(root, (batch) => changes.push(...batch), () => undefined, 30);
  watchers.push(watcher);
  await watcher.start();
  return { root, changes, watcher };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for the watcher");
}

describe("ProjectWatcher", () => {
  withWatcher(title("inventories existing files and adopts a replaced directory without following links"), async () => {
    const { root, changes } = await setup((root) => {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src/old.ts"), "old");
      writeFileSync(join(root, "src/other.ts"), "other");
    });
    const src = join(root, "src");
    const seen = (suffix: string, type: number) => changes.some((item) => item.uri.endsWith(suffix) && item.type === type);
    writeFileSync(join(root, "ready.ts"), "ready");
    await waitFor(() => seen("/ready.ts", CREATED));
    writeFileSync(join(src, "old.ts"), "edit");
    await waitFor(() => seen("/src/old.ts", CHANGED));
    renameSync(src, join(root, "dist"));
    mkdirSync(src);
    symlinkSync(join(root, "dist"), join(src, "link"), "dir");
    writeFileSync(join(src, "new.ts"), "new");
    await waitFor(() => seen("/src/new.ts", CREATED) && seen("/src/other.ts", DELETED));
    writeFileSync(join(src, "new.ts"), "edit");
    await waitFor(() => seen("/src/new.ts", CHANGED));
    expect(changes.some((change) => change.uri.includes("/link/"))).toBe(false);

    // Unlike a rename, removal lets the filesystem reuse the watched inode immediately.
    rmSync(src, { recursive: true });
    mkdirSync(src);
    writeFileSync(join(src, "rebuilt.ts"), "rebuilt");
    await waitFor(() => seen("/src/rebuilt.ts", CREATED));
    writeFileSync(join(src, "later.ts"), "later");
    await waitFor(() => seen("/src/later.ts", CREATED));
  });

  withWatcher(title("reports created, changed and deleted files"), async () => {
    const { root, changes, watcher } = await setup();
    const file = join(root, "src/app.ts");
    mkdirSync(join(root, "src"));

    writeFileSync(file, "export const x = 1\n");
    await watcher.prioritize(file, [root]);
    await waitFor(() => changes.some((change) => change.type === CREATED));
    expect(changes.some((change) => change.type === DELETED)).toBe(false);

    writeFileSync(file, "export const x = 2\n");
    await waitFor(() => changes.some((change) => change.type === CHANGED));

    unlinkSync(file);
    await waitFor(() => changes.some((change) => change.type === DELETED));
  });

  withWatcher(title("ignores dependency and build directories"), async () => {
    const { root, changes } = await setup();
    mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });

    writeFileSync(join(root, "node_modules/pkg/index.js"), "x");
    writeFileSync(join(root, "src/app.ts"), "y");
    await waitFor(() => changes.some((change) => change.uri.endsWith("/src/app.ts")));

    expect(changes.some((change) => change.uri.includes("node_modules"))).toBe(false);
  });

  withWatcher(title("ignores log files"), async () => {
    const { root, changes } = await setup();
    writeFileSync(join(root, "server.log"), "x");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(changes).toEqual([]);
  });

  withWatcher(title("announces the files of a directory removed as a whole"), async () => {
    const { root, changes } = await setup();
    const dir = join(root, "src");
    mkdirSync(dir);
    writeFileSync(join(dir, "app.ts"), "export const x = 1\n");
    await waitFor(() => changes.some((change) => change.type === CREATED));

    // inotify drops the watches of the files together with the directory, so
    // the deletion must be announced from the tracked directory, not by event.
    rmSync(dir, { recursive: true });
    await waitFor(() =>
      changes.some((change) => change.type === DELETED && change.uri.endsWith("/src/app.ts")),
    );
  });

  withWatcher(title("keeps watching after a directory is removed"), async () => {
    const { root, changes } = await setup();
    mkdirSync(join(root, "src"));
    rmSync(join(root, "src"), { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 300));

    writeFileSync(join(root, "other.ts"), "export const y = 2\n");
    await waitFor(() => changes.some((change) => change.uri.endsWith("/other.ts")));
  });

  withWatcher(title("announces a nested file even when prioritized before the parent scan"), async () => {
    const { root, changes, watcher } = await setup();
    const file = join(root, "src/deep/app.ts");
    mkdirSync(join(root, "src/deep"), { recursive: true });
    writeFileSync(file, "export const x = 1\n");
    await watcher.prioritize(file, [root]);
    await waitFor(() => changes.some((change) => change.uri.endsWith("/src/deep/app.ts")));
    expect(changes.map((change) => change.type)).toEqual([CREATED]);
  });
});

describe("ignored", () => {
  // The filter is the part worth testing without a live watcher: it decides
  // what reaches the language servers.
  const root = "/work";

  test("keeps source files and drops dependencies and build output", () => {
    expect(ignored(root, "/work/src/app.ts")).toBe(false);
    expect(ignored(root, "/work/node_modules/pkg/index.js")).toBe(true);
    expect(ignored(root, "/work/dist/app.js")).toBe(true);
    expect(ignored(root, "/work/build/out.js")).toBe(true);
    expect(ignored(root, "/work/.git/index")).toBe(true);
  });

  test("drops editor and temp noise", () => {
    expect(ignored(root, "/work/src/app.ts~")).toBe(true);
    expect(ignored(root, "/work/src/app.ts.swp")).toBe(true);
    expect(ignored(root, "/work/src/.DS_Store")).toBe(true);
    expect(ignored(root, "/work/server.log")).toBe(true);
    expect(ignored(root, "/work/state.lock")).toBe(true);
    expect(ignored(root, "/work/Cargo.lock")).toBe(false);
  });

  test("drops the root itself and anything outside it", () => {
    expect(ignored(root, "/work")).toBe(true);
    expect(ignored(root, "/elsewhere/file.ts")).toBe(true);
  });
});
