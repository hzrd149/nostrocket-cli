/** What `nostrocket watch` does. Apart from the command, so that other commands start without loading RxJS. */
import {
  concatMap,
  connect,
  defer,
  delay,
  dematerialize,
  distinctUntilChanged,
  filter,
  ignoreElements,
  interval,
  lastValueFrom,
  map,
  materialize,
  merge,
  mergeMap,
  NEVER,
  type Observable,
  pairwise,
  reduce,
  share,
  startWith,
  switchMap,
  take,
  takeUntil,
  takeWhile,
  tap,
  timer,
  withLatestFrom,
} from "rxjs";
import { globals, pathsFor } from "../context.ts";
import { formatDate } from "../dates.ts";
import { EXIT, short, toJson } from "../output.ts";
import { learnNames, shortPerson } from "../people.ts";
import { connectDaemon } from "../rpc/connect.ts";
import { cleanLine } from "../redact.ts";
import { unixNow } from "../reactive.ts";
import type { RpcClient } from "../rpc/client.ts";
import { CliError } from "../rpc/errors.ts";
import type { WatchEvent, WatchParams } from "../rpc/types.ts";
import { CursorTracker, loadCursor, saveCursor } from "../watch-cursor.ts";
import { follow$, noteFor, outOfReach, stream$ } from "./follow.ts";
import { rocketName } from "./shared.ts";

type Happening = Exclude<WatchEvent, { type: "ready" }>;

/** Says how long ago only for what is not happening now. */
const clock = (seconds: number) => formatDate(seconds, "exact");

function describe(event: Happening): string {
  switch (event.type) {
    case "problem":
      return `new problem [${event.problem.status}]`;
    case "revision":
      return `revised ${event.changed?.join(", ") || "something"}`;
    case "status":
      return `${event.from} → ${event.to}${event.changed ? ` (also ${event.changed.join(", ")})` : ""}`;
    case "deleted":
      return "deleted";
    case "claim":
      return `claimed (${event.state})`;
    case "solution":
      return `proposed a solution: ${[...event.links ?? [], event.content].filter(Boolean).join(" ")}`;
    case "comment":
      return `commented: ${event.content}`;
    case "merit-request":
      return `asked ${rocketName(event.request.rocket)} for ${event.request.merits} merits: ${
        event.request.about ?? ""
      }`;
    case "merit-vote":
      return `voted ${event.vote} (votepower ${event.votepower}) on ${
        short(event.request.id, 8)
      }, now ${event.request.state}`;
    case "rocket":
      return `updated rocket ${event.rocket.name}${event.changed?.length ? `: ${event.changed.join(", ")}` : ""}`;
  }
}

function render(event: Happening): string {
  const about = "problem" in event ? ` ${short(event.problem.id, 8)} "${short(event.problem.title, 60)}"` : "";
  const why = event.reasons ? ` [${event.reasons.join(",")}]` : "";
  return `${clock(event.at)} ${shortPerson(event.by)}${about}${why} ${describe(event)}`;
}

/** Print a line; false when nobody reads the output any more. `console.log` would not tell. */
function print(text: string): boolean {
  const bytes = new TextEncoder().encode(`${text}\n`);
  try {
    for (let at = 0; at < bytes.length;) at += Deno.stdout.writeSync(bytes.subarray(at));
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.BrokenPipe) return false;
    throw error;
  }
}

/** Before the daemon has told everything up to now. */
const NOT_HEARD = new CliError(
  "RELAYS_UNAVAILABLE",
  "The time was up before the relays had been read, so something may have happened",
  "Give it a longer --timeout, and see `nostrocket status`.",
);

/** How a watch run ends, and where it starts. */
export interface WatchRun {
  /** Resume from, and keep saving, this named cursor. */
  cursor?: string;
  /** Where to start (unix seconds) when no cursor is saved yet. */
  since?: number;
  /** Print this many of the newest events and exit. */
  latest?: number;
  /** Exit after the backlog, or after the first live batch when there was none. */
  once?: boolean;
  /** Exit after this many events. */
  count?: number;
  /** Give up after this many ms with nothing delivered. */
  timeout?: number;
  /** Print a heartbeat after this many ms without output, so a supervisor can tell idle from hung. */
  heartbeat?: number;
}

/** A line of output. */
type Line = { type: "news"; event: Happening; last: boolean } | { type: "heartbeat"; at: number; live: boolean };

/**
 * Stream `watch` events, reconnecting (and restarting the daemon unless `--no-autostart`) whenever the connection
 * drops, and resuming after the last delivered event so nothing is lost or repeated. Resolves the exit code.
 */
export async function runWatch(options: unknown, params: WatchParams, run: WatchRun = {}): Promise<number> {
  const paths = pathsFor(options);
  const note = noteFor(options);
  const { json } = globals(options);
  const saved = run.cursor ? await loadCursor(paths, run.cursor) : undefined;
  if (run.cursor && !saved && run.since === undefined) {
    note(`the new cursor ${run.cursor} starts now; add --since to begin earlier`);
  }
  if (saved && run.since !== undefined) {
    note(`the cursor ${run.cursor} is saved already, so --since does not apply; \`cursor reset\` moves it`);
  }
  const fresh = () => new CursorTracker({ since: run.since ?? unixNow() - 2 });
  // Where the watch is: each new connection starts from what the ones before delivered. With --for-me it belongs to
  // one identity, because another one has not seen what concerns it.
  const position = {
    tracker: saved ? new CursorTracker(saved) : fresh(),
    signer: params.forMe ? saved?.signer : undefined,
    // Why it does not hear anything at the moment, if so.
    deaf: NOT_HEARD as CliError | undefined,
  };
  const save = async () => {
    if (!run.cursor) return;
    const { tracker, signer } = position;
    await saveCursor(paths, run.cursor, { ...tracker.saved, ...(signer ? { signer } : {}) })
      .catch((error) => note(`cursor: ${error.message}`));
  };
  const identify = async (rpc: RpcClient) => {
    if (!params.forMe) return;
    const { pubkey, state } = await rpc.call("signer.status", {});
    // The cursor belongs to whoever this turns out to be, so there is no starting without knowing.
    if (!pubkey && state === "connecting") {
      throw new CliError("NOT_READY", "The signer is still connecting", "See `nostrocket signer status`.");
    }
    if (!pubkey || pubkey === position.signer) return;
    if (position.signer !== undefined) {
      position.tracker = fresh();
      note("the daemon signs as someone else now; the watch starts over");
    }
    position.signer = pubkey;
  };

  const items$ = follow$(options, (rpc) =>
    defer(() => identify(rpc)).pipe(
      switchMap(() =>
        stream$<WatchEvent>(rpc, "watch", {
          ...params,
          ...(run.latest === undefined ? position.tracker.cursor : { latest: run.latest, since: run.since }),
        })
      ),
    ), { patient: run.latest === undefined }).pipe(tap((message) => {
      if (message.type === "up") position.deaf = NOT_HEARD;
      else if (message.type === "down") position.deaf = message.error instanceof CliError ? message.error : NOT_HEARD;
      else if (message.item.type === "ready") position.deaf = undefined;
    }));
  const lines$ = items$.pipe(connect((shared$): Observable<Line> => {
    const events$ = shared$.pipe(mergeMap((message) => message.type === "item" ? [message.item] : []));
    const ready$ = events$.pipe(filter((event) => event.type === "ready"), take(1));
    const news$ = events$.pipe(
      mergeMap((event) => event.type !== "ready" && !position.tracker.has(event.id) ? [event] : []),
      map((event, index) => ({ type: "news" as const, event, last: index + 1 === run.count })),
      share(),
    );
    const live$ = shared$.pipe(
      mergeMap((message) => message.type === "down" ? [false] : message.type === "item" ? [true] : []),
      startWith(false),
      distinctUntilChanged(),
    );
    const heartbeat$ = run.heartbeat === undefined ? NEVER : news$.pipe(
      startWith(undefined),
      switchMap(() => interval(run.heartbeat!)),
      withLatestFrom(live$),
      map(([, live]) => ({ type: "heartbeat" as const, at: unixNow(), live })),
    );
    const once$ = run.latest !== undefined ? ready$ : !run.once ? NEVER : merge(
      // A backlog is complete when `ready` follows it.
      ready$.pipe(withLatestFrom(news$)),
      // Live events come in bursts; let the first one land before leaving.
      ready$.pipe(switchMap(() => news$), take(1), delay(250)),
    );
    // Said once the daemon has answered: a connection alone proves nothing.
    const resumed$ = shared$.pipe(
      filter((message) => message.type === "down" || message.type === "item" && message.item.type === "ready"),
      pairwise(),
      filter(([before, after]) => before.type === "down" && after.type === "item"),
      tap(() => note("reconnected; resuming")),
      ignoreElements(),
    );
    const idle$ = run.timeout === undefined
      ? NEVER
      : news$.pipe(startWith(undefined), switchMap(() => timer(run.timeout!)));
    return merge(news$, heartbeat$, resumed$).pipe(
      takeUntil(idle$),
      takeUntil(once$),
      takeWhile((line) => line.type !== "news" || !line.last, true),
    );
  }));

  // Saved at once, so a run that ends before the first event still resumes from where it began.
  if (!saved) await save();
  // Names have a connection of their own: the watched one closes before the last of what it brought is printed.
  const people: { rpc?: Promise<RpcClient> } = {};
  const learn = async (event: Happening) => {
    const connecting = people.rpc ??= connectDaemon(paths, { autostart: false });
    const rpc = await connecting.catch(() => undefined);
    if (rpc && !rpc.closed) await learnNames(rpc, event);
    // The daemon was restarted, say. The next event tries again.
    else if (people.rpc === connecting) people.rpc = undefined;
  };
  // After everything that decides what is delivered and when the watch ends, so that a name can change neither. All are
  // asked for at once, and the end, or an error, waits in line behind the events before it.
  const named$ = json ? lines$ : lines$.pipe(
    map((line) => ({ line, known: line.type === "news" && learn(line.event) })),
    materialize(),
    concatMap(async (message) => {
      if (message.kind === "N") await message.value.known;
      return message;
    }),
    dematerialize(),
    map(({ line }) => line),
  );
  const delivered = await lastValueFrom(named$.pipe(
    takeWhile((line) => {
      if (line.type === "news") {
        // Only what was written counts as delivered.
        const written = print(json ? toJson(line.event) : cleanLine(render(line.event)));
        if (written) position.tracker.record(line.event.id, line.event.at);
        return written;
      }
      // Not an event: never counted, and never saved in the cursor.
      const { at, live } = line;
      return print(json ? toJson(line) : `${clock(at)} heartbeat${live ? "" : " (reconnecting)"}`);
    }),
    concatMap(async (line) => {
      if (line.type === "news") await save();
      return line;
    }),
    reduce((count, line) => count + (line.type === "news" ? 1 : 0), 0),
  )).finally(() => people.rpc?.then((rpc) => rpc.close(), () => {}));

  if (delivered || run.timeout === undefined || run.latest !== undefined && !position.deaf) return EXIT.OK;
  // Nothing happened, or nothing could have been noticed: only the first is no error.
  const error = await outOfReach(options) ?? position.deaf;
  if (error) throw error;
  return EXIT.WATCH_TIMEOUT;
}
