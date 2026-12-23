/** How far an answer can be trusted: one judgement of the relays, told as a field of the result and as warnings. */
import type { Freshness } from "../rpc/types.ts";
import type { Handlers, ReadHandlers } from "./main.ts";
import type { RelayHealth } from "./relay-feed.ts";
import type { HandlerContext } from "./server.ts";

/** What the relays' state means for a snapshot taken right after it. */
export interface Reading {
  readonly freshness: Freshness;
  /** The same for people, and what else there is to say about the relays. */
  readonly warnings: readonly string[];
}

/** What the judgement depends on besides the relays. */
export interface Circumstances {
  /** When a relay last confirmed the cache (ms); absent when none ever did. */
  at?: number;
  /** That was recently enough to answer without waiting. */
  fresh: boolean;
  /** The caller wants no relay asked. */
  offline?: boolean;
  /** The caller wants every relay asked again, so an earlier answer does not count. */
  refresh?: boolean;
  /** False for callers that ask the relays again themselves; see `Feed.read`. */
  live?: boolean;
  /** Events there was no room for, from any relay. */
  dropped?: number;
}

export const date = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** A relay that did not answer in full, and why. */
export const excuse = ({ url, state, error, received }: RelayHealth) =>
  `${url} (${state === "failed" ? error : received ? "still sending" : "no answer yet"})`;

/** Judge what the configured `relays` said so far; undefined when none was contacted since the daemon started. */
export function assess(
  relays: readonly RelayHealth[] | undefined,
  { at, fresh, offline = false, refresh = false, live = true, dropped = 0 }: Circumstances,
): Reading {
  const all = relays ?? [];
  const failed = all.filter((relay) => relay.state === "failed");
  // Still loading is only worth a word when nothing confirmed the cache recently, or when it was asked for.
  const slow = all.filter((relay) => relay.state === "loading" && (!fresh || refresh || relay.checkedAt === undefined));
  const missing = [...failed, ...slow];
  // A reload in the background has not disproved yet what the one before it met.
  const flaws = all.map((relay) => ({
    relay,
    refusal: relay.refusal ?? relay.before?.refusal,
    truncated: relay.truncated || relay.before?.truncated === true,
  }));
  const gaps = flaws.flatMap(({ relay, refusal, truncated }): [string, NonNullable<Freshness["gaps"]>[string]][] =>
    relay.state === "failed"
      ? [[relay.url, "failed"]]
      : slow.includes(relay)
      ? [[relay.url, "loading"]]
      : truncated
      ? [[relay.url, "truncated"]]
      : refusal
      ? [[relay.url, "refused"]]
      : []
  );
  const freshness: Freshness = {
    ...(at === undefined ? {} : { at: Math.floor(at / 1000) }),
    complete: at !== undefined && all.length > 0 && !gaps.length && !dropped,
    ...(offline ? { offline: true } : {}),
    ...(gaps.length ? { gaps: Object.fromEntries(gaps) } : {}),
    ...(dropped ? { cacheFull: true } : {}),
  };

  const list = missing.map(excuse).join(", ");
  const warnings: string[] = [];
  if (at === undefined) {
    const sending = slow.filter((relay) => relay.received)
      .map((relay) => `${relay.url} (${relay.received} messages so far)`);
    warnings.push(
      offline
        ? "offline: the relays were never read to the end, so this is incomplete"
        : sending.length
        ? `still loading, so this is incomplete: ${sending.join(", ")}; run the command again in a moment`
        : `no relay was ever read to the end, so this is incomplete: ${list}`,
    );
  } else if (offline && missing.length === all.length) {
    warnings.push(`offline: showing the cache from ${date(at)}`);
  } else if (live && failed.length < all.length && all.every((relay) => relay.checkedAt === undefined)) {
    warnings.push(
      `showing the cache from ${date(at)}: the relays have not answered yet since the daemon started; ` +
        `--refresh waits for them${list ? `: ${list}` : ""}`,
    );
  } else if (missing.length === all.length) {
    if (live) warnings.push(`no relay answered, showing the cache from ${date(at)}: ${list}`);
  } else if (missing.length) {
    warnings.push(
      `${missing.length} of ${plural(all.length, "relay")} did not answer, so something may be missing: ${list}`,
    );
  }
  for (const { relay, refusal, truncated } of flaws) {
    const { url, state, unfollowed, invalid } = relay;
    if (refusal && state !== "failed") warnings.push(`${url} refused part of the request: ${refusal}`);
    const deaf = unfollowed.find((reason) => reason !== undefined);
    if (live && !offline && deaf && state !== "failed") {
      warnings.push(
        `${url} refuses live updates, so it is only asked every few minutes; use --refresh to ask it now: ${deaf}`,
      );
    }
    if (invalid) warnings.push(`${url} sent ${plural(invalid, "event")} with invalid signatures; ignored`);
    if (truncated) warnings.push(`${url} holds too many events to read them all, so something may be missing`);
  }
  if (dropped) {
    warnings.push(
      `the cache is full, so ${plural(dropped, "event")} were not kept: newer rocket states or votes may be missing, ` +
        "and --refresh may not show them",
    );
  }
  return { freshness, warnings };
}

/** Hand a reading to whoever attaches it to the result, or else warn at once. */
export function deliver(reading: Reading, ctx: Pick<HandlerContext, "warn" | "report">): void {
  if (ctx.report) ctx.report(reading);
  else for (const warning of reading.warnings) ctx.warn(warning);
}

/**
 * Read handlers whose results say how fresh they are. The last reading counts: it was made right before the snapshot
 * that the answer comes from. The contract gives every method that takes `ReadOptions` a `freshness`, so a table of
 * such handlers does not type-check as `Handlers` before it went through here.
 */
export function reading(handlers: ReadHandlers): Handlers {
  const table = Object.entries(handlers) as [string, (params: unknown, ctx: HandlerContext) => Promise<object>][];
  return Object.fromEntries(table.map(([method, run]) => [method, async (params: unknown, ctx: HandlerContext) => {
    let last: Reading | undefined;
    let outdated = false;
    const result = await run(params, {
      ...ctx,
      report: (reading) => last = reading,
      outdated: () => outdated = true,
    });
    if (!last) throw new Error(`${method} answered without reading through the feed`);
    for (const warning of last.warnings) ctx.warn(warning);
    const freshness = outdated ? { ...last.freshness, complete: false, outdated } : last.freshness;
    // First, so that output cut at its end still has it.
    return { freshness, ...result };
  }])) as Handlers;
}
