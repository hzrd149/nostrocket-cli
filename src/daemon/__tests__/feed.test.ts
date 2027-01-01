import { expect } from "@std/expect";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { DatabaseSync } from "node:sqlite";
import { actionEvent, problemAt, problemEvent, rocketEvent, testKey } from "../../testing/events.ts";
import { eventually, LOOSE, TestHome } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";

const id = (n: number) => n.toString(16).padStart(64, "0");
const T = Math.floor(Date.now() / 1000) - 10_000;

/** A root with `count` children, and the rocket that speaks for it. */
function tree(count = 3) {
  const owner = testKey();
  const root = problemEvent(owner, { id: id(1), title: "Root", status: "children", at: T });
  const top = problemAt(owner.pubkey, id(1));
  const children = Array.from(
    { length: count },
    (_, n) => problemEvent(owner, { id: id(n + 2), title: `Child ${n}`, root: top, parents: [top], at: T + n + 1 }),
  );
  const rocket = rocketEvent(owner, { name: "Test", problem: top, at: T });
  return { owner, top, root, children, rocket, events: [root, ...children, rocket] };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reject with this error code. */
async function code(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return "no error";
}

Deno.test("nothing is contacted before the first read, nor by an offline one", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([relay]);
  await home.session.status();
  expect(await code(home.call("problem.list", { offline: true }))).toBe("RELAYS_UNAVAILABLE");
  expect(relay.requests).toEqual([]);
  expect((await home.call("problem.list", {})).result.total).toBe(4);
  const { requests } = relay;
  const asked = requests.length;
  await home.restart();
  const offline = await home.call("problem.list", { offline: true });
  expect(offline.result.total).toBe(4);
  expect(offline.warnings[0]).toContain("offline: showing the cache from");
  expect(requests.length).toBe(asked);
});

Deno.test("a relay that sends few events per request is read to the end, even within one second", LOOSE, async () => {
  const { events, owner, top } = tree(40);
  const crowd = Array.from(
    { length: 7 },
    (_, n) => problemEvent(owner, { id: id(500 + n), root: top, parents: [top], at: T + 5 }),
  );
  await using relay = TestRelay.start({ events: [...events, ...crowd], maxLimit: 10 });
  await using home = await TestHome.create([relay]);
  const { result, warnings } = await home.call("problem.tree", { rocket: "Test" });
  expect([result.total, warnings]).toEqual([48, []]);
});

Deno.test("a cache confirmed recently answers at once after a restart, and is refreshed behind it", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  await home.restart();
  relay.add(problemEvent(owner, { id: id(99), root: top, parents: [top] }));
  relay.delay = 300;
  const quick = await home.call("problem.list", {});
  expect([quick.result.total, quick.warnings]).toEqual([4, [
    expect.stringMatching(/^showing the cache from 2\S+Z: the relays have not answered yet since the daemon started/),
  ]]);
  expect(quick.ms).toBeLessThan(250);
  relay.delay = 50;
  const { result, warnings } = await home.call("problem.list", { refresh: true });
  expect([result.total, warnings]).toEqual([5, []]);
  expect((await home.call("problem.list", {})).warnings).toEqual([]);
});

Deno.test(
  "the first read after a start says that relays were not asked, the next that none answered",
  LOOSE,
  async () => {
    await using relay = TestRelay.start({ events: tree().events });
    await using home = await TestHome.create([relay]);
    await home.call("problem.list", {});
    await home.restart();
    await relay.goOffline();
    const first = await home.call("problem.list", {});
    expect([first.result.total, first.warnings.length]).toEqual([4, 1]);
    expect(first.warnings[0]).toContain("not answered yet since the daemon started");
    await eventually(() => home.relay((relay) => relay.state === "failed"), "the failure");
    const { warnings } = await home.call("problem.list", {});
    expect([warnings.length, warnings[0]]).toEqual([
      1,
      expect.stringContaining("no relay answered, showing the cache"),
    ]);
  },
);

Deno.test("nothing is called missing before a relay has answered, and not while none does", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  await home.restart();
  relay.add(problemEvent(owner, { id: id(99), title: "Added since", root: top, parents: [top] }));
  relay.delay = 200;
  // A title cannot be asked for, only waited for.
  expect((await home.call("problem.show", { ref: "Added since" })).result.title).toBe("Added since");
  expect(await code(home.call("problem.show", { ref: "No such" }))).toBe("NOT_FOUND");
  await relay.goOffline();
  await home.restart();
  const refs = ["No such", id(500), problemAt(owner.pubkey, id(501))];
  for (const ref of refs) expect(await code(home.call("problem.show", { ref }))).toBe("RELAYS_UNAVAILABLE");
  expect(await code(home.call("rocket.show", { ref: "None" }))).toBe("RELAYS_UNAVAILABLE");
  expect(await code(home.call("merit.show", { ref: "abcdef" }))).toBe("RELAYS_UNAVAILABLE");
  // Whoever asks only the cache is told so.
  await expect(home.call("problem.show", { ref: "No such", offline: true })).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: expect.stringContaining("no relay was asked"),
  });
});

Deno.test(
  "a relay that comes back is used by the next read, however long the wait for it was to be",
  LOOSE,
  async () => {
    const { events, owner, top } = tree();
    await using relay = TestRelay.start({ events });
    await using home = await TestHome.create([relay], { feed: { timings: { retry: 60_000, maxRetry: 60_000 } } });
    await home.call("problem.list", {});
    await relay.goOffline();
    await eventually(() => home.relay((relay) => relay.state === "failed"), "the outage to be seen");
    expect((await home.call("problem.list", {})).warnings[0]).toContain("no relay answered");
    relay.add(problemEvent(owner, { id: id(99), root: top, parents: [top] }));
    relay.goOnline();
    // Reads leave a relay alone for a second after it failed.
    await pause(1_100);
    const { result, warnings } = await home.call("problem.list", {});
    expect([result.total, warnings]).toEqual([5, []]);
    // Without a read, a connection made for something else is enough.
    await relay.goOffline();
    await eventually(() => home.relay((relay) => relay.state === "failed"), "the second outage");
    relay.goOnline();
    await pause(1_100);
    await home.session.feed.find({ ids: [id(1)] });
    home.session.pool.relay(relay.url).req({ kinds: [1] }).subscribe();
    await eventually(() => home.relay((relay) => relay.state === "live"), "the relay to be live");
  },
);

Deno.test("--refresh waits for the relays", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay], { feed: { timings: { fresh: 60_000 } } });
  await home.call("problem.list", {});
  const before = relay.requests.length;
  relay.closeSubscriptions();
  relay.add(problemEvent(owner, { id: id(99), root: top, parents: [top] }));
  expect((await home.call("problem.list", { refresh: true })).result.total).toBe(5);
  expect(relay.requests.length).toBeGreaterThan(before);
});

Deno.test("with every relay down: an error without a cache, the cache and a warning with one", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([relay], { feed: { timings: { fresh: 0 } } });
  await relay.goOffline();
  expect(await code(home.call("problem.list", {}))).toBe("RELAYS_UNAVAILABLE");
  await home.restart();
  relay.goOnline();
  await home.call("problem.list", {});
  await relay.goOffline();
  await home.restart();
  const { result, warnings } = await home.call("problem.list", {});
  expect(result.total).toBe(4);
  expect(warnings.length).toBe(1);
  expect(warnings[0]).toContain("no relay answered, showing the cache from");
  expect(warnings[0]).toContain(relay.url);
});

Deno.test("an empty relay is an empty answer, not an error", LOOSE, async () => {
  await using relay = TestRelay.start();
  await using home = await TestHome.create([relay]);
  const { result, warnings } = await home.call("problem.list", {});
  const freshness = { at: expect.any(Number), complete: true };
  expect([result, warnings]).toEqual([{ freshness, total: 0, problems: [] }, []]);
});

Deno.test("a hung or refusing relay is reported and does not hold up the others", LOOSE, async () => {
  await using good = TestRelay.start({ events: tree().events });
  await using hung = TestRelay.start();
  await using closed = TestRelay.start();
  hung.hang = "all";
  closed.refuse = "auth-required: members only";
  await using home = await TestHome.create([good, hung, closed]);
  const { result, warnings, ms } = await home.call("problem.list", {});
  expect(result.total).toBe(4);
  expect(ms).toBeLessThan(1_200);
  expect(warnings.length).toBe(1);
  expect(warnings[0]).toContain("2 of 3 relays did not answer");
  expect(warnings[0]).toContain(hung.url);
  expect(warnings[0]).toContain("members only");
  // Still so on the next read, which waits for nobody.
  const again = await home.call("problem.list", {});
  expect(again.ms).toBeLessThan(100);
  expect(again.warnings.length).toBe(1);
});

Deno.test("forged events and events nobody asked for never reach an answer", LOOSE, async () => {
  const { events, owner, root } = tree();
  const forged = { ...problemEvent(owner, { id: id(77), title: "Forged" }), sig: "0".repeat(128) };
  const altered = { ...JSON.parse(JSON.stringify(root)) as NostrEvent, content: "altered" };
  await using relay = TestRelay.start({ events: [...events, forged] });
  relay.stray = [
    testKey().sign({ kind: 1, content: "spam" }),
    {} as NostrEvent,
    altered,
  ];
  await using home = await TestHome.create([relay]);
  const { result, warnings } = await home.call("problem.list", {});
  expect(result.total).toBe(4);
  expect(warnings.join()).toContain("invalid signatures");
  expect(await home.session.store.hasEvent(forged.id)).toBe(false);
  expect((await home.call("problem.show", { ref: id(1) })).result.description).toBeUndefined();
});

Deno.test("a relay that keeps sending forgeries is dropped", LOOSE, async () => {
  const owner = testKey();
  const forged = Array.from({ length: 60 }, (_, n) => ({
    ...problemEvent(owner, { id: id(n + 1) }),
    sig: "0".repeat(128),
  }));
  await using liar = TestRelay.start({ events: forged });
  await using good = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([liar, good]);
  const { result, warnings } = await home.call("problem.list", {});
  expect(result.total).toBe(4);
  expect(warnings[0]).toMatch(/did not answer.*invalid signatures/);
});

Deno.test("a relay that wants an author or ID still gives what others lead to", LOOSE, async () => {
  const { events, owner, top, children } = tree();
  const helper = testKey();
  const edited = problemEvent(owner, {
    id: id(2),
    root: top,
    parents: [top],
    maintainers: [owner.pubkey, helper.pubkey],
    previous: children[0].id,
    genesis: children[0].id,
    at: T + 50,
  });
  const revision = problemEvent(helper, {
    id: id(2),
    owner: owner.pubkey,
    status: "patched",
    root: top,
    parents: [top],
    maintainers: [owner.pubkey, helper.pubkey],
    previous: edited.id,
    genesis: children[0].id,
    at: T + 100,
  });
  const claim = actionEvent(helper, top, events[0].id);
  await using listing = TestRelay.start({ events });
  await using scoped = TestRelay.start({ events: [edited, revision, claim] });
  scoped.scopedOnly = true;
  await using home = await TestHome.create([listing, scoped]);
  const { result } = await home.call("problem.show", { ref: id(2) });
  expect([result.status, result.revisions]).toEqual(["patched", 3]);
});

Deno.test("a rocket the root names is fetched from the relay its hint names", LOOSE, async () => {
  const owner = testKey(), editor = testKey();
  const name = `31108:${editor.pubkey}:Elsewhere`;
  await using far = TestRelay.start();
  far.scopedOnly = true;
  far.add(rocketEvent(editor, { name: "Elsewhere", tags: [["p", editor.pubkey, "", "editor"]] }));
  // The hint sits on another rocket's problem reference, whose author has a stake in the tree.
  const top = problemAt(owner.pubkey, id(1));
  const root = problemEvent(owner, { id: id(1), at: T, tags: [["a", name, far.url, "rocket"]] });
  const pointer = rocketEvent(owner, { name: "Here", at: T, tags: [["problem", top, far.url]] });
  await using near = TestRelay.start({ events: [root, pointer] });
  await using home = await TestHome.create([near]);
  await home.call("rocket.list", {});
  await eventually(() => home.relay((relay) => relay.hint && relay.state === "live"), "the hint");
  const { result } = await home.call("rocket.show", { ref: name });
  expect(result.name).toBe("Elsewhere");
  // A hinted relay that goes away is nobody's concern.
  await far.goOffline();
  await eventually(
    () => home.relay((relay) => relay.hint && relay.state === "failed"),
    "its failure",
  );
  expect((await home.call("rocket.list", {})).warnings).toEqual([]);
});

Deno.test("events arrive live, also after the relay went away and came back", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  const total = async () => (await home.call("problem.list", {})).result.total;
  relay.add(problemEvent(owner, { id: id(90), root: top, parents: [top] }));
  await eventually(() => home.session.store.count() === 6, "a live event");
  expect(await total()).toBe(5);
  await relay.goOffline();
  await eventually(() => home.relay((relay) => relay.state === "failed"), "the outage to be seen");
  expect((await home.call("problem.list", {})).warnings[0]).toContain(relay.url);
  // Dated long ago: only asking for everything again finds it.
  relay.add(problemEvent(owner, { id: id(91), root: top, parents: [top], at: T - 100_000 }));
  relay.goOnline();
  await eventually(() => home.session.store.count() === 7, "what was missed");
  await eventually(() => home.relay((relay) => relay.state === "live"), "the relay to be back");
  expect((await home.call("problem.list", {})).warnings).toEqual([]);
  // A claim on a problem that was itself only learned live.
  relay.add(actionEvent(testKey(), problemAt(owner.pubkey, id(91)), "f".repeat(64)));
  await eventually(() => home.session.store.count() === 8, "a claim on it");
});

Deno.test("a flood of strangers' events stops at the limit; keys with standing still get through", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay], { feed: { maxEvents: 20 } });
  await home.call("problem.list", {});
  const stranger = testKey();
  for (let n = 0; n < 40; n++) relay.add(problemEvent(stranger, { id: id(1000 + n) }));
  relay.add(problemEvent(owner, { id: id(90), title: "Mine", root: top, parents: [top] }));
  await eventually(() => home.session.store.count() === 21, "the owner's event");
  const { result, warnings } = await home.call("problem.tree", { rocket: "Test" });
  expect(result.problems.some((row) => row.title === "Mine")).toBe(true);
  expect(warnings.join()).toContain("the cache is full");
});

Deno.test("the state is kept between reads", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  const first = await home.session.feed.current();
  await home.call("problem.show", { ref: id(2) });
  expect((await home.session.feed.current()).state).toBe(first.state);
});

Deno.test("answers raise questions only until nothing new is learned", LOOSE, async () => {
  const { events, owner, top } = tree();
  const talk = Array.from({ length: 30 }, (_, n) => actionEvent(testKey(), top, events[0].id, { at: T + n }));
  await using relay = TestRelay.start({ events: [...events, ...talk] });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  const settled = relay.requests.length;
  await pause(400);
  expect(relay.requests.length).toBe(settled);
  // One new event moves the loop once more, and again it ends.
  relay.add(actionEvent(owner, top, events[0].id));
  await eventually(() => relay.requests.length > settled, "the next questions");
  await pause(300);
  const after = relay.requests.length;
  await pause(400);
  expect([relay.requests.length, after - settled < 6]).toEqual([after, true]);
});

Deno.test("nothing stays open on any relay when the daemon stops, or when a relay is dropped", LOOSE, async () => {
  await using first = TestRelay.start({ events: tree().events });
  await using second = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([first, second]);
  await home.call("problem.list", {});
  expect([first.subscriptions > 0, second.subscriptions > 0]).toEqual([true, true]);
  await home.call("config.set", { key: "relays", values: [first.url] });
  await eventually(() => second.subscriptions === 0, "the dropped relay to be left alone");
  expect(first.subscriptions).toBeGreaterThan(0);
  await home.restart();
  await eventually(() => first.subscriptions === 0 && first.connections === 0, "everything to be closed");
});

Deno.test("one relay's failure does not disturb the streams of the others", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using good = TestRelay.start({ events });
  await using bad = TestRelay.start({ events });
  await using home = await TestHome.create([good, bad]);
  await home.call("problem.list", {});
  const asked = good.requests.length;
  await bad.goOffline();
  await eventually(() => home.relay((relay) => relay.state === "failed"), "the outage to be seen");
  expect(await home.relay((relay) => relay.url.startsWith(good.url) && relay.state === "live")).toBe(true);
  expect(good.requests.length).toBe(asked);
  good.add(problemEvent(owner, { id: id(90), root: top, parents: [top] }));
  await eventually(() => home.session.store.count() === 6, "a live event");
});

Deno.test("reads that refresh at the same time share one load", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  const once = relay.requests.length;
  relay.delay = 100;
  await home.call("problem.list", { refresh: true });
  const load = relay.requests.length - once;
  await Promise.all([1, 2, 3, 4].map(() => home.call("problem.list", { refresh: true })));
  expect(relay.requests.length - once).toBeLessThan(load * 3);
});

Deno.test("changing the configured relays moves the reads there", LOOSE, async () => {
  await using first = TestRelay.start({ events: tree().events });
  const other = tree(1);
  await using second = TestRelay.start({ events: other.events });
  await using home = await TestHome.create([first]);
  await home.call("problem.list", {});
  await home.call("config.set", { key: "relays", values: [second.url] });
  await eventually(() => home.relay((relay) => relay.url.startsWith(second.url)), "the new relay");
  expect((await home.session.feed.health())!.size).toBe(1);
  await eventually(() => first.connections === 0 || home.session.store.count() === 8, "the switch");
  expect((await home.call("problem.show", { ref: other.top, refresh: true })).result.title).toBe("Root");
});

Deno.test("a relay that refuses live updates is said to, and asked again now and then", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  // One reason Applesauce reports as an error, and one it passes on.
  const live = (filters: { since?: number }[]) => filters.some((filter) => filter.since !== undefined);
  for (const reason of ["error: too many subscriptions", ""]) {
    relay.refuseWhen = (filters) => live(filters) ? reason : undefined;
    await using home = await TestHome.create([relay], { feed: { timings: { check: 200 } } });
    await home.call("problem.list", {});
    const missed = id(reason ? 90 : 91);
    relay.add(problemEvent(owner, { id: missed, title: `Missed ${missed}`, root: top, parents: [top] }));
    await eventually(async () => {
      const { result, warnings } = await home.call("problem.list", {});
      return result.problems.some(({ id }) => id === missed) &&
        warnings.some((warning) => warning.includes("refuses live updates"));
    }, "the missed problem and a warning");
    const [status] = (await home.session.status()).relays;
    expect([status.state, status.error]).toEqual(["live", expect.stringContaining("refuses live updates")]);
    // Accepted again: nothing left to warn about.
    relay.refuseWhen = undefined;
    await eventually(async () => !(await home.call("problem.list", {})).warnings.length, "no more warnings");
    // The last refusal may still lead to one more load.
    await pause(300);
    const asked = relay.requests.length;
    await pause(300);
    expect(relay.requests.length).toBeGreaterThan(asked);
    expect(relay.requests.slice(asked).every((filters) => filters[0].limit === 1)).toBe(true);
  }
});

Deno.test("a refusal is an answer to the check whether a relay is still there", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  relay.refuseWhen = ([filter]) =>
    filter.kinds?.includes(31108) && !filter.authors && !filter.since ? "restricted: name an author" : undefined;
  await using home = await TestHome.create([relay], { feed: { timings: { check: 100 } } });
  await home.call("problem.list", {});
  const states = new Set<string>();
  const watching = home.session.feed.health$.subscribe((health) => {
    for (const { state } of health?.values() ?? []) states.add(state);
  });
  const checks = () => relay.requests.filter(([filter]) => filter.limit === 1).length;
  await eventually(() => checks() >= 4, "some checks");
  watching.unsubscribe();
  expect([...states]).toEqual(["live"]);
});

Deno.test("a hinted relay is never asked for whole kinds, not even to check on it", LOOSE, async () => {
  const { owner, top, root } = tree();
  await using hinted = TestRelay.start();
  const rocket = rocketEvent(owner, { name: "Test", at: T, tags: [["problem", top, hinted.url]] });
  await using relay = TestRelay.start({ events: [root, rocket] });
  await using home = await TestHome.create([relay], { feed: { timings: { check: 100 } } });
  await home.call("problem.list", {});
  await eventually(() => hinted.requests.some(([filter]) => filter.limit === 1), "a check of the hinted relay");
  for (const filter of hinted.requests.flat()) {
    expect(Object.keys(filter).some((key) => ["ids", "authors", "#d", "#a", "#A", "#e", "#E"].includes(key))).toBe(
      true,
    );
  }
});

Deno.test("more events in one second than a relay sends at once are reported as missing", LOOSE, async () => {
  const { events, owner, top } = tree();
  const crowd = Array.from(
    { length: 15 },
    (_, n) => problemEvent(owner, { id: id(500 + n), title: `Crowd ${n}`, root: top, parents: [top], at: T + 50 }),
  );
  await using relay = TestRelay.start({ events: [...events, ...crowd], maxLimit: 10, statesLimit: true });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  // The limit is fetched beside the first questions, which do not wait for it.
  await eventually(
    async () =>
      (await home.call("problem.list", { refresh: true })).warnings.some((it) => it.includes("too many events")),
    "a warning",
  );
});

Deno.test("a relay that ends subscriptions now and then is followed again soon each time", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay], { feed: { timings: { retry: 50, maxRetry: 400 } } });
  await home.call("problem.list", {});
  const waits: number[] = [];
  for (let round = 0; round < 5; round++) {
    await pause(500);
    const began = Date.now();
    relay.closeSubscriptions("");
    await eventually(() => relay.subscriptions > 0, "the subscription");
    waits.push(Date.now() - began);
  }
  expect(Math.max(...waits)).toBeLessThan(200);
  relay.add(problemEvent(owner, { id: id(95), title: "Live", root: top, parents: [top] }));
  await eventually(async () => (await home.call("problem.list", {})).result.total === 5, "the live problem");
});

Deno.test("a cache that cannot note when a relay answered stops nothing", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  home.session.store.markSynced = () => {
    throw new Error("database or disk is full");
  };
  expect((await home.call("problem.list", { refresh: true })).result.total).toBe(4);
  relay.add(problemEvent(owner, { id: id(96), title: "Live", root: top, parents: [top] }));
  await eventually(async () => (await home.call("problem.list", {})).result.total === 5, "the live problem");
});

Deno.test("a relay that sends null for an event is reported in plain words", LOOSE, async () => {
  await using good = TestRelay.start({ events: tree().events });
  await using broken = TestRelay.start();
  broken.stray = [null as unknown as NostrEvent];
  await using home = await TestHome.create([good, broken]);
  const { result, warnings } = await home.call("problem.list", {});
  expect(result.total).toBe(4);
  expect(warnings.join()).toContain("sent something that is not an event");
});

Deno.test("a caller that left before its read began does not keep waiting", LOOSE, async () => {
  await using relay = TestRelay.start();
  relay.hang = "all";
  await using home = await TestHome.create([relay], { feed: { timings: { silence: 5_000, deadline: 5_000 } } });
  const began = Date.now();
  const ctx = { warn: () => {}, progress: () => {}, signal: AbortSignal.abort() };
  expect(await code(home.session.feed.read({}, ctx))).toBe("TIMEOUT");
  expect(Date.now() - began).toBeLessThan(1_000);
});

Deno.test(
  "a first read that ends before the relay does says that it is incomplete, even when it is empty",
  LOOSE,
  async () => {
    const { events, owner } = tree(40);
    await using relay = TestRelay.start({ events, maxLimit: 1 });
    relay.delay = 250;
    await using home = await TestHome.create([relay]);
    const { result, warnings } = await home.call("problem.list", {});
    expect(result.total).toBeLessThan(41);
    expect(warnings[0]).toMatch(/^still loading, so this is incomplete: ws/);
    // What was read before an outage is shown, with the same reservation.
    await relay.goOffline();
    await home.restart();
    const offline = await home.call("problem.list", {});
    expect(offline.warnings[0]).toMatch(/^no relay was ever read to the end, so this is incomplete/);
    expect((await home.call("problem.list", { offline: true })).warnings[0]).toContain("incomplete");
    expect(await code(home.call("problem.show", { ref: problemAt(owner.pubkey, id(77)) }))).toBe("RELAYS_UNAVAILABLE");
  },
);

Deno.test("with nothing cached, reads find a relay again as soon as it is back", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  await using home = await TestHome.create([relay], { feed: { timings: { retry: 60_000, maxRetry: 60_000 } } });
  await relay.goOffline();
  for (let n = 0; n < 3; n++) expect(await code(home.call("problem.list", {}))).toBe("RELAYS_UNAVAILABLE");
  relay.goOnline();
  await pause(1_100);
  const { result, warnings } = await home.call("problem.list", {});
  expect([result.total, warnings]).toEqual([4, []]);
});

Deno.test("a flood from a stranger neither hides a rocket's tree nor holds up everybody else", LOOSE, async () => {
  const { events } = tree();
  const stranger = testKey();
  const now = Math.floor(Date.now() / 1000);
  const junk = Array.from(
    { length: 1_500 },
    (_, n) => problemEvent(stranger, { id: id(10_000 + n), at: now - n % 900 }),
  );
  await using relay = TestRelay.start({ events: [...events, ...junk] });
  await using home = await TestHome.create([relay], { feed: { timings: { patience: 10_000, deadline: 10_000 } } });
  let [longest, last] = [0, performance.now()];
  const ticks = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  // The tree is there long before the flood is dealt with.
  const read = home.call("problem.tree", { rocket: "Test" });
  await eventually(async () => {
    const { state } = await home.session.feed.current();
    return [...state.problems.values()].filter((node) => node.authority.rocket).length === 4;
  }, "the tree");
  expect(home.session.store.count()).toBeLessThan(1_000);
  expect((await read).result.total).toBe(4);
  clearInterval(ticks);
  expect(longest).toBeLessThan(400);
  // The subscription for whole kinds is opened once, whatever becomes known.
  const whole = relay.requests.flat().filter((filter) => filter.kinds?.[0] === 31971 && filter.since !== undefined);
  expect(whole.length).toBe(1);
  expect(whole[0].limit).toBe(500);
});

Deno.test(
  "a cache that cannot be written is not the relay's fault, and what it lacks is not taken for confirmed",
  LOOSE,
  async () => {
    const { events } = tree();
    await using relay = TestRelay.start({ events });
    await using home = await TestHome.create([relay]);
    const disk = new DatabaseSync(home.paths.database);
    void home.session.store;
    disk.exec("CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    const { result, warnings } = await home.call("problem.list", {});
    expect([result.total, warnings]).toEqual([4, [expect.stringContaining("disk is full")]]);
    expect((await home.session.status()).storeError).toContain("disk is full");
    expect(await home.relay((relay) => relay.state === "live")).toBe(true);
    expect(home.session.store.syncedAt().size).toBe(0);
    disk.exec("DROP TRIGGER full");
    disk.close();
    await home.restart();
    const again = await home.call("problem.list", {});
    expect([again.result.total, again.warnings]).toEqual([4, []]);
  },
);

const PATIENT = { patience: 60_000, deadline: 60_000, grace: 60_000, silence: 8_000 };

Deno.test("thousands of events in one queue are all stored, and the load ends", LOOSE, async () => {
  const { events, owner, top } = tree();
  const many = Array.from(
    { length: 4_000 },
    (_, n) => problemEvent(owner, { id: id(1_000 + n), root: top, parents: [top], at: T + n }),
  );
  await using relay = TestRelay.start({ events: [...events, ...many] });
  await using home = await TestHome.create([relay], { feed: { timings: PATIENT } });
  const { result, warnings } = await home.call("problem.list", { limit: 1 });
  expect([result.total, warnings]).toEqual([4_004, []]);
});

Deno.test("a relay that ignores live subscriptions is asked again now and then, and that is said", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  relay.ignoreWhen = (filters) => filters.some((filter) => filter.since !== undefined);
  await using home = await TestHome.create([relay], { feed: { timings: { check: 300 } } });
  await home.call("problem.list", {});
  relay.add(problemEvent(owner, { id: id(90), root: top, parents: [top] }));
  await eventually(() => home.session.store.count() === events.length + 1, "the event without live updates");
  const { warnings } = await home.call("problem.list", {});
  expect(warnings).toEqual([expect.stringMatching(/refuses live updates.*no answer for/)]);
  expect(await home.relay((relay) => relay.state === "failed")).toBe(false);
});

Deno.test("while one relay is still sending, an answer from the others says so", LOOSE, async () => {
  const { events, owner, top } = tree();
  const more = Array.from(
    { length: 40 },
    (_, n) => problemEvent(owner, { id: id(300 + n), root: top, parents: [top], at: T + 100 + n }),
  );
  await using good = TestRelay.start({ events });
  await using slow = TestRelay.start({ events: more, maxLimit: 5 });
  slow.delay = 150;
  await using home = await TestHome.create([good, slow]);
  for (let n = 0; n < 2; n++) {
    const { result, warnings } = await home.call("problem.list", {});
    expect(result.total).toBeLessThan(44);
    expect(warnings).toEqual([expect.stringMatching(/1 of 2 relays did not answer.*still sending/)]);
  }
});

Deno.test("more events than its limit while a live subscription was closed are read soon", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events, maxLimit: 10, statesLimit: true });
  await using home = await TestHome.create([relay], { feed: { timings: { retry: 600, maxRetry: 600 } } });
  await home.call("problem.list", {});
  await pause(1_200);
  relay.closeSubscriptions("");
  await pause(20);
  const now = Math.floor(Date.now() / 1000);
  for (let n = 0; n < 25; n++) {
    relay.add(problemEvent(owner, { id: id(200 + n), root: top, parents: [top], at: now - 100 + n }));
  }
  await eventually(() => home.session.store.count() === events.length + 25, "all of them", 10_000);
});

Deno.test("a refresh does not wait on when the connection drops", LOOSE, async () => {
  await using relay = TestRelay.start({ events: tree().events });
  const timings = { retry: 8_000, maxRetry: 8_000, deadline: 8_000, patience: 8_000 };
  await using home = await TestHome.create([relay], { feed: { timings } });
  await home.call("problem.list", {});
  await pause(1_200);
  const refreshed = home.call("problem.list", { refresh: true });
  await relay.goOffline();
  const { ms, warnings } = await refreshed;
  expect(ms).toBeLessThan(4_000);
  expect(warnings[0]).toContain("no relay answered");
});

Deno.test("not being able to note an oversized state is not the relay's fault", LOOSE, async () => {
  const { events, owner, top } = tree();
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.list", {});
  const disk = new DatabaseSync(home.paths.database);
  disk.exec("CREATE TRIGGER full BEFORE INSERT ON unread BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  disk.close();
  relay.add(rocketEvent(owner, { name: "Test", problem: top, tags: [["mission", "x".repeat(2_000_000)]] }));
  relay.add(problemEvent(owner, { id: id(91), root: top, parents: [top] }));
  await eventually(() => home.session.store.count() === events.length + 1, "the event after it");
  expect(await home.relay((relay) => relay.failures > 0)).toBe(false);
});

Deno.test("what no relay has is not found, and relays that did not answer are named", LOOSE, async () => {
  await using good = TestRelay.start({ events: tree().events });
  await using dead = TestRelay.start({ events: [] });
  await dead.goOffline();
  await using home = await TestHome.create([good, dead]);
  await expect(home.call("problem.context", { ref: "deadbeef" })).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: expect.stringMatching(new RegExp(`1 relay did not answer and may have it: ${dead.url}`)),
    data: { relays: [expect.stringContaining(dead.url)] },
  });
});

Deno.test(
  "a stranger's known problems open no reserve in a full cache, a named maintainer has one",
  LOOSE,
  async () => {
    const { events, owner, top } = tree();
    const [stranger, maintainer] = [testKey(), testKey()];
    await using relay = TestRelay.start({ events });
    await using home = await TestHome.create([relay], { feed: { maxEvents: 20 } });
    const below = { root: top, parents: [top] };
    relay.add(problemEvent(owner, { id: id(80), ...below, maintainers: [maintainer.pubkey] }));
    relay.add(problemEvent(stranger, { id: id(1000), ...below }));
    relay.add(problemEvent(stranger, { id: id(1001) }));
    await home.call("problem.list", {});
    await eventually(async () => (await home.session.feed.current()).state.problems.size === 7, "their problems");
    for (let n = 2; n < 40; n++) relay.add(problemEvent(stranger, { id: id(1000 + n), ...below }));
    await eventually(() => home.session.store.count() === 20, "a full cache");
    await pause(300);
    relay.add(problemEvent(maintainer, { id: id(81), ...below }));
    await eventually(() => home.session.store.count() === 21, "the maintainer's event");
    await pause(300);
    expect(home.session.store.count()).toBe(21);
  },
);
