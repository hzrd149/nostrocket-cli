/** One relay's part in keeping the cache current: ask for everything, then follow it live, for as long as it runs. */
import type { NostrEvent } from "applesauce-core/helpers/event";
import { type Filter, matchFilters } from "applesauce-core/helpers/filter";
import { paginatedSyncLoader$ } from "applesauce-loaders/loaders/paginated-sync-loader";
import { type Relay, RelayClosedError } from "applesauce-relay";
import {
  catchError,
  concat,
  concatMap,
  concatWith,
  connect,
  defer,
  delay,
  delayWhen,
  distinctUntilChanged,
  EMPTY,
  endWith,
  exhaustMap,
  expand,
  filter,
  first,
  from,
  ignoreElements,
  interval,
  map,
  merge,
  mergeMap,
  NEVER,
  type Observable,
  of,
  skip,
  startWith,
  switchMap,
  take,
  takeUntil,
  takeWhile,
  throttleTime,
  throwError,
  timer,
} from "rxjs";
import { Ended, keepRunning, unixNow } from "../reactive.ts";
import { type Asked, type Interest, liveFilters, NONE_ASKED, questions, SCAN, withAsked } from "./interest.ts";

/** Waiting times and bounds, in ms where not said otherwise. Tests shorten them. */
export interface FeedTimings {
  /** A relay that sends nothing for this long during a request has failed. */
  silence: number;
  /** How often a quiet relay is asked whether it is still there, and one that refuses live updates for everything. */
  check: number;
  /** How often everything is asked for again, which finds events a relay received late with old dates. */
  resync: number;
  /** First and longest wait before trying a failed relay again. */
  retry: number;
  maxRetry: number;
}

export const FEED_TIMINGS: FeedTimings = {
  silence: 8_000,
  check: 4 * 60_000,
  resync: 6 * 3_600_000,
  retry: 5_000,
  maxRetry: 5 * 60_000,
};

const PAGE = 500;
/** Most events read for one question, so a relay full of junk cannot keep the daemon busy. */
const MAX_PER_QUESTION = 10_000;
/** How long (ms) after a silence what may have arrived during a stall of our own has to be read. */
const AFTER_STALL = 100;
/**
 * How often (ms) at most the subscriptions for live updates on known things follow a change in what is known, and how
 * soon everything is asked for again after one missed something.
 */
const REOPEN = 1_000;
/** Requests open at once on one relay. */
const PARALLEL = 8;
/** Filters per subscription; relays limit them. */
const FILTERS_PER_REQ = 10;
/**
 * Live events are asked for from this many seconds back, so reopening a subscription leaves no gap. Relays apply it to
 * new events too, so it also decides how old the date on an event may be, from a slow signer say, for the event to
 * arrive at once and not with the next resync.
 */
const OVERLAP = 6 * 3_600;
/** After this many invalid events in one attempt the rest of what a relay says is not worth checking. */
const MAX_INVALID = 50;

/** What became of an event: `dropped` for want of room, `ignored` when it is held already or of no use. */
export type Verdict = "stored" | "ignored" | "dropped" | "invalid";

/** What a relay's stream says. An event is reported once it is in the store or refused by it. */
export type FeedMessage =
  /** Everything is being asked for. `asked`: because of a read, not in the background. */
  | { type: "loading"; asked: boolean }
  | { type: Verdict }
  /** A request was answered to the end. */
  | { type: "answered" }
  | { type: "refused"; reason: string }
  /** The relay had more to say about one question than was read. */
  | { type: "truncated" }
  /** Whether one of the subscriptions for live updates was accepted, or why not. `parts`: how many there are now, when that changed. `cut`: events before it are missing. */
  | { type: "following"; part: number; parts?: number; refusal?: string; cut?: boolean }
  /** Everything this interest makes worth asking was answered, and is stored. Repeated when a quiet relay is checked. */
  | { type: "synced"; interest: Interest }
  | { type: "failed"; error: string };

/** What was asked so far, for which interest. */
interface Progress {
  type: "asked";
  asked: Asked;
  interest?: Interest;
}

type Raw = Exclude<FeedMessage, { type: Verdict }> | { type: "event"; event: NostrEvent };

export interface RelayFeedOptions {
  /** Named by events rather than configured: asked only about known things, not for whole kinds. */
  hint: boolean;
  /** What to ask for, from everything stored so far. Must replay its latest value. */
  interest$: Observable<Interest>;
  /** Ask for everything again, now. */
  refresh$: Observable<unknown>;
  /** Try again now if the relay is waited for after a failure. */
  wake$?: Observable<unknown>;
  /** Whether an event is in the store, so that it need not wait its turn. */
  held: (id: string) => boolean;
  /** Verify and store an event that matched what was asked. */
  admit: (event: NostrEvent) => Promise<Verdict>;
  timings: FeedTimings;
}

class RelayFailure extends Error {}

/** Why a relay failed, short enough for a warning. */
function describe(error: unknown): string {
  // What Applesauce makes of `["EVENT", id, null]` and the like.
  if (error instanceof TypeError && /non-object|of (null|undefined)/.test(error.message)) {
    return "sent something that is not an event";
  }
  const message = error instanceof Error ? error.message : String(error);
  const cause = message.replace(/^Connection to \S+ (failed|closed):?\s*/i, "").replace(/^NetworkError:\s*/, "");
  return cause.slice(0, 200) || "connection failed";
}

/** Whether an event answers the question. Relays may send anything, even something that is not an event. */
function answers(event: NostrEvent, filters: Filter[]): boolean {
  try {
    return matchFilters(filters, event);
  } catch {
    return false;
  }
}

/** Fail the stream at the `limit`th message of a type. */
const failAt = <K extends Raw["type"] | Verdict>(
  type: K,
  limit: number,
  reason: (message: Extract<Raw | FeedMessage, { type: K }>) => string,
) =>
<T extends { type: string }>(source$: Observable<T>): Observable<T> =>
  source$.pipe(connect((shared$) =>
    merge(
      shared$,
      shared$.pipe(
        filter((message) => message.type === type),
        skip(limit - 1),
        map((message) => {
          throw new RelayFailure(reason(message as unknown as Extract<Raw | FeedMessage, { type: K }>));
        }),
      ),
    )
  ));

/** Ends with a value when `source$` completes. */
const ended = (source$: Observable<unknown>) => source$.pipe(ignoreElements(), endWith(undefined));

/** Fail when nothing arrives for `wait` ms. Unlike `timeout`, it does not blame the relay for a stall of our own. */
const orSilence = (wait: number) => <T>(source$: Observable<T>): Observable<T> =>
  source$.pipe(connect((shared$) =>
    merge(
      shared$,
      shared$.pipe(
        startWith(undefined),
        switchMap(() => timer(wait).pipe(delay(AFTER_STALL))),
        map(() => {
          throw new RelayFailure(`no answer for ${wait / 1000} seconds`);
        }),
        takeUntil(ended(shared$)),
      ),
    )
  ));

/** The events of one request. Unlike with `relay.request`, silence is a failure, and any end but EOSE a refusal. */
function request$(relay: Relay, filters: Filter[], silence: number): Observable<NostrEvent> {
  return relay.req(filters).pipe(
    filter((message) => message.type !== "OPEN"),
    orSilence(silence),
    concatWith(throwError(() => new RelayClosedError("closed"))),
    takeWhile((message) => message.type !== "EOSE"),
    // A relay that ignores `limit` and never stops.
    take(MAX_PER_QUESTION),
    mergeMap((message) => {
      if (message.type === "CLOSED") throw new RelayClosedError(message.reason || "closed");
      return message.type === "EVENT" && answers(message.event, filters) ? [message.event] : [];
    }),
  );
}

/** The most events a relay says it sends for one request, if it said so by now. */
function maxLimit(relay: Relay): number | undefined {
  const limit: unknown = relay.information?.limitation?.max_limit;
  return Number.isInteger(limit) && Number(limit) > 0 ? Number(limit) : undefined;
}

/** One uninterrupted run against a relay: load everything and stay current. Ends only by failing. */
function attempt$(relay: Relay, options: RelayFeedOptions, asked: boolean): Observable<FeedMessage> {
  const { hint, interest$, refresh$, held, admit, timings } = options;
  const ask = (filters: Filter[]) => request$(relay, filters, timings.silence);

  /** Store the events one at a time and in order, so whatever comes after them is said when they are stored. */
  const admitted = (source$: Observable<Raw>): Observable<FeedMessage> =>
    source$.pipe(
      // Always a promise: thousands of waiting messages that end at once would overflow the stack.
      concatMap(async (message): Promise<FeedMessage> =>
        message.type !== "event" ? message : { type: held(message.event.id) ? "ignored" : await admit(message.event) }
      ),
    );

  /**
   * Read every event for a filter, page by page. Events of one second that do not fit in a page cannot be asked for, and
   * only a relay that states its limit lets that be noticed. The first questions do not wait for it to do so.
   */
  const read$ = (question: Filter): Observable<Raw> =>
    defer(() => {
      let incomplete = false;
      return paginatedSyncLoader$((_url, filters) => ask(filters), relay.url, question, {
        limit: PAGE,
        maxLimit: maxLimit(relay),
        timeout: false,
        onIncomplete: () => incomplete = true,
      }).pipe(
        map((event, index): Raw => index < MAX_PER_QUESTION ? { type: "event", event } : { type: "truncated" }),
        takeWhile((message) => message.type !== "truncated", true),
        concatWith(defer(() => from<Raw[]>(incomplete ? [{ type: "truncated" }] : []))),
        endWith<Raw>({ type: "answered" }),
      );
    }).pipe(
      catchError((error) =>
        error instanceof RelayClosedError
          ? of<Raw>({ type: "refused", reason: describe(error) })
          : throwError(() => error)
      ),
    );

  /** The kinds as a whole. A relay that refuses all of it is of no use. */
  const scan$ = hint
    ? EMPTY
    : merge(...SCAN.map(read$)).pipe(failAt("refused", SCAN.length, ({ reason }) => `refused: ${reason}`));

  /**
   * What the interest has that was not asked yet, then `synced` with that interest, and again when it has changed.
   * What it becomes while questions are open is asked at once after them.
   */
  const answers$ = of({ type: "asked", asked: NONE_ASKED } as Raw | Progress).pipe(
    expand((last) =>
      last.type !== "asked" ? EMPTY : interest$.pipe(
        filter((interest) => interest !== last.interest),
        take(1),
        switchMap((interest) => {
          const next = questions(interest, last.asked);
          return concat(
            from(next).pipe(mergeMap((question) => read$(question.filter), PARALLEL)),
            from<(Raw | Progress)[]>([
              { type: "synced", interest },
              { type: "asked", asked: withAsked(last.asked, next), interest },
            ]),
          );
        }),
      )
    ),
    filter((message): message is Raw => message.type !== "asked"),
  );

  /**
   * Both at once, each with a queue of its own: what is known to matter does not wait for thousands of events by
   * strangers. Nothing is `synced` before the whole kinds are read.
   */
  const load$ = scan$.pipe(
    admitted,
    connect((scanned$) =>
      merge(
        scanned$,
        answers$.pipe(admitted, delayWhen((message) => message.type === "synced" ? ended(scanned$) : of(0))),
      )
    ),
  );

  /** Something small to ask. A hint relay is only asked about what is known. */
  const probe = (interest: Interest): Filter[] => {
    const question = hint ? questions(interest, NONE_ASKED)[0]?.filter : SCAN[0];
    return question ? [{ ...question, limit: 1 }] : [];
  };

  /**
   * A quiet relay may be gone without the socket noticing, so ask it something now and then. Applesauce's `enablePing`
   * is no replacement: it did not reopen the subscriptions of a relay that hung.
   */
  const checked$ = load$.pipe(connect((shared$) =>
    merge(
      shared$,
      shared$.pipe(
        switchMap((message) =>
          message.type !== "synced" ? EMPTY : interval(timings.check).pipe(
            exhaustMap(() =>
              from(probe(message.interest)).pipe(
                concatMap((question) => ask([question])),
                // A refusal is an answer too.
                catchError((error) => error instanceof RelayClosedError ? EMPTY : throwError(() => error)),
                ignoreElements(),
                endWith(message),
              )
            ),
          )
        ),
      ),
    )
  ));

  const loads$ = (again$: Observable<unknown>) =>
    merge(refresh$.pipe(map(() => true)), merge(interval(timings.resync), again$).pipe(map(() => false))).pipe(
      startWith(asked),
      switchMap((asked) => concat(of<FeedMessage>({ type: "loading", asked }), checked$)),
    );

  /**
   * A relay may end a subscription for its own reasons. The overlap covers what is missed until it is open again. One
   * that ends it before EOSE refuses to say what is new, and so does one that says nothing at all.
   */
  const follow$ = (filters: Filter[], part: number, parts?: number): Observable<Raw> =>
    keepRunning((first) => {
      // The limit is for what is stored already; all that is older is read page by page.
      const limit = Math.min(PAGE, maxLimit(relay) ?? PAGE);
      const recent = filters.map((filter) => ({ ...filter, since: unixNow() - OVERLAP, limit }));
      let accepted = false;
      let stored = 0;
      return relay.req(recent).pipe(
        connect((shared$) =>
          merge(
            shared$,
            shared$.pipe(
              orSilence(timings.silence),
              takeWhile((message) => message.type !== "EOSE" && message.type !== "CLOSED"),
              ignoreElements(),
            ),
          )
        ),
        mergeMap((message): Raw[] => {
          if (message.type === "CLOSED") throw new RelayClosedError(message.reason || "closed");
          if (message.type === "EVENT") {
            stored++;
            return answers(message.event, recent) ? [{ type: "event", event: message.event }] : [];
          }
          if (message.type !== "EOSE") return [];
          accepted = true;
          // Opened again: what the limit cut off came while it was closed. The first time everything is being read.
          return [{ type: "following", part, parts, cut: !first && stored >= limit }];
        }),
        catchError((error) => {
          if (!(error instanceof RelayClosedError || error instanceof RelayFailure)) throw error;
          return accepted ? EMPTY : of<Raw>({ type: "following", part, parts, refusal: describe(error) });
        }),
      );
    }, { first: timings.retry, max: timings.maxRetry, fatal: (error) => !(error instanceof Ended) }).pipe(
      mergeMap((message) => message.type === "down" ? [] : [message as Raw]),
    );

  /** Whole kinds have a subscription of their own, which stays open whatever becomes known. */
  const whole = hint ? 0 : 1;
  const live$ = merge(
    whole ? follow$([...SCAN], 0) : EMPTY,
    interest$.pipe(
      throttleTime(REOPEN, undefined, { leading: true, trailing: true }),
      map((interest) => liveFilters(interest, hint)),
      distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      switchMap((filters) => {
        const count = Math.ceil(filters.length / FILTERS_PER_REQ);
        return merge(...Array.from(
          { length: count },
          (_, at) =>
            follow$(filters.slice(at * FILTERS_PER_REQ, (at + 1) * FILTERS_PER_REQ), whole + at, whole + count),
        ));
      }),
    ),
  ).pipe(admitted);

  return live$.pipe(
    connect((shared$) => {
      // Without live updates, asking for everything now and then has to do.
      const following$ = shared$.pipe(mergeMap((message) => message.type === "following" ? [message] : []));
      const again$ = merge(
        following$.pipe(filter(({ refusal }) => refusal !== undefined), exhaustMap(() => timer(timings.check))),
        following$.pipe(filter(({ cut }) => cut === true), exhaustMap(() => timer(REOPEN))),
      );
      return merge(loads$(again$), shared$);
    }),
    failAt("invalid", MAX_INVALID, () => `sent ${MAX_INVALID} events with invalid signatures`),
  );
}

/**
 * Follow one relay for as long as someone listens. It never errors: a failure is a message, and the relay is tried
 * again later.
 */
export function relayFeed$(relay: Relay, options: RelayFeedOptions): Observable<FeedMessage> {
  const { refresh$, wake$ = NEVER, timings } = options;
  // Somebody else, a write say, reached the relay while it was waited for.
  const back$ = relay.connected$.pipe(distinctUntilChanged(), skip(1), filter(Boolean));
  // For its limits. Only configured relays are asked: a URL from an event could redirect the request anywhere.
  const information$ = options.hint ? EMPTY : relay.connected$.pipe(
    // Not before it is reachable: the first outcome is kept, even a failure.
    first(Boolean),
    switchMap(() => relay.information$),
    ignoreElements(),
  );
  const feed$ = keepRunning((asked) => attempt$(relay, options, asked), {
    first: timings.retry,
    max: timings.maxRetry,
    now$: merge(refresh$.pipe(map(() => true)), merge(wake$, back$).pipe(map(() => false))),
  }).pipe(
    map((message) => message.type === "down" ? { type: "failed" as const, error: describe(message.error) } : message),
  );
  return merge(feed$, information$);
}

/** How a relay is doing, from everything it said. */
export interface RelayHealth {
  readonly url: string;
  /** Its failures are nobody's concern. */
  readonly hint: boolean;
  /** `failed` lasts until the relay answers something again, not just until the next attempt. */
  readonly state: "loading" | "live" | "failed";
  /** Why it failed. */
  readonly error?: string;
  /** Why it refused part of what it was asked. */
  readonly refusal?: string;
  /** Per subscription for live updates, why it was refused. */
  readonly unfollowed: readonly (string | undefined)[];
  /** Invalid events it sent. */
  readonly invalid: number;
  /** Events and ends of answers it sent since the last failure. */
  readonly received: number;
  /** Events there was no room for. */
  readonly dropped: number;
  readonly truncated: boolean;
  /** What the load before this one met, until this one has ended. */
  readonly before?: { readonly refusal?: string; readonly truncated: boolean };
  /** When it last proved to be there and up to date (ms). */
  readonly checkedAt?: number;
  readonly lastMessage: number;
  /** Counts the loads that reads asked for. */
  readonly turn: number;
  /** Counts the attempts that failed. */
  readonly failures: number;
  /** The interest it last answered in full. */
  readonly interest?: Interest;
}

export const newHealth = (url: string, hint: boolean, now: number): RelayHealth => ({
  url,
  hint,
  state: "loading",
  unfollowed: [],
  invalid: 0,
  received: 0,
  dropped: 0,
  truncated: false,
  lastMessage: now,
  turn: 0,
  failures: 0,
});

export function nextHealth(health: RelayHealth, message: FeedMessage, now: number): RelayHealth {
  const next = { ...health, lastMessage: now, received: health.received + 1 };
  switch (message.type) {
    case "loading": {
      const before = {
        refusal: health.refusal ?? health.before?.refusal,
        truncated: health.truncated || health.before?.truncated === true,
      };
      const fresh = { ...next, refusal: undefined, truncated: false, before };
      return { ...fresh, received: 0, ...(message.asked ? { state: "loading", turn: health.turn + 1 } : {}) };
    }
    case "synced":
      return {
        ...next,
        state: "live",
        error: undefined,
        before: undefined,
        checkedAt: now,
        interest: message.interest,
      };
    case "failed":
      return {
        ...next,
        state: "failed",
        error: message.error,
        unfollowed: [],
        received: 0,
        failures: health.failures + 1,
      };
    case "answered":
      return health.state === "failed" ? { ...next, state: "loading", error: undefined } : next;
    case "following": {
      const { part, refusal } = message;
      const parts = message.parts ?? Math.max(health.unfollowed.length, part + 1);
      return {
        ...next,
        unfollowed: Array.from({ length: parts }, (_, at) => at === part ? refusal : health.unfollowed[at]),
      };
    }
    case "refused":
      return { ...next, refusal: message.reason };
    case "truncated":
      return { ...next, truncated: true };
    case "invalid":
    case "dropped":
      return { ...next, [message.type]: health[message.type] + 1 };
    default:
      return next;
  }
}
