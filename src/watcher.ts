import { watch, type FSWatcher, type Stats } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { BUILTIN_SERVERS, nearest } from "./catalog.ts";
import { fileUri, insideProject, normalizeDrive, within } from "./paths.ts";

export const CREATED = 1;
export const CHANGED = 2;
export const DELETED = 3;
export interface WatchedFileChange {
  readonly uri: string;
  readonly type: 1 | 2 | 3;
}

const MAX_DIRS = 2_048;
const MAX_FILES = 50_000;
const PRUNED = new Set([
  ".git", ".hg", ".svn", "node_modules", "dist", "build", "bin", "obj", "target", ".next",
  ".turbo", ".cache", "coverage", "vendor", ".venv", "__pycache__", ".tmp",
]);
const MARKERS = new Set(Object.values(BUILTIN_SERVERS).flatMap(({ markers }) => markers));
const PROJECT = [".git", "package.json", "go.mod", "Cargo.toml", "pyproject.toml", "CMakeLists.txt", "global.json"];

export function ignored(root: string, file: string) {
  if (!within(root, file) || root === file) return true;
  if (relative(root, file).split(sep).some((part) => PRUNED.has(part))) return true;
  const name = basename(file);
  return name === ".DS_Store" || /(?:~|\.(?:swp|swo|tmp|log|pid))$/.test(name)
    || (name.endsWith(".lock") && !MARKERS.has(name));
}

function broad(dir: string) {
  return dirname(dir) === dir || within(dir, homedir());
}

// Ancestors only observe the active branch. Local directories don't descend into siblings.
const BRANCH = 0, LOCAL = 1, TREE = 2;
interface Directory {
  path: string;
  info: Stats;
  mode: number;
  handle: FSWatcher;
  children: Set<string>;
  files: Set<string>;
  announcing?: boolean;
  inventory?: Promise<string[]>;
}

function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

/** One generation per pool lifetime. The active branch never waits for background discovery. */
export class ProjectWatcher {
  readonly #root: string;
  readonly #onChange: (changes: WatchedFileChange[]) => void;
  readonly #log: (message: string) => void;
  readonly #debounceMs: number;
  readonly #dirs = new Map<string, Directory>();
  readonly #priority = new Map<string, { mode: number; users: number }>();
  readonly #active = new Set<string>();
  #pending = new Map<string, { dir: Directory; renamed?: { previous?: Directory } }>();
  readonly #scans = new Set<Directory>();
  readonly #warnings = new Set<string>();
  #files = 0;
  #closed = false;
  #walking = false;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(root: string, onChange: (changes: WatchedFileChange[]) => void, log: (message: string) => void, debounceMs = 250) {
    this.#root = normalizeDrive(root);
    this.#onChange = onChange;
    this.#log = log;
    this.#debounceMs = debounceMs;
  }

  async start() {
    if (broad(this.#root)) return;
    await this.#adopt(this.#root, TREE, false);
    await this.#dirs.get(this.#root)?.inventory;
  }

  async prioritize(file: string, roots: string[]) {
    file = normalizeDrive(file);
    if (this.#closed || ignored(this.#root, file)) return;
    const parent = dirname(file);
    let scope: string | undefined = this.#root;
    if (broad(scope)) {
      scope = undefined;
      // Applicable roots are ancestors of this file. Cover the outermost specific one.
      for (const root of roots.map(normalizeDrive)) {
        if (broad(root) || !within(this.#root, root) || !within(root, file)) continue;
        if (!scope || within(root, scope)) scope = root;
      }
      scope ??= await nearest(file, this.#root, PROJECT);
      if (scope && broad(scope)) scope = undefined;
    }
    if (this.#closed) return;
    if (this.#active.has(file)) {
      const dir = scope && this.#dirs.get(scope);
      if (dir && dir.mode < TREE) {
        this.#widen(dir, TREE);
        await this.#baseline(dir);
      }
      return;
    }
    const branch: string[] = [];
    for (let path = parent; ; path = dirname(path)) {
      const mode = scope && within(scope, path) ? TREE : path === parent ? LOCAL : BRANCH;
      const previous = this.#priority.get(path);
      this.#priority.set(path, { mode: Math.max(mode, previous?.mode ?? BRANCH), users: (previous?.users ?? 0) + 1 });
      branch.push(path);
      if (path === this.#root || dirname(path) === path) break;
    }
    for (const path of branch.reverse()) {
      if (this.#closed) return;
      await this.#adopt(path, this.#priority.get(path)!.mode, false);
    }
    const dir = this.#dirs.get(parent);
    if (!dir) return this.#unpin(file);
    await this.#baseline(dir);
    if (this.#dirs.get(parent) !== dir) return this.#unpin(file);
    if (dir.files.has(file) || this.#remember(dir, file, true)) this.#active.add(file);
    else this.#unpin(file);
  }

  // Inventory this level before returning; an immediate create must not become part of its baseline.
  #baseline(dir: Directory) {
    if (this.#scans.has(dir)) dir.inventory ??= this.#inventory(dir);
    return dir.inventory;
  }

  release(file: string) {
    file = normalizeDrive(file);
    if (this.#active.delete(file)) this.#unpin(file);
  }

  #unpin(file: string) {
    for (let path = dirname(file); ; path = dirname(path)) {
      const item = this.#priority.get(path);
      if (item && !--item.users) this.#priority.delete(path);
      if (path === this.#root || dirname(path) === path) break;
    }
  }

  stop() {
    this.#closed = true;
    clearTimeout(this.#timer);
    for (const dir of this.#dirs.values()) dir.handle.close();
    this.#dirs.clear();
    this.#scans.clear();
    this.#pending.clear();
    this.#priority.clear();
    this.#active.clear();
  }

  #warn(path: string, error: unknown) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    if (this.#closed || this.#warnings.has(code)) return;
    this.#warnings.add(code);
    this.#log(`watcher degraded at ${path}: ${error}`);
  }

  async #info(path: string, physicalRoot?: string) {
    try {
      const info = await lstat(path);
      if (!this.#closed && !info.isSymbolicLink() && await insideProject(this.#root, path, physicalRoot)) return info;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#warn(path, error);
    }
  }

  #widen(dir: Directory, mode: number) {
    if (mode <= dir.mode) return;
    dir.mode = mode;
    const priority = this.#priority.get(dir.path);
    if (priority) priority.mode = mode;
    this.#scan(dir, false);
    if (mode === TREE) {
      // Existing branches are skipped by inventory, including other active packages.
      for (const child of dir.children) this.#widen(this.#dirs.get(child)!, TREE);
    }
  }

  async #adopt(path: string, mode: number, announce: boolean, known?: Stats) {
    const info = known ?? await this.#info(path);
    if (this.#closed || !info?.isDirectory()) return;
    const parent = this.#dirs.get(dirname(path));
    if (path !== this.#root && !parent) return;
    const existing = this.#dirs.get(path);
    if (existing && same(existing.info, info)) {
      this.#widen(existing, mode);
      return;
    }
    if (existing) {
      const removed: WatchedFileChange[] = [];
      this.#remove(existing, removed);
      if (removed.length && !this.#closed) this.#onChange(removed);
    }
    if (this.#dirs.size >= MAX_DIRS) {
      this.#warn(path, "directory budget exhausted");
      if (!this.#priority.has(path)) return;
      const victim = [...this.#dirs.values()].find((dir) => !this.#priority.has(dir.path) && !dir.children.size);
      if (!victim) return;
      this.#remove(victim);
    }
    try {
      const handle = watch(path, (event, name) => {
        if (!name || this.#dirs.get(path) !== dir) return;
        const file = join(path, name);
        if (dirname(file) !== path || ignored(this.#root, file)) return;
        if (dir.mode === BRANCH && !this.#priority.has(file)) return;
        const renamed = event === "rename" ? { previous: this.#dirs.get(file) } : this.#pending.get(file)?.renamed;
        this.#pending.set(file, { dir, renamed });
        this.#timer ??= setTimeout(() => {
          this.#timer = undefined;
          void this.#drain();
        }, this.#debounceMs);
      });
      const dir: Directory = { path, info, mode, handle, children: new Set(), files: new Set() };
      this.#dirs.set(path, dir);
      parent?.children.add(path);
      handle.on("error", (error) => {
        if (this.#dirs.get(path) !== dir) return;
        this.#warn(path, error);
        this.#remove(dir);
        void this.#info(path).then((next) => {
          if (next && !same(info, next)) return this.#adopt(path, dir.mode, true, next);
        });
      });
      // Prioritization can install a child watch before its new parent's inventory reaches it.
      announce ||= !!parent?.announcing || !!existing || !!this.#pending.get(path)?.renamed;
      if (mode !== BRANCH) this.#scan(dir, announce);
      else if (announce) {
        for (const [child, priority] of this.#priority) {
          if (dirname(child) === path && child !== path) await this.#adopt(child, priority.mode, true);
          if (this.#closed) return;
        }
      }
    } catch (error) {
      this.#warn(path, error);
    }
  }

  #remove(dir: Directory, changes?: WatchedFileChange[]) {
    this.#dirs.delete(dir.path);
    this.#dirs.get(dirname(dir.path))?.children.delete(dir.path);
    this.#scans.delete(dir);
    dir.handle.close();
    for (const child of dir.children) {
      const nested = this.#dirs.get(child);
      if (nested) this.#remove(nested, changes);
    }
    this.#files -= dir.files.size;
    for (const file of dir.files) {
      if (!changes) this.release(file);
      changes?.push({ uri: fileUri(file), type: DELETED });
    }
  }

  #remember(dir: Directory, file: string, priority = false) {
    if (this.#files >= MAX_FILES) {
      this.#warn(dir.path, "file budget exhausted");
      if (!priority) return false;
      for (const other of this.#dirs.values()) {
        const victim = [...other.files].find((path) => !this.#active.has(path));
        if (!victim) continue;
        other.files.delete(victim);
        this.#files--;
        break;
      }
      if (this.#files >= MAX_FILES) return false;
    }
    dir.files.add(file);
    this.#files++;
    return true;
  }

  #scan(dir: Directory, announce: boolean) {
    dir.announcing ||= announce;
    this.#scans.add(dir);
    void this.#drain();
  }

  async #drain() {
    if (this.#walking || this.#closed) return;
    this.#walking = true;
    try {
      while (!this.#closed) {
        if (!this.#timer && this.#pending.size) {
          const changes: WatchedFileChange[] = [];
          const batch = this.#pending;
          this.#pending = new Map();
          const physicalRoot = await realpath(this.#root).catch(() => this.#root);
          for (const [file, { dir, renamed }] of batch) {
            if (this.#closed) return;
            if (this.#dirs.get(dir.path) === dir) await this.#reconcile(dir, file, renamed?.previous, changes, physicalRoot);
          }
          if (!this.#closed && changes.length) this.#onChange(changes);
          continue;
        }
        const dir = this.#scans.values().next().value;
        if (!dir) break;
        this.#scans.delete(dir);
        const children = await (dir.inventory ??= this.#inventory(dir));
        dir.inventory = undefined;
        for (const child of children) {
          if (this.#dirs.get(dir.path) !== dir) break;
          if (!this.#pending.get(child)?.renamed && !dir.children.has(child)) await this.#adopt(child, TREE, false);
        }
        dir.announcing = false;
      }
    } finally {
      this.#walking = false;
    }
  }

  async #inventory(dir: Directory) {
    const changes: WatchedFileChange[] = [];
    const children: string[] = [];
    try {
      const entries = await opendir(dir.path);
      const current = await this.#info(dir.path);
      if (!current || !same(dir.info, current) || this.#dirs.get(dir.path) !== dir) {
        await entries.close();
        return [];
      }
      for await (const entry of entries) {
        if (this.#dirs.get(dir.path) !== dir) return [];
        const file = join(dir.path, entry.name);
        if (entry.isSymbolicLink() || ignored(this.#root, file) || this.#pending.get(file)?.renamed) continue;
        if (entry.isFile() && !dir.files.has(file)) {
          if (!this.#remember(dir, file)) break;
          if (dir.announcing) changes.push({ uri: fileUri(file), type: CREATED });
        } else if (entry.isDirectory() && dir.mode === TREE && !dir.children.has(file)) {
          if (this.#dirs.size + children.length < MAX_DIRS) children.push(file);
          else this.#warn(file, "directory budget exhausted");
        }
      }
      if (changes.length && this.#dirs.get(dir.path) === dir) this.#onChange(changes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#warn(dir.path, error);
    }
    return children;
  }

  async #reconcile(dir: Directory, file: string, previous: Directory | undefined, changes: WatchedFileChange[], physicalRoot: string) {
    const info = await this.#info(file, physicalRoot);
    if (this.#dirs.get(dir.path) !== dir) return;
    const child = this.#dirs.get(file);
    // An inode can be reused, but a rename cannot invalidate a watch installed after the event.
    if (child && (child === previous || !info?.isDirectory() || !same(child.info, info))) this.#remove(child, changes);
    if (info?.isFile()) {
      const known = dir.files.has(file);
      if (known || this.#remember(dir, file)) changes.push({ uri: fileUri(file), type: known ? CHANGED : CREATED });
      return;
    }
    if (dir.files.delete(file)) {
      this.#files--;
      this.release(file);
      changes.push({ uri: fileUri(file), type: DELETED });
    }
    if (info?.isDirectory()) {
      const mode = this.#priority.get(file)?.mode ?? (dir.mode === TREE ? TREE : undefined);
      if (mode !== undefined) await this.#adopt(file, mode, true, info);
    }
  }
}
