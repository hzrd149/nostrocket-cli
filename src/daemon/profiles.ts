import type { NostrEvent } from "applesauce-core/helpers/event";
import { type AddressPointerLoader, createAddressLoader } from "applesauce-loaders/loaders/address-loader";
import { RelayGroup, type RelayPool } from "applesauce-relay";
import {
  asyncScheduler,
  catchError,
  concatMap,
  defer,
  delay,
  EMPTY,
  filter,
  firstValueFrom,
  ignoreElements,
  lastValueFrom,
  merge,
  mergeMap,
  type Observable,
  ReplaySubject,
  scan,
  shareReplay,
  Subject,
  take,
  takeUntil,
  timer,
} from "rxjs";
import { type CliConfig, configuredRelays } from "../config.ts";
import { CLOCK_SKEW_SECONDS, parseProfile, PROFILE_KIND } from "../protocol/mod.ts";
import { aborted$, unixNow } from "../reactive.ts";
import { newest, type NostrEventStore } from "./event-store.ts";
import type { Feed } from "./feed.ts";
import { type LookupRelays, lookupRelays$, type LookupSource } from "./lookup-relays.ts";

/** Waiting times and ages, in ms. */
export interface ProfileTimings {
  /** The longest an answer waits for names nobody has asked for yet. */
  wait: number;
  /** Once a relay sent a profile, how long another one may take to send a newer one. */
  grace: number;
  /** Once a relay answered in full, how long others are waited for before the search goes on or ends. */
  slow: number;
  /** The longest a search takes at each stage. What arrives after `wait` serves the next command. */
  patience: number;
  /** How long a profile is shown before it is asked for again, in the background. */
  stale: number;
  /** How long nobody asks again for a profile that no relay had. Then it is asked for in the background. */
  missing: number;
}

export const PROFILE_TIMINGS: ProfileTimings = {
  wait: 1_500,
  grace: 150,
  slow: 1_000,
  patience: 10_000,
  stale: 6 * 3_600_000,
  missing: 10 * 60_000,
};

/** Most profiles held. Whoever publishes under very many keys must not fill the disk. */
const MAX_PROFILES = 5_000;

/** How long (ms) keys are collected for one request. */
const COLLECT = 10;

/** What the profiles need from the session. */
export interface ProfileSource extends Pick<LookupSource, "config$" | "pubkey$" | "lookup" | "defaults"> {
  readonly pool: RelayPool;
  readonly store: NostrEventStore;
  readonly feed: Pick<Feed, "health">;
  config(): Promise<CliConfig>;
}

/** A key to load, unless that was begun less than `maxAge` ms before `at`. */
interface Ask {
  key: string;
  at: number;
  maxAge: number;
}

/** One key's latest load. Whoever subscribes late gets what it found. */
interface Load {
  at: number;
  /** The one before found nothing, or something that is held: no reason to wait for this one. */
  repeated: boolean;
  profile$: Observable<NostrEvent>;
}

interface Loads {
  byKey: ReadonlyMap<string, Load>;
  /** Those that the last question began. */
  begun: readonly Load[];
}

/** A better version of the same profile (NIP-01: the newer one, and of two at the same time the lower ID). */
const replaces = (event: NostrEvent, held: NostrEvent) => newest(event, held) < 0;

/**
 * The names of people (kind 0), apart from the {@link Feed} on purpose: a missing name is no gap in what is known about
 * problems and rockets. Only keys that are being shown are asked about: first the configured relays, then
 * {@link lookup$} for those that none of them has.
 */
export class Profiles {
  readonly #timings: ProfileTimings;
  // What comes from outside the streams: calls.
  readonly #asks$ = new Subject<readonly Ask[]>();
  readonly #stop$ = new ReplaySubject<void>(1);
  /** Collects keys into one request, and lets a repeated question join the one that is running. */
  readonly #loader: AddressPointerLoader;

  constructor(private readonly source: ProfileSource, timings: Partial<ProfileTimings> = {}) {
    this.#timings = { ...PROFILE_TIMINGS, ...timings };
    const complete = RelayGroup.completeOnAny(
      RelayGroup.completeOnAllEose(),
      RelayGroup.completeAfterFirstRelay(this.#timings.slow),
    );
    this.#loader = createAddressLoader(
      (relays, filters) => source.pool.request(relays, filters, { complete }),
      {
        bufferTime: COLLECT,
        stageTimeout: this.#timings.patience,
        extraRelays: defer(() => this.#relays()),
        // Asked only for what the ones before did not have.
        lookupRelays: defer(async () => [...(await this.#lookup()).relays]),
        // `#admit` stores them, because it does not take every event.
        eventStore: null,
      },
    );
  }

  readonly #loads$: Observable<Loads> = this.#asks$.pipe(
    scan((loads: Loads, asks) => this.#next(loads, asks), { byKey: new Map(), begun: [] }),
    takeUntil(this.#stop$),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  /** Relays asked for what the configured ones lack. */
  readonly lookup$: Observable<LookupRelays> = defer(() => {
    const { config$, pubkey$, lookup, defaults } = this.source;
    return lookupRelays$({
      config$,
      pubkey$,
      lookup,
      defaults,
      // No answer waits for this, so slower relays get their time.
      request: (relays, filter) =>
        this.source.pool.request(relays, filter, { complete: RelayGroup.completeOnAllEose() }),
      demand$: this.#loads$.pipe(filter(({ begun }) => begun.length > 0)),
      timings: () => this.#timings,
    });
  }).pipe(takeUntil(this.#stop$), shareReplay({ bufferSize: 1, refCount: true }));

  /** Keeps loads going that no answer waits for any more, and the lookup relays. The daemon stays subscribed. */
  readonly run$: Observable<never> = merge(
    this.lookup$,
    this.#loads$.pipe(mergeMap(({ begun }) => merge(...begun.map(({ profile$ }) => profile$)))),
  ).pipe(ignoreElements());

  #lookup(): Promise<LookupRelays> {
    return firstValueFrom(this.lookup$, { defaultValue: { relays: [], since: 0 } });
  }

  #next({ byKey }: Loads, asks: readonly Ask[]): Loads {
    const due = asks.filter(({ key, at, maxAge }) => at - (byKey.get(key)?.at ?? -Infinity) >= maxAge)
      .map(({ key, at }): [string, Load] => [key, { at, repeated: byKey.has(key), profile$: this.#load(key) }]);
    const now = asks[0]?.at ?? 0;
    const recent = [...byKey].filter(([, { at }]) => now - at < this.#timings.stale);
    return { byKey: new Map([...recent, ...due]), begun: due.map(([, load]) => load) };
  }

  #load(pubkey: string): Observable<NostrEvent> {
    return this.#loader({ kind: PROFILE_KIND, pubkey }).pipe(
      concatMap(async (event) => await this.#admit(event) ? [event] : []),
      mergeMap((events) => events),
      // A relay that fails, or a cache that cannot be written, only costs the name.
      catchError(() => EMPTY),
      takeUntil(this.#stop$),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
  }

  /** Configured relays, without those that are known to be out of reach. */
  async #relays(): Promise<string[]> {
    const { pool, feed } = this.source;
    const health = await feed.health();
    return configuredRelays(await this.source.config()).filter((url) =>
      health?.get(pool.relay(url).url)?.state !== "failed"
    );
  }

  /** Verify and keep a profile in place of the older one. Whether it is one. */
  async #admit(event: NostrEvent): Promise<boolean> {
    const { store } = this.source;
    if (!parseProfile(event) || event.created_at > unixNow() + CLOCK_SKEW_SECONDS) return false;
    const held = await store.getReplaceable(PROFILE_KIND, event.pubkey);
    if (held && !replaces(event, held)) return true;
    if (!held && store.profileCount() >= MAX_PROFILES) return false;
    if (!await store.add(event)) return false;
    if (held) await store.remove(held);
    return true;
  }

  /** The profiles held for these keys. */
  async #held(keys: readonly string[]): Promise<Map<string, NostrEvent>> {
    if (!keys.length) return new Map();
    const events = await this.source.store.getByFilters({ kinds: [PROFILE_KIND], authors: [...keys] });
    // A restored backup may have several versions of one.
    return events.reduce((newest, event) => {
      const other = newest.get(event.pubkey);
      return other && !replaces(event, other) ? newest : newest.set(event.pubkey, event);
    }, new Map<string, NostrEvent>());
  }

  /** Names by key, of those who have one. Waits for relays at most `wait` ms, and only for keys it knows nothing of. */
  async names(
    keys: readonly string[],
    { ask, signal }: { ask?: "never" | "again"; signal: AbortSignal },
  ): Promise<Map<string, string>> {
    if (ask !== "never") await this.#ask(keys, ask === "again", signal);
    return new Map(
      [...await this.#held(keys)].flatMap(([key, event]): [string, string][] => {
        const name = parseProfile(event)?.name;
        return name === undefined ? [] : [[key, name]];
      }),
    );
  }

  async #ask(keys: readonly string[], again: boolean, signal: AbortSignal): Promise<void> {
    const { wait, grace, stale, missing } = this.#timings;
    const held = await this.#held(keys);
    const { since } = await this.#lookup();
    const at = asyncScheduler.now();
    // Other lookup relays may have what was missing before.
    const missed = Math.min(missing, at - since + 1);
    this.#asks$.next(keys.map((key) => ({ key, at, maxAge: again ? 0 : held.has(key) ? stale : missed })));
    const { byKey } = await firstValueFrom(this.#loads$, { defaultValue: { byKey: new Map<string, Load>() } });
    const awaited = keys.filter((key) => again || !held.has(key)).flatMap((key) => byKey.get(key) ?? [])
      .filter(({ repeated }) => again || !repeated);
    const settled = awaited.map(({ at: began, profile$ }) =>
      profile$.pipe(takeUntil(merge(
        profile$.pipe(take(1), delay(grace)),
        // From when it began, so that a silent relay holds up one command and not each one until it is given up.
        timer(Math.max(0, began + wait - at)),
      )))
    );
    await lastValueFrom(
      merge(...settled).pipe(ignoreElements(), takeUntil(merge(aborted$(signal), this.#stop$))),
      { defaultValue: undefined },
    );
  }

  /** End every load, and every answer that waits for one. */
  dispose(): void {
    this.#stop$.next();
  }
}
