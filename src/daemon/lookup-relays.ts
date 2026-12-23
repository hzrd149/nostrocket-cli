/**
 * Which relays are asked for the profiles that the configured ones lack: those of the signer's own lookup relay list
 * (kind 10086), else the defaults.
 *
 * Applesauce's `User` cast (`lookupRelayList$`) is not used: it hands the relays of the kind 10002 list to the loader
 * unfiltered, wants both lists in the event store, never asks again, and loads every other cast with it.
 */
import { getRelaysFromList } from "applesauce-common/helpers/lists";
import { isValidLookupRelayList, LOOKUP_RELAY_LIST_KIND } from "applesauce-common/helpers/relay-list";
import { type NostrEvent, verifyEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { getOutboxes, isMailboxesEvent } from "applesauce-core/helpers/mailboxes";
import { relaySet } from "applesauce-core/helpers/relays";
import {
  asyncScheduler,
  catchError,
  combineLatest,
  concat,
  connect,
  defer,
  distinctUntilChanged,
  EMPTY,
  exhaustMap,
  filter,
  ignoreElements,
  isEmpty,
  map,
  merge,
  type Observable,
  of,
  scan,
  startWith,
  switchMap,
  take,
  takeUntil,
  timer,
} from "rxjs";
import { type CliConfig, configuredRelays, defaultLookupRelays } from "../config.ts";
import { isWellFormed } from "../protocol/types.ts";
import { newest } from "./event-store.ts";
import { filterHints, type Lookup } from "./hints.ts";

/** NIP-65. */
const RELAY_LIST_KIND = 10002;
/** Relays used from each of the two lists. */
const MAX_LISTED = 5;
/** How often (ms) it is checked again which of them may be dialed. */
const RECHECK = 5 * 60_000;
/** How soon (ms) the config is read again after it could not be. */
const RECOVER = 5_000;

/** What this needs to know and do. */
export interface LookupSource {
  readonly config$: Observable<CliConfig>;
  /** The signer's key. */
  readonly pubkey$: Observable<string | undefined>;
  /** Resolves the names of relays. */
  readonly lookup?: Lookup;
  /** Replaces the relays shipped with the CLI, for tests. */
  readonly defaults?: typeof defaultLookupRelays;
  /** Ask relays, and end when they have answered or are given up. */
  request(relays: string[], filter: Filter): Observable<NostrEvent>;
  /** Profiles are being asked for. No relay is asked for a list before that, or again without it. */
  readonly demand$: Observable<unknown>;
  /** How long (ms) a search may take, and how long until the next: after one that found a list, and one that did not. */
  timings(): { patience: number; stale: number; missing: number };
}

/** The relays to ask, and when that last changed (ms). */
export interface LookupRelays {
  readonly relays: readonly string[];
  readonly since: number;
}

const newer = (held: NostrEvent | undefined, event: NostrEvent) => !held || newest(event, held) < 0 ? event : held;

/** Look for the lookup relay list of `pubkey` once: on the configured and default relays, and on its outboxes. */
function search$(source: LookupSource, pubkey: string, config: CliConfig): Observable<NostrEvent> {
  const { defaults = defaultLookupRelays } = source;
  const urls = relaySet(configuredRelays(config), defaults(config).lists);
  const ask = (relays: string[], kinds: number[]): Observable<NostrEvent> =>
    relays.length
      ? source.request(relays, { kinds, authors: [pubkey] }).pipe(
        filter((event) =>
          isWellFormed(event) && kinds.includes(event.kind) && event.pubkey === pubkey && verifyEvent(event)
        ),
        catchError(() => EMPTY),
      )
      : EMPTY;
  return ask(urls, [RELAY_LIST_KIND, LOOKUP_RELAY_LIST_KIND]).pipe(
    connect((lists$) =>
      merge(
        lists$.pipe(filter(isValidLookupRelayList)),
        lists$.pipe(
          filter(isMailboxesEvent),
          scan(newer, undefined),
          distinctUntilChanged(),
          switchMap((list) => filterHints(getOutboxes(list!), config, source.lookup)),
          switchMap(({ allowed }) =>
            ask(allowed.slice(0, MAX_LISTED).filter((url) => !urls.includes(url)), [LOOKUP_RELAY_LIST_KIND])
          ),
        ),
      )
    ),
    takeUntil(timer(source.timings().patience)),
  );
}

/** The newest lookup relay list of `pubkey`, looked for again now and then; undefined until there is one. */
const list$ = (source: LookupSource, pubkey: string): Observable<NostrEvent | undefined> =>
  source.demand$.pipe(
    startWith(undefined),
    // The timer keeps the next search from starting too soon.
    exhaustMap(() =>
      source.config$.pipe(
        take(1),
        switchMap((config) => search$(source, pubkey, config)),
        connect((found$) =>
          merge(
            found$,
            found$.pipe(
              isEmpty(),
              switchMap((none) => timer(none ? source.timings().missing : source.timings().stale)),
              ignoreElements(),
            ),
          )
        ),
      )
    ),
    scan(newer, undefined),
    startWith(undefined),
    distinctUntilChanged(),
  );

/** The relays to ask for profiles, now and whenever that changes. The defaults, for as long as no list is known. */
export function lookupRelays$(source: LookupSource): Observable<LookupRelays> {
  const { defaults = defaultLookupRelays } = source;
  const own$ = source.demand$.pipe(
    take(1),
    switchMap(() => source.pubkey$),
    switchMap((pubkey) => pubkey ? list$(source, pubkey) : of(undefined)),
    startWith(undefined),
  );
  return defer(() => combineLatest([source.config$, own$, timer(0, RECHECK)])).pipe(
    switchMap(async ([config, list]) => {
      // The public tags only: nobody is asked to decrypt the others.
      const { allowed } = await filterHints(list ? getRelaysFromList(list) : [], config, source.lookup);
      return allowed.length ? allowed.slice(0, MAX_LISTED) : defaults(config).profiles;
    }),
    // While the config cannot be read, nobody knows whether the defaults may be asked.
    catchError((_, again$) => concat(of([]), timer(RECOVER).pipe(ignoreElements()), again$)),
    distinctUntilChanged((a, b) => a.join() === b.join()),
    map((relays) => ({ relays, since: asyncScheduler.now() })),
  );
}
