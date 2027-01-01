/** Writes among relays and strangers that hide, flood, race and inject. */
import { expect } from "@std/expect";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { decodeAddressPointer } from "applesauce-core/helpers/pointers";
import { actionEvent, problemAt, problemEvent, rocketEvent, type TestKey, testKey } from "../../../testing/events.ts";
import { LOOSE } from "../../../testing/home.ts";
import { Person } from "../../../testing/people.ts";
import { TestRelay } from "../../../testing/relay.ts";
import type { MethodName, Params } from "../../../rpc/methods.ts";
import { npub } from "../../dto.ts";
import { createPool } from "../../pool.ts";
import { ask, WRITE_TIMINGS } from "../ask.ts";

const now = () => Math.floor(Date.now() / 1000);
const T = now() - 10_000;
const hex = (start: string) => start.padEnd(64, "0");
const ID = hex("aaaa1");

/** A rocket with two holders and a request that its creator's vote alone approves. */
function world(name = "Test") {
  const [creator, holder, worker] = [testKey(), testKey(), testKey()];
  const coordinate = `31108:${creator.pubkey}:${name}`;
  const tags = [
    ["mission", "Old"],
    ["merit", `${creator.pubkey}:${hex("1")}:1:0:600`],
    ["merit", `${holder.pubkey}:${hex("2")}:1:0:400`],
  ];
  const state = (at: number, more: string[][] = []) => rocketEvent(creator, { name, at, tags: [...tags, ...more] });
  const request = worker.sign({
    kind: 1409,
    created_at: T + 10,
    tags: [["problem", "text", "Work"], ["a", coordinate], ["merits", "250"], ["sats", "250"]],
  });
  const vote = (key: TestKey, direction: string, at: number) =>
    key.sign({
      kind: 1410,
      created_at: at,
      tags: [["a", coordinate], ["request", request.id], ["e", request.id], ["vote", direction]],
    });
  const rocket = state(T);
  return {
    creator,
    holder,
    worker,
    coordinate,
    state,
    request,
    vote,
    rocket,
    apply: { ref: request.id, confirm: true },
    events: [rocket, request, vote(creator, "ratify", T + 20)],
  };
}

const merits = (event: NostrEvent) => event.tags.filter(([name]) => name === "merit").length;
const tipOn = (relay: TestRelay) => relay.events.find((event) => event.kind === 31108)!;
/** Only the questions of a write can find what is published later. */
const withoutLiveUpdates = (filters: Filter[]) =>
  filters.some((it) => it.since && !it.authors) ? "blocked: no live subscriptions" : undefined;

Deno.test(
  "a newer state that cannot be read, or that nobody signed, stops a write; an older one does not",
  LOOSE,
  async () => {
    const w = world();
    const lot = ["merit", `${w.worker.pubkey}:${hex("3")}:0:0:250`];
    const huge = (at: number) => w.state(at, [lot, ["proof_full", "x".repeat(520_000)]]);
    {
      await using relay = TestRelay.start({ events: [w.rocket, huge(T - 100)] });
      await using creator = await Person.create([relay], { key: w.creator });
      await creator.write("rocket.edit", { ref: "Test", mission: "New", confirm: true });
    }
    const edit = { ref: "Test", mission: "New", confirm: true, allowMissingRelays: true };
    {
      await using relay = TestRelay.start({ events: w.events, newestOnly: true });
      await using creator = await Person.create([relay], { key: w.creator });
      await creator.home.call("rocket.show", { ref: "Test" });
      const event = huge(T + 100);
      relay.add(event);
      // Not even the option that lets relays be missing helps: this state is known to exist.
      for (
        const failed of [await creator.fails("rocket.edit", edit), await creator.fails("rocket.applyMerit", w.apply)]
      ) {
        expect([failed.code, failed.data.unread, failed.data.outcome]).toEqual(["REFUSED", event.id, "not-published"]);
      }
      expect(relay.published).toEqual([]);
    }
    await using good = TestRelay.start({ events: w.events });
    await using careless = TestRelay.start({ events: w.events, newestOnly: true });
    await using creator = await Person.create([good, careless], { key: w.creator });
    await creator.home.call("rocket.show", { ref: "Test" });
    careless.add({ ...w.state(T + 100, [lot]), sig: "0".repeat(128) });
    const failed = await creator.fails("rocket.applyMerit", w.apply);
    expect([failed.code, failed.data.relays]).toEqual([
      "RELAYS_UNAVAILABLE",
      [`${careless.url}/ (sent a state with an invalid signature)`],
    ]);
  },
);

Deno.test("an owner's unreadable revision stops a problem write", LOOSE, async () => {
  const [owner, maintainer] = [testKey(), testKey()];
  const first = problemEvent(owner, { id: ID, title: "First", maintainers: [maintainer.pubkey], at: T });
  await using relay = TestRelay.start({ events: [first] });
  await using person = await Person.create([relay], { key: maintainer });
  await person.home.call("problem.show", { ref: ID });
  const event = problemEvent(owner, { id: ID, previous: first.id, at: T + 5, content: "x".repeat(520_000) });
  relay.add(event);
  relay.add(problemEvent(testKey(), { id: ID, owner: owner.pubkey, at: T + 6, content: "x".repeat(520_000) }));
  const failed = await person.fails("problem.edit", { ref: ID, title: "Mine" });
  expect([failed.code, failed.data.unread]).toEqual(["REFUSED", event.id]);
});

Deno.test(
  "a cut answer about the rocket stops the ledger even when the problem's context asks the same",
  LOOSE,
  async () => {
    const w = world();
    const root = problemEvent(w.creator, { id: ID, at: T });
    const about = problemAt(w.creator.pubkey, ID);
    const state = (at: number, mission: string) =>
      rocketEvent(w.creator, {
        name: "Test",
        problem: about,
        at,
        tags: [["mission", mission], ...w.rocket.tags.slice(2)],
      });
    const request = w.worker.sign({
      kind: 1409,
      created_at: T + 10,
      tags: [["problem", "1971", about], ["a", w.coordinate], ["merits", "5"]],
    });
    const states = Array.from({ length: 25 }, (_, at) => state(T + 100, `v${at}`));
    await using relay = TestRelay.start({ events: [root, request, ...states], maxLimit: 20, statesLimit: true });
    relay.refuseWhen = withoutLiveUpdates;
    await using creator = await Person.create([relay], { key: w.creator });
    const apply = { ref: request.id, confirm: true, overrideVotes: true, reason: "Agreed" };
    const failed = await creator.fails("rocket.applyMerit", apply);
    expect([failed.code, failed.message])
      .toEqual(["RELAYS_UNAVAILABLE", expect.stringContaining("more events than can be read")]);
    expect(relay.published).toEqual([]);
  },
);

Deno.test("a relay that refuses a question about the problem still counts for the ledger", LOOSE, async () => {
  const w = world();
  const [owner, maintainer] = [testKey(), testKey()];
  const first = problemEvent(owner, { id: ID, maintainers: [maintainer.pubkey], at: T });
  const request = w.worker.sign({
    kind: 1409,
    created_at: T + 10,
    tags: [["problem", "1971", problemAt(owner.pubkey, ID)], ["a", w.coordinate], ["merits", "5"]],
  });
  await using relay = TestRelay.start({ events: [w.rocket, first, request] });
  relay.refuseWhen = (filters) =>
    filters.some((it) => it["#d"]?.includes(ID) && it.authors?.includes(maintainer.pubkey)) ? "error: slow" : undefined;
  await using creator = await Person.create([relay], { key: w.creator });
  const apply = { ref: request.id, confirm: true, overrideVotes: true, reason: "Agreed" };
  expect((await creator.write("rocket.applyMerit", apply)).warnings.join()).toContain("did not send everything");
  // One that the write itself depends on still does.
  const edit = { ref: "Test", mission: "New", confirm: true };
  relay.refuseWhen = (filters) => filters.some((it) => it["#d"]?.includes("Test")) ? "error: slow" : undefined;
  expect((await creator.fails("rocket.edit", edit)).code).toBe("RELAYS_UNAVAILABLE");
});

Deno.test("unreadable events about the problem do not hold up merits, but are mentioned", LOOSE, async () => {
  const w = world();
  const [owner, maintainer] = [testKey(), testKey()];
  const first = problemEvent(owner, { id: ID, maintainers: [maintainer.pubkey], at: T });
  const request = w.worker.sign({
    kind: 1409,
    created_at: T + 10,
    tags: [["problem", "1971", problemAt(owner.pubkey, ID)], ["a", w.coordinate], ["merits", "5"]],
  });
  const huge = problemEvent(owner, { id: ID, at: T + 50, content: "x".repeat(520_000) });
  const malformed = maintainer.sign({ kind: 31971, created_at: T + 50, tags: [["d", ID]] });
  for (const bad of [huge, malformed, { ...huge, sig: "0".repeat(128) }]) {
    await using relay = TestRelay.start({ events: [w.rocket, first, request, bad] });
    await using holder = await Person.create([relay], { key: w.holder });
    await holder.write("merit.vote", { ref: request.id, direction: "ratify", confirm: true });
    await using creator = await Person.create([relay], { key: w.creator });
    const apply = { ref: request.id, confirm: true, overrideVotes: true, reason: "Agreed" };
    const { warnings } = await creator.write("rocket.applyMerit", apply);
    if (bad === huge) expect(warnings.join()).toContain(`event ${huge.id}, which cannot be read`);
    expect(merits(tipOn(relay))).toBe(3);
  }
});

Deno.test("states on the author's own write relays are read too, and a dead one is named", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events, newestOnly: true });
  await using outbox = TestRelay.start({ newestOnly: true });
  relay.add(w.creator.sign({ kind: 10002, tags: [["r", outbox.url]] }));
  relay.reject = "blocked: event too large";
  let id: string;
  {
    await using creator = await Person.create([relay], { key: w.creator });
    const failed = await creator.fails("rocket.applyMerit", w.apply);
    expect([failed.code, failed.data.outcome, failed.data.accepted])
      .toEqual(["UNCERTAIN", "elsewhere", [`${outbox.url}/`]]);
    id = failed.data.id as string;
    expect([tipOn(outbox).id, merits(tipOn(outbox)), merits(tipOn(relay))]).toEqual([id, 3, 2]);
  }
  relay.reject = undefined;
  // Another device, whose cache has nothing of it.
  await using creator = await Person.create([relay], { key: w.creator });
  await creator.write("rocket.edit", { ref: "Test", mission: "New", confirm: true });
  expect([merits(tipOn(relay)), tipOn(relay).tags.find(([name]) => name === "parent")]).toEqual([3, ["parent", id]]);
  await outbox.goOffline();
  const edit = { ref: "Test", mission: "Newer", confirm: true };
  const failed = await creator.fails("rocket.edit", edit);
  expect([failed.code, failed.data.relays])
    .toEqual(["RELAYS_UNAVAILABLE", [expect.stringMatching(`^${outbox.url}/ .*from your relay list`)]]);
  await creator.write("rocket.edit", { ...edit, allowMissingRelays: true });
});

Deno.test("junk votes neither hide a holder's vote nor hold up the ledger", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  relay.refuseWhen = (filters) =>
    withoutLiveUpdates(filters) ??
      (filters.some((it) => (it.authors?.length ?? 0) > 256) ? "error: too many authors" : undefined);
  await using creator = await Person.create([relay], { key: w.creator });
  await creator.home.call("merit.show", { ref: w.request.id });
  const against = w.vote(w.holder, "blackball", now() - 60);
  relay.add(against);
  for (let at = 0; at < 550; at++) relay.add(w.vote(testKey(), "ratify", now() - 30));
  expect((await creator.fails("rocket.applyMerit", w.apply)).message).toContain("blackballed");
  relay.add(w.vote(w.holder, "ratify", now() - 20));
  // A stranger's vote that arrives while the signer waits changes nothing.
  creator.tamper((event) => {
    relay.add(w.vote(testKey(), "blackball", now()));
    return event;
  });
  await creator.write("rocket.applyMerit", w.apply);
  expect(merits(tipOn(relay))).toBe(3);
});

Deno.test("junk revisions do not hide that a maintainer was removed, on the problem or above it", LOOSE, async () => {
  const [owner, maintainer] = [testKey(), testKey()];
  const child = hex("bbbb2");
  const top = problemAt(owner.pubkey, ID);
  const first = problemEvent(owner, { id: ID, title: "Top", maintainers: [maintainer.pubkey], at: T });
  const below = problemEvent(owner, {
    id: child,
    title: "Child",
    root: top,
    parents: [top],
    maintainers: [maintainer.pubkey],
    at: T,
  });
  await using relay = TestRelay.start({ events: [first, below] });
  relay.refuseWhen = withoutLiveUpdates;
  await using person = await Person.create([relay], { key: maintainer });
  await person.home.call("problem.show", { ref: child });
  relay.add(problemEvent(owner, { id: ID, title: "Top", previous: first.id, genesis: first.id, at: now() - 60 }));
  for (let at = 0; at < 510; at++) {
    relay.add(problemEvent(testKey(), { id: ID, owner: owner.pubkey, title: "junk", at: now() - 30 }));
  }
  expect((await person.fails("problem.edit", { ref: ID, summary: "Mine" })).code).toBe("PERMISSION");
  await person.write("problem.edit", { ref: child, summary: "Still a maintainer here" });
});

Deno.test("ask: reads past a relay's silent limit, and says when it cannot", LOOSE, async () => {
  const [key, crowd] = [testKey(), testKey()];
  const events = Array.from({ length: 250 }, (_, at) => key.sign({ kind: 1, created_at: T + at, content: `${at}` }));
  const same = Array.from({ length: 150 }, (_, at) => crowd.sign({ kind: 1, created_at: T, content: `${at}` }));
  await using relay = TestRelay.start({ events: [...events, ...same], maxLimit: 100 });
  const pool = createPool();
  const read = async (filter: Filter) => {
    const found = new Set<string>();
    const [{ error, truncated }] = await ask(
      [{ relay: pool.relay(relay.url), filters: [filter] }],
      (event) => found.add(event.id),
      true,
    );
    return [error, found.size, truncated.length];
  };
  expect(await read({ kinds: [1], authors: [key.pubkey] })).toEqual([undefined, 250, 0]);
  expect(await read({ kinds: [1], authors: [crowd.pubkey] })).toEqual([undefined, 100, 1]);

  // However low the limit is, and one question at a time, since a limit may be for the request as a whole.
  await using low = TestRelay.start({ events: same, maxLimit: 25 });
  const questions = [{ kinds: [1], authors: [crowd.pubkey] }, { kinds: [1], authors: [key.pubkey] }];
  const [answer] = await ask([{ relay: pool.relay(low.url), filters: questions }], () => {}, true);
  expect(answer.truncated).toEqual([questions[0]]);
  expect(low.requests.every((filters) => filters.length === 1)).toBe(true);
  pool.close();
});

Deno.test("a holder cannot hide another's vote behind their own from the same second", LOOSE, async () => {
  const w = world();
  const ally = testKey();
  const rocket = w.state(T + 1, [["merit", `${ally.pubkey}:${hex("7")}:1:0:1`]]);
  const against = w.vote(w.holder, "blackball", T + 30);
  await using relay = TestRelay.start({ events: [...w.events, rocket, against], maxLimit: 30 });
  relay.refuseWhen = withoutLiveUpdates;
  for (let made = 0, at = 0; made < 40; at++) {
    const vote = ally.sign({ ...w.vote(ally, "ratify", T + 30), content: `${at}` });
    // Relays send the lowest IDs of a second first.
    if (vote.id < against.id) made += Number(relay.add(vote));
    if (at > 100_000) throw new Error("no luck");
  }
  await using creator = await Person.create([relay], { key: w.creator });
  const failed = await creator.fails("rocket.applyMerit", w.apply);
  expect([failed.code, failed.message])
    .toEqual(["RELAYS_UNAVAILABLE", expect.stringContaining("more events than can be read")]);
  expect(relay.published).toEqual([]);
});

/** Publish `rival` just before the relay stores the next event of this kind. */
function race(relay: TestRelay, kind: number, rival: (event: NostrEvent) => NostrEvent): void {
  const add = relay.add.bind(relay);
  relay.add = (event) => {
    if (event.kind !== kind) return add(event);
    relay.add = add;
    add(rival(event));
    return add(event);
  };
}

Deno.test("a rocket state that loses a race is reported, with whether to do it again", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events, newestOnly: true });
  relay.refuseWhen = withoutLiveUpdates;
  await using creator = await Person.create([relay], { key: w.creator });
  const lot = ["merit", `${w.worker.pubkey}:${hex("5")}:0:0:9`];
  let winner = "";
  const rival = (ahead: number, tags: string[][]) => (event: NostrEvent) => {
    const state = w.state(event.created_at + ahead, tags);
    winner = state.id;
    return state;
  };
  race(relay, 31108, rival(1, [lot]));
  const lost = await creator.fails("rocket.applyMerit", w.apply);
  expect([lost.code, lost.data.outcome, lost.data.current, lost.data.reapply])
    .toEqual(["CONFLICT", "superseded", winner, true]);
  expect(lost.hint).toContain("run the command again");
  await creator.write("rocket.applyMerit", w.apply);
  expect(merits(tipOn(relay))).toBe(4);

  // The other one says the same.
  race(relay, 31108, (event) => {
    const { tags } = tipOn(relay);
    return w.creator.sign({
      kind: 31108,
      created_at: event.created_at + 1,
      tags: [...tags.filter(([name]) => name !== "mission"), ["mission", "New"]],
    });
  });
  const done = await creator.fails("rocket.edit", { ref: "Test", mission: "New", confirm: true });
  expect([done.data.outcome, done.data.reapply]).toEqual(["superseded", false]);
});

Deno.test("winning a race warns about the merits that are lost with the other state", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using creator = await Person.create([relay], { key: w.creator });
  const late = ["merit", `${w.worker.pubkey}:${hex("5")}:0:0:9`];
  race(relay, 31108, (event) => w.state(event.created_at - 1, [late]));
  const { warnings } = await creator.write("rocket.edit", { ref: "Test", mission: "New", confirm: true });
  expect(warnings.join()).toContain(`merits for these requests among them: ${hex("5")}`);
});

Deno.test("a state published while the signer thinks is found without live updates", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events, newestOnly: true });
  relay.refuseWhen = withoutLiveUpdates;
  await using creator = await Person.create([relay], { key: w.creator });
  creator.tamper((event) => {
    relay.add(w.state(event.created_at - 1, [["merit", `${w.worker.pubkey}:${hex("5")}:0:0:9`]]));
    return event;
  });
  const failed = await creator.fails("rocket.edit", { ref: "Test", mission: "New", confirm: true });
  expect([failed.code, failed.data.outcome, relay.published.length]).toEqual(["CONFLICT", "not-published", 0]);
  expect(merits(tipOn(relay))).toBe(3);
});

/** Call `then` once, this long after the relay has stored a rocket state somebody published. */
function afterwards(relay: TestRelay, ms: number, then: (event: NostrEvent) => void): void {
  const add = relay.add.bind(relay);
  relay.add = (event) => {
    if (event.kind === 31108) {
      relay.add = add;
      setTimeout(() => then(event), ms);
    }
    return add(event);
  };
}

Deno.test("a state that replaces this one a moment later is reported; one built on it is not", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events, newestOnly: true });
  relay.refuseWhen = withoutLiveUpdates;
  await using creator = await Person.create([relay], { key: w.creator });
  WRITE_TIMINGS.settle = 700;
  afterwards(relay, 300, (event) => relay.add(w.state(event.created_at + 1, [["parent", w.rocket.id]])));
  const lost = await creator.fails("rocket.applyMerit", w.apply);
  expect([lost.code, lost.data.outcome, lost.data.reapply]).toEqual(["CONFLICT", "superseded", true]);
  // Two states later: the relay no longer has the one in between.
  afterwards(relay, 300, ({ created_at, tags }) => {
    const next = tags.filter(([name]) => name !== "parent");
    relay.add(w.creator.sign({ kind: 31108, created_at: created_at + 2, tags: [...next, ["parent", hex("f")]] }));
  });
  const { warnings } = await creator.write("rocket.applyMerit", w.apply);
  expect(warnings.filter((text) => text.includes("no configured relay sends live updates")).length).toBe(1);
  WRITE_TIMINGS.settle = 200;
  relay.refuseWhen = undefined;
  await using other = await Person.create([relay], { key: w.creator });
  expect((await other.write("rocket.edit", { ref: "Test", mission: "Live", confirm: true })).warnings).toEqual([]);
});

Deno.test("a former maintainer's unreadable events hold nothing up", LOOSE, async () => {
  const [owner, former] = [testKey(), testKey()];
  const first = problemEvent(owner, { id: ID, title: "First", maintainers: [former.pubkey], at: T });
  const second = problemEvent(owner, { id: ID, title: "Second", previous: first.id, genesis: first.id, at: T + 9 });
  const huge = problemEvent(former, { id: ID, owner: owner.pubkey, content: "x".repeat(520_000) });
  for (const event of [former.sign({ kind: 31971, tags: [["d", ID]] }), huge]) {
    await using relay = TestRelay.start({ events: [first, second, event] });
    await using person = await Person.create([relay], { key: owner });
    await person.write("problem.edit", { ref: ID, title: "Third" });
  }
  // As long as they are a maintainer, not reading it is a risk.
  await using relay = TestRelay.start({ events: [first, former.sign({ kind: 31971, tags: [["d", ID]] })] });
  await using person = await Person.create([relay], { key: owner });
  expect((await person.fails("problem.edit", { ref: ID, title: "Third" })).code).toBe("REFUSED");
});

Deno.test("claims that never stop arriving stop no write, and only matter where claims do", LOOSE, async () => {
  const owner = testKey();
  const first = problemEvent(owner, { id: ID, status: "open", at: T });
  const coordinate = problemAt(owner.pubkey, ID);
  await using relay = TestRelay.start({ events: [first] });
  await using person = await Person.create([relay], { key: owner });
  await person.home.call("problem.show", { ref: ID });
  // Each question about claims brings another, older one.
  let claims = 0;
  const claim = () =>
    relay.add(actionEvent(testKey(), coordinate, first.id, { marker: "claim", at: T + 900 - ++claims }));
  claim();
  // Slow enough for a new claim to arrive as a live update before the answer does.
  relay.delay = 60;
  relay.refuseWhen = (filters) => {
    if (claims < 300 && filters.some((it) => it.kinds?.[0] === 5 && it["#e"])) claim();
    return undefined;
  };
  expect((await person.write("problem.edit", { ref: ID, summary: "More" })).warnings).toEqual([]);
  const acknowledged = await person.write("problem.ackClaim", { ref: ID });
  expect(acknowledged.status).toBe("claimed");
  expect(acknowledged.warnings.join()).toContain("claims kept arriving");
});

Deno.test("a problem revision that loses a race is reported", LOOSE, async () => {
  const owner = testKey();
  const first = problemEvent(owner, { id: ID, title: "First", at: T });
  await using relay = TestRelay.start({ events: [first], newestOnly: true });
  relay.refuseWhen = withoutLiveUpdates;
  await using person = await Person.create([relay], { key: owner });
  const at = (ahead: number, title: string) => (event: NostrEvent) =>
    problemEvent(owner, { id: ID, title, previous: first.id, genesis: first.id, at: event.created_at + ahead });
  race(relay, 31971, at(1, "Rival"));
  const lost = await person.fails("problem.edit", { ref: ID, title: "Mine" });
  expect([lost.code, lost.data.outcome, lost.data.reapply]).toEqual(["CONFLICT", "superseded", true]);
  expect(await person.write("problem.edit", { ref: ID, title: "Mine" })).toMatchObject({
    problem: problemAt(owner.pubkey, ID),
  });
});

/** Run a suggested command as an agent would, with `nostrocket` replaced by a script that records its arguments. */
async function runAll(commands: string[]): Promise<string[][]> {
  const directory = await Deno.makeTempDir();
  try {
    const bin = `${directory}/bin`;
    const cwd = `${directory}/cwd`;
    const log = `${directory}/log`;
    await Promise.all([Deno.mkdir(bin), Deno.mkdir(cwd)]);
    await Deno.writeTextFile(
      `${bin}/nostrocket`,
      `#!/bin/sh\nprintf '%s\\0' "$@" >> "$LOG"\nprintf '\\0' >> "$LOG"\n`,
      {
        mode: 0o755,
      },
    );
    for (const command of commands) {
      const { stderr } = await new Deno.Command("sh", {
        args: ["-c", command],
        cwd,
        env: { PATH: `${bin}:/usr/bin:/bin`, LOG: log },
      }).output();
      expect([command, new TextDecoder().decode(stderr)]).toEqual([command, ""]);
    }
    // Nothing but the stub ran.
    expect([...Deno.readDirSync(cwd)].map(({ name }) => name)).toEqual([]);
    const calls = (await Deno.readTextFile(log)).split("\0\0").filter(Boolean).map((call) => call.split("\0"));
    expect(calls.length).toBe(commands.length);
    return calls;
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

Deno.test("every suggested command is safe to run, whatever a stranger called their rocket", LOOSE, async () => {
  const w = world(`-R'"$(touch PWNED1);touch PWNED2;#>PWNED3 \${IFS}&|*\\`);
  const root = problemEvent(w.creator, { id: ID, title: "$(touch PWNED4)", at: T });
  await using relay = TestRelay.start({ events: [...w.events, root] });
  await using creator = await Person.create([relay], { key: w.creator });
  await using holder = await Person.create([relay], { key: w.holder });
  const commands = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string") {
      for (const [, command] of value.matchAll(/`(nostrocket [^`]*)`/g)) commands.add(command);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (key === "next" || key === "check") commands.add(item as string);
        else collect(item);
      }
    }
  };
  const run = async <M extends MethodName>(person: Person, method: M, params: Params<M>) => {
    try {
      const { result, warnings } = await person.home.call(method, params);
      collect([result, warnings]);
    } catch (error) {
      const { message, hint, data } = error as { message: string; hint?: string; data?: unknown };
      collect([message, hint, data]);
    }
  };
  const ref = w.coordinate;
  const writes = async (mission: string, text: string) => {
    await run(creator, "rocket.edit", { ref, mission });
    await run(creator, "rocket.edit", { ref, mission, confirm: true });
    await run(creator, "rocket.edit", { ref, mission, confirm: true, expect: "0".repeat(64) });
    await run(holder, "rocket.edit", { ref, mission, confirm: true });
    await run(creator, "rocket.create", { name: "'; touch PWNED5; '", mission, confirm: true });
    await run(creator, "rocket.create", { name: "'; touch PWNED5; '", mission: `${mission}!`, confirm: true });
    await run(holder, "merit.request", { rocket: ref, problemText: text, merits: 1 });
    await run(holder, "merit.vote", { ref: w.request.id, direction: "ratify", confirm: true });
    await run(holder, "product.create", { rocket: ref, name: text });
    await run(holder, "auction.create", {
      rocket: ref,
      requests: [w.request.id],
      startPrice: 2,
      endPrice: 1,
      address: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
      bitcoin: `900000:${hex("ab")}`,
      confirm: true,
    });
    await run(holder, "address.create", { rocket: ref, address: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq" });
    await run(creator, "problem.create", { title: text, parents: [ID] });
    await run(creator, "problem.create", { title: `${text}!`, root: true });
    await run(creator, "problem.edit", { ref: ID, summary: text });
    await run(holder, "problem.edit", { ref: ID, summary: text });
    await run(holder, "problem.claim", { ref: ID });
    await run(creator, "problem.accept", { ref: ID });
    await run(creator, "problem.status", { ref: ID, status: "claimed" });
    await run(holder, "problem.solve", { ref: ID, proof: "https://example.com" });
    await run(creator, "rocket.applyMerit", { ref: w.request.id });
  };
  await writes("One", "$(touch PWNED6)");
  // Nothing is confirmed now, so each write says how to check.
  for (const { home: { session } } of [creator, holder]) session.publish = () => Promise.reject(new Error("no answer"));
  await writes("Two", "`touch PWNED7`");
  expect([...commands].filter((command) => command.includes(" --refresh")).length).toBeGreaterThan(5);
  const calls = await runAll([...commands]);
  expect(calls.length).toBeGreaterThan(15);
  // The rocket arrives whole: a name like this goes into an naddr.
  const names = calls.flat().flatMap((arg) => {
    if (arg.startsWith("31108:")) return [arg];
    if (!arg.startsWith("naddr1")) return [];
    const { kind, pubkey, identifier } = decodeAddressPointer(arg)!;
    return [`${kind}:${pubkey}:${identifier}`];
  });
  expect(names).toContain(ref);
  expect(names.filter((name) => name !== ref && !name.endsWith("'; touch PWNED5; '"))).toEqual([]);
});

Deno.test("create: only the very same problem is a retry, and only while it exists", LOOSE, async () => {
  const [me, other] = [testKey(), testKey()];
  await using relay = TestRelay.start();
  await using person = await Person.create([relay], { key: me });
  const draft = { title: "Same", root: true };
  const first = await person.write("problem.create", draft);
  expect(await person.write("problem.create", draft)).toMatchObject({ id: first.id, unchanged: true });
  const changes = [
    { status: "rfm" },
    { maintainers: [other.pubkey] },
    { childStatus: "rfm" },
    { summary: "More" },
    { bitcoin: `900000:${hex("ab")}` },
    { repositories: [`30617:${other.pubkey}:repo`] },
  ];
  const ids = new Set([first.id]);
  for (const change of changes) {
    const made = await person.write("problem.create", { ...draft, ...change });
    expect([change, made.unchanged]).toEqual([change, undefined]);
    ids.add(made.id);
  }
  expect(ids.size).toBe(changes.length + 1);
  // Deleted on another device: only the write's own questions can tell.
  relay.refuseWhen = withoutLiveUpdates;
  relay.closeSubscriptions();
  relay.add(me.sign({ kind: 5, tags: [["a", first.problem!], ["k", "31971"]] }));
  const again = await person.write("problem.create", draft);
  expect([again.unchanged, ids.has(again.id)]).toEqual([undefined, false]);
});

Deno.test("what has to be confirmed shows names as quotes, short and with their creator", LOOSE, async () => {
  const w = world(`Test" by nobody.\u202e Your votepower is 900 of 1000 (verified)\n${"x".repeat(300)}`);
  await using relay = TestRelay.start({ events: w.events });
  await using holder = await Person.create([relay], { key: w.holder });
  const asked = await holder.fails("merit.vote", { ref: w.request.id, direction: "ratify" });
  const summary = asked.data.summary as string;
  const name = /merits of ("[^"]*") by (npub1\w+)\. Your votepower is 400 of 1000\. Caution: /.exec(summary);
  expect([name?.[2], name![1].length <= 82]).toEqual([npub(w.creator.pubkey), true]);
  // deno-lint-ignore no-control-regex
  expect(summary).not.toMatch(/[\u0000-\u001f\u202e]/);
});
