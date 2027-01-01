import { CliError, type ErrorCode } from "./errors.ts";
import { hangUp, LineWriter, readLines } from "./framing.ts";
import { isProgress, isResponse, isStreamEvent, type SignerExpectation } from "./protocol.ts";
import type { ProjectUse } from "../paths.ts";
import { effectOf, lostAnswer } from "./effects.ts";
import type { MethodName, Params, Result } from "./methods.ts";

interface Pending {
  /** The error when the daemon goes away without an answer. */
  lost: () => CliError;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  onEvent?: (data: unknown) => void;
}

/** How long (ms) the daemon may say nothing before it is asked for a sign of life, and then again. */
const SILENCE = 5_000;

/** The error for a request that a frozen daemon has, and may still act on once it goes on. */
function frozen(error: CliError, silence: number): CliError {
  if (error.code !== "DAEMON_UNAVAILABLE") return error;
  return new CliError(
    "DAEMON_UNAVAILABLE",
    `The daemon is there but has not answered for ${2 * silence / 1000} seconds`,
    "It may be suspended. See `daemon.pid` in the data directory: continue that process with `kill -CONT`, or end it " +
      "with `kill -KILL`.",
  );
}

const NOT_SENT = "Nothing was sent. Run the command again: the daemon starts by itself.";

/** A connection to the daemon. Calls are multiplexed by JSON-RPC id over one socket. */
export class RpcClient implements Disposable {
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  readonly #writer: LineWriter;
  readonly #reader: Promise<void>;
  #closed = false;
  readonly #ended = new AbortController();
  /** Runs from the first request until the daemon says anything at all. */
  #silence?: ReturnType<typeof setTimeout>;
  #frozen = false;
  /** CLI and MCP already ask for daemon.source. The loaded protocol is fixed for this connection. */
  #workflowKinds?: boolean;

  /** Receives each warning the daemon attaches to a result. */
  onWarning: (message: string) => void = () => {};
  /** Receives progress notes while a request waits on something slow. */
  onProgress: (message: string) => void = () => {};

  private constructor(
    private readonly conn: Deno.UnixConn,
    private readonly signer?: SignerExpectation,
    private readonly project?: ProjectUse,
    private readonly silence = SILENCE,
  ) {
    this.#writer = new LineWriter(conn.writable.getWriter());
    this.#reader = this.#read();
  }

  /**
   * Connect to a listening daemon; throws `NotFound`/`ConnectionRefused` when none is listening. `signer` rides on
   * every request, so any method that signs fails `CONFLICT` when the daemon is somebody else. `project` keeps a
   * project file from deciding who signs.
   */
  static async connect(
    socket: string,
    signer?: SignerExpectation,
    project?: ProjectUse,
    silence?: number,
  ): Promise<RpcClient> {
    const conn = await Deno.connect({ transport: "unix", path: socket });
    return new RpcClient(conn, project?.profile === undefined ? signer : { nobody: true }, project, silence);
  }

  /** Call a method and await its result. */
  call<M extends MethodName>(method: M, params: Params<M>): Promise<Result<M>> {
    return this.#send(method, params) as Promise<Result<M>>;
  }

  /** Call a streaming method; `onEvent` receives each event until the final result arrives. */
  stream<M extends MethodName>(method: M, params: Params<M>, onEvent: (data: unknown) => void): Promise<Result<M>> {
    return this.#send(method, params, onEvent) as Promise<Result<M>>;
  }

  async #send(method: string, params: unknown, onEvent?: (data: unknown) => void): Promise<unknown> {
    const admitted = await this.#admit(method, params);
    if (method === "problem.claim" || method === "problem.solve" || method === "problem.comment") {
      if (this.#workflowKinds === undefined) {
        try {
          await this.call("daemon.source", {});
        } catch (error) {
          if (!(error instanceof CliError && error.code === "UNKNOWN_METHOD")) throw error;
        }
      }
      if (!this.#workflowKinds) {
        throw new CliError(
          "NOT_READY",
          "The daemon does not confirm separate event kinds for claims, solutions and comments",
          "Nothing was signed or published. Run `nostrocket daemon restart` and retry.",
          { outcome: "not-published", retry: "safe" },
        );
      }
    }
    const result = await this.#request(method, admitted, onEvent);
    if (method === "daemon.source") this.#workflowKinds = (result as Result<"daemon.source">)?.workflowKinds === true;
    return result;
  }

  /** Every request passes here, so no command or tool can let a project file pick the signer, or a rocket unnoticed. */
  async #admit(method: string, params: unknown): Promise<unknown> {
    const { project } = this;
    const effect = effectOf(method);
    if (!project || effect === "none") return params;
    if (project.profile !== undefined) {
      const { value: profile, file } = project.profile;
      throw new CliError(
        "CONFLICT",
        `Only ${file} selects the profile "${profile}", and a project file may not decide who signs`,
        `Nothing was done. To act as that profile, say so: --profile ${profile} (or --data-dir, ` +
          "NOSTROCKET_HOME). Another --profile acts as someone else.",
        { profile, file },
      );
    }
    const { rocket } = (params ?? {}) as { rocket?: unknown };
    if (effect === "settings" || project.rocket === undefined || rocket !== project.rocket.value) return params;
    // Named in full, and sent in full, so that this is the rocket the daemon then uses.
    const { coordinate } = await this.#request("rocket.show", { ref: rocket }) as Result<"rocket.show">;
    this.onWarning(`${project.rocket.file} chose the rocket: ${coordinate}`);
    return { ...params as object, rocket: coordinate };
  }

  #request(method: string, params: unknown, onEvent?: (data: unknown) => void): Promise<unknown> {
    if (this.#closed) {
      const error = new CliError("DAEMON_UNAVAILABLE", "Connection to the daemon is closed", NOT_SENT);
      return Promise.reject(this.#frozen ? frozen(error, this.silence) : error);
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, onEvent, lost: () => lostAnswer(method, params) });
      void this.#writer.write({ jsonrpc: "2.0", id, method, params, signer: this.signer });
      if (id === 1) this.#silence = setTimeout(() => this.#nudge(), this.silence);
    });
  }

  /** A slow answer is fine, but a daemon that does not even answer something trivial is frozen. */
  #nudge(): void {
    this.#request("daemon.source", {}).catch(() => {});
    this.#silence = setTimeout(() => {
      this.#frozen = true;
      void this.close();
    }, this.silence);
  }

  async #read(): Promise<void> {
    try {
      for await (const message of readLines(this.conn.readable, this.#ended.signal)) {
        clearTimeout(this.#silence);
        if (isProgress(message)) {
          if (this.#pending.has(message.params.id)) this.onProgress(message.params.message);
        } else if (isStreamEvent(message)) {
          this.#pending.get(message.params.id)?.onEvent?.(message.params.data);
        } else if (isResponse(message)) {
          const pending = this.#pending.get(message.id);
          if (!pending) continue;
          this.#pending.delete(message.id);
          if ("error" in message) {
            const data = message.error.data;
            pending.reject(
              new CliError((data?.code ?? "INTERNAL") as ErrorCode, message.error.message, data?.hint, data?.details),
            );
          } else {
            for (const warning of message.warnings ?? []) this.onWarning(warning);
            pending.resolve(message.result);
          }
        }
      }
    } catch {
      // connection reset
    } finally {
      this.#closed = true;
      clearTimeout(this.#silence);
      for (const pending of this.#pending.values()) {
        pending.reject(this.#frozen ? frozen(pending.lost(), this.silence) : pending.lost());
      }
      this.#pending.clear();
    }
  }

  /** Whether this connection has closed, including a disconnect initiated by the daemon. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Close the connection; in-flight calls reject. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#writer.close();
    hangUp(this.conn, this.#ended);
    await this.#reader;
  }

  [Symbol.dispose](): void {
    void this.close();
  }
}
