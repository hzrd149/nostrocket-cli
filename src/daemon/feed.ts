import { getReplaceableAddress, type NostrEvent, verifyEvent } from "applesauce-core/helpers/event";
import { type Filter, matchFilter } from "applesauce-core/helpers/filter";
import type { RelayPool } from "applesauce-relay";
import {
  auditTime,
  BehaviorSubject,
  catchError,
  combineLatest,
  concatMap,
  connect,
  defer,
  distinctUntilChanged,
  EMPTY,
  endWith,
  filter,
  first,
  firstValueFrom,
  from,
  ignoreElements,
  lastValueFrom,
  map,
  merge,
  mergeMap,
  NEVER,
  type Observable,
  pairwise,
  ReplaySubject,
  scan,
  share,
  shareReplay,
  startWith,
  Subject,
  switchMap,
  take,
  takeUntil,
  takeWhile,
  tap,
  throwIfEmpty,
  timer,
} from "rxjs";
import { type CliConfig, configuredRelays } from "../config.ts";
import { CLOCK_SKEW_SECONDS, type Rocket, ROCKET_KIND } from "../protocol/mod.ts";
import { aborted$, breather, unixNow } from "../reactive.ts";
import { CliError } from "../rpc/errors.ts";
import type { ReadOptions } from "../rpc/types.ts";
import type { NostrEventStore } from "./event-store.ts";
import { filterHints, type Lookup } from "./hints.ts";
import { HINT_LIMIT, hintsOf, type Interest, interestOf, sameInterest } from "./interest.ts";
import {
  FEED_TIMINGS,
  type FeedTimings,
  newHealth,
  nextHealth,
  relayFeed$,
  type RelayHealth,
  type Verdict,
} from "./relay-feed.ts";
import type { HandlerContext } from "./server.ts";
import { log } from "./main.ts";
import {
  type Change,
  isOversized,
  isRelevant,
  NOSTROCKET_KINDS,
  type Revision,
  type Snapshot,
  snapshots$,
} from "./view.ts";

/** Waiting times for a read, in ms. */
export interface ReadTimings {
  /** A cache confirmed by a relay this recently answers at once; the relays are then asked in the background. */
  fresh: number;
  /** Once a relay has answered, how long a silent one is still waited for. */
  grace: number;
  /** Likewise for relays that keep sending. */
  patience: number;
  /** The longest a read waits while no relay has answered. */
  deadline: number;
}

export const READ_TIMINGS: ReadTimings = { fresh: 10 * 60_000, grace: 1_500, patience: 6_000, deadline: 10_000 };

/** Most events held. Live data is a few hundred; this only stops a flood. */
export const MAX_EVENTS = 20_000;
/** Room kept for keys with standing in a problem or rocket, which a flood from strangers cannot use up. */
const RESERVED = 10_000;

/** How long (ms) events are admitted before others get a turn. */
const BUDGET = 10;

/** Most relays named by events that are considered, before those that may not be dialed are left out. */
const MAX_HINTED = 20;
/** How often (ms) it is checked again which of them may be dialed. */
const HINT_CHECK = 5 * 60_000;

/** Most rockets noted for a state too large to read while no other state of them is known. */
const MAX_UNREAD = 1_000;

/** How long (ms) after a failure reads leave a relay alone. */
const REVIVE = 1_000;

/** What the feed needs from the session. */
export interface FeedSource {
  readonly pool: RelayPool;
  readonly store: NostrEventStore;
  /** Makes the pool, and everything here that waits to try a relay again, do so now. */
  readonly wake$: Subject<void>;
  /** Resolves the names of relays that events name; the system does when absent. */
  readonly lookup?: Lookup;
  /** Replays the current config. */
  readonly config$: Observable<CliConfig>;
}

/** The state, and what it makes worth asking for. */
interface Known {
  readonly snapshot: Snapshot;
  /** Keeps its identity while its content is the same. This is what ends the loop of answers raising questions. */
  readonly interest: Interest;
  /** Keys with standing. */
  readonly trusted: ReadonlySet<string>;
}

/** A relay to follow. */
interface Target {
  key: string;
  url: string;
  hint: boolean;
}

/** Counts the loads that ended or were asked for. A failure ends one, so a refresh need not wait for the next. */
const rounds = ({ turn, failures }: RelayHealth) => turn + failures;

/** A relay that did not answer in full, and why. */
const excuse = ({ url, state, error, received }: RelayHealth) =>
  `${url} (${state === "failed" ? error : received ? "still sending" : "no answer yet"})`;

/** Every relay's health, by {@link Target.key}. */
export type Health = ReadonlyMap<string, RelayHealth>;

const date = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const configured = (health: Health) => [...health].filter(([, relay]) => !relay.hint);

function nextKnown(old: Known | undefined, snapshot: Snapshot): Known {
  const interest = interestOf(snapshot);
  return old && sameInterest(old.interest, interest) ? { ...old, snapshot } : {
    snapshot,
    interest,
    trusted: standing(snapshot, interest),
  };
}

/**
 * Whoever runs a rocket or its tree, and the maintainers they name. Not the owner of any problem: a stranger's first
 * problem, also one below a tree, would open the reserve to the rest of a flood.
 */
function standing({ state }: Snapshot, { rootOwners, rocketAuthors }: Interest): ReadonlySet<string> {
  const governed = [...state.problems.values()].filter(({ authority }) => authority.rocket !== undefined);
  const leads = new Set([
    ...rootOwners,
    ...rocketAuthors,
    ...governed.flatMap(({ authority }) => [...authority.editors]),
  ]);
  return new Set([
    ...leads,
    ...governed.flatMap(({ owner, maintainers }) => leads.has(owner) ? [...maintainers] : []),
  ]);
}

/**
 * Keeps the cache current with the relays, and answers reads from it:
 *
 *     store + follow ── changes$ ── snapshots$ ── known$ ─┬─ interest$ ──┐
 *       ▲                                                 └─ targets$ ─ relayFeed$ per relay ─ health$
 *       └───────────────────────── events ──────────────────────────────┘
 *
 * No relay is contacted until the first read; from then on every relay is followed until {@link run$} is left.
 */
export class Feed {
  readonly #timings: FeedTimings & ReadTimings;
  readonly #limit: number;
  readonly #breathe = breather(BUDGET);
  // What comes from outside the streams: calls.
  readonly #demand$ = new ReplaySubject<void>(1);
  readonly #refresh$ = new Subject<ReadonlySet<string>>();
  readonly #follow$ = new Subject<string>();
  readonly #stop$ = new ReplaySubject<void>(1);

  constructor(
    private readonly source: FeedSource,
    options: { timings?: Partial<FeedTimings & ReadTimings>; maxEvents?: number } = {},
  ) {
    this.#timings = { ...FEED_TIMINGS, ...READ_TIMINGS, ...options.timings };
    this.#limit = options.maxEvents ?? MAX_EVENTS;
  }

  /** Every change to what is held, numbered. Replays the last, whose number a state must reach to be current. */
  readonly #changes$: Observable<Revision> = defer(() => {
    const { insert$, remove$ } = this.source.store;
    const stored = (type: "add" | "remove") => (source$: Observable<NostrEvent>) =>
      source$.pipe(
        filter((event) => NOSTROCKET_KINDS.includes(event.kind)),
        map((event): Change => ({ type, event })),
      );
    return merge(
      insert$.pipe(stored("add")),
      remove$.pipe(stored("remove")),
      this.#follow$.pipe(map((root): Change => ({ type: "follow", root }))),
    );
  }).pipe(
    map((change, index) => ({ ...change, revision: index + 1 })),
    takeUntil(this.#stop$),
    share({ connector: () => new BehaviorSubject<Revision>({ type: "none", revision: 0 }) }),
  );

  readonly #known$: Observable<Known> = defer(() =>
    snapshots$(() => this.source.store.getByFilters({ kinds: NOSTROCKET_KINDS }), this.#changes$)
  ).pipe(
    scan(nextKnown, undefined),
    map((known) => known!),
    takeUntil(this.#stop$),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  /** The state, now and after each change. */
  readonly snapshots$: Observable<Snapshot> = this.#known$.pipe(map(({ snapshot }) => snapshot));

  readonly #interest$ = this.#known$.pipe(map(({ interest }) => interest), distinctUntilChanged());

  readonly #own$: Observable<string[]> = defer(() => this.source.config$).pipe(
    map((config) => [...new Set(configuredRelays(config).map((url) => this.source.pool.relay(url).url))]),
  );

  /** Relays that events name and that may be dialed. Asked again now and then, as names move and networks change. */
  readonly #hints$: Observable<string[]> = defer(() => {
    const named$ = this.#known$.pipe(
      map(({ snapshot }) => hintsOf(snapshot).slice(0, MAX_HINTED)),
      distinctUntilChanged((a, b) => a.join() === b.join()),
    );
    return combineLatest([named$, this.source.config$, timer(0, HINT_CHECK)]);
  }).pipe(
    switchMap(([named, config]) => filterHints(named, config, this.source.lookup)),
    map(({ allowed }) => allowed),
    // Names can take seconds to resolve, which the configured relays do not wait for.
    startWith([]),
  );

  /** The configured relays, and permitted ones that events name. */
  readonly #targets$: Observable<Target[]> = combineLatest([this.#own$, this.#hints$]).pipe(
    map(([own, allowed]) => {
      const hints = allowed.filter((url) => !own.some((other) => sameRelay(url, other))).slice(0, HINT_LIMIT);
      return [
        ...own.map((url) => ({ key: url, url, hint: false })),
        ...hints.map((url) => ({ key: `hint ${url}`, url, hint: true })),
      ];
    }),
    distinctUntilChanged((a, b) => a.length === b.length && a.every(({ key }, at) => key === b[at].key)),
  );

  /** How each relay is doing; undefined until the first read makes the feed contact them. */
  readonly health$: Observable<Health | undefined> = this.#demand$.pipe(
    take(1),
    switchMap(() => this.#targets$),
    connect(
      (targets$) =>
        targets$.pipe(
          startWith<Target[]>([]),
          pairwise(),
          // One stream per relay, from when it is first wanted until it no longer is.
          mergeMap(([before, after]) => after.filter(({ key }) => !before.some((other) => other.key === key))),
          mergeMap((target) =>
            this.#relay$(target).pipe(
              takeUntil(targets$.pipe(filter((targets) => !targets.some(({ key }) => key === target.key)))),
              endWith(undefined),
              map((step) => ({ target, step })),
            )
          ),
        ),
      { connector: () => new ReplaySubject(1) },
    ),
    scan((health: Health, { target: { key, url, hint }, step }) => {
      const next = new Map(health);
      if (step) next.set(key, step(health.get(key) ?? newHealth(url, hint, Date.now())));
      else next.delete(key);
      return next;
    }, new Map()),
    startWith(undefined),
    takeUntil(this.#stop$),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  /** Everything the feed does. The daemon stays subscribed so that nothing starts over between reads. */
  readonly run$: Observable<never> = merge(this.#known$, this.health$).pipe(ignoreElements());

  /** What one relay's messages do to its health. */
  #relay$({ key, url, hint }: Target): Observable<(health: RelayHealth) => RelayHealth> {
    return relayFeed$(this.source.pool.relay(url), {
      hint,
      interest$: this.#interest$,
      // Reads that ask at the same time share one load.
      refresh$: this.#refresh$.pipe(filter((keys) => keys.has(key)), auditTime(0)),
      wake$: this.source.wake$,
      held: (id) => this.source.store.memory.hasEvent(id),
      admit: (event) => this.#admit(event),
      timings: this.#timings,
    }).pipe(
      tap((message) => {
        if (message.type === "synced" && !hint) this.#markSynced(url);
      }),
      map((message) => (health) => nextHealth(health, message, Date.now())),
    );
  }

  /** Remember that a relay confirmed the cache. Without a note of it, only the next start is slower. */
  #markSynced(url: string): void {
    // After a restart the cache would lack what is only in memory now.
    if (this.source.store.unsaved) return;
    try {
      this.source.store.markSynced(url, unixNow());
    } catch (error) {
      log(`cannot save when ${url} answered: ${(error as Error).message}`);
    }
  }

  /** Verify and store an event that a relay sent for a question. */
  async #admit(event: NostrEvent): Promise<Verdict> {
    const { store } = this.source;
    await this.#breathe();
    if (isOversized(event)) return await this.#skip(event);
    if (!isRelevant(event) || await store.hasEvent(event.id)) return "ignored";
    const { trusted } = await firstValueFrom(this.#known$);
    if (store.count() >= this.#limit + (trusted.has(event.pubkey) ? RESERVED : 0)) return "dropped";
    if (await store.add(event)) return "stored";
    // Refused for its signature, or because its author deleted it.
    return verifyEvent(event) ? "ignored" : "invalid";
  }

  /** Note that a rocket has a state that is too large to read. */
  async #skip(event: NostrEvent): Promise<Verdict> {
    const { store } = this.source;
    if (event.kind !== ROCKET_KIND || event.created_at > unixNow() + CLOCK_SKEW_SECONDS) return "ignored";
    const address = getReplaceableAddress(event);
    if (address === null) return "ignored";
    const noted = store.unread(address);
    if (noted && event.created_at <= noted.at) return "ignored";
    // It may arrive before the state it follows. Strangers must not fill the cache with rockets nobody has, though.
    const { snapshot } = await firstValueFrom(this.#known$);
    if (!noted && !snapshot.state.rockets.has(address) && store.unreadCount() >= MAX_UNREAD) return "ignored";
    if (!verifyEvent(event)) return "invalid";
    try {
      store.markUnread(address, event.id, event.created_at);
    } catch (error) {
      log(`cannot note that ${address} is too large to read: ${(error as Error).message}`);
    }
    return "ignored";
  }

  /** Warn when this rocket has a newer state than the one shown, which was too large to read. */
  warnUnread({ coordinate, createdAt }: Rocket, ctx: Pick<HandlerContext, "warn">): void {
    const newer = this.source.store.unread(coordinate);
    if (!newer || newer.at <= createdAt) return;
    ctx.warn(
      `${coordinate} has a newer state (${newer.id}, ${date(newer.at * 1000)}) that is too large to read; ` +
        "this shows the one before it",
    );
  }

  /** The state including every change made before the call. */
  async current(): Promise<Snapshot> {
    return await firstValueFrom(
      this.#changes$.pipe(
        take(1),
        switchMap(({ revision }) => this.snapshots$.pipe(first(({ held }) => held.revision >= revision))),
        throwIfEmpty(stopping),
      ),
    );
  }

  /**
   * Prefer this tree when several claim a problem and no event of its owner settles it. Called with the roots people
   * ask about.
   */
  follow(snapshot: Snapshot, root: string): void {
    if (!snapshot.held.followed.includes(root)) this.#follow$.next(root);
  }

  /**
   * The state to answer a read from. Waits for the relays only when the cache is old or `refresh` asks for it, warns
   * about every configured relay that did not answer, or was not asked yet since the daemon started, and throws
   * `RELAYS_UNAVAILABLE` when there is nothing to show. `live` is false for callers that ask the relays again
   * themselves and fail when none answers: how old the cache is does not concern them, nor do missing live updates.
   */
  async read(
    options: ReadOptions,
    ctx: Pick<HandlerContext, "warn" | "progress" | "signal">,
    live = true,
  ): Promise<Snapshot> {
    if (options.offline) {
      if (options.refresh) throw new CliError("BAD_REQUEST", "Use either --offline or --refresh, not both");
      const health = await this.health();
      const at = this.#confirmedAt(health);
      const partial = this.source.store.count() > 0;
      if (at === undefined && !partial) {
        throw new CliError(
          "RELAYS_UNAVAILABLE",
          "Nothing was ever loaded from a relay, so there is no cache to read",
          "Run the command once without --offline.",
        );
      }
      if (at === undefined) ctx.warn("offline: the relays were never read to the end, so this is incomplete");
      else if (!health) ctx.warn(`offline: showing the cache from ${date(at)}`);
      return await this.current();
    }
    this.#demand$.next();
    const before = await this.#started();
    // A relay that is loading already answers with what it holds now.
    const asked = new Map(
      options.refresh
        ? configured(before).filter(([, relay]) => relay.state !== "loading").map((
          [key, relay],
        ) => [key, rounds(relay)])
        : [],
    );
    if (options.refresh) this.#refresh$.next(new Set(asked.keys()));
    const revived = live && !options.refresh && await this.#revive(before, ctx.signal);
    if (options.refresh || revived || !this.#isFresh(before)) await this.#wait(asked, ctx);
    this.#report(await this.#started(), ctx, live);
    return await this.current();
  }

  /** Each relay's health now; undefined while none was contacted. */
  async health(): Promise<Health | undefined> {
    return await firstValueFrom(this.health$.pipe(throwIfEmpty(stopping)));
  }

  /**
   * When every relay had failed, try them again at once rather than when their turn comes, since the network may be back.
   * Whether one answers; a dead one is only waited for briefly.
   */
  async #revive(before: Health, signal: AbortSignal): Promise<boolean> {
    const relays = configured(before).map(([, relay]) => relay);
    // Many commands during an outage do not make for as many attempts.
    if (!relays.every((relay) => relay.state === "failed" && Date.now() - relay.lastMessage >= REVIVE)) return false;
    const outcome$ = this.health$.pipe(
      map((health) => configured(health ?? new Map())),
      map((relays) => ({
        alive: relays.some(([, relay]) => relay.state !== "failed"),
        over: relays.every(([key, relay]) => relay.failures > (before.get(key)?.failures ?? 0)),
      })),
      filter(({ alive, over }) => alive || over),
      map(({ alive }) => alive),
      takeUntil(merge(timer(this.#timings.grace), aborted$(signal), this.#stop$)),
    );
    const revived = firstValueFrom(outcome$, { defaultValue: false });
    this.source.wake$.next();
    return await revived;
  }

  /**
   * Before saying that something does not exist: wait for relays that have not answered since the daemon started.
   * Whether any did, as otherwise nobody knows, and which did not.
   */
  async heard(ctx: Pick<HandlerContext, "progress" | "signal">): Promise<{ any: boolean; missing: string[] }> {
    const relays = async () => configured(await this.#started()).map(([, relay]) => relay);
    if ((await relays()).some((relay) => relay.state === "loading")) await this.#wait(new Map(), ctx);
    const missing = (await relays()).filter((relay) => relay.state === "failed" || relay.checkedAt === undefined);
    return { any: missing.length < (await relays()).length, missing: missing.map(excuse) };
  }

  /** Whether some configured relay answered everything since the daemon started. */
  async loaded(): Promise<boolean> {
    return configured(await this.health() ?? new Map()).some(([, relay]) => relay.checkedAt !== undefined);
  }

  /**
   * Ask the configured relays, and `hints` that may be dialed, one question outside the usual ones: an address or an
   * ID that nothing known leads to. What they send is in the cache afterwards. Resolves when all answered or time ran
   * out after `wait` ms, whichever is first; silence is not an error, because the usual reads report it.
   */
  async find(question: Filter, hints: readonly string[] = [], wait = this.#timings.patience): Promise<void> {
    const config = await firstValueFrom(this.source.config$);
    const { allowed } = await filterHints(hints, config, this.source.lookup);
    const health = await this.health();
    const urls = [...configuredRelays(config), ...allowed.slice(0, HINT_LIMIT)];
    const relays = new Set(urls.map((url) => this.source.pool.relay(url)));
    const answers = [...relays].filter(({ url }) => health?.get(url)?.state !== "failed").map((relay) =>
      relay.req({ ...question, limit: 500 }).pipe(
        takeWhile((message) => message.type === "OPEN" || message.type === "EVENT"),
        take(1_000),
        mergeMap((message) => message.type === "EVENT" && matches(question, message.event) ? [message.event] : []),
        concatMap((event) => from(this.#admit(event)).pipe(map((verdict) => verdict === "invalid" ? [] : [event.id]))),
        catchError(() => EMPTY),
      )
    );
    await lastValueFrom(
      merge(...answers).pipe(
        scan((ids, found) => new Set([...ids, ...found]), new Set<string>()),
        // Events named by ID cannot get any newer, so one relay having them all is enough.
        takeWhile((ids) => !question.ids?.every((id) => ids.has(id))),
        takeUntil(merge(timer(wait), this.#stop$)),
      ),
      { defaultValue: undefined },
    );
  }

  /** The relays' health once they are being followed. */
  async #started(): Promise<Health> {
    return await firstValueFrom(
      this.health$.pipe(first((health) => health !== undefined), throwIfEmpty(stopping)),
    );
  }

  /** When a configured relay last confirmed the cache (ms); undefined when none ever did. */
  #confirmedAt(health: Health | undefined): number | undefined {
    const saved = this.source.store.syncedAt();
    const times = health
      ? configured(health).flatMap(([, { url, checkedAt }]) => [checkedAt ?? [], (saved.get(url) ?? 0) * 1000]).flat()
      : [...saved.values()].map((at) => at * 1000);
    return Math.max(0, ...times) || undefined;
  }

  #isFresh(health: Health): boolean {
    const at = this.#confirmedAt(health);
    return at !== undefined && Date.now() - at < this.#timings.fresh;
  }

  /** Wait until the relays have answered, or until waiting longer is not worth it. `asked`: see {@link read}. */
  async #wait(asked: ReadonlyMap<string, number>, ctx: Pick<HandlerContext, "progress" | "signal">): Promise<void> {
    const { grace, patience, deadline } = this.#timings;
    const began = Date.now();
    const progress$ = combineLatest([this.#changes$, this.#known$, this.health$]).pipe(
      map(([{ revision }, { snapshot, interest }, health]) => {
        const relays = configured(health ?? new Map());
        const done = ([key, relay]: [string, RelayHealth]) =>
          relay.state !== "loading" && rounds(relay) > (asked.get(key) ?? -1);
        const open = relays.filter((entry) => !done(entry)).map(([, relay]) => relay);
        // One relay's answer can raise questions for another that thought it was done.
        const settled = snapshot.held.revision >= revision && relays.length > 0 && !open.length &&
          relays.every(([, relay]) => relay.state === "failed" || relay.interest === interest);
        return { open, settled, answered: relays.some((entry) => done(entry) && entry[1].state === "live") };
      }),
    );
    await firstValueFrom(
      progress$.pipe(
        connect((shared$) =>
          merge(
            shared$.pipe(filter(({ settled }) => settled)),
            // Starts over with every message, so it runs out only when all that are left are silent.
            shared$.pipe(switchMap(({ open, answered }) => {
              const last = Math.max(began, ...open.map((relay) => relay.lastMessage));
              return answered && open.length ? timer(Math.max(0, last + grace - Date.now())) : NEVER;
            })),
            combineLatest([shared$, timer(patience)]).pipe(filter(([{ answered }]) => answered)),
            timer(deadline),
            combineLatest([shared$, timer(1_000)]).pipe(
              take(1),
              tap(([{ open }]) => open.length && ctx.progress(`waiting for ${plural(open.length, "relay")}`)),
              ignoreElements(),
            ),
          ), { connector: () => new ReplaySubject(1) }),
        takeUntil(this.#stop$),
        throwIfEmpty(stopping),
        takeUntil(aborted$(ctx.signal)),
        throwIfEmpty(() => new CliError("TIMEOUT", "The caller went away")),
      ),
    );
  }

  /** Say what is missing from the answer. */
  #report(health: Health, ctx: Pick<HandlerContext, "warn">, live: boolean): void {
    const relays = configured(health).map(([, relay]) => relay);
    const failed = relays.filter((relay) => relay.state === "failed");
    // Still loading is only worth a word when nothing confirmed the cache recently.
    const slow = this.#isFresh(health)
      ? relays.filter((relay) => relay.state === "loading" && relay.checkedAt === undefined)
      : relays.filter((relay) => relay.state === "loading");
    const missing = [...failed, ...slow];
    const list = missing.map(excuse);
    const { store } = this.source;
    const at = this.#confirmedAt(health);
    const sending = relays.filter((relay) => relay.state === "loading" && relay.received);
    if (at === undefined && !sending.length && !store.count()) {
      throw new CliError(
        "RELAYS_UNAVAILABLE",
        "No relay answered and nothing is cached",
        "Check the network and `nostrocket config get`, then try again.",
        { relays: list },
      );
    }
    const unasked = failed.length < relays.length && relays.every((relay) => relay.checkedAt === undefined);
    if (at === undefined) {
      const progress = sending.map((relay) => `${relay.url} (${relay.received} messages so far)`);
      ctx.warn(
        progress.length
          ? `still loading, so this is incomplete: ${progress.join(", ")}; run the command again in a moment`
          : `no relay was ever read to the end, so this is incomplete: ${list.join(", ")}`,
      );
    } else if (unasked && live) {
      ctx.warn(
        `showing the cache from ${date(at)}: the relays have not answered yet since the daemon started; ` +
          `--refresh waits for them${list.length ? `: ${list.join(", ")}` : ""}`,
      );
    } else if (missing.length === relays.length) {
      if (live) ctx.warn(`no relay answered, showing the cache from ${date(at)}: ${list.join(", ")}`);
    } else if (missing.length) {
      ctx.warn(
        `${missing.length} of ${plural(relays.length, "relay")} did not answer, so something may be missing: ${
          list.join(", ")
        }`,
      );
    }
    for (const relay of relays) {
      if (relay.refusal && relay.state !== "failed") {
        ctx.warn(`${relay.url} refused part of the request: ${relay.refusal}`);
      }
      const unfollowed = relay.unfollowed.find((refusal) => refusal !== undefined);
      if (live && unfollowed && relay.state !== "failed") {
        ctx.warn(
          `${relay.url} refuses live updates, so it is only asked every few minutes; use --refresh to ask it now: ` +
            unfollowed,
        );
      }
      if (relay.invalid) {
        ctx.warn(`${relay.url} sent ${plural(relay.invalid, "event")} with invalid signatures; ignored`);
      }
      if (relay.truncated) ctx.warn(`${relay.url} holds too many events to read them all, so something may be missing`);
    }
    const notice = store.takeNotice();
    if (notice) ctx.warn(notice);
    if (live && store.unsaved) {
      ctx.warn(`${store.unsaved}; what is missing there is loaded again when the daemon is restarted`);
    }
    const dropped = [...health.values()].reduce((sum, relay) => sum + relay.dropped, 0);
    if (dropped) {
      ctx.warn(
        `the cache is full, so ${
          plural(dropped, "event")
        } were not kept: newer rocket states or votes may be missing, and ` +
          "--refresh may not show them",
      );
    }
  }

  /** End every stream, and every read that waits on one. */
  dispose(): void {
    this.#stop$.next();
  }
}

const stopping = () => new CliError("DAEMON_UNAVAILABLE", "The daemon is stopping");

/** Relays may send anything, even something that is not an event. */
function matches(filter: Filter, event: NostrEvent): boolean {
  try {
    return matchFilter(filter, event);
  } catch {
    return false;
  }
}

function sameRelay(a: string, b: string): boolean {
  const normal = (url: string) => (URL.parse(url)?.href ?? url).replace(/\/$/, "");
  return normal(a) === normal(b);
}
