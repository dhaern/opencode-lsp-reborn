import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { BUILTIN_SERVERS } from "./catalog.ts";
import { parseJsonc } from "./jsonc.ts";

export interface ServerConfig {
  readonly id: string;
  readonly command: string[];
  /** Lowercased dotted extensions (`.ts`) or exact lowercased file names (`dockerfile`). */
  readonly extensions: string[];
  readonly markers?: string[];
  readonly languageIds?: Record<string, string>;
  readonly env: Record<string, string>;
  readonly initialization?: Record<string, unknown>;
}

export interface Settings {
  readonly servers: ServerConfig[];
  readonly diagnostics: boolean;
  /** LSP severities to report: 1 error, 2 warning, 3 info, 4 hint. */
  readonly severities: number[];
  readonly diagnosticsTimeoutMs: number;
  readonly initializeTimeoutMs: number;
  readonly requestTimeoutMs: number;
  /** How long a cold navigation waits for the server's first analysis. */
  readonly warmupTimeoutMs: number;
  /** Stop an unused server after this long; 0 keeps it for the plugin's lifetime. */
  readonly idleShutdownMs: number;
  readonly maxErrorsPerFile: number;
  readonly maxOtherFiles: number;
  readonly maxWorkspaceSymbols: number;
  readonly debug: boolean;
}

const NAMES = ["opencode.json", "opencode.jsonc"] as const;

/**
 * Server settings that are required in practice but have no protocol default.
 *
 * The ESLint language server asks for the whole configuration (section ""),
 * expects the flat settings object (not a nested `eslint` key), and crashes on
 * a missing `nodePath` or `problems`. These values mirror the VS Code client's
 * defaults; a user `initialization` deep-merges over them.
 */
const BUILTIN_INITIALIZATION: Record<string, Record<string, unknown>> = {
  // tsserver indexes the whole project and can grow to several GB per server;
  // the language server turns this into --max-old-space-size for tsserver.
  // Deep-merged with (and overridable by) the user's `initialization`.
  typescript: {
    maxTsServerMemory: 2048,
  },
  eslint: {
    enable: true,
    nodePath: null,
    packageManager: "npm",
    // The server expects the enum, not the VS Code array of language ids.
    validate: "probe",
    run: "onType",
    options: {},
    problems: { shortenToSingleLine: false },
    quiet: false,
    onIgnoredFiles: "off",
    rulesCustomizations: [],
    codeAction: {
      disableRuleComment: { enable: true, location: "separateLine" },
      showDocumentation: { enable: true },
    },
    codeActionOnSave: { mode: "all", rules: [] },
    format: false,
    useFlatConfig: true,
    experimental: { useFlatConfig: false },
    workingDirectory: { mode: "location" },
    trace: "off",
  },
};

const SEVERITIES: Record<string, number> = {
  error: 1,
  warning: 2,
  warn: 2,
  info: 3,
  hint: 4,
};

interface Location {
  projectID?: string;
  channel?: string;
}

export function resolveSettings(
  directory: string,
  options: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv = process.env,
  location: Location = {},
): Settings {
  let lsp: unknown;
  for (const document of configDocuments(directory, env, location, options)) {
    lsp = mergeLsp(lsp, document.lsp);
  }

  const debug = options.debug === true;
  return {
    servers: resolveServers(lsp, env, debug),
    diagnostics: options.diagnostics !== false,
    severities: severities(options.severities),
    diagnosticsTimeoutMs: positive(options.diagnosticsTimeoutMs, 5_000),
    initializeTimeoutMs: positive(options.initializeTimeoutMs, 45_000),
    requestTimeoutMs: positive(options.requestTimeoutMs, 15_000),
    warmupTimeoutMs: positive(options.warmupTimeoutMs, 6_000),
    idleShutdownMs: nonNegative(options.idleShutdownMs, 600_000),
    maxErrorsPerFile: integer(options.maxErrorsPerFile, 20, 1),
    maxOtherFiles: integer(options.maxOtherFiles, 5, 0),
    maxWorkspaceSymbols: integer(options.maxWorkspaceSymbols, 20, 1),
    debug,
  };
}

/** Config documents from lowest to highest precedence. */
function configDocuments(
  directory: string,
  env: NodeJS.ProcessEnv,
  { projectID, channel }: Location,
  options: Readonly<Record<string, unknown>>,
): Record<string, unknown>[] {
  const documents: Record<string, unknown>[] = [];
  const system = process.platform === "darwin" ? "/Library/Application Support/opencode"
    : process.platform === "win32" ? join(env.ProgramData || "C:\\ProgramData", "opencode") : "/etc/opencode";
  const global = env.OPENCODE_CONFIG_DIR
    ? resolve(env.OPENCODE_CONFIG_DIR)
    : join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  const roots = [global, system].map(canonical);
  const reserved = new Set(roots.flatMap((root) => NAMES.map((name) => canonical(join(root, name)))));
  const load = (dir: string, project = false) => {
    for (const name of NAMES) {
      const file = join(dir, name);
      if (project && reserved.has(canonical(file))) continue;
      const document = readDocument(file, env);
      if (document) documents.push(document);
    }
  };
  load(global);
  if (env.OPENCODE_CONFIG) {
    const explicit = readDocument(resolve(env.OPENCODE_CONFIG), env);
    if (explicit) documents.push(explicit);
  }

  const projectDisabled = truthy(env.OPENCODE_CONFIG_PROJECT_DISABLE ?? env.OPENCODE_DISABLE_PROJECT_CONFIG);
  if (!projectDisabled && !roots.includes(canonical(directory))) {
    const ancestors: string[] = [];
    for (let current = resolve(directory); ; current = dirname(current)) {
      ancestors.push(current);
      if (dirname(current) === current) break;
    }
    ancestors.reverse();
    // Direct files first, farthest directory first, then `.opencode` files.
    for (const ancestor of ancestors) load(ancestor, true);
    for (const ancestor of ancestors) load(join(ancestor, ".opencode"), true);
  }

  const overlayIndex = documents.length;
  if (env.OPENCODE_CONFIG_CONTENT) {
    const content = parseDocument(env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT", directory, env);
    if (content) documents.push(content);
  }
  documents.push({ lsp: options.lsp });
  load(system);
  // Resolve the flag from every host layer except the overlay itself.
  if (!projectDisabled && projectID && projectID !== "global" && /^[\w-]+$/.test(projectID)
      && overlayEnabled(documents, env.OPENCODE_FLAGS, channel)) {
    const higher = documents.splice(overlayIndex);
    load(join(global, "project", projectID));
    documents.push(...higher);
  }
  return documents;
}

function overlayEnabled(documents: Record<string, unknown>[], flags = "", channel?: string) {
  const overrides = new Map(flags.split(",").map((item) => {
    const name = item.trim();
    return [name.replace(/^-/, ""), !name.startsWith("-")];
  }));
  if (overrides.has("project_overlay")) return overrides.get("project_overlay");
  if (overrides.get("all")) return true;
  const experimental = documents.map((doc) => doc.experimental).filter(isRecord);
  const configured = experimental.at(-1)?.project_overlay;
  return configured ?? (experimental.findLast((item) => item.all_flags !== undefined)?.all_flags === true
    || channel === "local" || channel === "dev");
}

function readDocument(path: string, env: NodeJS.ProcessEnv): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return parseDocument(readFileSync(path, "utf8"), path, dirname(path), env);
  } catch (error) {
    console.error(`[lsp] cannot read ${path}: ${message(error)}`);
    return undefined;
  }
}

function parseDocument(
  text: string,
  source: string,
  dir: string,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> | undefined {
  try {
    let parsed: unknown;
    try {
      parsed = parseJsonc(substitute(text, dir, env));
    } catch (error) {
      if (!text.includes("{env:")) throw error;
      parsed = parseJsonc(substitute(text, dir, env, true));
    }
    if (isRecord(parsed)) return parsed;
    console.error(`[lsp] ${source} is not a JSON object`);
  } catch {
    console.error(`[lsp] cannot parse ${source} as JSONC`);
  }
  return undefined;
}

/**
 * OpenCode's substitution, applied to the raw text before parsing: `{env:VAR}`
 * becomes the variable or nothing, `{file:path}` becomes the trimmed file,
 * escaped for a JSON string, relative to `dir` unless absolute or `~/`.
 * Tokens on `//` comment lines are left alone.
 */
function substitute(text: string, dir: string, env: NodeJS.ProcessEnv, escape = false): string {
  return text
    .replace(/\{env:([^}]+)\}/g, (_, name: string) => {
      const value = env[name] ?? "";
      return escape ? JSON.stringify(value).slice(1, -1) : value;
    })
    .replace(/\{file:[^}]+\}/g, (token: string, offset: number, whole: string) => {
      const lineStart = whole.lastIndexOf("\n", offset - 1) + 1;
      if (whole.slice(lineStart, offset).trimStart().startsWith("//")) return token;
      const path = token.slice("{file:".length, -1);
      const file = resolve(dir, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
      try {
        return JSON.stringify(readFileSync(file, "utf8").trim()).slice(1, -1);
      } catch {
        if (!escape) console.error(`[lsp] missing or unreadable config reference: ${file}`);
        return "";
      }
    });
}

/**
 * `false` disables every server; `true` enables the built-ins whose default
 * command is on `PATH`. Server objects merge deeply, arrays are replaced.
 */
function mergeLsp(previous: unknown, next: unknown): unknown {
  if (typeof next === "boolean") return next;
  if (!isRecord(next)) return previous;
  const overrides = { ...next };
  if (Object.hasOwn(overrides, "php")) {
    overrides["php intelephense"] ??= overrides.php;
    delete overrides.php;
  }
  for (const [id, entry] of Object.entries(overrides)) {
    if (!isRecord(entry) || !isRecord(entry.languageIds)) continue;
    const ids = Object.entries(entry.languageIds).map(([key, value]) => [key.trim().toLowerCase(), value]);
    overrides[id] = { ...entry, languageIds: Object.fromEntries(ids) };
  }
  return isRecord(previous) ? mergeDeep(previous, overrides) : overrides;
}

/** Whether an executable is on `PATH` (or an absolute path is executable). */
export function commandExists(command: string, env: NodeJS.ProcessEnv): boolean {
  if (command.includes("/") || (process.platform === "win32" && command.includes("\\"))) {
    return isExecutable(command);
  }
  const path = env.PATH ?? env.Path ?? "";
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      if (isExecutable(join(dir, command + extension))) return true;
    }
  }
  return false;
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveServers(
  lsp: unknown,
  env: NodeJS.ProcessEnv,
  debug: boolean,
): ServerConfig[] {
  if (lsp !== true && !isRecord(lsp)) return [];
  const overrides = lsp === true ? {} : lsp;
  const excluded = truthy(env.OPENCODE_EXPERIMENTAL_LSP_TY) ? "pyright" : "ty";
  const servers: ServerConfig[] = [];
  for (const id of new Set([...Object.keys(BUILTIN_SERVERS), ...Object.keys(overrides)])) {
    const entry = Object.hasOwn(overrides, id) ? overrides[id] : {};
    if (!isRecord(entry) || entry.disabled === true) continue;
    const builtin = Object.hasOwn(BUILTIN_SERVERS, id) ? BUILTIN_SERVERS[id] : undefined;
    const command = entry.command === undefined ? builtin?.command : entry.command;
    if (!Array.isArray(command) || !command[0] || command.some((arg) => typeof arg !== "string")) {
      if (debug) console.error(`[lsp] ${id} has no valid command; skipping`);
      continue;
    }
    if (entry.command === undefined && (id === excluded || !commandExists(command[0], env))) continue;
    const values = entry.extensions === undefined ? builtin?.extensions : entry.extensions;
    if (!Array.isArray(values) || values.some((value) => typeof value !== "string" || !value.trim())) {
      console.error(`[lsp] ${id} requires a valid extensions array; skipping`);
      continue;
    }
    servers.push({
      id,
      command,
      extensions: [...new Set<string>(values.map((value) => value.trim().toLowerCase()))],
      markers: Array.isArray(entry.markers)
        ? entry.markers.filter((marker) => typeof marker === "string" && marker.trim()) : undefined,
      languageIds: languageIds(entry.languageIds),
      env: stringRecord(entry.env),
      initialization: initializationFor(id, entry.initialization),
    });
  }
  return servers;
}

function languageIds(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return;
  const ids: Record<string, string> = Object.create(null);
  for (const [key, id] of Object.entries(value)) {
    if (key && typeof id === "string" && id.trim()) ids[key] = id;
  }
  return ids;
}

function initializationFor(
  id: string,
  value: unknown,
): Record<string, unknown> | undefined {
  const defaults = Object.hasOwn(BUILTIN_INITIALIZATION, id) ? BUILTIN_INITIALIZATION[id] : undefined;
  if (!defaults) return isRecord(value) ? value : undefined;
  return mergeDeep(defaults, isRecord(value) ? value : {});
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") out[key] = item;
  }
  return out;
}

function mergeDeep(previous: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { __proto__: null, ...previous };
  for (const [key, value] of Object.entries(next)) {
    const before = merged[key];
    merged[key] = isRecord(before) && isRecord(value) ? mergeDeep(before, value) : value;
  }
  return merged;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function truthy(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

function severities(value: unknown): number[] {
  if (!Array.isArray(value)) return [1];
  const out = new Set<number>();
  for (const item of value) {
    if (typeof item === "number" && item >= 1 && item <= 4) out.add(Math.trunc(item));
    else if (typeof item === "string") {
      const severity = SEVERITIES[item.toLowerCase()];
      if (severity) out.add(severity);
    }
  }
  return [...out].sort();
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegative(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function integer(value: unknown, fallback: number, min: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : fallback;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
