import { basename, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { languageIdFor, serverRoot } from "./catalog.ts";
import { LspClient, LspError, record, successful, type Diagnostic } from "./client.ts";
import { DiagnosticsHub, type OtherReports, type ServerReports } from "./diagnostics.ts";
import { canonicalUri, extensionKey, fileUri, normalizeDrive, projectFile, readInside } from "./paths.ts";
import type { ServerConfig, Settings } from "./settings.ts";
import { DocumentVersions, UriQueue, abortable } from "./sync.ts";
import { ProjectWatcher, type WatchedFileChange } from "./watcher.ts";

interface Delivery {
  version: number;
  sentAt: number;
  collection?: Promise<void>;
}

interface Entry {
  key: string;
  label: string;
  root: string;
  server: ServerConfig;
  client?: LspClient;
  starting?: Promise<void>;
  closing?: Promise<void>;
  broken?: string;
  warmed?: boolean;
  opened: Map<string, Delivery>;
  active: number;
  idle?: ReturnType<typeof setTimeout>;
}

type Ready = Entry & { client: LspClient };

function ready(entry: Entry): entry is Ready {
  return !entry.starting && !!entry.client?.running;
}

export interface FileDiagnostics {
  readonly file?: Diagnostic[];
  readonly others: OtherReports;
}

export class LspPool {
  readonly #settings: Settings;
  readonly #root: string;
  readonly #entries = new Map<string, Entry>();
  // Root ownership outlives an idle client and its open documents.
  readonly #markerRoots = new Map<string, Map<ServerConfig, string | undefined>>();
  readonly #versions = new DocumentVersions();
  readonly #queue = new UriQueue();
  readonly #hub = new DiagnosticsHub(this.#versions);
  readonly #lifetime = new AbortController();
  #watcher?: ProjectWatcher;

  constructor(settings: Settings, root: string) {
    this.#settings = settings;
    this.#root = normalizeDrive(root);
  }

  serversFor(file: string) {
    const key = extensionKey(file);
    const name = basename(file).toLowerCase();
    return this.#settings.servers.filter(({ extensions }) =>
      !extensions.length || extensions.includes(key) || extensions.includes(name));
  }

  async #targets(file: string, uri: string, signal: AbortSignal) {
    if (!await projectFile(this.#root, file)) throw new Error(`${file} is missing or outside the project`);
    const targets: Entry[] = [];
    for (const server of this.serversFor(file)) {
      signal.throwIfAborted();
      const root = await serverRoot(server.id, file, this.#root, server.markers);
      signal.throwIfAborted();
      if (server.markers?.length) {
        const roots = this.#markerRoots.get(uri) ?? new Map<ServerConfig, string | undefined>();
        if (!roots.has(server) || roots.get(server) !== root) {
          roots.set(server, root);
          this.#markerRoots.set(uri, roots);
          for (const previous of this.#entries.values()) {
            if (previous.server !== server || previous.root === root) continue;
            this.#hub.forget(uri, previous.key);
            this.#closeDocument(previous, uri);
          }
        }
      }
      if (!root) continue;
      const key = JSON.stringify([server.id, root]);
      let entry = this.#entries.get(key);
      if (!entry) {
        const label = root === this.#root ? server.id : `${server.id} (${relative(this.#root, root)})`;
        entry = { key, label, server, root, opened: new Map(), active: 0 };
        this.#entries.set(key, entry);
      }
      targets.push(entry);
    }
    return targets;
  }

  /** Hold each client through startup, sync and the operation, but serialize only delivery. */
  async #use<T>(
    file: string, signal: AbortSignal | undefined,
    run: (entries: Ready[], uri: string, signal: AbortSignal, targets: Entry[]) => Promise<T>,
    mode: "sync" | "external" = "sync",
  ): Promise<T> {
    const lifetime = this.#lifetime.signal;
    const stop = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    stop.throwIfAborted();
    file = normalizeDrive(file);
    const uri = fileUri(file);
    let held: Entry[] = [];
    const sync = this.#queue.run(uri, async () => {
      stop.throwIfAborted();
      // Only watcher events are limited to open documents. A provider may have gone idle independently.
      const targets = mode === "external"
        ? [...this.#entries.values()].filter((entry) => ready(entry) && entry.opened.has(uri))
        : await this.#targets(file, uri, stop);
      stop.throwIfAborted();
      held = targets;
      for (const entry of held) {
        clearTimeout(entry.idle);
        entry.active++;
      }
      await Promise.all(targets.map((entry) => this.#start(entry)));
      stop.throwIfAborted();
      const clients = targets.filter(ready);
      if (!clients.length) return clients;
      if (mode === "external") {
        // A delete can be the first half of an atomic replacement. Inspect the final path in the URI queue.
        if (!await projectFile(this.#root, file)) {
          stop.throwIfAborted();
          this.#close(file, uri);
          return [];
        }
      } else {
        this.#watcher ??= new ProjectWatcher(this.#root,
          (changes) => this.#broadcast(changes), (message) => console.error(`[lsp] ${message}`));
        await this.#watcher.prioritize(file, clients.map((entry) => entry.root));
      }
      stop.throwIfAborted();
      // The disk may have changed during initialization. Commit and send without yielding.
      const text = await readInside(this.#root, file);
      stop.throwIfAborted();
      const live = clients.filter(ready);
      if (live.length) this.#deliver(live, file, uri, text);
      return live;
    });
    // Cancelling one caller must not cancel another caller's shared initialization.
    return abortable(sync.then((entries) => {
      stop.throwIfAborted();
      return run(entries, uri, stop, held);
    }).finally(() => {
      for (const entry of held) this.#release(entry);
    }), stop);
  }

  #deliver(clients: Ready[], file: string, uri: string, text: string) {
    const previous = this.#versions.current(uri);
    const version = this.#versions.commit(uri, text);
    if (version !== previous) this.#hub.forget(uri);
    for (const { client, opened, server } of clients) {
      const sent = opened.get(uri);
      if (sent?.version === version) continue;
      opened.set(uri, { version, sentAt: Date.now() });
      if (sent) {
        client.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
      } else {
        const extension = extensionKey(file);
        const languageId = server.languageIds?.[basename(file).toLowerCase()]
          ?? server.languageIds?.[extension] ?? languageIdFor(extension);
        client.notify("textDocument/didOpen", {
          textDocument: { uri, languageId, version, text },
        });
      }
      const save = client.capabilities.textDocumentSync?.save;
      if (save === true || (save && typeof save === "object")) {
        client.notify("textDocument/didSave", { textDocument: { uri }, text: save.includeText ? text : undefined });
      }
    }
  }

  sync(file: string, signal?: AbortSignal) {
    return this.#use(file, signal, async (entries, uri) =>
      entries.map(({ client, opened }) => {
        const { version, sentAt } = opened.get(uri)!;
        return { client, version, sentAt };
      }));
  }

  close(file: string) {
    const uri = fileUri(file);
    return this.#queue.run(uri, async () => this.#close(file, uri));
  }

  #close(file: string, uri: string) {
    this.#watcher?.release(file);
    this.#versions.markDeleted(uri);
    this.#hub.forget(uri);
    this.#markerRoots.delete(uri);
    for (const entry of this.#entries.values()) this.#closeDocument(entry, uri);
  }

  #closeDocument(entry: Entry, uri: string) {
    if (entry.opened.delete(uri) && ready(entry)) {
      entry.client.notify("textDocument/didClose", { textDocument: { uri } });
    }
  }

  /** A read or watcher can deliver Bun.write's final content without collecting diagnostics. */
  reconcile(file: string) {
    return this.#diagnose(file, this.#settings.diagnosticsTimeoutMs, "reconcile");
  }

  currentOthers(uri: string, reports: ServerReports) {
    return this.#hub.currentOthers(uri, reports);
  }

  reports(file: string, clients = [...this.#entries.values()].filter(ready)) {
    const uri = fileUri(file);
    return clients.flatMap((entry) => {
      const sent = entry.opened.get(uri);
      if (!sent) return [];
      const report = this.#hub.snapshot(entry.key, uri, sent.version, sent.sentAt);
      return report ? [report] : [];
    });
  }

  snapshot(file: string, clients?: Ready[]): Diagnostic[] | undefined {
    const reports = this.reports(file, clients);
    return reports.length ? reports.flat() : undefined;
  }

  diagnostics(file: string, timeoutMs = this.#settings.diagnosticsTimeoutMs, signal?: AbortSignal) {
    return this.#diagnose(file, timeoutMs, "sync", signal);
  }

  async #diagnose(file: string, timeoutMs: number, mode: "sync" | "reconcile", signal?: AbortSignal): Promise<FileDiagnostics> {
    const { results, others } = await this.batch([file], mode, timeoutMs, signal);
    return { file: results[0], others };
  }

  async batch(files: string[], mode: "sync" | "reconcile", timeoutMs = this.#settings.diagnosticsTimeoutMs, signal?: AbortSignal) {
    const since = this.#hub.revision;
    const checks = await Promise.all(files.map((file) => this.#check(file, mode, timeoutMs, signal)));
    const others = this.#hub.others(checks, new Set(files.map(fileUri)), since);
    return { results: checks.map((check) => check.file), others };
  }

  async #check(file: string, mode: "sync" | "reconcile", timeoutMs: number, signal?: AbortSignal) {
    try {
      return await this.#use(file, signal, async (clients, uri, stop) => {
        await Promise.all(clients.map((entry) => this.#collect(entry, uri, timeoutMs, stop, mode)));
        stop.throwIfAborted();
        return {
          file: this.snapshot(file, clients),
          providers: clients.map((client) => client.key), end: this.#hub.revision,
        };
      });
    } catch (error) {
      signal?.throwIfAborted();
      this.#log(`${file}: ${error}`);
      return { file: undefined, providers: [], end: this.#hub.revision };
    }
  }

  async #collect(entry: Ready, uri: string, timeoutMs: number, signal: AbortSignal, mode: "sync" | "reconcile" | "warmup") {
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; attempt < 3; attempt++) {
      const sent = entry.opened.get(uri);
      if (!sent || deadline <= Date.now()) return;
      if (mode === "warmup" && this.#hub.snapshot(entry.key, uri, sent.version, sent.sentAt, true)) return;
      if (mode === "reconcile" || attempt > 0) {
        if (sent.collection) return sent.collection;
        if (this.#hub.snapshot(entry.key, uri, sent.version, sent.sentAt)) return;
      }
      // Keep settled attempts too: an empty result or an expired budget must not trigger another wait.
      const collection = this.#requestDiagnostics(entry, uri, sent, deadline, signal);
      sent.collection = collection;
      try {
        await collection;
      } catch (error) {
        if (sent.collection === collection) sent.collection = undefined;
        throw error;
      }
      if (sent === entry.opened.get(uri) || !entry.client?.capabilities.diagnosticProvider) return;
    }
  }

  async #requestDiagnostics(entry: Ready, uri: string, sent: Delivery, deadline: number, signal: AbortSignal) {
    const { client, opened, key } = entry;
    while (client.capabilities.diagnosticProvider && sent === opened.get(uri)) {
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const report = await client.request("textDocument/diagnostic",
          { textDocument: { uri } }, remaining, signal);
        if (sent === opened.get(uri) && report.kind === "full") this.#hub.store(key, uri, report.items, sent.version, "pull");
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof LspError && error.code === -32802 && record(error.data)?.retriggerRequest !== false
            && !this.#hub.hasPush(key, uri, sent.version, sent.sentAt)) continue;
        this.#log(`${entry.label}: pull diagnostics failed: ${error}`);
        break;
      }
    }
    const remaining = deadline - Date.now();
    if (sent === opened.get(uri) && remaining > 0) await this.#hub.waitFor(key, uri, sent.version, sent.sentAt, remaining, signal);
  }

  async request(file: string, capability: string, send: (client: LspClient) => Promise<unknown>, signal?: AbortSignal) {
    return this.#use(file, signal, async (clients, uri, stop, targets) => {
      if (!targets.length) {
        if (this.serversFor(file).length) throw new Error("No configured LSP server applies to this file's project.");
        const configured = this.#settings.servers.map(({ id }) => id).join(", ") || "none";
        throw new Error(`No LSP server available for ${extensionKey(file)}. Configured servers: ${configured}. ` +
          "Install a server for this language or add an explicit lsp entry.");
      }
      const capable = clients.filter(({ client }) => client.capabilities[capability]);
      if (!capable.length) {
        const reasons = targets.map((entry) =>
          `${entry.label}: ${ready(entry) ? `no ${capability}` : entry.broken ?? "not running"}`);
        const reason = clients.length ? `supports ${capability}` : "could start";
        throw new Error(`No LSP server for this file ${reason}. ${reasons.join("; ")}`);
      }
      const cold = capable.filter((entry) => !entry.warmed);
      await Promise.all(cold.map((entry) => this.#collect(entry, uri, this.#settings.warmupTimeoutMs, stop, "warmup")));
      stop.throwIfAborted();
      for (const entry of cold) entry.warmed = true;
      const results = await successful(capable.map(async ({ client }) => send(client)), stop);
      return results.flatMap((result) => result == null ? [] : Array.isArray(result) ? result : [result]);
    });
  }

  async #start(entry: Entry) {
    if (entry.closing) await entry.closing;
    this.#lifetime.signal.throwIfAborted();
    if (entry.starting || entry.broken || ready(entry)) return entry.starting;
    const { key, label, root, server } = entry;
    const client = new LspClient({
      id: label, root, rootUri: fileUri(root), command: server.command, env: server.env,
      initialization: server.initialization,
      initializeTimeoutMs: this.#settings.initializeTimeoutMs,
      requestTimeoutMs: this.#settings.requestTimeoutMs,
      debug: this.#settings.debug,
      onDiagnostics: (raw, diagnostics, version) => {
        const uri = canonicalUri(raw);
        if (!uri || entry.client !== client || !client.running) return;
        const roots = this.#markerRoots.get(uri);
        if (roots?.has(server) && roots.get(server) !== root) return;
        this.#hub.store(key, uri, diagnostics, version);
      },
      onActivity: () => this.#hub.activity(key),
      onExit: (failure) => {
        if (entry.client !== client) return;
        if (failure) entry.broken = failure.message;
        this.#retire(entry);
      },
    });
    entry.client = client;
    entry.starting = client.start().then(() => {
      if (!this.#lifetime.signal.aborted && client.running) this.#lifecycle(`${label} started (pid ${client.pid})`);
    }).catch(async (error) => {
      entry.broken = String(error);
      this.#log(entry.broken);
      if (entry.client === client) this.#retire(entry);
      await client.stop();
    }).finally(() => { entry.starting = undefined; });
    return entry.starting;
  }

  #release(entry: Entry) {
    if (--entry.active || !ready(entry) || !this.#settings.idleShutdownMs || this.#lifetime.signal.aborted) return;
    entry.idle = setTimeout(() => {
      const client = entry.client;
      if (entry.active || !client) return;
      this.#retire(entry);
      entry.closing = client.stop().then(() => {
        entry.closing = undefined;
        this.#lifecycle(`${entry.label} stopped after idle`);
      });
    }, this.#settings.idleShutdownMs);
  }

  #retire(entry: Entry) {
    clearTimeout(entry.idle);
    entry.client = undefined;
    entry.warmed = false;
    this.#hub.forgetServer(entry.key);
    const remaining = [...this.#entries.values()].filter((other) => other.client?.running);
    if (!remaining.length) {
      this.#watcher?.stop();
      this.#watcher = undefined;
    } else {
      for (const uri of entry.opened.keys()) {
        if (!remaining.some((other) => other.opened.has(uri))) this.#watcher?.release(fileURLToPath(uri));
      }
    }
    entry.opened.clear();
  }

  #broadcast(changes: WatchedFileChange[]) {
    const clients = [...this.#entries.values()].filter(ready);
    for (const { client } of clients) client.watchedFiles(changes);
    for (const { uri } of changes) {
      if (!clients.some((entry) => entry.opened.has(uri))) {
        this.#hub.forget(uri);
        continue;
      }
      const file = fileURLToPath(uri);
      void this.#use(file, undefined, async () => {}, "external").catch((error) => this.#log(`${file}: ${error}`));
    }
  }

  async shutdown() {
    this.#lifetime.abort(new Error("LSP is shut down"));
    this.#watcher?.stop();
    this.#watcher = undefined;
    const entries = [...this.#entries.values()];
    await Promise.all(entries.map(async (entry) => {
      clearTimeout(entry.idle);
      await Promise.all([entry.client?.stop(), entry.closing, entry.starting]);
    }));
    this.#entries.clear();
    this.#markerRoots.clear();
    if (entries.length) this.#lifecycle("pool shut down");
  }

  #log(message: string) {
    if (this.#settings.debug) console.error(`[lsp] ${message}`);
  }

  #lifecycle(message: string) {
    const count = [...this.#entries.values()].filter((entry) => entry.client?.running).length;
    console.error(`[lsp] pool: ${message}; ${count} server(s) running`);
  }
}
