import { expect } from "@std/expect";
import { NostrConnectProvider, PrivateKeySigner } from "applesauce-signers";
import { npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import type { WatchEvent } from "../../../rpc/types.ts";
import { actionEvent, problemAt, problemEvent, rocketEvent, testKey } from "../../../testing/events.ts";
import { eventually, LOOSE, TestHome } from "../../../testing/home.ts";
import { TestRelay } from "../../../testing/relay.ts";
import { createPool } from "../../pool.ts";
import { CursorTracker } from "../../../watch-cursor.ts";

const NOW = Math.floor(Date.now() / 1000);
const T = NOW - 10_000;
const hex = (start: string) => start.padEnd(64, "0");

function world() {
  const [owner, worker, stranger] = [testKey(), testKey(), testKey()];
  const top = problemAt(owner.pubkey, hex("a1"));
  const root = problemEvent(owner, { id: hex("a1"), title: "Root", status: "children", at: T });
  const base = { id: hex("b1"), title: "Leaf", root: top, parents: [top] };
  const leaf = problemEvent(owner, { ...base, at: T + 1 });
  const rocket = rocketEvent(owner, { name: "Test", problem: top, at: T });
  const at = problemAt(owner.pubkey, hex("b1"));
  const revise = (fields: { status?: string; title?: string; at?: number; previous?: string }, key = owner) =>
    problemEvent(key, { ...base, owner: owner.pubkey, previous: leaf.id, genesis: leaf.id, ...fields });
  return { owner, worker, stranger, top, base, root, leaf, rocket, at, revise, events: [root, leaf, rocket] };
}

const types = (events: WatchEvent[]) => events.map((event) => event.type);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

Deno.test("watch: every kind of event, live, once, and none for revisions without authority", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const watch = home.watch({});
  await watch.until(1);
  expect(types(watch.events)).toEqual(["ready"]);
  const step = async (event: ReturnType<typeof w.revise>) => {
    const { length } = watch.events;
    relay.add(event);
    await watch.until(length + 1);
    return watch.events.at(-1)! as Exclude<WatchEvent, { type: "ready" }>;
  };
  relay.add(w.revise({ status: "closed", title: "Hijacked", at: NOW + 1 }, w.stranger));
  const claim = await step(actionEvent(w.worker, w.at, w.leaf.id, { marker: "claim" }));
  expect(claim).toMatchObject({ type: "claim", state: "active", by: npubEncode(w.worker.pubkey) });
  const late = await step(actionEvent(w.stranger, w.at, w.leaf.id, { marker: "claim", at: NOW + 5 }));
  expect(late).toMatchObject({ type: "claim", state: "ineffective" });
  expect(await step(actionEvent(w.worker, w.at, w.leaf.id, { content: "hello" }))).toMatchObject({ type: "comment" });
  expect(await step(actionEvent(w.worker, w.at, w.leaf.id, { marker: "patched", content: "url" })))
    .toMatchObject({ type: "solution", content: "url" });
  const renamed = w.revise({ title: "Better", at: NOW + 1 });
  expect(await step(renamed)).toMatchObject({ type: "revision", changed: ["title"] });
  expect(await step(w.revise({ title: "Better", status: "closed", at: NOW + 2, previous: renamed.id })))
    .toMatchObject({ type: "status", from: "open", to: "closed", problem: { title: "Better", status: "closed" } });
  expect(await step(problemEvent(w.owner, { id: hex("c1"), title: "New", root: w.top, parents: [w.top] })))
    .toMatchObject({ type: "problem", problem: { title: "New" } });
  const request = w.worker.sign({
    kind: 1409,
    tags: [["problem", "text", "Work"], ["a", `31108:${w.owner.pubkey}:Test`], ["merits", "5"]],
  });
  expect(await step(request)).toMatchObject({ type: "merit-request", request: { merits: "5" } });
  expect(
    await step(w.owner.sign({
      kind: 1410,
      tags: [["a", `31108:${w.owner.pubkey}:Test`], ["request", request.id], ["vote", "ratify"]],
    })),
  ).toMatchObject({ type: "merit-vote", vote: "ratify", votepower: "0" });
  expect(await step(rocketEvent(w.owner, { name: "Test", problem: w.top, tags: [["mission", "Go"]] })))
    .toMatchObject({ type: "rocket", changed: ["mission"] });
  expect(await step(w.owner.sign({ kind: 5, created_at: NOW + 10, tags: [["a", w.at]] })))
    .toMatchObject({ type: "deleted", problem: { title: "Better" } });
  await pause(300);
  const ids = watch.events.flatMap((event) => event.type === "ready" ? [] : event.id);
  expect([ids.length, new Set(ids).size]).toEqual([11, 11]);
  watch.stop();
});

Deno.test("watch: a revision that gains authority later is reported then", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const watch = home.watch({});
  await watch.until(1);
  const appoint = problemEvent(w.owner, {
    ...w.base,
    maintainers: [w.owner.pubkey, w.worker.pubkey],
    previous: w.leaf.id,
    genesis: w.leaf.id,
    at: NOW,
  });
  relay.add(problemEvent(w.worker, {
    ...w.base,
    owner: w.owner.pubkey,
    status: "patched",
    maintainers: [w.owner.pubkey, w.worker.pubkey],
    previous: appoint.id,
    genesis: w.leaf.id,
    at: NOW + 1,
  }));
  await pause(500);
  expect(types(watch.events)).toEqual(["ready"]);
  relay.add(appoint);
  await watch.until(3);
  expect(types(watch.events)).toEqual(["ready", "revision", "status"]);
});

Deno.test("watch: filters by rocket, problem, type, and leaves out your own unless asked", LOOSE, async () => {
  const w = world();
  const other = problemEvent(w.stranger, { id: hex("e1"), title: "Other tree", at: NOW });
  const mine = actionEvent(w.worker, w.at, w.leaf.id, { content: "mine", at: NOW });
  const theirs = actionEvent(w.stranger, w.at, w.leaf.id, { content: "theirs", at: NOW });
  const onRoot = actionEvent(w.stranger, w.top, w.root.id, { content: "on the root", at: NOW });
  await using relay = TestRelay.start({ events: [...w.events, other, mine, theirs, onRoot] });
  await using home = await TestHome.create([relay], { key: nsecEncode(w.worker.secret) });
  await home.call("problem.list", {});
  const backlog = async (params: Parameters<typeof home.watch>[0]) => {
    const watch = home.watch({ since: NOW - 100, ...params });
    await eventually(() => watch.events.some((event) => event.type === "ready"), "ready");
    watch.stop();
    return watch.events.flatMap((event) =>
      event.type === "ready" ? [] : "content" in event ? event.content : event.type
    )
      .sort();
  };
  expect(await backlog({})).toEqual(["on the root", "problem", "theirs"]);
  expect(await backlog({ rocket: "Test" })).toEqual(["on the root", "theirs"]);
  expect(await backlog({ problem: "Leaf", self: true })).toEqual(["mine", "theirs"]);
  expect(await backlog({ types: ["problem"] })).toEqual(["problem"]);
  // The worker commented on Leaf, so replies there concern them; the root does not.
  expect(await backlog({ forMe: true })).toEqual(["theirs"]);
});

Deno.test("watch: --for-me gives reasons, and needs an identity", LOOSE, async () => {
  const w = world();
  const note = actionEvent(w.stranger, w.at, w.leaf.id, { at: NOW });
  await using relay = TestRelay.start({ events: [...w.events, note] });
  await using home = await TestHome.create([relay], { key: nsecEncode(w.owner.secret) });
  await home.call("problem.list", {});
  const [event] = await home.watch({ forMe: true, since: NOW - 10 }).until(1);
  expect(event).toMatchObject({ type: "comment", reasons: ["owner", "ancestor-owner"] });
  await using keyless = await TestHome.create([relay]);
  await expect(keyless.watch({ forMe: true }).until(1)).rejects.toMatchObject({ code: "NO_SIGNER" });
});

Deno.test("watch: resuming after a daemon restart loses and repeats nothing", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const tracker = new CursorTracker({ since: NOW - 2 });
  const seen: string[] = [];
  const collect = (events: WatchEvent[]) => {
    for (const event of events) {
      if (event.type === "ready" || !tracker.record(event.id, event.at)) continue;
      seen.push(event.id);
    }
  };
  const says = (content: string, at: number) => actionEvent(w.stranger, w.at, w.leaf.id, { content, at });
  const sent = [says("1", NOW), says("2", NOW + 1), says("3", NOW - 1), says("4", NOW + 2), says("5", NOW + 3)];
  const first = home.watch({ ...tracker.cursor });
  await first.until(1);
  relay.add(sent[0]);
  relay.add(sent[1]);
  await first.until(3);
  collect(first.events);
  await home.restart();
  // Published while the daemon was down, one of them dated before what was already delivered.
  relay.add(sent[2]);
  relay.add(sent[3]);
  const second = home.watch({ ...tracker.cursor });
  await eventually(() => second.events.some((event) => event.type === "ready"), "ready");
  expect(second.events.length).toBe(3);
  relay.add(sent[4]);
  await second.until(4);
  collect(second.events);
  expect(seen.length).toBe(5);
  expect(new Set(seen)).toEqual(new Set(sent.map((event) => event.id)));
});

Deno.test("watch: keeps trying while no relay answers", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  await relay.goOffline();
  const watch = home.watch({ since: T - 1 });
  await pause(500);
  expect(watch.events).toEqual([]);
  relay.goOnline();
  await watch.until(4);
  // The root and the rocket carry the same date, so their order depends on their random IDs.
  expect(types(watch.events).slice(0, 3).sort()).toEqual(["problem", "problem", "rocket"]);
  expect(types(watch.events)[3]).toBe("ready");
});

Deno.test("watch: a rocket picked among several speaks for its tree for as long as the watch runs", LOOSE, async () => {
  const w = world();
  const editor = testKey();
  const second = rocketEvent(w.owner, {
    name: "Second",
    problem: w.top,
    at: T,
    tags: [["p", editor.pubkey, "", "editor"]],
  });
  await using relay = TestRelay.start({ events: [...w.events, second] });
  await using home = await TestHome.create([relay]);
  const watch = home.watch({ rocket: "Second" });
  await watch.until(1);
  relay.add(w.revise({ status: "closed", at: NOW + 1 }, editor));
  await watch.until(2);
  expect(watch.events[1]).toMatchObject({ type: "status", to: "closed" });
});

Deno.test("watch: --for-me waits for a remote signer to say who it is", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  const pool = createPool();
  const provider = new NostrConnectProvider({
    relays: [relay.url],
    upstream: new PrivateKeySigner(w.owner.secret),
    bunkerSecret: "s",
    pool,
    onConnect: async () => {
      await pause(300);
      return true;
    },
  });
  await provider.start();
  try {
    await using home = await TestHome.create([relay], { key: await provider.getBunkerURI() });
    const watch = home.watch({ forMe: true });
    await watch.until(1);
    relay.add(actionEvent(w.stranger, w.at, w.leaf.id, { at: NOW + 1 }));
    await watch.until(2);
    expect(watch.events[1]).toMatchObject({ type: "comment", reasons: ["owner", "ancestor-owner"] });
  } finally {
    await provider.stop();
    pool.close();
  }
});

Deno.test(
  "watch: a change is unknown when no relay has the revision before it, and known when one does",
  LOOSE,
  async () => {
    const w = world();
    // Known by ID only: the usual questions for the problem are not answered with it.
    const second = w.revise({ title: "Second", at: NOW - 50 });
    const third = w.revise({ title: "Third", at: NOW - 40, previous: second.id });
    const orphan = w.revise({ title: "Fourth", at: NOW + 1, previous: hex("dead") });
    await using relay = TestRelay.start({ events: [...w.events, third] });
    await using home = await TestHome.create([relay]);
    const watch = home.watch({ since: NOW - 45 });
    await watch.until(2);
    expect(relay.requests.flat().some((filter) => filter.ids?.includes(second.id))).toBe(true);
    expect(watch.events[0]).toMatchObject({ type: "revision", changedUnknown: true });
    expect("changed" in watch.events[0]).toBe(false);
    relay.add(orphan);
    await watch.until(3);
    expect(watch.events[2]).toMatchObject({ id: orphan.id, type: "revision", changedUnknown: true });
    // The next watch finds it by its ID.
    await home.restart();
    relay.add(second);
    const again = home.watch({ since: NOW - 45 });
    await again.until(2);
    expect(again.events[0]).toMatchObject({ id: third.id, changed: ["title"] });
  },
);

Deno.test("watch: events of one second come in one order, whenever they arrived in it", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const live = home.watch({ since: NOW - 5 });
  await live.until(1);
  await pause(1_000 - Date.now() % 1_000 + 50);
  const at = Math.floor(Date.now() / 1000);
  const fresh = problemEvent(w.stranger, { id: hex("f1"), title: "Fresh", at });
  const about = Array.from(
    { length: 6 },
    (_, n) => actionEvent(w.worker, problemAt(w.stranger.pubkey, hex("f1")), fresh.id, { content: `${n}`, at }),
  );
  for (const event of [...about, fresh]) {
    relay.add(event);
    await pause(60);
  }
  await live.until(8);
  await home.restart();
  const later = home.watch({ since: NOW - 5 });
  await later.until(8);
  const ids = (events: WatchEvent[]) => events.flatMap((event) => event.type === "ready" ? [] : event.id);
  const expected = [fresh.id, ...about.map((event) => event.id).sort()];
  expect([ids(live.events), ids(later.events)]).toEqual([expected, expected]);
});

Deno.test(
  "watch: latest gives the newest events that pass the filters, oldest first, then what is new",
  LOOSE,
  async () => {
    const w = world();
    const says = Array.from(
      { length: 5 },
      (_, n) => actionEvent(w.worker, w.at, w.leaf.id, { content: `${n}`, at: T + 100 * n + 100 }),
    );
    await using relay = TestRelay.start({ events: [...w.events, ...says] });
    await using home = await TestHome.create([relay]);
    const watch = home.watch({ latest: 2 });
    await watch.until(3);
    expect(watch.events).toMatchObject([{ content: "3" }, { content: "4" }, { type: "ready" }]);
    relay.add(actionEvent(w.worker, w.at, w.leaf.id, { content: "old", at: T + 50 }));
    relay.add(actionEvent(w.worker, w.at, w.leaf.id, { content: "new" }));
    await watch.until(4);
    expect(watch.events.slice(3)).toMatchObject([{ content: "new" }]);
    expect(types(await home.watch({ latest: 5, types: ["problem"] }).until(3))).toEqual([
      "problem",
      "problem",
      "ready",
    ]);
    expect(types(await home.watch({ latest: 5, since: T + 450 }).until(2))).toEqual(["comment", "comment", "ready"]);
    await expect(home.watch({ latest: 0 }).until(1)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  },
);

Deno.test(
  "watch: a silent relay asked for a revision's predecessor does not hold up the news for long",
  LOOSE,
  async () => {
    const w = world();
    await using good = TestRelay.start({ events: w.events });
    await using silent = TestRelay.start({ events: w.events });
    await using home = await TestHome.create([good, silent], {
      feed: { timings: { patience: 8_000, silence: 9_000 } },
    });
    const watch = home.watch({ since: NOW - 5 });
    await watch.until(1);
    silent.ignoreWhen = (filters) => filters.some((filter) => filter.ids !== undefined);
    const began = Date.now();
    good.add(w.revise({ title: "Other", at: Math.floor(began / 1000), previous: hex("dead") }));
    await watch.until(2);
    expect(Date.now() - began).toBeLessThan(4_000);
  },
);

Deno.test("watch: latest fails when no relay can be read, rather than waiting", LOOSE, async () => {
  await using relay = TestRelay.start({ events: [] });
  await relay.goOffline();
  await using home = await TestHome.create([relay]);
  await expect(home.watch({ latest: 5 }).until(1)).rejects.toMatchObject({ code: "RELAYS_UNAVAILABLE" });
});
