import { createHash } from "node:crypto";

/** Run one task per URI at a time, in arrival order. */
export class UriQueue {
  readonly #queues = new Map<string, Promise<void>>();

  run<T>(uri: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(uri) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(uri, tail);
    void tail.then(() => {
      if (this.#queues.get(uri) === tail) this.#queues.delete(uri);
    });
    return result;
  }
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("base64");
}

export class DocumentVersions {
  readonly #versions = new Map<string, { version: number; hash?: string }>();

  /** A watcher echo is not an edit. Keep only a digest, not every file's contents. */
  commit(uri: string, text: string): number {
    const hash = digest(text);
    const previous = this.#versions.get(uri);
    if (previous?.hash === hash) return previous.version;
    const version = (previous?.version ?? 0) + 1;
    this.#versions.set(uri, { version, hash });
    return version;
  }

  current(uri: string): number | undefined {
    const doc = this.#versions.get(uri);
    return doc?.hash ? doc.version : undefined;
  }

  markDeleted(uri: string): void {
    const doc = this.#versions.get(uri);
    if (doc) doc.hash = undefined;
  }

  isDeleted(uri: string): boolean {
    return this.#versions.has(uri) && this.current(uri) === undefined;
  }
}

/** Settle with shared work without cancelling it for other callers. */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", abort, { once: true });
    // Attach handlers even when already aborted so shared work cannot reject unhandled.
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}

export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("aborted");
}
