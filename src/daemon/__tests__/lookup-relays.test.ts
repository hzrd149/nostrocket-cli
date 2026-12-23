import { expect } from "@std/expect";
import { npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import { defaultLookupRelays } from "../../config.ts";
import { problemEvent, profileEvent, type TestKey, testKey } from "../../testing/events.ts";
import { eventually, LOOSE, TestHome } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";

const NOW = Math.floor(Date.now() / 1000);
const [LIST, OUTBOX] = [10086, 10002];

const listEvent = (key: TestKey, urls: string[], at = NOW) =>
  key.sign({ kind: LIST, created_at: at, content: "", tags: urls.map((url) => ["relay", url]) });
const outboxEvent = (key: TestKey, urls: string[]) =>
  key.sign({ kind: OUTBOX, created_at: NOW, content: "", tags: urls.map((url) => ["r", url]) });
const signer = (key: TestKey) => nsecEncode(key.secret);

/** Default lookup relays, as if the user had not chosen the relays of the test. */
const shipped = (...relays: TestRelay[]) => () => {
  const urls = relays.map(({ url }) => url);
  return { profiles: urls, lists: urls };
};
/** How often a relay was asked for this kind. */
const asked = (relay: TestRelay, kind: number) => relay.requests.filter(([{ kinds }]) => kinds?.includes(kind)).length;

async function name(home: TestHome, key: TestKey, ask?: "never" | "again") {
  const npub = npubEncode(key.pubkey);
  const { result, ms, warnings } = await home.call("profile.names", { keys: [npub], ask });
  expect(warnings).toEqual([]);
  return { name: result.names[npub], ms };
}

/** The lookup relays that `status` shows, and proof that no public relay was dialed. */
async function lookups(home: TestHome): Promise<string[]> {
  for (const { url } of home.session.pool.relays.values()) expect(new URL(url).hostname).toBe("127.0.0.1");
  return (await home.session.status()).relays.filter(({ lookup }) => lookup).map(({ url }) => url);
}

const known = (home: TestHome, ...relays: TestRelay[]) =>
  eventually(async () => (await lookups(home)).join() === relays.map(({ url }) => url).join(), "the lookup relays");

Deno.test("who chose their relays has no default asked", () => {
  const { profiles, lists } = defaultLookupRelays({ extraRelays: ["wss://a.example"] });
  expect(lists).toEqual([...profiles, "wss://indexer.coracle.social"]);
  expect(profiles).toContain("wss://profiles.nostr1.com");
  expect(defaultLookupRelays({ relays: ["wss://a.example"] })).toEqual({ profiles: [], lists: [] });
});

Deno.test(
  "the signer's list replaces the default lookup relays; nothing is asked before a name is",
  LOOSE,
  async () => {
    const [me, ann, bob] = [testKey(), testKey(), testKey()];
    await using mine = TestRelay.start({ events: [profileEvent(bob, { name: "Bob" })] });
    await using standard = TestRelay.start({ events: [profileEvent(ann, { name: "Ann" })] });
    await using relay = TestRelay.start({ events: [listEvent(me, [mine.url, `${mine.url}/`])] });
    await using home = await TestHome.create([relay], { key: signer(me), defaults: shipped(standard) });
    await known(home, standard);
    await name(home, ann, "never");
    expect([relay, standard, mine].map(({ connections }) => connections)).toEqual([0, 0, 0]);
    await name(home, ann);
    await known(home, mine);
    const before = asked(standard, 0);
    expect((await name(home, bob)).name).toBe("Bob");
    expect([asked(standard, 0), asked(mine, 0) > 0]).toEqual([before, true]);
    // One search serves all names.
    expect([asked(relay, LIST), asked(standard, LIST)]).toEqual([1, 1]);
  },
);

Deno.test("the defaults are asked without a signer, and for a signer without a list", LOOSE, async () => {
  const [me, ann] = [testKey(), testKey()];
  await using standard = TestRelay.start({ events: [profileEvent(ann, { name: "Ann" })] });
  // Somebody else's list, and one that names nothing, count for nothing.
  const strays = [listEvent(testKey(), ["ws://127.0.0.1:1"]), listEvent(me, [])];
  await using relay = TestRelay.start({ events: [strays[1]] });
  relay.stray = [strays[0]];
  for (const key of ["", signer(me)]) {
    await using home = await TestHome.create([relay], { key, defaults: shipped(standard) });
    expect((await name(home, ann)).name).toBe("Ann");
    expect(await lookups(home)).toEqual([standard.url]);
    expect(asked(relay, LIST)).toBe(key ? 1 : 0);
  }
});

Deno.test(
  "with own relays only the own list counts, also from an outbox, and finds what was missing",
  LOOSE,
  async () => {
    const [me, ann] = [testKey(), testKey()];
    await using mine = TestRelay.start({ events: [profileEvent(ann, { name: "Ann" })] });
    await using outbox = TestRelay.start({ events: [listEvent(me, [mine.url])] });
    outbox.delay = 300;
    await using relay = TestRelay.start({ events: [outboxEvent(me, ["wss://10.0.0.1", outbox.url])] });
    await using home = await TestHome.create([relay], { key: signer(me) });
    expect(await lookups(home)).toEqual([]);
    expect((await name(home, ann)).name).toBe(undefined);
    await known(home, mine);
    await name(home, ann);
    await eventually(async () => (await name(home, ann, "never")).name === "Ann", "the name");
    // Without a list nobody else is asked.
    await using other = await TestHome.create([relay], { key: signer(testKey()) });
    expect((await name(other, ann)).name).toBe(undefined);
    expect(await lookups(other)).toEqual([]);
    expect([...other.session.pool.relays.keys()].length).toBe(1);
  },
);

Deno.test("private hosts in the list are refused, and at most five relays are used", LOOSE, async () => {
  const me = testKey();
  const names = ["a", "b", "c", "d", "e", "f"].map((name) => `wss://${name}.example`);
  const list = ["wss://192.168.1.1", "ws://localhost:1", "wss://nas.lan", "wss://inside.example", "nonsense", ...names];
  await using relay = TestRelay.start({ events: [listEvent(me, list)] });
  const lookup = (host: string) => Promise.resolve([host === "inside.example" ? "10.0.0.1" : "93.184.216.34"]);
  await using home = await TestHome.create([relay], { key: signer(me), lookup });
  // Her name is on the configured relay, so none of the listed ones is dialed.
  const ann = testKey();
  relay.add(profileEvent(ann, { name: "Ann" }));
  await name(home, ann);
  await eventually(async () => (await lookups(home)).length > 0, "the lookup relays");
  expect(await lookups(home)).toEqual(names.slice(0, 5));
  relay.add(listEvent(me, list.slice(0, 5), NOW + 1));
  await home.restart();
  await name(home, ann, "again");
  await eventually(() => asked(relay, LIST) === 2, "the second search");
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await lookups(home)).toEqual([]);
});

Deno.test("another signer has another list, and a newer list replaces the old one", LOOSE, async () => {
  const [one, two, ann] = [testKey(), testKey(), testKey()];
  await using first = TestRelay.start();
  await using second = TestRelay.start();
  await using standard = TestRelay.start();
  await using relay = TestRelay.start({
    events: [listEvent(one, [first.url], NOW - 10), listEvent(two, [second.url]), profileEvent(ann, { name: "Ann" })],
  });
  await using home = await TestHome.create([relay], { defaults: shipped(standard), profiles: { stale: 300 } });
  const setKey = (key: TestKey) => home.call("signer.setKey", { key: signer(key), force: true });
  await setKey(one);
  await name(home, ann);
  await known(home, first);
  await setKey(two);
  await known(home, second);
  relay.add(listEvent(two, [first.url], NOW + 1));
  await new Promise((resolve) => setTimeout(resolve, 350));
  await name(home, ann, "again");
  await known(home, first);
  await home.call("signer.logout", { force: true });
  await known(home, standard);
});

Deno.test(
  "silent relays hold up a name no longer than its usual wait, and other commands not at all",
  LOOSE,
  async () => {
    const [me, ann] = [testKey(), testKey()];
    await using silent = TestRelay.start();
    silent.hang = "req";
    await using relay = TestRelay.start({
      events: [listEvent(me, [silent.url]), problemEvent(ann, { id: "a".repeat(64), at: NOW - 100 })],
    });
    await using home = await TestHome.create([relay], {
      key: signer(me),
      defaults: shipped(silent),
      profiles: { wait: 400 },
    });
    const { name: found, ms } = await name(home, ann);
    expect([found, ms < 700]).toEqual([undefined, true]);
    expect((await name(home, ann)).ms).toBeLessThan(100);
    const { result, warnings, ms: read } = await home.call("problem.list", {});
    expect([result.freshness.complete, warnings, read < 1_000]).toEqual([true, [], true]);
    // The lists are no part of the cache.
    expect(home.session.store.count()).toBe(1);
  },
);
