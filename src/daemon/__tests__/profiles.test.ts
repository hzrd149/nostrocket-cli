import { expect } from "@std/expect";
import { npubEncode } from "applesauce-core/helpers/pointers";
import { profileRelays } from "../../config.ts";
import { problemEvent, profileEvent, type TestKey, testKey } from "../../testing/events.ts";
import { eventually, LOOSE, TestHome } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";

const NOW = Math.floor(Date.now() / 1000);
const npub = (key: TestKey) => npubEncode(key.pubkey);
/** How often a relay was asked for profiles. */
const asked = (relay: TestRelay) => relay.requests.filter(([filter]) => filter.kinds?.includes(0)).length;

/** The names of these people, in their order. */
async function names(home: TestHome, keys: TestKey[], ask?: "never" | "again") {
  const { result, warnings, ms } = await home.call("profile.names", { keys: keys.map(npub), ask });
  expect(warnings).toEqual([]);
  return { list: keys.map((key) => result.names[npub(key)]), ms };
}

Deno.test("names come from the newest valid profile on any relay, and only that one is kept", LOOSE, async () => {
  const [ann, bob, eve, dan] = [testKey(), testKey(), testKey(), testKey()];
  await using one = TestRelay.start({
    events: [
      profileEvent(ann, { name: "Ann" }, NOW - 50),
      profileEvent(bob, { name: "Bob" }, NOW - 50),
      profileEvent(bob, "{broken", NOW - 10),
      profileEvent(eve, { name: "Eve" }, NOW - 50),
      profileEvent(eve, { name: "Later" }, NOW + 100_000),
      { ...profileEvent(dan, { name: "Dan" }), content: '{"name":"Forged"}' },
    ],
  });
  await using two = TestRelay.start({ events: [profileEvent(ann, { name: "Ann II" }, NOW - 20)] });
  await using home = await TestHome.create([one, two]);
  expect((await names(home, [ann, bob, eve, dan])).list).toEqual(["Ann II", "Bob", "Eve", undefined]);
  expect(home.session.store.profileCount()).toBe(3);
  // A name that is taken back is gone.
  two.add(profileEvent(ann, { about: "nobody" }, NOW - 5));
  expect((await names(home, [ann])).list).toEqual(["Ann II"]);
  expect((await names(home, [ann], "again")).list).toEqual([undefined]);
  expect(home.session.store.profileCount()).toBe(3);
});

Deno.test("nobody is asked about twice, unless told to; `never` asks no relay", LOOSE, async () => {
  const [ann, nobody] = [testKey(), testKey()];
  await using relay = TestRelay.start({ events: [profileEvent(ann, { name: "Ann" })] });
  await using home = await TestHome.create([relay]);
  expect((await names(home, [ann, nobody], "never")).list).toEqual([undefined, undefined]);
  expect([relay.requests.length, relay.connections]).toEqual([0, 0]);
  await Promise.all([names(home, [ann, nobody]), names(home, [nobody, ann])]);
  const before = asked(relay);
  expect((await names(home, [ann, nobody])).list).toEqual(["Ann", undefined]);
  expect((await names(home, [nobody])).ms).toBeLessThan(100);
  expect(asked(relay)).toBe(before);
  await names(home, [nobody], "again");
  expect(asked(relay)).toBe(before + 1);
  // The name outlives the daemon, and is checked again without waiting for that.
  await home.restart();
  relay.hang = "req";
  const { list, ms } = await names(home, [ann]);
  expect([list, ms < 300]).toEqual([["Ann"], true]);
  await eventually(() => asked(relay) === before + 2, "the check in the background");
});

Deno.test("old profiles and misses are asked for again after their time", LOOSE, async () => {
  const [ann, bob] = [testKey(), testKey()];
  await using relay = TestRelay.start({ events: [profileEvent(ann, { name: "Ann" }, NOW - 50)] });
  await using home = await TestHome.create([relay], { profiles: { stale: 1_000, missing: 300 } });
  expect((await names(home, [ann, bob])).list).toEqual(["Ann", undefined]);
  relay.add(profileEvent(ann, { name: "Anna" }));
  relay.add(profileEvent(bob, { name: "Bob" }));
  await new Promise((resolve) => setTimeout(resolve, 350));
  // Bob is known to have had none, so the search for a new one holds up nobody.
  relay.delay = 200;
  const { list, ms } = await names(home, [ann, bob]);
  expect([list, ms < 150]).toEqual([["Ann", undefined], true]);
  await eventually(async () => (await names(home, [bob], "never")).list[0] === "Bob", "the new profile");
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect((await names(home, [ann])).list).toEqual(["Ann"]);
  await eventually(async () => (await names(home, [ann], "never")).list[0] === "Anna", "the newer name");
});

Deno.test("a silent relay delays one answer, briefly, and what it says later is used", LOOSE, async () => {
  const [ann, bob] = [testKey(), testKey()];
  await using relay = TestRelay.start({
    events: [profileEvent(ann, { name: "Ann" }), profileEvent(bob, { name: "Bob" })],
  });
  await using slow = TestRelay.start();
  slow.hang = "req";
  await using home = await TestHome.create([relay, slow], { profiles: { wait: 400, grace: 50 } });
  const found = await names(home, [ann]);
  expect([found.list, found.ms < 350]).toEqual([["Ann"], true]);
  relay.delay = 800;
  const late = await names(home, [bob]);
  expect(late.list).toEqual([undefined]);
  expect([late.ms >= 350, late.ms < 700]).toEqual([true, true]);
  expect((await names(home, [bob])).ms).toBeLessThan(100);
  await eventually(async () => (await names(home, [bob], "never")).list[0] === "Bob", "the late name");
});

Deno.test("profiles are not part of what is read: no count, no freshness, no watch event", LOOSE, async () => {
  const ann = testKey();
  const problem = problemEvent(ann, { id: "a".repeat(64), at: NOW - 100 });
  await using relay = TestRelay.start({ events: [problem, profileEvent(ann, { name: "Ann" })] });
  await using home = await TestHome.create([relay]);
  await names(home, [ann]);
  expect(home.session.store.count()).toBe(0);
  // Nothing but a profile is held, so there is still nothing to read.
  await expect(home.call("problem.list", { offline: true })).rejects.toThrow("Nothing was ever loaded");
  relay.refuseWhen = ([filter]) => filter.kinds?.includes(0) ? "blocked: no profiles" : undefined;
  const watch = home.watch({ since: NOW - 1_000, self: true });
  await watch.until(2);
  expect((await names(home, [testKey()], "again")).list).toEqual([undefined]);
  const { result, warnings } = await home.call("problem.list", {});
  expect([result.freshness.complete, result.freshness.gaps, warnings]).toEqual([true, undefined, []]);
  expect((await home.call("cache.status", {})).result.events).toBe(1);
  expect(watch.events.map(({ type }) => type)).toEqual(["problem", "ready"]);
  await home.restart();
  expect([home.session.store.count(), home.session.store.profileCount()]).toEqual([1, 1]);
});

Deno.test("bad keys are left out", LOOSE, async () => {
  await using relay = TestRelay.start();
  await using home = await TestHome.create([relay]);
  const keys = ["npub1x", "", 5, testKey().pubkey] as string[];
  expect((await home.call("profile.names", { keys })).result).toEqual({ names: {} });
  await expect(home.call("profile.names", {} as { keys: string[] })).rejects.toThrow("list of npubs");
  expect(relay.requests).toEqual([]);
});

Deno.test("only who uses the default relays has a profile relay asked too", () => {
  expect(profileRelays({}).length).toBe(1);
  expect(profileRelays({ extraRelays: ["wss://a.example"] }).length).toBe(1);
  expect(profileRelays({ relays: ["wss://a.example"] })).toEqual([]);
});
