import type { Diagnostic } from "./client.ts";
import { abortReason, type DocumentVersions } from "./sync.ts";

interface Published {
  readonly diagnostics: Diagnostic[];
  readonly at: number;
  readonly revision: number;
  readonly version?: number;
  settled?: boolean;
}

// Only a live batch holds an earlier cursor. Links carry publication order, never diagnostic payloads.
interface Revision {
  number: number;
  next?: Revision & { id: string; uri: string; kind: "store" | "forget"; position: number };
}

type LiveReport = Published & { position: number; source: "push" | "pull" };
type Item = { uri: string; report: Published; position: number };

// Restore displaced entries in linear time, one byte of the insertion position per pass.
function inOrder(items: Item[]) {
  if (items.every((item, i) => !i || items[i - 1]!.position < item.position)) return items;
  const last = items.reduce((max, item) => Math.max(max, item.position), 0);
  for (let place = 1; place <= last; place *= 256) {
    const buckets: Item[][] = [];
    for (const item of items) {
      const digit = Math.floor(item.position / place) % 256;
      (buckets[digit] ??= []).push(item);
    }
    items = buckets.flat();
  }
  return items;
}

export type ServerReports = Map<string, Published>;
export type OtherReports = Map<string, ServerReports>;

// A fast empty push while indexing is not necessarily the final answer.
const SETTLE_MS = 300;

interface Waits {
  byUri: Map<string, Set<(closed?: boolean) => void>>;
  ready: Map<() => void, number>;
  quietUntil: number;
  timer?: ReturnType<typeof setTimeout>;
}

function settleReady(waits: Waits) {
  const now = Date.now();
  // Waits join in deadline order. Server activity moves the shared floor, not the individual deadlines.
  for (const [done, earliest] of waits.ready) {
    const remaining = Math.max(earliest, waits.quietUntil) - now;
    if (remaining > 0) {
      waits.timer = setTimeout(() => settleReady(waits), remaining);
      return;
    }
    done();
  }
}

export class DiagnosticsHub {
  readonly #published = new Map<string, Map<string, LiveReport>>();
  readonly #waits = new Map<string, Waits>();
  readonly #versions: DocumentVersions;
  #revision: Revision = { number: 0 };

  constructor(versions: DocumentVersions) {
    this.#versions = versions;
  }

  get revision() {
    return this.#revision;
  }

  #record(kind: "store" | "forget", id: string, uri: string) {
    const number = this.#revision.number + 1;
    // Replacing a report in the map preserves its insertion position, even across batches.
    const position = this.#published.get(id)?.get(uri)?.position ?? number;
    const event = { kind, id, uri, number, position };
    this.#revision.next = event;
    this.#revision = event;
    return event;
  }

  store(id: string, uri: string, diagnostics: Diagnostic[], version?: number, source: LiveReport["source"] = "push") {
    const current = this.#versions.current(uri);
    if (this.#versions.isDeleted(uri)) return;
    if (current !== undefined && version !== undefined && version !== current) return;
    const reports = this.#published.get(id) ?? new Map<string, LiveReport>();
    const previous = reports.get(uri)?.version;
    if (version !== undefined && previous !== undefined && version < previous) return;
    const { number: revision, position } = this.#record("store", id, uri);
    reports.set(uri, {
      diagnostics, at: Date.now(), revision, position, version: current ?? version, source, settled: source === "pull",
    });
    this.#published.set(id, reports);
    for (const notify of this.#waits.get(id)?.byUri.get(uri) ?? []) notify();
  }

  hasPush(id: string, uri: string, version: number, since: number) {
    return this.#published.get(id)?.get(uri)?.source === "push" && !!this.snapshot(id, uri, version, since);
  }

  snapshot(id: string, uri: string, version: number, since: number, settledOnly = false) {
    const report = this.#published.get(id)?.get(uri);
    if (settledOnly && !report?.settled) return;
    if (report?.version === version && report.at >= since && this.#versions.current(uri) === version) {
      return report.diagnostics;
    }
  }

  currentOthers(uri: string, reports: ServerReports) {
    if (this.#versions.isDeleted(uri)) return [];
    const version = this.#versions.current(uri);
    return [...reports].flatMap(([id, report]) =>
      this.#published.get(id)?.get(uri) === report && (version === undefined || report.version === version)
        ? report.diagnostics : []);
  }

  forget(uri: string, server?: string) {
    for (const id of server === undefined ? this.#published.keys() : [server]) {
      if (!this.#published.get(id)?.delete(uri)) continue;
      this.#record("forget", id, uri);
      this.activity(id);
    }
    for (const id of server === undefined ? this.#waits.keys() : [server]) {
      for (const notify of this.#waits.get(id)?.byUri.get(uri) ?? []) notify(true);
    }
  }

  forgetServer(id: string) {
    for (const uri of this.#published.get(id)?.keys() ?? []) this.#record("forget", id, uri);
    this.#published.delete(id);
    for (const listeners of this.#waits.get(id)?.byUri.values() ?? []) {
      for (const notify of listeners) notify(true);
    }
  }

  activity(id: string) {
    // The client records every message, including publications, before dispatch.
    const waits = this.#waits.get(id);
    if (waits?.timer) waits.quietUntil = Date.now() + SETTLE_MS;
  }

  others(checks: { providers: string[]; end: Revision }[], targets: Set<string>, since: Revision): OtherReports {
    // Keep the first check that could see each report, in input order rather than completion order.
    type Window = { id: string; end: number; items: Item[] };
    type Group = { slots: Window[]; index: number; first: Map<string, { slot: Window; position: number }> };
    const windows = new Map<string, Group>();
    const ordered: Window[] = [];
    for (const { providers, end } of checks) {
      if (end.number <= since.number) continue;
      for (const id of providers) {
        const group: Group = windows.get(id) ?? { slots: [], index: 0, first: new Map() };
        if (end.number <= (group.slots.at(-1)?.end ?? 0)) continue;
        const slot: Window = { id, end: end.number, items: [] };
        group.slots.push(slot);
        ordered.push(slot);
        windows.set(id, group);
      }
    }
    // Both sequences are increasing, so each provider advances through its windows only once.
    for (let event = since.next; event; event = event.next) {
      const group = windows.get(event.id);
      if (!group || targets.has(event.uri)) continue;
      const observed = group.first.get(event.uri);
      if (event.kind === "forget") {
        // Only a check that finished before invalidation could have observed this publication.
        if (observed && observed.slot.end >= event.number) group.first.delete(event.uri);
        continue;
      }
      if (observed) continue;
      while (group.index < group.slots.length && group.slots[group.index]!.end < event.number) group.index++;
      const first = group.slots[group.index];
      if (first) group.first.set(event.uri, { slot: first, position: event.position });
    }
    for (const [id, { slots, first }] of windows) {
      const end = slots.at(-1)!.end;
      for (const [uri, report] of this.#published.get(id) ?? []) {
        const observed = first.get(uri);
        if (observed && report.revision <= end) observed.slot.items.push({ uri, report, position: observed.position });
      }
    }
    const others: OtherReports = new Map();
    for (const { id, items } of ordered) {
      for (const { uri: other, report } of inOrder(items)) {
        const reports = others.get(other) ?? new Map<string, Published>();
        reports.set(id, report);
        others.set(other, reports);
      }
    }
    return others;
  }

  waitFor(id: string, uri: string, version: number, since: number, timeoutMs: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const waits: Waits = this.#waits.get(id) ?? { byUri: new Map(), ready: new Map(), quietUntil: 0 };
      const listeners = waits.byUri.get(uri) ?? new Set<(closed?: boolean) => void>();
      const finish = () => {
        clearTimeout(timeout);
        waits.ready.delete(settle);
        if (!waits.ready.size) {
          clearTimeout(waits.timer);
          waits.timer = undefined;
        }
        listeners.delete(listener);
        if (!listeners.size) waits.byUri.delete(uri);
        if (!waits.byUri.size) this.#waits.delete(id);
        signal?.removeEventListener("abort", finish);
        if (signal?.aborted) reject(abortReason(signal));
        else resolve();
      };
      const settle = () => {
        const report = this.#published.get(id)?.get(uri);
        if (report && this.snapshot(id, uri, version, since)) report.settled = true;
        finish();
      };
      const listener = (closed = false) => {
        if (closed || this.#versions.current(uri) !== version) return finish();
        if (!this.snapshot(id, uri, version, since)) return;
        if (!waits.ready.has(settle)) waits.ready.set(settle, Date.now() + SETTLE_MS);
        waits.timer ??= setTimeout(() => settleReady(waits), SETTLE_MS);
      };
      const timeout = setTimeout(finish, timeoutMs);
      listeners.add(listener);
      waits.byUri.set(uri, listeners);
      this.#waits.set(id, waits);
      signal?.addEventListener("abort", finish, { once: true });
      listener();
    });
  }
}
