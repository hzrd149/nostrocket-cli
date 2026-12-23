import { expect } from "@std/expect";
import { problemAt, problemEvent, rocketEvent, testKey } from "../../testing/events.ts";
import { type Answer, eventually, LOOSE, TestHome } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";
import { MAX_EVENT_LENGTH } from "../../protocol/mod.ts";
import type { Freshness } from "../../rpc/types.ts";
import { assess } from "../freshness.ts";
import { newHealth, nextHealth, type RelayHealth } from "../relay-feed.ts";

const id = (n: number) => n.toString(16).padStart(64, "0");
const T = Math.floor(Date.now() / 1000) - 10_000;

function tree(count = 3) {
  const owner = testKey();
  const top = problemAt(owner.pubkey, id(1));
  const child = (n: number, at = T + n) =>
    problemEvent(owner, { id: id(n), title: `Child ${n}`, root: top, parents: [top], at });
  return {
    owner,
    child,
    events: [
      problemEvent(owner, { id: id(1), title: "Root", status: "children", at: T }),
      ...Array.from({ length: count }, (_, n) => child(n + 2)),
      rocketEvent(owner, { name: "Test", problem: top, at: T }),
    ],
  };
}

const read = async (home: TestHome, params = {}): Promise<{ freshness: Freshness; warnings: string[] }> => {
  const { result, warnings }: Answer<{ freshness: Freshness }> = await home.call("problem.list", params);
  // Neither may say that all is well when the other does not.
  expect([result.freshness.complete, warnings]).toEqual([warnings.length === 0, warnings]);
  return { freshness: result.freshness, warnings };
};

const at = expect.any(Number);

Deno.test("freshness: healthy, asked again, and offline with and without a running feed", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([relay]);
  const began = Math.floor(Date.now() / 1000);
  const { freshness } = await read(home);
  expect(freshness).toEqual({ at, complete: true });
  expect(freshness.at).toBeGreaterThanOrEqual(began);
  expect((await read(home, { refresh: true })).freshness).toEqual({ at, complete: true });
  // The relays are being followed, so the cache is as good as an answer of theirs.
  expect((await read(home, { offline: true })).freshness).toEqual({ at, complete: true, offline: true });
  await home.restart();
  const offline = await read(home, { offline: true });
  expect(offline.freshness).toEqual({ at, complete: false, offline: true });
  // Both name the same moment.
  expect(offline.warnings[0]).toContain(new Date(offline.freshness.at! * 1000).toISOString().slice(0, 19));
});

Deno.test("freshness: a relay that was never read to the end", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree(40).events, maxLimit: 1 });
  relay.delay = 250;
  await using home = await TestHome.create([relay]);
  expect((await read(home)).freshness).toEqual({ complete: false, gaps: { [`${relay.url}/`]: "loading" } });
  await home.restart();
  const { freshness, warnings } = await read(home, { offline: true });
  expect(freshness).toEqual({ complete: false, offline: true });
  expect(warnings).toEqual([expect.stringContaining("never read to the end")]);
});

Deno.test("freshness: one relay down, then all of them with a cache", LOOSE, async () => {
  await using good = TestRelay.start({ events: tree().events });
  await using bad = TestRelay.start();
  await bad.goOffline();
  await using home = await TestHome.create([good, bad]);
  const [goodUrl, badUrl] = [`${good.url}/`, `${bad.url}/`];
  expect((await read(home)).freshness).toEqual({ at, complete: false, gaps: { [badUrl]: "failed" } });
  await good.goOffline();
  await eventually(() => home.relay(({ url, state }) => url === goodUrl && state === "failed"), "the outage");
  const { freshness, warnings } = await read(home);
  expect(freshness).toEqual({ at, complete: false, gaps: { [goodUrl]: "failed", [badUrl]: "failed" } });
  expect(warnings).toEqual([expect.stringContaining("no relay answered, showing the cache")]);
});

Deno.test("freshness: a relay that holds more than it sends", LOOSE, async () => {
  const { events, child } = tree();
  const crowd = Array.from({ length: 15 }, (_, n) => child(500 + n, T + 50));
  await using relay = TestRelay.start({ events: [...events, ...crowd], maxLimit: 10, statesLimit: true });
  await using home = await TestHome.create([relay]);
  await read(home);
  const gaps = async () => (await read(home, { refresh: true })).freshness.gaps;
  await eventually(async () => (await gaps())?.[`${relay.url}/`] === "truncated", "the gap");
});

Deno.test("freshness: --refresh does not count what a silent relay said before", LOOSE, async () => {
  await using good = TestRelay.start({ events: tree().events });
  await using quiet = TestRelay.start();
  await using home = await TestHome.create([good, quiet], { feed: { timings: { silence: 5_000 } } });
  expect((await read(home)).freshness.complete).toBe(true);
  quiet.hang = "req";
  expect((await read(home, { refresh: true })).freshness).toEqual({
    at,
    complete: false,
    gaps: { [`${quiet.url}/`]: "loading" },
  });
});

Deno.test("freshness is that of the snapshot the answer came from in the end", LOOSE, async () => {
  const { events, child } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  await read(home);
  await home.restart();
  relay.add(child(99));
  relay.delay = 200;
  // The cache does not have it, so the relay is waited for after all.
  const { result, warnings } = await home.call("problem.show", { ref: "Child 99" });
  expect([result.title, result.freshness, warnings]).toEqual(["Child 99", { at, complete: true }, []]);
});

Deno.test("freshness: a rocket whose newest state cannot be read is outdated", LOOSE, async () => {
  const { owner, events } = tree();
  const huge = rocketEvent(owner, { name: "Test", tags: [["mission", "x".repeat(MAX_EVENT_LENGTH)]] });
  await using relay = TestRelay.start({ events: [...events, huge] });
  await using home = await TestHome.create([relay]);
  const { result, warnings } = await home.call("rocket.show", { ref: "Test" });
  expect(result.freshness).toEqual({ at, complete: false, outdated: true });
  expect(warnings.join()).toContain("too large to read");
  expect((await read(home)).freshness.complete).toBe(true);
});

Deno.test("every read says how fresh it is, first of all", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([relay]);
  const results = [
    await home.call("problem.search", { query: "child" }),
    await home.call("problem.tree", { ref: id(1) }),
    await home.call("problem.history", { ref: id(1) }),
    await home.call("problem.comments", { ref: id(1) }),
    await home.call("problem.next", {}),
    await home.call("problem.context", { ref: id(1) }),
    await home.call("problem.claims", { key: testKey().pubkey }),
    await home.call("rocket.list", {}),
    await home.call("rocket.history", { ref: "Test" }),
    await home.call("rocket.merits", { ref: "Test" }),
    await home.call("merit.list", {}),
    await home.call("product.list", {}),
    await home.call("auction.list", {}),
    await home.call("address.list", {}),
  ];
  for (const { result } of results) expect(Object.entries(result)[0]).toEqual(["freshness", { at, complete: true }]);
});

const NOW = 1_800_000_000_000;
const live = (more: Partial<RelayHealth> = {}): RelayHealth => ({
  ...newHealth("ws://a/", false, NOW),
  state: "live",
  checkedAt: NOW,
  ...more,
});
const seconds = NOW / 1000;

Deno.test("assess: refusals, a full cache, and no relay at all", () => {
  const judge = (relays: RelayHealth[], more = {}) => assess(relays, { at: NOW, fresh: true, ...more });
  expect(judge([live()])).toEqual({ freshness: { at: seconds, complete: true }, warnings: [] });
  const refused = judge([live({ refusal: "auth-required: `rm`" })]);
  // The relay's own words stay out of the result.
  expect(refused.freshness).toEqual({ at: seconds, complete: false, gaps: { "ws://a/": "refused" } });
  expect(refused.warnings).toEqual([expect.stringContaining("auth-required")]);
  const full = judge([live()], { dropped: 2 });
  expect(full.freshness).toEqual({ at: seconds, complete: false, cacheFull: true });
  expect(full.warnings).toEqual([expect.stringContaining("2 events were not kept")]);
  expect(judge([]).freshness.complete).toBe(false);
  // Reloading in the background takes nothing away from what is known.
  expect(judge([live({ state: "loading" })]).freshness.complete).toBe(true);
  // What is wrong with live updates or signatures leaves no gap.
  const odd = judge([live({ unfollowed: ["blocked"], invalid: 1 })]);
  expect([odd.freshness.complete, odd.warnings.length]).toEqual([true, 2]);
});

Deno.test("assess: a gap is not forgotten while the relay is asked again", () => {
  const cut = nextHealth(live(), { type: "truncated" }, NOW);
  const again = nextHealth(cut, { type: "loading", asked: false }, NOW);
  const judge = (relay: RelayHealth) => assess([relay], { at: NOW, fresh: true }).freshness.gaps;
  expect([judge(cut), judge(again)]).toEqual([{ "ws://a/": "truncated" }, { "ws://a/": "truncated" }]);
  const interest = {} as NonNullable<RelayHealth["interest"]>;
  expect(judge(nextHealth(again, { type: "synced", interest }, NOW))).toBeUndefined();
});
