/** Streams from the daemon that outlive it: reconnecting, and starting it again, whenever the connection drops. */
import {
  concat,
  defer,
  dematerialize,
  firstValueFrom,
  from,
  ignoreElements,
  map,
  materialize,
  Observable,
  startWith,
  switchMap,
  tap,
  throwError,
  timeout,
} from "rxjs";
import { globals, pathsFor } from "../context.ts";
import { toJson } from "../output.ts";
import { type Down, Ended, keepRunning } from "../reactive.ts";
import { cleanLine } from "../redact.ts";
import type { RpcClient } from "../rpc/client.ts";
import { connectDaemon } from "../rpc/connect.ts";
import { CliError } from "../rpc/errors.ts";
import type { MethodName, Params } from "../rpc/methods.ts";

/** What {@link follow$} emits. `up`: connected, again if it is not the first. */
export type Followed<T> = { type: "up" } | { type: "item"; item: T } | Down;

/** A note on stderr about how it goes, not part of the output. */
export const noteFor = (options: unknown) => (text: string): void =>
  console.error(globals(options).json ? toJson({ progress: text }) : `… ${cleanLine(text)}`);

/** An open connection, closed when nobody listens any more. */
export function connection$(connect: () => Promise<RpcClient>): Observable<RpcClient> {
  return new Observable((subscriber) => {
    connect().then((rpc) => {
      // Too late: nobody would close it.
      if (subscriber.closed) return void rpc.close();
      subscriber.add(() => void rpc.close());
      subscriber.next(rpc);
    }, (error) => subscriber.error(error));
  });
}

/** The events of a streaming method. */
export function stream$<T>(rpc: RpcClient, method: MethodName, params: Params<MethodName>): Observable<T> {
  return new Observable((subscriber) => {
    rpc.stream(method, params, (data) => subscriber.next(data as T))
      .then(() => subscriber.complete(), (error) => subscriber.error(error));
  });
}

const isGone = (error: unknown) => error instanceof CliError && error.code === "DAEMON_UNAVAILABLE";

/** Whether trying again may help. */
const passing = (error: unknown) =>
  error instanceof Ended || error instanceof CliError && ["DAEMON_UNAVAILABLE", "NOT_READY"].includes(error.code);

/**
 * Connect to the daemon and emit what `open` streams from it, again after every interruption. Interruptions are noted
 * on stderr and emitted. Errors when trying again cannot help, and with `patient` false when the daemon does not answer.
 */
export function follow$<T>(
  options: unknown,
  open: (rpc: RpcClient) => Observable<T>,
  { patient = true } = {},
): Observable<Followed<T>> {
  const paths = pathsFor(options);
  const { autostart } = globals(options);
  const note = noteFor(options);
  const connect = () => connectDaemon(paths, { autostart });
  const attempts$ = keepRunning(() =>
    connection$(connect).pipe(
      switchMap((rpc) => {
        rpc.onProgress = note;
        return open(rpc).pipe(
          map((item): Followed<T> => ({ type: "item", item })),
          startWith<Followed<T>>({ type: "up" }),
          // The end of the stream ends the connection too.
          materialize(),
        );
      }),
      dematerialize(),
    ), { first: 500, max: 10_000, fatal: (error) => !passing(error) || !patient && isGone(error) }).pipe(
      tap((message) => {
        if (message.type !== "down") return;
        const { error, retryIn } = message as Down;
        note(`${(error as Error).message}; reconnecting in ${retryIn / 1000}s`);
      }),
    );
  if (autostart) return attempts$;
  // Fail at once when there never was a daemon; after a drop, wait for it to come back.
  const running$ = defer(() => from(connect().then((rpc) => rpc.close()))).pipe(ignoreElements());
  return concat(running$, attempts$);
}

/** How long (ms) the daemon has to say how the relays are. */
const STATUS_WAIT = 3_000;

/** Why nothing could have been heard, for a watch that heard nothing: the daemon or every relay is out of reach. */
export async function outOfReach(options: unknown): Promise<CliError | undefined> {
  const connect = () => connectDaemon(pathsFor(options), { autostart: false });
  const status$ = connection$(connect).pipe(
    switchMap((rpc) => rpc.call("daemon.status", {})),
    timeout({
      first: STATUS_WAIT,
      with: () => throwError(() => new CliError("DAEMON_UNAVAILABLE", "The daemon does not answer")),
    }),
  );
  try {
    const { relays } = await firstValueFrom(status$);
    const read = relays.filter(({ state, hint }) => state !== undefined && !hint);
    if (!read.length || read.some(({ state }) => state !== "failed")) return undefined;
    return new CliError(
      "RELAYS_UNAVAILABLE",
      `No relay answers, so nothing could be heard: ${read.map(({ url, error }) => `${url} (${error})`).join(", ")}`,
      "Check the network and `nostrocket status`, then try again.",
    );
  } catch (error) {
    return error instanceof CliError ? error : new CliError("DAEMON_UNAVAILABLE", (error as Error).message);
  }
}
