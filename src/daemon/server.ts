import { APP_ERROR, CliError, toCliError } from "../rpc/errors.ts";
import { hangUp, LineWriter, readLines } from "../rpc/framing.ts";
import type { Reading } from "./freshness.ts";
import { log } from "./main.ts";
import { isRequest, type RpcRequest, type SignerExpectation } from "../rpc/protocol.ts";

/** Per-request context handed to a method handler. */
export interface HandlerContext {
  /** Send a stream event to the caller before the final result. */
  emit(data: unknown): void;
  /** Aborted when the caller disconnects or the daemon shuts down. */
  signal: AbortSignal;
  /** Attach a warning to the result: it is usable but partial. Repeats are sent once. */
  warn(message: string): void;
  /** Set by `reading()`: takes how fresh the snapshot about to be used is, in place of what was reported before. */
  report?(reading: Reading): void;
  /** Likewise: a rocket in the answer has a newer state that cannot be read. */
  outdated?(): void;
  /** Tell the caller now what a slow request is waiting on. */
  progress(message: string): void;
  /** Who the caller expects to sign; `SessionAccess.signer(ctx)` enforces it. */
  expect?: SignerExpectation;
}

/** A method handler: receives decoded params, returns the JSON-safe result. */
// deno-lint-ignore no-explicit-any
export type Handler = (params: any, ctx: HandlerContext) => unknown | Promise<unknown>;

/** How long (ms) requests may take to end when the daemon stops, before their connections are cut. */
const DRAIN = 5_000;

interface Connection {
  readonly conn: Deno.Conn;
  readonly abort: AbortController;
  /** Aborted when the connection is cut. */
  readonly ended: AbortController;
  readonly inflight: Set<Promise<void>>;
}

const cut = ({ conn, ended }: Connection): void => hangUp(conn, ended);

/** Dispatches NDJSON JSON-RPC requests from Unix socket connections to handlers. */
export class RpcServer {
  readonly #handlers: Map<string, Handler>;
  readonly #connections = new Set<Connection>();
  #stopping = false;
  #listener?: Deno.Listener;

  constructor(handlers: Record<string, Handler>) {
    this.#handlers = new Map(Object.entries(handlers));
  }

  /** Accept connections until {@link close} is called. */
  async serve(listener: Deno.Listener): Promise<void> {
    this.#listener = listener;
    const pending = new Set<Promise<void>>();
    try {
      for await (const conn of listener) {
        const task = this.#handle(conn).finally(() => pending.delete(task));
        pending.add(task);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.BadResource)) throw error;
    }
    await Promise.allSettled(pending);
  }

  /**
   * Stop accepting and abort in-flight handlers. Each connection closes once its handlers have answered, because the
   * caller of a write that is being published has to learn what came of it.
   */
  close(): void {
    this.#stopping = true;
    try {
      this.#listener?.close();
    } catch {
      // already closed
    }
    for (const connection of this.#connections) {
      connection.abort.abort();
      const late = setTimeout(() => cut(connection), DRAIN);
      void Promise.allSettled(connection.inflight).then(() => {
        clearTimeout(late);
        cut(connection);
      });
    }
  }

  async #handle(conn: Deno.Conn): Promise<void> {
    const inflight = new Set<Promise<void>>();
    const entry: Connection = { conn, abort: new AbortController(), ended: new AbortController(), inflight };
    this.#connections.add(entry);
    const writer = new LineWriter(conn.writable.getWriter(), () => {
      log("dropped a client that does not read what it asked for");
      entry.abort.abort();
      cut(entry);
    });
    try {
      for await (const message of readLines(conn.readable, entry.ended.signal)) {
        if (!isRequest(message)) {
          await writer.write({
            jsonrpc: "2.0",
            id: (message as { id?: unknown })?.id ?? null,
            error: { code: -32600, message: "Invalid request" },
          });
          continue;
        }
        const task = this.#dispatch(message, writer, entry.abort.signal).finally(() => inflight.delete(task));
        inflight.add(task);
      }
    } catch {
      // connection reset: fall through to cleanup
    } finally {
      entry.abort.abort();
      await Promise.allSettled(inflight);
      await writer.close();
      this.#connections.delete(entry);
      cut(entry);
    }
  }

  async #dispatch(request: RpcRequest, writer: LineWriter, signal: AbortSignal): Promise<void> {
    const { id, method } = request;
    const handler = this.#handlers.get(method);
    try {
      if (this.#stopping) {
        throw new CliError("DAEMON_UNAVAILABLE", "The daemon is stopping", "Nothing was done. Run the command again.");
      }
      if (!handler) {
        throw new CliError(
          "UNKNOWN_METHOD",
          `Unknown method: ${method}`,
          "Is the daemon older than the CLI? Run `nostrocket daemon restart`.",
        );
      }
      const warnings = new Set<string>();
      const ctx: HandlerContext = {
        emit: (data) => void writer.write({ jsonrpc: "2.0", method: "stream", params: { id, data } }),
        signal,
        warn: (message) => warnings.add(message),
        progress: (message) => void writer.write({ jsonrpc: "2.0", method: "progress", params: { id, message } }),
        expect: request.signer,
      };
      const result = await handler(request.params ?? {}, ctx);
      await writer.write({
        jsonrpc: "2.0",
        id,
        result: result ?? null,
        ...(warnings.size ? { warnings: [...warnings] } : {}),
      });
    } catch (error) {
      const thrown = toCliError(error);
      // To a handler, stopping looks as if the caller had gone.
      const e = this.#stopping && thrown.code === "TIMEOUT"
        ? new CliError("DAEMON_UNAVAILABLE", "The daemon stopped before this was done", thrown.hint, thrown.data)
        : thrown;
      await writer.write({
        jsonrpc: "2.0",
        id,
        error: { code: APP_ERROR, message: e.message, data: { code: e.code, hint: e.hint, details: e.data } },
      });
    }
  }
}
