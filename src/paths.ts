import { lstat, open, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function normalizeDrive(file: string): string {
  return process.platform === "win32" ? file.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : file;
}

export function fileUri(file: string): string {
  return pathToFileURL(normalizeDrive(file)).href;
}

export function canonicalUri(uri: string): string | undefined {
  try {
    return fileUri(fileURLToPath(uri));
  } catch {
    return undefined;
  }
}

/** A file's extension, or `.name` for an extensionless file such as `Dockerfile`. */
export function extensionKey(file: string): string {
  return extname(file).toLowerCase() || `.${basename(file).toLowerCase()}`;
}

/** Whether the file is inside the project before resolving symlinks. */
export function within(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether the file, after resolving symlinks, is inside the project. */
export async function insideProject(root: string, file: string, physicalRoot?: string): Promise<boolean> {
  if (!within(root, file)) return false;
  const real = await realpath(file).catch(() => undefined);
  return real !== undefined && within(physicalRoot ?? await realpath(root).catch(() => root), real);
}

export async function projectFile(root: string, file: string) {
  return await insideProject(root, file) && await stat(file).then((info) => info.isFile(), () => false);
}

/**
 * Read a project file, checking the file that was opened rather than the path.
 * Linux names an open descriptor's file under /proc, so no symlink swap can get
 * outside contents past the check. Elsewhere the opened inode must still sit at
 * the resolved path.
 */
export async function readInside(root: string, file: string): Promise<string> {
  const outside = new Error(`${file} is outside the project directory ${root}.`);
  if (!within(root, file)) throw outside;
  const handle = await open(file, "r");
  try {
    const opened = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
    const real = opened ?? (await realpath(file));
    if (!within(await realpath(root).catch(() => root), real)) throw outside;
    if (opened === undefined) {
      const [held, current] = await Promise.all([handle.stat(), lstat(real)]);
      if (current.dev !== held.dev || current.ino !== held.ino) throw outside;
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** Host tool paths are literal, including leading @. Never reinterpret a remote resource locally. */
export function projectPath(root: string, value: string): string | undefined {
  const path = value.replace(/^local:(?=[/~\\]|[A-Za-z]:[\\/])/, "");
  if (/^[^:/\\]{2,}:(?:[/~\\]|[A-Za-z]:[\\/])/.test(path)) return;
  if (path === "~" || path.startsWith("~/") || (sep === "\\" && path.startsWith("~\\"))) {
    return normalizeDrive(join(homedir(), path.slice(2)));
  }
  return normalizeDrive(resolve(root, path));
}

/**
 * Resolve a tool argument to an existing file inside the project. OpenCode V1
 * asked before touching files outside the project; plugins cannot ask, so those
 * files are refused, symlinks included.
 */
export async function resolveProjectFile(root: string, value: string): Promise<string> {
  let file = projectPath(root, value);
  if (value.startsWith("@")) {
    const literal = file && within(root, file) && await lstat(file).catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (!literal) file = projectPath(root, value.slice(1));
  }
  const outside = new Error(`${value} is outside the project directory ${root}.`);
  if (!file || !within(root, file)) throw outside;
  const real = await realpath(file).catch(() => undefined);
  if (!real) throw new Error(`File not found: ${file}`);
  if (!within(await realpath(root).catch(() => root), real)) throw outside;
  if (!(await stat(real)).isFile()) throw new Error(`Not a file: ${file}`);
  return file;
}
