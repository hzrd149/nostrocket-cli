/** Questions to relays whose answers a write depends on: complete ones, or an answer that says it is not. */
import type { NostrEvent } from "applesauce-core/helpers/event";
import { type Filter, matchFilters } from "applesauce-core/helpers/filter";
import type { Relay } from "applesauce-relay";
import {
  catchError,
  concatMap,
  connect,
  defer,
  delay,
  EMPTY,
  expand,
  filter,
  from,
  lastValueFrom,
  map,
  merge,
  mergeMap,
  type Observable,
  of,
  reduce,
  take,
  takeUntil,
  takeWhile,
  timeout,
  toArray,
} from "rxjs";

/** How long a write waits for the relays' current state, in ms. Tests shorten them. */
export const WRITE_TIMINGS = {
  /** For a relay's next message. */
  answer: 8_000,
  /** For the others once one has answered, when not all are needed. */
  grace: 1_500,
  /** For everything one relay has to say. */
  total: 60_000,
  /** After publishing a rocket state, before looking whether another session's state took its place. */
  settle: 2_000,
};

const PAGE = 500;
/** Requests open at once on one relay. */
const PARALLEL = 4;
/** Most messages read for one request, from a relay that ignores `limit`. */
const MAX_MESSAGES = 5_000;
/** A relay may cut an answer at a limit of its own without a word. Fewer events than this are taken as all there are. */
const WHOLE = 20;
/** Pages read for a question that names its authors, and for one that anybody can flood. */
const AUTHORED_PAGES = 20;
const OPEN_PAGES = 4;

export interface Answer {
  relay: string;
  /** Why it did not answer. */
  error?: string;
  /** Questions it may have more to say about. */
  truncated: Filter[];
}

/** Whether an event answers a question. Relays may send anything, even something that is not an event. */
export function answers(filters: Filter[], event: NostrEvent): boolean {
  try {
    return matchFilters(filters, event);
  } catch {
    return false;
  }
}

type Admit = (event: NostrEvent, relay: string) => unknown;

/** The events of one request, once the relay has sent them all and they are admitted. */
const request$ = (relay: Relay, question: Filter, admit: Admit): Observable<NostrEvent[]> =>
  relay.req([{ limit: PAGE, ...question }]).pipe(
    filter((message) => message.type !== "OPEN"),
    take(MAX_MESSAGES),
    // Ends here, so that the time events take to be verified does not count as the relay's silence.
    takeWhile(({ type }) => type !== "EOSE" && type !== "CLOSED", true),
    timeout({ each: WRITE_TIMINGS.answer }),
    concatMap(async (message) => {
      if (message.type === "CLOSED") throw new Error(`refused: ${message.reason || "no reason given"}`);
      if (message.type !== "EVENT") return message.type === "EOSE" ? "end" : undefined;
      if (!answers([question], message.event)) return undefined;
      await admit(message.event, relay.url);
      return message.event;
    }),
    takeWhile((item) => item !== "end", true),
    toArray(),
    map((items) => {
      if (items.at(-1) !== "end") throw new Error("stopped before it had sent everything");
      return items.filter((item) => typeof item === "object");
    }),
  );

const oldest = (events: readonly NostrEvent[]) =>
  events.reduce((least, { created_at }) => Math.min(least, created_at), Infinity);

interface Step {
  /** Where the next page starts; absent when there is none. */
  until?: number;
  largest?: number;
  truncated?: boolean;
}

/** Read everything a relay has for one question, page by page, and say whether something may be missing all the same. */
function read$(relay: Relay, question: Filter, admit: Admit): Observable<boolean> {
  const pages = question.authors || question.ids ? AUTHORED_PAGES : OPEN_PAGES;
  /** `largest` is the longest page so far. The relay can send that many, so a shorter one is all there is. */
  const next$ = (until?: number, largest = 0): Observable<Step> =>
    request$(relay, { ...question, ...(until === undefined ? {} : { until }) }, admit).pipe(map((events) => {
      const stated = Math.min(Number(relay.information?.limitation?.max_limit) || 0, PAGE);
      const { length } = events;
      if (length < (stated > 0 ? Math.min(WHOLE, stated) : WHOLE)) return {};
      const last = oldest(events);
      const seen = { largest: Math.max(largest, length) };
      // A page of a single second: if there is more of that second, it cannot be asked for.
      return last === until
        ? { ...seen, until: until - 1, truncated: length >= Math.max(largest, stated) }
        : { ...seen, until: last };
    }));
  return next$().pipe(
    expand(({ until, largest }, index) =>
      until === undefined ? EMPTY : index + 1 >= pages ? of<Step>({ truncated: true }) : next$(until, largest)
    ),
    reduce((any, { truncated }) => any || truncated === true, false),
  );
}

/**
 * Ask one relay everything, and emit the questions it may not have answered in full. Each question is a request of its
 * own: a relay may limit what it sends for a request as a whole, and the events of one would push out those of another.
 */
const everything$ = (relay: Relay, filters: Filter[], admit: Admit, minor: readonly Filter[]): Observable<Filter[]> =>
  from(filters).pipe(
    mergeMap(
      (question) => {
        const truncated$ = read$(relay, question, admit);
        return (minor.includes(question)
          ? truncated$.pipe(timeout({ first: WRITE_TIMINGS.total / 4 }), catchError(() => of(true)))
          : truncated$).pipe(mergeMap((truncated) => truncated ? [question] : []));
      },
      PARALLEL,
    ),
    toArray(),
    timeout({ first: WRITE_TIMINGS.total }),
  );

/**
 * Ask each relay its questions and hand every matching event to `admit`. With `all` every relay is waited for, else only
 * a moment longer once one has answered. A `minor` question that fails only counts as truncated.
 */
export async function ask(
  questions: readonly { relay: Relay; filters: Filter[] }[],
  admit: Admit,
  all: boolean,
  minor: readonly Filter[] = [],
): Promise<Answer[]> {
  const answers = questions.map(({ relay, filters }): Observable<Answer> =>
    defer(() => everything$(relay, filters, admit, minor)).pipe(
      map((truncated) => ({ relay: relay.url, truncated })),
      catchError((error: Error) =>
        of({
          relay: relay.url,
          truncated: [],
          error: error.name === "TimeoutError" ? "no answer" : error.message.slice(0, 200) || "connection failed",
        })
      ),
    )
  );
  const answered = await lastValueFrom(
    merge(...answers).pipe(
      connect((shared$) =>
        all ? shared$ : shared$.pipe(
          takeUntil(shared$.pipe(filter(({ error }) => !error), take(1), delay(WRITE_TIMINGS.grace))),
        )
      ),
      toArray(),
    ),
  );
  return questions.map(({ relay: { url } }) =>
    answered.find(({ relay }) => relay === url) ?? { relay: url, truncated: [], error: "no answer" }
  );
}
