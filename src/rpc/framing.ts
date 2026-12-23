/** Encode one JSON message as an NDJSON line. */
export function encodeLine(message: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(message) + "\n");
}

/**
 * Split a byte stream into parsed JSON lines. Blank lines are skipped; a malformed line yields `undefined`. `closed`
 * ends a read that is waiting; see {@link hangUp}.
 */
export async function* readLines(readable: ReadableStream<Uint8Array>, closed?: AbortSignal): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of until(readable, closed)) {
    buffer += decoder.decode(chunk, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) yield parse(line);
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield parse(rest);
}

/**
 * Close a connection for good, instead of with `close` alone or by closing its `writable`. Before Deno 2.9, while its
 * `readable` waits for more, neither ends that read nor tells the peer. `ended` is the signal {@link readLines} was given.
 */
export function hangUp(conn: Deno.Conn, ended: AbortController): void {
  // Not awaited: it would wait for a peer that does not read what is being written to it.
  void conn.closeWrite().catch(() => {});
  try {
    conn.close();
  } catch {
    // already closed
  }
  ended.abort();
}

async function* until(readable: ReadableStream<Uint8Array>, closed?: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = readable.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  closed?.addEventListener("abort", cancel, { once: true });
  if (closed?.aborted) cancel();
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) yield next.value;
  } finally {
    closed?.removeEventListener("abort", cancel);
    cancel();
  }
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** Most bytes (as many as a large answer) that wait for a peer that does not read. */
export const MAX_UNREAD = 16 * 1024 * 1024;

/** Serializes writes to one connection so concurrent responses and stream events never interleave. */
export class LineWriter {
  #tail: Promise<void> = Promise.resolve();
  #closed = false;
  #unread = 0;

  /** `overflow` is called once, when more than {@link MAX_UNREAD} waits; nothing is written after that. */
  constructor(
    private readonly writer: WritableStreamDefaultWriter<Uint8Array>,
    private readonly overflow: () => void = () => {},
  ) {}

  /** Queue one message; resolves when written. Writes after close are dropped. */
  write(message: unknown): Promise<void> {
    if (this.#closed) return this.#tail;
    // Measured before adding this message, so that one answer of any size can be sent.
    if (this.#unread > MAX_UNREAD) {
      this.#closed = true;
      this.overflow();
      return this.#tail;
    }
    const bytes = encodeLine(message);
    this.#unread += bytes.length;
    this.#tail = this.#tail.then(async () => {
      if (this.#closed) return;
      try {
        await this.writer.write(bytes);
        this.#unread -= bytes.length;
      } catch {
        this.#closed = true;
      }
    });
    return this.#tail;
  }

  /** Write what is queued and accept no more. {@link hangUp} closes the connection, which `writer.close` must not. */
  async close(): Promise<void> {
    await this.#tail;
    this.#closed = true;
  }
}
