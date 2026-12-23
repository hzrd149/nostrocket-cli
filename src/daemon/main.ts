import { concat, concatMap, lastValueFrom, map, NEVER, type Observable, of, takeUntil, tap } from "rxjs";
import { ensureDirs, type Paths } from "../paths.ts";
import { tryConnect } from "../rpc/connect.ts";
import { aborted$ } from "../reactive.ts";
import { redact } from "../redact.ts";
import { CliError } from "../rpc/errors.ts";
import type { Declared, MethodName, Params, ReadName, Result } from "../rpc/methods.ts";
import type { DaemonStatus } from "../rpc/types.ts";
import { VERSION } from "../version.ts";
import { SourceWatch } from "../source.ts";
import { type Handler, type HandlerContext, RpcServer } from "./server.ts";

/** Typed handler for one method. */
export type MethodHandler<M extends MethodName> = (
  params: Params<M>,
  ctx: HandlerContext,
) => Result<M> | Promise<Result<M>>;

/** A partial handler table; each daemon feature contributes one. */
export type Handlers = { [M in MethodName]?: MethodHandler<M> };

/** Handlers of methods that read, whose `freshness` is still to be added by `reading()`. */
export type ReadHandlers = {
  [M in ReadName]?: (params: Params<M>, ctx: HandlerContext) => Promise<Declared[M]["result"]>;
};

/** The part of the status that the session knows. */
export type SessionStatus = Pick<DaemonStatus, "signer" | "relays" | "events" | "storeError">;

/** What the daemon core needs from the session that owns the signer, relays and store. */
export interface DaemonSession {
  /** Status fields owned by the session. */
  status(): Promise<SessionStatus>;
  /** The same, now and whenever it changes. */
  readonly status$: Observable<SessionStatus>;
  /** Method handlers the session serves. */
  handlers(): Handlers;
  /** Begin background work (signer restore, opening the store); must not block serving. */
  start(): void;
  /** Release the signer, relays and storage. */
  dispose(): Promise<void>;
}

/** Options for {@link runDaemon}. */
export interface RunDaemonOptions {
  /** Spawned by the CLI: ignore terminal signals other than SIGTERM. */
  background?: boolean;
  /** Build the session; defaults to a session without a signer. */
  session?: (paths: Paths) => DaemonSession;
  /** Resolves once listening (tests). */
  onListening?: () => void;
  /** Aborting stops the daemon (tests). */
  signal?: AbortSignal;
}

/** Result of {@link runDaemon}. */
export type RunDaemonResult = "stopped" | "already-running";

/** A session with no signer; it serves only the daemon core. */
export function emptySession(): DaemonSession {
  const status: SessionStatus = { signer: { type: "none", state: "none" }, relays: [] };
  return {
    status: async () => status,
    status$: concat(of(status), NEVER),
    handlers: () => ({}),
    start: () => {},
    dispose: async () => {},
  };
}

/**
 * Run the daemon in this process until stopped. A foreground run refuses a busy data directory;
 * a background start waits to acquire it or find a listening peer.
 */
export async function runDaemon(paths: Paths, options: RunDaemonOptions = {}): Promise<RunDaemonResult> {
  await ensureDirs(paths);
  using lock = await Deno.open(paths.lock, { create: true, write: true, mode: 0o600 });
  const deadline = Date.now() + 20_000;
  while (!(await lock.tryLock(true))) {
    if (!options.background) return "already-running";
    // Another starter may be opening the listener, or the old daemon may have closed it while draining.
    const peer = await tryConnect(paths);
    if (peer) {
      await peer.close();
      return "already-running";
    }
    if (Date.now() >= deadline) {
      throw new CliError("TIMEOUT", `Another process holds ${paths.lock} but does not listen`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const startedAt = Math.floor(Date.now() / 1000);
  // The commit this daemon loaded its code from, compared with the checkout on request.
  const source = await SourceWatch.start();
  const session = (options.session ?? emptySession)(paths);
  const stopped = Promise.withResolvers<void>();
  const stop = () => stopped.resolve();

  const describe = async (known: SessionStatus): Promise<DaemonStatus> => ({
    pid: Deno.pid,
    version: VERSION,
    startedAt,
    dataDir: paths.dataDir,
    socket: paths.socket,
    ...known,
    source: await source.check(),
  });

  const core: Handlers = {
    "daemon.status": async () => await describe(await session.status()),
    "daemon.watch": async (_params, ctx) => {
      const statuses$ = session.status$.pipe(concatMap(describe), takeUntil(aborted$(ctx.signal)));
      return await lastValueFrom(statuses$.pipe(tap(ctx.emit), map(() => null)), { defaultValue: null });
    },
    "daemon.source": () => source.check(),
    "daemon.stop": () => {
      setTimeout(stop, 0);
      return { stopping: true };
    },
  };
  const server = new RpcServer({ ...session.handlers(), ...core } as Record<string, Handler>);

  // The lock proves no live daemon owns the socket, so a leftover file is stale.
  await Deno.remove(paths.socket).catch(() => {});
  const listener = Deno.listen({ transport: "unix", path: paths.socket });
  await Deno.chmod(paths.socket, 0o600);
  await Deno.writeTextFile(paths.pid, `${Deno.pid}\n`, { mode: 0o600 });

  const signals: [Deno.Signal, () => void][] = [["SIGTERM", stop]];
  signals.push(["SIGINT", options.background ? () => {} : stop]);
  signals.push(["SIGHUP", () => {}]);
  for (const [signal, handler] of signals) {
    try {
      Deno.addSignalListener(signal, handler);
    } catch {
      // unsupported on this platform
    }
  }
  options.signal?.addEventListener("abort", stop, { once: true });

  const serving = server.serve(listener);
  log(`listening on ${paths.socket} (pid ${Deno.pid}, v${VERSION})`);
  options.onListening?.();
  session.start();

  try {
    await stopped.promise;
  } finally {
    log("stopping");
    server.close();
    await serving;
    await session.dispose().catch((error) => log(`session dispose failed: ${error}`));
    for (const [signal, handler] of signals) {
      try {
        Deno.removeSignalListener(signal, handler);
      } catch {
        // never added
      }
    }
    options.signal?.removeEventListener("abort", stop);
    await Deno.remove(paths.socket).catch(() => {});
    await Deno.remove(paths.pid).catch(() => {});
    log("stopped");
  }
  return "stopped";
}

/** Timestamped daemon log line, masked for secrets (stdout goes to the daemon log when backgrounded). */
export function log(message: string): void {
  console.log(`${new Date().toISOString()} ${redact(message)}`);
}
