/** Waiting for events within one MCP call: the bounded counterpart of `nostrocket watch`. */
import { connect, filter, lastValueFrom, NEVER, scan, startWith, switchMap, takeUntil, takeWhile, timer } from "rxjs";
import { follow$, outOfReach, stream$ } from "../commands/follow.ts";
import { aborted$, unixNow } from "../reactive.ts";
import { CliError } from "../rpc/errors.ts";
import type { WatchEvent, WatchParams } from "../rpc/types.ts";
import { CursorTracker, type SavedCursor } from "../watch-cursor.ts";
import type { CallContext } from "./session.ts";

type Happening = Exclude<WatchEvent, { type: "ready" }>;

/** Positions a client may return to. */
const KEPT = 200;
/** How long (ms) to go on collecting after an event: they come in bursts. */
const BURST = 250;

/**
 * The positions handed out. Exact ones hold up to ten minutes of event IDs, too long for a model to copy, so it gets a
 * short name that starts with the time to resume from. After a restart of this server that time is all there is left:
 * some events may then repeat, but none is lost.
 */
export class Cursors {
  readonly #saved = new Map<string, SavedCursor>();
  #count = 0;

  save(saved: SavedCursor): string {
    const name = `${saved.since}-${crypto.randomUUID().slice(0, 4)}${(this.#count++).toString(36)}`;
    this.#saved.set(name, saved);
    if (this.#saved.size > KEPT) this.#saved.delete(this.#saved.keys().next().value!);
    return name;
  }

  open(name: string): SavedCursor {
    const saved = this.#saved.get(name);
    if (saved) return saved;
    const since = /^(\d{9,11})-\w+$/.exec(name)?.[1];
    if (!since) throw new CliError("BAD_REQUEST", "That is not a cursor of this tool", "Leave it out to start now.");
    return { since: Number(since), delivered: [] };
  }
}

export interface WaitOptions {
  start: SavedCursor;
  /** Most events to return. */
  limit: number;
  /** Do not wait: give this many of the newest events, since a time (unix seconds) if given. */
  latest?: { count: number; since?: number };
  /** Longest wait in ms. */
  timeout: number;
}

/** What came of a wait. */
export interface WaitResult {
  /** Oldest first. */
  events: Happening[];
  /** Pass it to the next call to go on from here. */
  cursor: string;
  /** Cut at the limit: call again for the rest. */
  more?: true;
  /** The daemon or the relays could not be reached, or had not been read when the time was up, so no events does not mean that nothing happened. */
  incomplete?: true;
}

interface Batch {
  events: readonly Happening[];
  /** Everything since the start was delivered. */
  live: boolean;
}

/** The backlog since `start`, or when there is none the next events, or nothing after `timeout`; or the newest ones. */
export async function waitForEvents(
  ctx: CallContext,
  cursors: Cursors,
  params: WatchParams,
  { start, limit: most, latest, timeout }: WaitOptions,
): Promise<WaitResult> {
  // Each new connection starts from what the ones before delivered.
  const tracker = new CursorTracker(start);
  const limit = latest ? Infinity : most;
  const messages$ = follow$(ctx.options, (rpc) => {
    // Which relays do not answer, for one. An empty answer has to say so.
    rpc.onProgress = ctx.warn;
    const from = latest ? { latest: latest.count, since: latest.since } : tracker.cursor;
    return stream$<WatchEvent>(rpc, "watch", { ...params, ...from });
  }, { patient: !latest });
  const batch = await lastValueFrom(messages$.pipe(
    filter((message) =>
      message.type !== "item" || message.item.type === "ready" || tracker.record(message.item.id, message.item.at)
    ),
    scan((batch: Batch, message): Batch => {
      // A new connection tells the newest events from the start.
      if (message.type !== "item") return { events: latest ? [] : batch.events, live: false };
      const { item } = message;
      return item.type === "ready" ? { ...batch, live: true } : { ...batch, events: [...batch.events, item] };
    }, { events: [], live: false }),
    startWith<Batch>({ events: [], live: false }),
    connect((batch$) => {
      const settled$ = batch$.pipe(
        switchMap(({ events, live }) => live && (latest || events.length) ? timer(latest ? 0 : BURST) : NEVER),
      );
      return batch$.pipe(takeWhile(({ events }) => events.length < limit, true), takeUntil(settled$));
    }),
    takeUntil(timer(timeout)),
    takeUntil(aborted$(ctx.signal)),
  ));
  const heard = batch.events.length > 0 || batch.live && !await outOfReach(ctx.options);
  return {
    events: [...batch.events],
    cursor: cursors.save(tracker.saved),
    ...(batch.events.length >= limit ? { more: true } : {}),
    ...(heard && (batch.live || batch.events.length >= limit) ? {} : { incomplete: true }),
  };
}

/** Where a wait without a cursor starts. */
export const now = (): SavedCursor => ({ since: unixNow() - 2, delivered: [] });
