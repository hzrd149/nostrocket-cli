import type { NostrEvent } from "applesauce-core/helpers/event";
import {
  auditTime,
  buffer,
  connect,
  defer,
  delay,
  EMPTY,
  expand,
  from,
  map,
  merge,
  type Observable,
  of,
  scan,
  switchMap,
  throttle,
  timer,
} from "rxjs";
import {
  type ActionIndex,
  ADDRESS_KIND,
  type Auction,
  AUCTION_KIND,
  buildProblemState,
  CLAIM_KIND,
  CLOCK_SKEW_SECONDS,
  COMMENT_KIND,
  coordinateOwner,
  DELETION_KIND,
  deletionFor,
  eventLength,
  indexActions,
  indexDeletions,
  MAX_EVENT_LENGTH,
  MERIT_REQUEST_KIND,
  MERIT_VOTE_KIND,
  type MeritRequest,
  parseAction,
  parseAuction,
  parseMeritRequest,
  parseMeritVote,
  parsePaymentAddress,
  parseProblem,
  parseProduct,
  parseRepository,
  parseRocket,
  type PaymentAddress,
  PROBLEM_KIND,
  type ProblemState,
  type Product,
  PRODUCT_KIND,
  REPOSITORY_KIND,
  type RepositoryAnnouncement,
  ROCKET_KIND,
  selectRockets,
  SOLUTION_KIND,
} from "../protocol/mod.ts";
import { commentRoot } from "../protocol/comments.ts";
import { unixNow } from "../reactive.ts";

/** Every kind the daemon caches for reads. */
export const NOSTROCKET_KINDS = [
  DELETION_KIND,
  CLAIM_KIND,
  SOLUTION_KIND,
  COMMENT_KIND,
  MERIT_REQUEST_KIND,
  MERIT_VOTE_KIND,
  AUCTION_KIND,
  ADDRESS_KIND,
  PRODUCT_KIND,
  ROCKET_KIND,
  PROBLEM_KIND,
  REPOSITORY_KIND,
];

/** Whether an event has more characters than readers accept. */
export const isOversized = (event: NostrEvent): boolean => eventLength(event) > MAX_EVENT_LENGTH;

/** Whether an event is worth verifying and storing: a kind the CLI reads, of sane size, that parses. */
export function isRelevant(event: NostrEvent): boolean {
  if (!Array.isArray(event.tags) || !event.tags.every(Array.isArray)) return false;
  if (isOversized(event)) return false;
  switch (event.kind) {
    case PROBLEM_KIND:
      return parseProblem(event) !== undefined;
    case ROCKET_KIND:
      return parseRocket(event) !== undefined;
    case CLAIM_KIND:
    case SOLUTION_KIND:
      return parseAction(event) !== undefined;
    case COMMENT_KIND:
      return commentRoot(event) !== undefined;
    case MERIT_REQUEST_KIND:
      return parseMeritRequest(event) !== undefined;
    case MERIT_VOTE_KIND:
      return parseMeritVote(event) !== undefined;
    case AUCTION_KIND:
      return parseAuction(event) !== undefined;
    case ADDRESS_KIND:
      return parsePaymentAddress(event) !== undefined;
    case PRODUCT_KIND:
      return parseProduct(event) !== undefined;
    case REPOSITORY_KIND:
      return parseRepository(event) !== undefined;
    case DELETION_KIND:
      return event.tags.some(([name, value]) => (name === "e" || name === "a") && !!value);
    default:
      return false;
  }
}

/** One change to what is held. */
export type Change =
  | { type: "none" }
  | { type: "add" | "remove"; event: NostrEvent }
  /** Prefer this tree when several claim a problem and no event of its owner settles it. */
  | { type: "follow"; root: string };

/** A change and its place in the order of all changes. */
export type Revision = Change & { revision: number };

type Events = ReadonlyMap<string, NostrEvent>;
type Part = "problems" | "actions" | "commerce" | "repositories";

/** The cached events, by what has to be rebuilt when they change. A part that did not change keeps its identity. */
export interface Held extends Readonly<Record<Part, Events>> {
  /** Roots people asked about. The first stays first, so a glance at a stranger's tree changes nothing in one's own. */
  readonly followed: readonly string[];
  /** The last change included. */
  readonly revision: number;
}

/** Everything the cache says at one moment. Immutable: a change makes a new one. */
export interface Snapshot {
  readonly held: Held;
  /** When an event dated ahead of the clock comes due, and the state changes without a new event (unix seconds). */
  readonly due: number;
  readonly state: ProblemState;
  readonly actions: ActionIndex;
  readonly rocketEvents: readonly NostrEvent[];
  /** Rockets their author deleted. `state.rockets` still lists them. */
  readonly deletedRockets: ReadonlySet<string>;
  /** Newest first, as all lists here. */
  readonly requests: readonly MeritRequest[];
  /** Vote events by merit request ID. */
  readonly votes: ReadonlyMap<string, readonly NostrEvent[]>;
  readonly products: readonly Product[];
  readonly auctions: readonly Auction[];
  readonly addresses: readonly PaymentAddress[];
  /** Announcements of repositories that rockets and problems name, by coordinate. */
  readonly repositories: ReadonlyMap<string, RepositoryAnnouncement>;
}

const MAX_FOLLOWED = 100;
/** Changes are collected this long (ms) before they are applied. */
const SETTLE = 25;
/**
 * After a build, changes wait this many ms for every event held, so that building does not take all the time while
 * thousands of events arrive: it takes up to 0.03 ms per event. A single change is applied at once.
 */
const PACE = 0.08;
/** Longest timer (s). `setTimeout` fires at once when given more than 24 days. */
const MAX_WAIT = 86_400;

const partOf = (kind: number): Part =>
  kind === COMMENT_KIND || kind === CLAIM_KIND || kind === SOLUTION_KIND
    ? "actions"
    : kind === PROBLEM_KIND || kind === ROCKET_KIND || kind === DELETION_KIND
    ? "problems"
    : kind === REPOSITORY_KIND
    ? "repositories"
    : "commerce";

const newest = (a: { createdAt: number; id: string }, b: { createdAt: number; id: string }) =>
  b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1);

export const NOTHING_HELD: Held = {
  problems: new Map(),
  actions: new Map(),
  commerce: new Map(),
  repositories: new Map(),
  followed: [],
  revision: 0,
};

/** Apply a batch of changes. */
export function applyChanges(held: Held, changes: readonly Revision[]): Held {
  const touched = new Map<Part, Map<string, NostrEvent>>();
  const part = (event: NostrEvent) => {
    const name = partOf(event.kind);
    const copy = touched.get(name) ?? new Map(held[name]);
    touched.set(name, copy);
    return copy;
  };
  const roots = changes.flatMap((change) => change.type === "follow" ? change.root : []);
  for (const change of changes) {
    if (change.type === "add") part(change.event).set(change.event.id, change.event);
    if (change.type === "remove") part(change.event).delete(change.event.id);
  }
  return {
    ...held,
    ...Object.fromEntries(touched),
    followed: roots.length ? [...new Set([...held.followed, ...roots])].slice(0, MAX_FOLLOWED) : held.followed,
    revision: Math.max(held.revision, changes.at(-1)?.revision ?? 0),
  };
}

/** Graph roots in order of preference: those asked about, then those a rocket of the same key speaks for. */
function trees(held: Held, rocketEvents: readonly NostrEvent[]): string[] {
  const backed = [...selectRockets([...rocketEvents]).values()].flatMap(({ problem, carrier, author }) =>
    problem && !carrier && coordinateOwner(problem.coordinate) === author ? problem.coordinate : []
  );
  return [...new Set([...held.followed, ...backed])];
}

function problems(held: Held, now: number): Pick<Snapshot, "state" | "rocketEvents" | "deletedRockets" | "due"> {
  const events = [...held.problems.values()];
  const rocketEvents = events.filter((event) => event.kind === ROCKET_KIND);
  const state = buildProblemState(events, now, { trees: trees(held, rocketEvents) });
  const deletions = indexDeletions(events, now);
  const deleted = [...state.rockets.values()].filter((it) => deletionFor(deletions, it.coordinate, it.event));
  return {
    state,
    rocketEvents,
    deletedRockets: new Set(deleted.map((it) => it.coordinate)),
    // Events dated further ahead than the allowed clock skew are ignored until they are not.
    due: events.reduce((due, { created_at }) => {
      const at = created_at - CLOCK_SKEW_SECONDS;
      return at > now ? Math.min(due, at) : due;
    }, Infinity),
  };
}

/**
 * The held events as protocol state. Parts whose events did not change are taken over from `old`. Whatever else depends
 * on the time, such as a claim's expiry, takes the clock when it is asked.
 */
export function buildSnapshot(held: Held, now: number, old?: Snapshot): Snapshot {
  const same = old?.held.problems === held.problems && old.held.followed === held.followed && now < old.due;
  return {
    // First, because it may be the old snapshot as a whole.
    ...(old?.held.commerce === held.commerce ? old : commerce([...held.commerce.values()])),
    ...(same ? pickProblems(old) : problems(held, now)),
    repositories: old?.held.repositories === held.repositories
      ? old.repositories
      : announcements([...held.repositories.values()]),
    actions: old?.held.actions === held.actions ? old.actions : indexActions([...held.actions.values()]),
    held,
  };
}

const pickProblems = ({ state, rocketEvents, deletedRockets, due }: Snapshot) => ({
  state,
  rocketEvents,
  deletedRockets,
  due,
});

/**
 * The same snapshot with `rocket` speaking for the tree at `root`: the reader's choice where several rockets have an
 * equal right to.
 */
export function chooseRocket(snapshot: Snapshot, root: string, rocket: string, now: number = unixNow()): Snapshot {
  const { held, rocketEvents } = snapshot;
  const options = { trees: trees(held, rocketEvents), views: new Map([[root, rocket]]) };
  return { ...snapshot, state: buildProblemState([...held.problems.values()], now, options) };
}

/** The same snapshot with one of a problem's tied revisions as its head, for whoever settles the tie. */
export function chooseRevision(snapshot: Snapshot, problem: string, revision: string, now = unixNow()): Snapshot {
  const { held, rocketEvents } = snapshot;
  const options = { trees: trees(held, rocketEvents), choices: new Map([[problem, revision]]) };
  return { ...snapshot, state: buildProblemState([...held.problems.values()], now, options) };
}

/** Emits the time now, and again whenever an event dated ahead comes due. */
function clock$(held: Held): Observable<number> {
  const dates = [...held.problems.values()].map((event) => event.created_at - CLOCK_SKEW_SECONDS);
  return defer(() => of(unixNow())).pipe(expand((now) => {
    const due = dates.reduce((first, at) => at > now ? Math.min(first, at) : first, Infinity);
    return due === Infinity ? EMPTY : timer(Math.min(due - now, MAX_WAIT) * 1000).pipe(map(unixNow));
  }));
}

/**
 * The state as it changes: first from the stored events, then after every batch of changes and whenever the clock alone
 * changes it. `changes$` must be hot, so that nothing is missed between loading and following.
 */
export function snapshots$(load: () => Promise<NostrEvent[]>, changes$: Observable<Revision>): Observable<Snapshot> {
  // The query runs when subscribed, after the changes are, so an event stored meanwhile is in one or both.
  const stored$ = defer(() => from(load())).pipe(
    // Reading thousands of events and building from them are two turns of the event loop.
    delay(0),
    map((events) => events.map((event): Revision => ({ type: "add", event, revision: 0 }))),
  );
  const batches$ = changes$.pipe(connect((shared$) => shared$.pipe(buffer(shared$.pipe(auditTime(SETTLE))))));
  return merge(batches$, stored$).pipe(
    scan(applyChanges, NOTHING_HELD),
    throttle(
      (held) => timer((held.problems.size + held.actions.size + held.commerce.size + held.repositories.size) * PACE),
      {
        leading: true,
        trailing: true,
      },
    ),
    switchMap((held) => clock$(held).pipe(map((now) => ({ held, now })))),
    scan((old: Snapshot | undefined, { held, now }) => buildSnapshot(held, now, old), undefined),
    // `scan` types its seed into the result, but only ever emits snapshots.
    map((snapshot) => snapshot!),
  );
}

/** The latest announcement of each repository. */
function announcements(events: NostrEvent[]): Snapshot["repositories"] {
  const oldestFirst = events.flatMap((event) => parseRepository(event) ?? []).sort((a, b) => newest(b, a));
  return new Map(oldestFirst.map((item) => [item.coordinate, item]));
}

function commerce(events: NostrEvent[]): Pick<Snapshot, "requests" | "votes" | "products" | "auctions" | "addresses"> {
  const parsed = <T extends { createdAt: number; id: string }>(parse: (event: NostrEvent) => T | undefined) =>
    events.flatMap((event) => parse(event) ?? []).sort(newest);
  const votes = new Map<string, NostrEvent[]>();
  for (const vote of parsed(parseMeritVote)) {
    const list = votes.get(vote.requestId);
    if (list) list.push(vote.event);
    else votes.set(vote.requestId, [vote.event]);
  }
  return {
    requests: parsed(parseMeritRequest),
    votes,
    products: parsed(parseProduct),
    auctions: parsed(parseAuction),
    addresses: parsed(parsePaymentAddress),
  };
}
