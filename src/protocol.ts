/**
 * LSP wire format: `Content-Length` headers followed by a JSON body.
 *
 * The limits are deliberately small: a language server that sends a runaway
 * header or body is broken, and disabling it is better than growing the
 * plugin's memory without bound.
 */

export const MAX_HEADER_BYTES = 8 * 1024;
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

export interface FrameBatch {
  /** Complete messages read before the stream broke (or all of them when it did not). */
  readonly messages: unknown[];
  /** Set when the stream is invalid; the reader stops at the offending frame. */
  readonly error?: ProtocolError;
}

/**
 * Incremental parser for a stream of LSP frames.
 *
 * A malformed frame does not discard the valid messages that preceded it in the
 * same chunk: they are returned together with the error so the caller can
 * deliver them first and then disable the server.
 */
export class FrameReader {
  readonly #header = Buffer.allocUnsafe(MAX_HEADER_BYTES + 4);
  #body?: Buffer;
  #used = 0;

  /** Feed a chunk and return every message it finished. */
  push(chunk: Buffer): FrameBatch {
    const messages: unknown[] = [];
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (!this.#body) {
          if (this.#used === this.#header.length) throw new ProtocolError("header exceeds limit");
          this.#header[this.#used++] = chunk[offset++]!;
          // CR LF CR LF can straddle any two chunks.
          if (this.#used < 4 || this.#header.readUInt32BE(this.#used - 4) !== 0x0d0a0d0a) continue;
          const length = contentLength(this.#header.toString("ascii", 0, this.#used - 4));
          this.#body = Buffer.allocUnsafe(length);
          this.#used = 0;
        }
        const count = chunk.copy(this.#body, this.#used, offset);
        offset += count;
        this.#used += count;
        if (this.#used < this.#body.length) break;
        const body = this.#body.toString("utf8");
        this.reset();
        try {
          messages.push(JSON.parse(body));
        } catch {
          throw new ProtocolError("body is not valid JSON");
        }
      }
    } catch (error) {
      return {
        messages,
        error: error instanceof ProtocolError ? error : new ProtocolError(String(error)),
      };
    }
    return { messages };
  }

  reset(): void {
    this.#body = undefined;
    this.#used = 0;
  }
}

/** Encode one JSON-RPC message for the server's stdin. */
export function frame(message: unknown): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

function contentLength(header: string): number {
  const lengths = header
    .split("\r\n")
    .filter((line) => /^content-length:/i.test(line));
  if (lengths.length !== 1) throw new ProtocolError("missing or duplicate Content-Length");
  const match = /^content-length: *([0-9]+) *$/i.exec(lengths[0]!);
  if (!match) throw new ProtocolError("invalid Content-Length");
  const length = Number(match[1]);
  if (!Number.isSafeInteger(length) || length > MAX_BODY_BYTES) {
    throw new ProtocolError("body exceeds limit");
  }
  return length;
}
