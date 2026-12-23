/** A daemon session in a temporary home, with short waits and no keychain, for tests that call its methods. */
import { Session } from "../daemon/session.ts";
import type { Lookup } from "../daemon/hints.ts";
import type { ProfileTimings } from "../daemon/profiles.ts";
import type { RelayHealth } from "../daemon/relay-feed.ts";
import type { HandlerContext } from "../daemon/server.ts";
import { type defaultLookupRelays, saveConfig } from "../config.ts";
import { type Paths, resolvePaths } from "../paths.ts";
import type { MethodName, Params, Result } from "../rpc/methods.ts";
import type { WatchEvent } from "../rpc/types.ts";
import { expectedSigner } from "../signer.ts";
import { SignerStore } from "../secrets/store.ts";

/** Deno's leak checks would report sockets and timers that end a few ms after a test. */
export const LOOSE = { sanitizeOps: false, sanitizeResources: false };

const FAST = { silence: 600, retry: 100, maxRetry: 400, grace: 200, patience: 1_500, deadline: 1_500 };

type FeedOptions = NonNullable<NonNullable<ConstructorParameters<typeof Session>[1]>["feed"]>;

/** What a call returned, warned and reported. */
export interface Answer<T> {
  result: T;
  warnings: string[];
  ms: number;
}

export class TestHome implements AsyncDisposable {
  #session?: Session;
  readonly #aborts: AbortController[] = [];
  private constructor(
    readonly paths: Paths,
    private readonly key: string,
    private readonly feed: FeedOptions,
    private readonly lookup?: Lookup,
    private readonly profiles?: Partial<ProfileTimings>,
    private readonly defaults?: typeof defaultLookupRelays,
  ) {}

  /** `relays` become the configured ones; `127.0.0.1` is allowed for hints so tests can use them. */
  static async create(
    relays: { url: string }[],
    { key = "", feed = {}, lookup, profiles, defaults }: {
      key?: string;
      feed?: FeedOptions;
      lookup?: Lookup;
      profiles?: Partial<ProfileTimings>;
      /** Default lookup relays. The real ones are never asked, because `relays` is set. */
      defaults?: typeof defaultLookupRelays;
    } = {},
  ): Promise<TestHome> {
    const paths = resolvePaths(await Deno.makeTempDir());
    await saveConfig(paths, { relays: relays.map((relay) => relay.url), allowHosts: ["127.0.0.1"] });
    return new TestHome(paths, key, feed, lookup, profiles, defaults);
  }

  get session(): Session {
    if (!this.#session) {
      this.#session = new Session(this.paths, {
        key: this.key,
        // Local relays acknowledge immediately or deliberately never acknowledge.
        publishTimeout: 1_500,
        lookup: this.lookup,
        profiles: this.profiles,
        defaults: this.defaults,
        signers: new SignerStore(this.paths, undefined, "off"),
        feed: { ...this.feed, timings: { ...FAST, ...this.feed.timings } },
      });
      this.#session.start();
    }
    return this.#session;
  }

  /** Whether some followed relay, hinted ones included, is like this. */
  async relay(check: (relay: RelayHealth) => boolean): Promise<boolean> {
    return [...await this.session.feed.health() ?? []].some(([, relay]) => check(relay));
  }

  /** Stop the session, as a daemon that ends; the next call starts another on the same data. */
  async restart(): Promise<void> {
    await this.#session?.dispose();
    this.#session = undefined;
  }

  async call<M extends MethodName>(method: M, params: Params<M>): Promise<Answer<Result<M>>> {
    const warnings: string[] = [];
    const began = Date.now();
    const result = await this.#run(method, params, { warn: (message) => warnings.push(message) });
    return { result, warnings, ms: Date.now() - began };
  }

  /** Start a watch; `events` grows as it runs. */
  watch(params: Params<"watch">): { events: WatchEvent[]; until(count: number): Promise<WatchEvent[]>; stop(): void } {
    const events: WatchEvent[] = [];
    const abort = new AbortController();
    this.#aborts.push(abort);
    const ended = this.#run("watch", params, {
      emit: (event) => events.push(event as WatchEvent),
      signal: abort.signal,
    });
    let failure: unknown;
    ended.catch((error) => failure = error);
    return {
      events,
      until: async (count) => {
        await eventually(() => {
          if (failure) throw failure;
          return events.length >= count;
        }, `${count} events, got ${JSON.stringify(events.map((event) => event.type))}`);
        return events;
      },
      stop: () => abort.abort(),
    };
  }

  #run<M extends MethodName>(method: M, params: Params<M>, ctx: Partial<HandlerContext>): Promise<Result<M>> {
    const handler = this.session.handlers()[method] as (params: Params<M>, ctx: HandlerContext) => Promise<Result<M>>;
    const base: HandlerContext = {
      // As a client started with the same environment as the daemon.
      expect: this.key ? expectedSigner(this.key) : { stored: true },
      emit: () => {},
      warn: () => {},
      progress: () => {},
      signal: new AbortController().signal,
    };
    return Promise.resolve().then(() => handler(params, { ...base, ...ctx }));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    for (const abort of this.#aborts) abort.abort();
    await this.restart();
    await Deno.remove(this.paths.dataDir, { recursive: true });
  }
}

/** Wait until `check` holds; fails naming `what` after `ms`. */
export async function eventually(check: () => boolean | Promise<boolean>, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
