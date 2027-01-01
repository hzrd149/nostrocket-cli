import type { EventTemplate, NostrEvent } from "applesauce-core/helpers/event";
import type { RelayPool } from "applesauce-relay";
import { NostrConnectSigner, PrivateKeySigner } from "applesauce-signers";
import {
  auditTime,
  BehaviorSubject,
  defer,
  distinctUntilChanged,
  filter,
  finalize,
  firstValueFrom,
  from,
  map,
  merge,
  NEVER,
  type Observable,
  retry,
  shareReplay,
  startWith,
  Subject,
  Subscription,
  switchMap,
  takeUntil,
  timer,
} from "rxjs";
import { type CliConfig, configuredRelays, defaultLookupRelays, loadConfig, saveConfig } from "../config.ts";
import type { Paths } from "../paths.ts";
import { aborted$, Queue } from "../reactive.ts";
import { redact } from "../redact.ts";
import { CliError } from "../rpc/errors.ts";
import type { SignerExpectation } from "../rpc/protocol.ts";
import type { PublishResult, SignerStatus } from "../rpc/types.ts";
import { SignerStore } from "../secrets/store.ts";
import {
  type Credential,
  fingerprint,
  KEY_ENV,
  parseCredential,
  pubkeyOf,
  type StoredSigner,
  toNpub,
} from "../signer.ts";
import { NostrEventStore } from "./event-store.ts";
import { Feed } from "./feed.ts";
import { filterHints, type Lookup } from "./hints.ts";
import {
  CONNECT_TIMEOUT,
  connectRemote,
  type LiveSigner,
  type OnAuth,
  restoreSigner,
  signExactly,
  withSignal,
} from "./live-signer.ts";
import type { DaemonSession, Handlers, SessionStatus } from "./main.ts";
import { log } from "./main.ts";
import { sessionHandlers } from "./methods/index.ts";
import { createPool, reconnectOnWake } from "./pool.ts";
import { Profiles, type ProfileTimings } from "./profiles.ts";
import { publishEvent } from "./publish.ts";
import type { HandlerContext } from "./server.ts";

/** The identity a write signs with, already checked against the caller's `NOSTROCKET_KEY`. */
export interface WriteSigner {
  readonly pubkey: string;
  /** Sign exactly this event. Fails `CONFLICT` when the daemon's signer was replaced since it was obtained. */
  sign(template: EventTemplate): Promise<NostrEvent>;
}

/** Where a publish goes. */
export interface PublishOptions {
  /** Trusted relays to use instead of the configured ones, for example from a `--relay` option. */
  relays?: readonly string[];
  /** Relay URLs found in events, added after the network policy has filtered them. */
  hints?: readonly unknown[];
}

/** The part of a request's context that signing needs. */
export type SignerContext = Pick<HandlerContext, "expect" | "progress"> & Partial<Pick<HandlerContext, "signal">>;

/** What method handlers may use from the session. */
export interface SessionAccess {
  readonly paths: Paths;
  readonly pool: RelayPool;
  /** The verified event cache, opened on first use. Throws `INTERNAL` when the database cannot be opened. */
  readonly store: NostrEventStore;
  /** Keeps the cache current and answers reads; contacts no relay until the first one. */
  readonly feed: Feed;
  /** The names of people. */
  readonly profiles: Profiles;
  /** The key writes are signed with, now and whenever it changes. Emits nothing before the signer has told its key. */
  readonly pubkey$: Observable<string | undefined>;
  /** Serialize writes that could change each other's basis. */
  queueWrite<T>(key: string, job: () => Promise<T>): Promise<T>;
  config(): Promise<CliConfig>;
  /** The relays reads and writes use by default: the configured ones plus the extras. */
  relays(): Promise<string[]>;
  /** Split relay URLs that came from events into those that may be dialed and those refused. */
  filterHints(relays: readonly unknown[]): Promise<{ allowed: string[]; refused: string[] }>;
  /** The signer as reported to clients; reading it never waits and never fails. */
  signerStatus(): SignerStatus;
  /**
   * The signer for a write, or for a `--dry-run` that has to name its author. This is the only way to sign, and it
   * takes the request's context because that carries whom the caller expects: it throws `CONFLICT` when the daemon
   * signs as someone else, and `NO_SIGNER` when it has no signer. Waiting for the signer ends with `ctx.signal`.
   */
  signer(ctx: SignerContext): Promise<WriteSigner>;
  /**
   * Publish a signed event, then add it to the store. Resolves each relay's result once at least one accepted it;
   * throws, with the results as details, when none did: `REFUSED` or `RELAYS_UNAVAILABLE` when it is published nowhere,
   * `UNCERTAIN` when a relay may have it without having said so.
   */
  publish(event: NostrEvent, options?: PublishOptions): Promise<PublishResult>;
}

/** What only the `signer` and `config` methods may do with the session. */
export interface SessionControl extends SessionAccess {
  /** Throws `SIGNER_EXISTS` when a different identity is stored, unless `force`. */
  guardSigner(force: boolean | undefined, pubkey?: string): Promise<void>;
  /** Store and activate a signer, or with `undefined` forget the stored one. */
  replaceSigner(stored: StoredSigner | undefined, force?: boolean, live?: LiveSigner): Promise<SignerStatus>;
  /** Change the config file, one change at a time. */
  updateConfig(change: (config: CliConfig) => CliConfig): Promise<CliConfig>;
}

/** Overrides for tests. */
export interface SessionOptions {
  /** The value of `NOSTROCKET_KEY` (`""` for none); read from the environment when absent. */
  key?: string;
  signers?: SignerStore;
  /** How long a remote signer in `NOSTROCKET_KEY` may take to answer, in ms. */
  connectTimeout?: number;
  /** How long a relay has to acknowledge a publish, in ms. */
  publishTimeout?: number;
  /** Resolves the names of relays that events name. */
  lookup?: Lookup;
  /** Shorter waits and smaller limits for reads. */
  feed?: ConstructorParameters<typeof Feed>[1];
  profiles?: Partial<ProfileTimings>;
  /** Replaces the lookup relays shipped with the CLI. */
  defaults?: typeof defaultLookupRelays;
}

interface ActiveSigner {
  readonly signer: LiveSigner;
  readonly pubkey: string;
  /** Fingerprints of the credentials that name this signer. */
  readonly credentials: readonly string[];
}

/** The signer at one moment. */
interface SignerState {
  readonly status: SignerStatus;
  /** Present when it can sign. */
  readonly active?: ActiveSigner;
}

const NO_SIGNER: SignerState = { status: { type: "none", state: "none" } };

/** Before the stored signer was looked for. */
const STARTING: SignerState = { status: { type: "none", state: "connecting" } };

/** How soon (ms) the feed is tried again after the config or the cache could not be read. */
const RECOVER = 5_000;

const SEE_SIGNER = "`nostrocket signer status` shows who signs now. Run the command again if that is who you mean.";
const NO_SIGNER_HINT = "Run `nostrocket signer login` (remote signer app), `nostrocket signer connect --stdin` or " +
  "`nostrocket signer set-key --generate`.";

/** Throw `CONFLICT` when the caller did not mean this daemon's signer: a key only the daemon has, or anybody's at all. */
function assertClaimed(expect: SignerExpectation | undefined, fromEnv: boolean, { npub }: SignerStatus): void {
  const e = (expect ?? {}) as Record<string, unknown>;
  if (e.nobody) {
    throw new CliError(
      "CONFLICT",
      "Only a project file selects this data directory, and it may not decide who signs",
      "Nothing was signed. Name the profile yourself with --profile, --data-dir or NOSTROCKET_HOME.",
    );
  }
  if (!fromEnv || e.pubkey !== undefined || e.credential !== undefined || e.invalid) return;
  throw new CliError(
    "CONFLICT",
    `The daemon signs with the ${KEY_ENV} it was started with${npub ? ` (${npub})` : ""}, which this command was ` +
      "not given",
    `Nothing was signed. Run \`nostrocket daemon restart\` without ${KEY_ENV} to use the stored signer, or set it ` +
      "for this command too.",
  );
}

/** Throw `CONFLICT` unless `active` is who the caller expects to sign. */
export function assertExpected(
  expect: SignerExpectation | undefined,
  active: Pick<ActiveSigner, "pubkey" | "credentials">,
): void {
  if (expect === undefined || expect === null || "stored" in expect) return;
  const e = expect as { pubkey?: unknown; credential?: unknown; invalid?: unknown };
  if (e.invalid) throw new CliError("BAD_REQUEST", `${KEY_ENV} is not a valid nsec, hex key, nbunksec or bunker URI`);
  if (typeof e.pubkey === "string" ? e.pubkey === active.pubkey : active.credentials.includes(String(e.credential))) {
    return;
  }
  const expected = typeof e.pubkey === "string" ? toNpub(e.pubkey) : undefined;
  throw new CliError(
    "CONFLICT",
    `The daemon signs as ${toNpub(active.pubkey)}, not as ${expected ?? `the credential in ${KEY_ENV}`}`,
    `Nothing was signed. Use another --profile for this key, unset ${KEY_ENV}, or run \`nostrocket daemon restart\` ` +
      "with it set.",
    { daemon: active.pubkey, expected: typeof e.pubkey === "string" ? e.pubkey : undefined },
  );
}

/** Never emits; closes the signer of `state` when the next one replaces it or the daemon stops. */
const holding = ({ active }: SignerState): Observable<never> =>
  NEVER.pipe(
    finalize(() => {
      if (active?.signer instanceof NostrConnectSigner) void active.signer.close().catch(() => {});
    }),
  );

/**
 * Owns the signer, relay pool and event store for one data directory. {@link start} holds the only lasting
 * subscriptions, including relay setup, write queues, signer changes, profiles and the feed.
 */
export class Session implements DaemonSession, SessionControl {
  readonly lookup?: Lookup;
  readonly defaults?: typeof defaultLookupRelays;
  readonly wake$ = new Subject<void>();
  readonly pool: RelayPool = createPool();
  readonly feed: Feed;
  readonly profiles: Profiles;
  readonly #signers: SignerStore;
  readonly #key?: string;
  readonly #connectTimeout: number;
  readonly #publishTimeout?: number;
  readonly #stopping = new AbortController();
  readonly #root = new Subscription();
  /** This daemon's key towards a bunker named by `NOSTROCKET_KEY`; see `connectRemote`. */
  readonly #client = new PrivateKeySigner();
  /** Where the remote signer asks for approval; the URL may grant access, so it is never logged. */
  readonly #auth$ = new Subject<string>();
  /** Signer changes, one at a time: each starts from the state the last one left. */
  readonly #signerQueue = new Queue();
  readonly #configQueue = new Queue();
  readonly #writes = new Queue();
  /** Configs saved by {@link updateConfig}. */
  readonly #saved$ = new Subject<CliConfig>();
  /** A `BehaviorSubject`, because `signer.status` must answer at once. */
  readonly #signer$ = new BehaviorSubject<SignerState>(STARTING);
  #store?: NostrEventStore;

  constructor(readonly paths: Paths, options: SessionOptions = {}) {
    this.#key = (options.key ?? Deno.env.get(KEY_ENV)) || undefined;
    this.#connectTimeout = options.connectTimeout ?? CONNECT_TIMEOUT;
    this.#publishTimeout = options.publishTimeout;
    this.#signers = options.signers ?? new SignerStore(paths);
    this.lookup = options.lookup;
    this.defaults = options.defaults;
    this.feed = new Feed(this, options.feed);
    this.profiles = new Profiles(this, options.profiles);
  }

  readonly pubkey$: Observable<string | undefined> = this.#signer$.pipe(
    filter(({ status }) => status.state !== "connecting" || status.pubkey !== undefined),
    map(({ status }) => status.pubkey),
    distinctUntilChanged(),
  );

  /** The config, now and after each change made through the daemon. */
  readonly config$: Observable<CliConfig> = defer(() =>
    merge(from(this.config()).pipe(takeUntil(this.#saved$)), this.#saved$)
  ).pipe(shareReplay({ bufferSize: 1, refCount: true }));

  /** The status, now and whenever it changes. */
  readonly status$: Observable<SessionStatus> = defer(() =>
    merge(
      this.#signer$,
      this.feed.health$,
      this.profiles.lookup$,
      // A config file that cannot be read is reported by the commands that need it.
      this.config$.pipe(retry({ delay: () => timer(RECOVER) })),
    ).pipe(auditTime(100), startWith(undefined))
  ).pipe(
    switchMap(() => this.status()),
    // The number of cached events changes all the time and says nothing about the daemon's health.
    distinctUntilChanged((a, b) => JSON.stringify({ ...a, events: 0 }) === JSON.stringify({ ...b, events: 0 })),
  );

  get store(): NostrEventStore {
    if (this.#stopping.signal.aborted) throw new CliError("DAEMON_UNAVAILABLE", "The daemon is stopping");
    try {
      return this.#store ??= NostrEventStore.open(this.paths.database);
    } catch (error) {
      throw new CliError(
        "INTERNAL",
        `Cannot open the event cache ${this.paths.database}: ${(error as Error).message}`,
        "Check that the disk has room and that the file and its directory can be written, then run " +
          "`nostrocket daemon restart`.",
      );
    }
  }

  start(): void {
    try {
      void this.store;
    } catch (error) {
      log((error as Error).message);
    }
    for (
      const running$ of [
        reconnectOnWake(this.pool, this.wake$),
        this.#writes.run$.pipe(takeUntil(aborted$(this.#stopping.signal))),
        this.#signerQueue.run$,
        this.#configQueue.run$,
        this.#signer$.pipe(switchMap(holding)),
      ]
    ) {
      this.#root.add(running$.subscribe());
    }
    this.#root.add(this.profiles.run$.subscribe());
    void this.#signerQueue.add(() => this.#restore());
    // Its errors belong to the reads that meet them.
    this.#root.add(this.feed.run$.pipe(retry({ delay: () => timer(RECOVER) })).subscribe());
  }

  queueWrite<T>(key: string, job: () => Promise<T>): Promise<T> {
    const stopped = () => new CliError("DAEMON_UNAVAILABLE", "The daemon is stopping");
    const { signal } = this.#stopping;
    return withSignal(
      this.#writes.add(() => {
        if (signal.aborted) throw stopped();
        return job();
      }, key),
      signal,
      stopped,
    );
  }

  async status(): Promise<SessionStatus> {
    const connected = new Map([...this.pool.relays.values()].map((relay) => [trimSlash(relay.url), relay.connected]));
    const configured = (await this.relays().catch(() => [])).map(trimSlash);
    const lookup = (await firstValueFrom(this.profiles.lookup$, { defaultValue: { relays: [] } })).relays.map(
      trimSlash,
    );
    // Those that were only asked for the signer's list may still be connected.
    const asked = new Set([...lookup, ...defaultLookupRelays({}).lists.filter((url) => !configured.includes(url))]);
    const health = await this.feed.health().catch(() => undefined);
    const feeds = new Map([...health?.values() ?? []].map((relay) => [trimSlash(relay.url), relay]));
    const urls = new Set([...configured, ...connected.keys(), ...lookup]);
    const relays = [...urls].map((url) => {
      const { state, error, hint, unfollowed } = feeds.get(url) ?? {};
      const unlive = unfollowed?.find((refusal) => refusal !== undefined);
      return {
        url,
        connected: connected.get(url) ?? false,
        ...(state ? { state } : {}),
        ...(state === "failed" ? { error } : unlive ? { error: `refuses live updates: ${unlive}` } : {}),
        ...(hint ? { hint } : {}),
        ...(asked.has(url) ? { lookup: true as const } : {}),
      };
    });
    try {
      const { unsaved } = this.store;
      return {
        signer: this.signerStatus(),
        relays,
        events: this.store.count(),
        ...(unsaved ? { storeError: unsaved } : {}),
      };
    } catch (error) {
      return { signer: this.signerStatus(), relays, storeError: (error as Error).message };
    }
  }

  config(): Promise<CliConfig> {
    return loadConfig(this.paths);
  }

  async relays(): Promise<string[]> {
    return configuredRelays(await this.config());
  }

  async filterHints(relays: readonly unknown[]): Promise<{ allowed: string[]; refused: string[] }> {
    return await filterHints(relays, await this.config(), this.lookup);
  }

  signerStatus(): SignerStatus {
    return this.#signer$.value.status;
  }

  async signer(ctx: SignerContext): Promise<WriteSigner> {
    // Before anything is asked of a signer.
    assertClaimed(ctx.expect, this.#key !== undefined, this.signerStatus());
    const onAuth: OnAuth = (url) => ctx.progress(`approve this in your signer app: ${url}`);
    const seen = this.#signer$.value;
    if (seen.status.state === "connecting") ctx.progress("waiting for the signer to connect");
    const state = await this.#whileApproving(ctx, onAuth, () =>
      this.#signerQueue.add(async () => {
        const state = this.#signer$.value;
        // A remote signer that was offline, or a keychain that was locked, may have come back. One new attempt serves
        // every write that was waiting.
        if (state !== seen || state.status.state !== "error") return state;
        ctx.progress("trying the signer again");
        return await this.#restore();
      }));
    const { active } = state;
    if (!active) throw this.#noSigner(state.status, ctx.expect);
    assertExpected(ctx.expect, active);
    return {
      pubkey: active.pubkey,
      sign: async (template) => {
        if (this.#signer$.value.active !== active) {
          throw new CliError("CONFLICT", "The daemon's signer changed; nothing was signed", SEE_SIGNER);
        }
        return await this.#whileApproving(ctx, onAuth, () => signExactly(active.signer, active.pubkey, template));
      },
    };
  }

  /** Run `fn` until `ctx.signal`, passing the remote signer's approval requests to `onAuth` meanwhile. */
  async #whileApproving<T>({ signal }: SignerContext, onAuth: OnAuth, fn: () => Promise<T>): Promise<T> {
    const telling = this.#auth$.subscribe(onAuth);
    try {
      return await (signal ? withSignal(fn(), signal, () => new CliError("TIMEOUT", "The caller went away")) : fn());
    } finally {
      telling.unsubscribe();
    }
  }

  readonly #onAuth: OnAuth = (url) => {
    if (!this.#auth$.observed) log("the remote signer asks for approval; run a write command to see where");
    this.#auth$.next(url);
  };

  #noSigner(status: SignerStatus, expect: SignerExpectation | undefined): CliError {
    if (status.state === "error") {
      return new CliError("NO_SIGNER", `The signer failed: ${status.error}`, NO_SIGNER_HINT);
    }
    return expect && !("stored" in expect)
      ? new CliError(
        "NO_SIGNER",
        `The daemon was started without ${KEY_ENV}`,
        "Run `nostrocket daemon restart` with it set.",
      )
      : new CliError("NO_SIGNER", "No signer is configured", NO_SIGNER_HINT);
  }

  async publish(event: NostrEvent, options: PublishOptions = {}): Promise<PublishResult> {
    const { allowed, refused } = await this.filterHints(options.hints ?? []);
    const targets = options.relays?.length ? options.relays : await this.relays();
    const relays = await publishEvent(this.pool, [...targets, ...allowed], event, { timeout: this.#publishTimeout });
    // It is out, so what goes wrong here must not look as if it were not.
    const unsaved = await this.store.add(event).then(() => this.store.unsaved, (error: Error) => error.message);
    return { id: event.id, relays, ...(refused.length ? { refused } : {}), ...(unsaved ? { unsaved } : {}) };
  }

  #set(state: SignerState): SignerState {
    this.#signer$.next(state);
    return state;
  }

  /** Bring up the signer from `NOSTROCKET_KEY` or storage; a failure is a state too. */
  async #restore(): Promise<SignerState> {
    let { status } = NO_SIGNER;
    try {
      if (this.#key) {
        status = { ...status, storage: "env" };
        const credential = parseCredential(this.#key);
        status = { ...status, type: credential.type === "key" ? "key" : "bunker", state: "connecting" };
        this.#set({ status });
        return this.#set(this.#ready(await this.#fromCredential(credential), "env"));
      }
      const record = await this.#signers.describe();
      if (!record) return this.#set(NO_SIGNER);
      const { type, storage, pubkey } = record;
      status = { type, state: "connecting", storage, pubkey, npub: toNpub(pubkey) };
      this.#set({ status });
      const stored = await this.#signers.load();
      if (!stored) return this.#set(NO_SIGNER);
      const signer = await restoreSigner(stored, this.pool, this.#onAuth);
      return this.#set(this.#ready(this.#fromStored(stored, signer), storage));
    } catch (error) {
      const message = redact((error as Error).message, [this.#key]);
      log(`signer failed: ${message}`);
      return this.#set({ status: { ...status, state: "error", error: message } });
    }
  }

  async #fromCredential(credential: Credential): Promise<ActiveSigner> {
    if (credential.type === "key") {
      return { signer: PrivateKeySigner.fromKey(credential.key), pubkey: pubkeyOf(credential.key), credentials: [] };
    }
    const signal = AbortSignal.any([this.#stopping.signal, AbortSignal.timeout(this.#connectTimeout)]);
    const { signer, pubkey } = await connectRemote(credential, this.pool, this.#onAuth, signal, this.#client);
    return { signer, pubkey, credentials: [fingerprint(credential.value)] };
  }

  #fromStored(stored: StoredSigner, signer: LiveSigner): ActiveSigner {
    return stored.type === "key"
      ? { signer, pubkey: pubkeyOf(stored.key), credentials: [] }
      : { signer, pubkey: stored.pubkey, credentials: [...(stored.credentials ?? []), fingerprint(stored.nbunksec)] };
  }

  #ready(active: ActiveSigner, storage: SignerStatus["storage"]): SignerState {
    const remote = active.signer instanceof NostrConnectSigner ? active.signer : undefined;
    // A signer connected by `signer connect` still reports to that finished request.
    if (remote) remote.onAuth = async (url) => this.#onAuth(url);
    const status: SignerStatus = {
      type: remote ? "bunker" : "key",
      state: "ready",
      pubkey: active.pubkey,
      npub: toNpub(active.pubkey),
      storage,
      remote: remote?.remote,
      relays: remote?.relays,
    };
    log(`signing as ${status.npub} (${status.type}, ${storage})`);
    return { status, active };
  }

  async guardSigner(force: boolean | undefined, pubkey?: string): Promise<void> {
    if (this.#key) {
      throw new CliError(
        "CONFLICT",
        `The daemon was started with ${KEY_ENV}, which overrides the stored signer`,
        `Run \`nostrocket daemon restart\` without ${KEY_ENV} first.`,
      );
    }
    if (force) return;
    const record = await this.#signers.describe();
    if (!record || (pubkey && record.type === "key" && record.pubkey === pubkey)) return;
    throw new CliError(
      "SIGNER_EXISTS",
      `This data directory already signs as ${toNpub(record.pubkey)}`,
      "Use another --profile for a new identity, or pass --force (the old signer is kept as a backup).",
    );
  }

  async replaceSigner(stored: StoredSigner | undefined, force?: boolean, live?: LiveSigner): Promise<SignerStatus> {
    const { status } = await this.#signerQueue.add(async () => {
      try {
        // Checked again here, where no other change can come between the check and the write.
        if (stored) await this.guardSigner(force, stored.type === "key" ? pubkeyOf(stored.key) : undefined);
        if (stored) await this.#signers.save(stored);
        else await this.#signers.clear();
      } catch (error) {
        if (live instanceof NostrConnectSigner) await live.close().catch(() => {});
        throw error;
      }
      if (!stored || !live) return await this.#restore();
      return this.#set(this.#ready(this.#fromStored(stored, live), (await this.#signers.describe())?.storage));
    });
    return status;
  }

  updateConfig(change: (config: CliConfig) => CliConfig): Promise<CliConfig> {
    return this.#configQueue.add(async () => {
      const config = change(await this.config());
      await saveConfig(this.paths, config);
      this.#saved$.next(config);
      return config;
    });
  }

  handlers(): Handlers {
    return sessionHandlers(this);
  }

  async dispose(): Promise<void> {
    this.#stopping.abort();
    this.feed.dispose();
    this.profiles.dispose();
    // Let a signer change finish writing, but a keychain prompt nobody answers must not hold up the shutdown.
    if (this.#signer$.observed) {
      await withSignal(this.#signerQueue.add(async () => {}), AbortSignal.timeout(5_000)).catch(() => {});
    }
    this.#root.unsubscribe();
    this.#signer$.complete();
    this.pool.close();
    await this.#store?.close();
    this.#store = undefined;
  }
}

function trimSlash(url: string): string {
  return url.replace(/\/$/, "");
}

/** Build the daemon session for a data directory. */
export function createSession(paths: Paths): DaemonSession {
  return new Session(paths);
}
