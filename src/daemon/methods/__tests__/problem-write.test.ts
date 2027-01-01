import { nprofileEncode } from "applesauce-core/helpers/pointers";
import { expect } from "@std/expect";
import { DatabaseSync } from "node:sqlite";
import {
  problemAt,
  problemEvent,
  type ProblemFields,
  rocketEvent,
  type TestKey,
  testKey,
} from "../../../testing/events.ts";
import { eventually, LOOSE } from "../../../testing/home.ts";
import { expectHead, Person } from "../../../testing/people.ts";
import { TestRelay } from "../../../testing/relay.ts";
import { npub } from "../../dto.ts";

const NOW = Math.floor(Date.now() / 1000);
const T = NOW - 10_000;
const hex = (start: string) => start.padEnd(64, "0");

/** Root ┬ Open ─ (nothing) ; Request (rfm) ; Other (open). All by `owner`, with `maintainer` on Open and Request. */
function world() {
  const [owner, maintainer] = [testKey(), testKey()];
  const at = (id: string) => problemAt(owner.pubkey, hex(id));
  const root = problemEvent(owner, { id: hex("aaaa1"), title: "Root", status: "children", at: T });
  const add = (id: string, fields: Partial<ProblemFields>, key: TestKey = owner) =>
    problemEvent(key, {
      id: hex(id),
      root: at("aaaa1"),
      parents: [at("aaaa1")],
      at: T + 1,
      tags: [["E", root.id, "", owner.pubkey], ["x-unknown", "kept", "as is"]],
      ...fields,
    });
  const open = add("bbbb1", { title: "Open", maintainers: [owner.pubkey, maintainer.pubkey], content: "Text" });
  const request = add("bbbb2", { title: "Request", status: "rfm", maintainers: [owner.pubkey, maintainer.pubkey] });
  const other = add("bbbb3", { title: "Other" });
  return { owner, maintainer, at, add, root, open, request, other, events: [root, open, request, other] };
}

Deno.test("claim, solve, comment, accept: each lands, links to the head and is what readers see", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using worker = await Person.create([relay]);
  await using maintainer = await Person.create([relay], { key: w.maintainer });
  const problem = w.at("bbbb1");

  const plan = `    code block\n\n**Review** @${npub(w.maintainer.pubkey)}  \nnext line\n`;
  const claim = await worker.write("problem.claim", { ref: "bbbb1", text: plan });
  expect(relay.published.at(-1)!.content).toBe(plan);
  expect(relay.published.at(-1)!.tags.filter(([name]) => name === "p")).toEqual([["p", w.owner.pubkey, ""]]);
  expect(claim).toMatchObject({ problem, status: "open", relays: { accepted: [`${relay.url}/`], failed: [] } });
  expect(claim.expiresAt! - NOW).toBeGreaterThan(86_000);
  expect(claim.next).toContain(`problem solve ${hex("bbbb1")}`);
  expect(relay.events[0].kind).toBe(1418);
  // Again is safe; by somebody else it is refused with the holder.
  expect(await worker.write("problem.claim", { ref: "bbbb1" })).toMatchObject({ id: claim.id, unchanged: true });
  const taken = await maintainer.fails("problem.claim", { ref: "bbbb1" });
  expect([taken.code, taken.data.claim]).toEqual(["CONFLICT", {
    id: claim.id,
    by: npub(worker.key.pubkey),
    expiresAt: claim.expiresAt,
  }]);

  const proof = "https://example.com/pull/1";
  expect((await worker.fails("problem.solve", { ref: "bbbb1", proof: "http://example.com" })).code).toBe("BAD_REQUEST");
  const solution = await worker.write("problem.solve", { ref: "bbbb1", proof, text: "Fixed it" });
  expect(await worker.write("problem.solve", { ref: "bbbb1", proof, text: "Fixed it" }))
    .toMatchObject({ id: solution.id, unchanged: true });

  expect(relay.published.at(-1)).toMatchObject({ kind: 1419, content: "Fixed it" });
  expect(relay.published.at(-1)!.tags).toContainEqual(["r", proof]);
  const who = npub(w.maintainer.pubkey);
  const other = testKey().pubkey;
  const profile = nprofileEncode({ pubkey: other, relays: ["wss://relay.example.com"] });
  const text = `See @${who} nostr:${who} nostr:${profile} #Review https://example.com/picture.png`;
  const comment = await worker.write("problem.comment", { ref: "bbbb1", text });
  const sent = relay.published.at(-1)!;
  expect(sent.kind).toBe(1111);
  expect(sent.content).toBe(text.replace("@", "nostr:"));
  expect(sent.tags.filter(([name, key]) => name === "p" && key === w.maintainer.pubkey)).toHaveLength(1);
  expect(sent.tags.some(([name, key]) => name === "p" && key === other)).toBe(true);
  expect(sent.tags).toContainEqual(["t", "review"]);
  expect(await worker.write("problem.comment", { ref: "bbbb1", text }))
    .toMatchObject({ id: comment.id, unchanged: true });
  expect(relay.published.length).toBe(3);

  const denied = await worker.fails("problem.accept", { ref: "bbbb1" });
  expect([denied.code, denied.hint]).toEqual([
    "PERMISSION",
    `\`nostrocket context ${hex("bbbb1")}\` shows what this key may do.`,
  ]);
  const accepted = await maintainer.write("problem.accept", { ref: "bbbb1" });
  expect(accepted).toMatchObject({ status: "closed", changed: ["status", "solutions"] });
  expect(await maintainer.write("problem.accept", { ref: "bbbb1" })).toMatchObject({
    id: accepted.id,
    unchanged: true,
  });
  const event = relay.events.find((item) => item.id === accepted.id)!;
  expect(event.tags).toContainEqual(["patch", solution.id, worker.key.pubkey]);
  expect(event.tags).toContainEqual(["x-unknown", "kept", "as is"]);
  expect(event.tags).toContainEqual(["e", w.open.id, "", "previous", w.owner.pubkey]);
  await expectHead([relay], problem, accepted.id);

  const late = await worker.fails("problem.solve", { ref: "bbbb1", proof: `${proof}2` });
  expect(late.code).toBe("INVALID_TRANSITION");
});

Deno.test(
  "create: a child inherits its tree and owners; a root starts one; a retry creates nothing",
  LOOSE,
  async () => {
    const w = world();
    await using relay = TestRelay.start({ events: w.events });
    await using person = await Person.create([relay]);
    const params = { title: "New one", description: "Why\n\nHow", parents: ["bbbb1", "bbbb3"] };
    const child = await person.write("problem.create", params);
    await expectHead([relay], child.problem!, child.id);
    const event = relay.events.find((item) => item.id === child.id)!;
    expect(event.tags).toContainEqual(["A", w.at("aaaa1"), ""]);
    expect(event.tags).toContainEqual(["p", w.owner.pubkey, "", "maintainer"]);
    expect(child.note).toContain("no say over the parent");
    expect(await person.write("problem.create", params)).toMatchObject({ id: child.id, unchanged: true });

    const root = await person.write("problem.create", { title: "Top", root: true, status: "children" });
    await expectHead([relay], root.problem!, root.id);
    expect((await person.fails("problem.create", { title: "Where" })).hint).toContain("--parent");
    expect((await person.fails("problem.create", { title: "x", root: true, status: "claimed" })).code).toBe(
      "BAD_REQUEST",
    );
    expect((await person.fails("problem.create", { title: "x", parents: ["feed1234"] })).code).toBe("NOT_FOUND");
    expect((await person.fails("problem.create", { title: "ä".repeat(141), root: true })).message).toContain("141");
    const dense = await person.fails("problem.create", {
      title: "x",
      root: true,
      description: `ok\n\n${"b".repeat(561)}`,
    });
    expect(dense.message).toContain("paragraph 2 has 561 characters; the limit is 560");
    expect(relay.published.length).toBe(2);
  },
);

Deno.test("edit, status, move and maintainers revise the head and nothing else", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using owner = await Person.create([relay], { key: w.owner });
  const ref = "bbbb1";
  const problem = w.at(ref);

  const edited = await owner.write("problem.edit", { ref, title: "Opened", summary: "Short", expect: w.open.id });
  expect(edited.changed).toEqual(["title", "summary"]);
  await expectHead([relay], problem, edited.id);
  // The same command again finds its own revision, even with the old --expect.
  expect(await owner.write("problem.edit", { ref, title: "Opened", summary: "Short", expect: w.open.id }))
    .toMatchObject({ id: edited.id, unchanged: true });
  const stale = await owner.fails("problem.edit", { ref, title: "Else", expect: w.open.id.slice(0, 12) });
  expect([stale.code, stale.data.current]).toEqual(["CONFLICT", edited.id]);

  const added = testKey();
  const more = await owner.write("problem.maintainers", { ref, add: [npub(added.pubkey)] });
  expect(more.changed).toEqual(["maintainers"]);
  const less = await owner.write("problem.maintainers", { ref, remove: [added.pubkey] });
  await expectHead([relay], problem, less.id);
  expect((await owner.fails("problem.maintainers", { ref, remove: [w.owner.pubkey] })).code).toBe("BAD_REQUEST");
  await using maintainer = await Person.create([relay], { key: w.maintainer });
  expect((await maintainer.fails("problem.maintainers", { ref, add: [added.pubkey] })).code).toBe("PERMISSION");

  const moved = await owner.write("problem.move", { ref, parents: ["bbbb3"] });
  expect(moved.changed).toEqual(["parents"]);
  await expectHead([relay], problem, moved.id);
  const loop = await owner.fails("problem.move", { ref: "bbbb3", parents: [ref] });
  expect([loop.code, loop.message]).toEqual(["BAD_REQUEST", expect.stringContaining("cycle")]);

  const split = await maintainer.write("problem.status", { ref, status: "children" });
  await expectHead([relay], problem, split.id);
  const invalid = await maintainer.fails("problem.status", { ref, status: "draft" });
  expect([invalid.code, invalid.data.valid]).toEqual(["INVALID_TRANSITION", ["open", "closed"]]);
  expect((await maintainer.fails("problem.status", { ref, status: "patched" })).code).toBe("NOT_FOUND");
  expect((await maintainer.fails("problem.status", { ref: "bbbb2", status: "claimed" })).hint).toContain("ack-claim");
  const closed = await maintainer.write("problem.status", { ref, status: "closed" });
  await expectHead([relay], problem, closed.id);
  const last = relay.events.find((item) => item.id === closed.id)!;
  expect(last.tags).toContainEqual(["x-unknown", "kept", "as is"]);
  expect(last.content).toBe("Text");
});

Deno.test(
  "rfm needs opening before claiming; several solutions need a choice",
  LOOSE,
  async () => {
    const w = world();
    await using relay = TestRelay.start({ events: w.events });
    await using first = await Person.create([relay]);
    await using second = await Person.create([relay]);
    await using maintainer = await Person.create([relay], { key: w.maintainer });
    const ref = "bbbb2";
    expect((await maintainer.fails("problem.ackClaim", { ref })).code).toBe("NOT_FOUND");
    expect((await first.fails("problem.claim", { ref })).code).toBe("INVALID_TRANSITION");
    await maintainer.write("problem.status", { ref, status: "open" });
    const claim = await first.write("problem.claim", { ref, text: "Mine" });
    expect(await first.write("problem.claim", { ref })).toMatchObject({ id: claim.id, unchanged: true });
    expect((await second.fails("problem.claim", { ref })).code).toBe("CONFLICT");
    expect((await first.fails("problem.ackClaim", { ref })).code).toBe("PERMISSION");
    const acknowledged = await maintainer.write("problem.ackClaim", { ref, claim: claim.id });
    expect(acknowledged.status).toBe("claimed");
    await expectHead([relay], w.at(ref), acknowledged.id);
    expect(relay.events.find((it) => it.id === acknowledged.id)!.tags)
      .toContainEqual(["claim", claim.id, first.key.pubkey]);
    expect(await maintainer.write("problem.ackClaim", { ref })).toMatchObject({ unchanged: true });

    const a = await first.write("problem.solve", { ref, proof: "https://example.com/a" });
    const b = await second.write("problem.solve", { ref, proof: "https://example.com/b" });
    const several = await maintainer.fails("problem.accept", { ref });
    expect([several.code, (several.data as unknown as { id: string }[]).map((it) => it.id).sort()])
      .toEqual(["AMBIGUOUS", [a.id, b.id].sort()]);
    const patched = await maintainer.write("problem.status", { ref, status: "patched", solutions: [a.id] });
    await expectHead([relay], w.at(ref), patched.id);
    const accepted = await maintainer.write("problem.accept", { ref, solutions: [b.id.slice(0, 10)] });
    await expectHead([relay], w.at(ref), accepted.id);
  },
);

Deno.test("an editor list decides alone who may revise", LOOSE, async () => {
  const w = world();
  const editor = testKey();
  const rocket = rocketEvent(w.owner, {
    name: "R",
    problem: w.at("aaaa1"),
    at: T,
    tags: [["p", editor.pubkey, "", "editor"]],
  });
  await using relay = TestRelay.start({ events: [...w.events, rocket] });
  await using maintainer = await Person.create([relay], { key: w.maintainer });
  await using person = await Person.create([relay], { key: editor });
  expect((await maintainer.fails("problem.edit", { ref: "bbbb1", title: "No" })).message).toContain("Only editors");
  const edited = await person.write("problem.edit", { ref: "bbbb1", title: "Yes" });
  await expectHead([relay], w.at("bbbb1"), edited.id);
});

Deno.test("an unverified, unresolved or deleted problem is refused with the reason", LOOSE, async () => {
  const w = world();
  const [liar] = [testKey()];
  const unproven = w.add("cccc1", { title: "Unproven", owner: testKey().pubkey, maintainers: [liar.pubkey] }, liar);
  const tied = ["Left", "Right"].map((title) =>
    w.add("bbbb1", { title, at: T + 5, previous: w.open.id, genesis: w.open.id })
  );
  const deletion = w.owner.sign({ kind: 5, tags: [["a", w.at("bbbb3")], ["k", "31971"]] });
  await using relay = TestRelay.start({ events: [...w.events, unproven, ...tied, deletion] });
  await using owner = await Person.create([relay], { key: w.owner });
  for (
    const [ref, reason] of [["cccc1", "cannot be verified"], ["bbbb1", "newest timestamp"], ["bbbb3", "deleted"]]
  ) {
    for (const call of ["comment", "claim", "edit"] as const) {
      const error = call === "edit"
        ? await owner.fails("problem.edit", { ref, title: "x" })
        : await owner.fails(`problem.${call}`, { ref, text: "x" });
      expect([ref, call, error.code, error.message]).toEqual([ref, call, "CONFLICT", expect.stringContaining(reason)]);
    }
  }
  expect(relay.published).toEqual([]);
});

Deno.test(
  "two agents of one daemon revising at once build on each other; with --expect the second fails",
  LOOSE,
  async () => {
    const w = world();
    await using relay = TestRelay.start({ events: w.events });
    await using owner = await Person.create([relay], { key: w.owner });
    const [a, b] = await Promise.all([
      owner.write("problem.edit", { ref: "bbbb1", title: "One" }),
      owner.write("problem.edit", { ref: "bbbb1", summary: "Two" }),
    ]);
    const second = relay.events.find((event) => event.id === b.id)!;
    expect(second.tags).toContainEqual(["e", a.id, "", "previous", w.owner.pubkey]);
    expect(second.tags).toContainEqual(["title", "One"]);
    await expectHead([relay], w.at("bbbb1"), b.id);

    const results = await Promise.allSettled(
      ["Three", "Four"].map((title) => owner.write("problem.edit", { ref: "bbbb1", title, expect: b.id })),
    );
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    // Two claims by two people: one of them is told.
    await using x = await Person.create([relay]);
    await using y = await Person.create([relay]);
    await x.write("problem.claim", { ref: "bbbb3" });
    expect((await y.fails("problem.claim", { ref: "bbbb3" })).code).toBe("CONFLICT");
    // Moves that would each be fine alone cannot make a loop together.
    const moves = await Promise.allSettled([
      owner.write("problem.move", { ref: "bbbb1", parents: ["bbbb3"] }),
      owner.write("problem.move", { ref: "bbbb3", parents: ["bbbb1"] }),
    ]);
    expect(moves.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  },
);

Deno.test("a revision that arrives while the signer waits is a conflict, and nothing is sent", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using owner = await Person.create([relay], { key: w.owner });
  owner.tamper(async (event) => {
    const newer = w.add("bbbb1", { title: "Meanwhile", at: T + 9, previous: w.open.id, genesis: w.open.id });
    relay.add(newer);
    await eventually(async () => await owner.home.session.store.hasEvent(newer.id), "the newer revision");
    return event;
  });
  const error = await owner.fails("problem.edit", { ref: "bbbb1", title: "Mine" });
  expect([error.code, error.data.outcome, error.data.retry]).toEqual(["CONFLICT", "not-published", "safe"]);
  expect(relay.published).toEqual([]);
});

Deno.test("what the signer returns is checked, and a refusal publishes nothing", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using person = await Person.create([relay]);
  const other = testKey();
  const changes: Parameters<Person["tamper"]>[0][] = [
    (event) => person.key.sign({ ...event, content: "Something else" }),
    (event) => person.key.sign({ ...event, tags: [...event.tags, ["claim"]] }),
    (event) => person.key.sign({ ...event, created_at: event.created_at + 1 }),
    (event) => person.key.sign({ ...event, kind: 1 }),
    (event) => other.sign(event),
    (event) => ({ ...event, sig: "0".repeat(128) }),
    (event) => ({ ...event, id: "0".repeat(64) }),
    () => {
      throw new Error("user rejected");
    },
  ];
  const original = person.home.session.signer;
  for (const change of changes) {
    person.home.session.signer = original;
    person.tamper(change);
    const error = await person.fails("problem.comment", { ref: "bbbb1", text: "Hello" });
    expect([error.code === "REFUSED" || error.message, error.data.outcome])
      .toEqual([change === changes.at(-1) ? "user rejected" : true, "not-published"]);
  }
  expect(relay.published).toEqual([]);
  const { result } = await person.home.call("problem.comments", { ref: "bbbb1" });
  expect(result.total).toBe(0);
});

Deno.test(
  "relays: partial success warns; all refusing or gone leaves nothing behind; silence is uncertain",
  LOOSE,
  async () => {
    const w = world();
    await using good = TestRelay.start({ events: w.events });
    await using bad = TestRelay.start({ events: w.events });
    await using person = await Person.create([good, bad]);
    const total = async () => (await person.home.call("problem.comments", { ref: "bbbb1" })).result.total;
    bad.reject = "blocked: not you";
    const partial = await person.write("problem.comment", { ref: "bbbb1", text: "One" });
    expect(partial.relays).toEqual({
      accepted: [`${good.url}/`],
      failed: [{ relay: `${bad.url}/`, reason: "rejected", message: "blocked: not you" }],
    });
    expect(partial.warnings.join()).toContain("1 of 2 relays did not confirm it");
    expect(await total()).toBe(1);

    good.reject = "blocked: nor here";
    const refused = await person.fails("problem.comment", { ref: "bbbb1", text: "Two" });
    expect([refused.code, refused.data.outcome, refused.data.retry]).toEqual(["REFUSED", "not-published", "safe"]);
    expect(await total()).toBe(1);

    // One relay takes the event and never says so.
    good.reject = undefined;
    good.hang = "publish";
    const uncertain = await person.fails("problem.comment", { ref: "bbbb1", text: "Three" });
    expect([uncertain.code, uncertain.data.outcome, uncertain.data.retry])
      .toEqual(["UNCERTAIN", "uncertain", "check-first"]);
    expect(uncertain.data.check).toBe(`nostrocket problem show ${uncertain.data.id} --refresh`);
    good.hang = undefined;
    bad.reject = undefined;
    // It had arrived, so the retry finds it and says so.
    expect(await person.write("problem.comment", { ref: "bbbb1", text: "Three" }))
      .toMatchObject({ id: uncertain.data.id, unchanged: true });

    await Promise.all([good.goOffline(), bad.goOffline()]);
    const gone = await person.fails("problem.comment", { ref: "bbbb1", text: "Four" });
    expect([gone.code, gone.data.outcome]).toEqual(["RELAYS_UNAVAILABLE", "not-published"]);
    expect(await total()).toBe(2);
  },
);

Deno.test(
  "the newest revision on a relay is found before writing, although the cache does not have it",
  LOOSE,
  async () => {
    const w = world();
    await using relay = TestRelay.start({ events: w.events });
    await using owner = await Person.create([relay], { key: w.owner });
    await owner.home.call("problem.show", { ref: "bbbb1" });
    // Its subscriptions are gone, so it does not hear of the change by itself.
    relay.closeSubscriptions();
    const newer = w.add("bbbb1", { title: "Newer", at: T + 9, previous: w.open.id, genesis: w.open.id });
    relay.add(newer);
    const edited = await owner.write("problem.edit", { ref: "bbbb1", summary: "Mine" });
    const event = relay.events.find((item) => item.id === edited.id)!;
    expect(event.tags).toContainEqual(["title", "Newer"]);
    expect(event.tags).toContainEqual(["e", newer.id, "", "previous", w.owner.pubkey]);
  },
);

Deno.test("a dry run signs and sends nothing, and works for any key without a signer", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using person = await Person.create([relay], { signer: false });
  expect((await person.fails("problem.claim", { ref: "bbbb1" })).code).toBe("NO_SIGNER");
  expect((await person.fails("problem.claim", { ref: "bbbb1", dryRun: true })).hint).toContain("--pubkey");
  expect((await person.fails("problem.claim", { ref: "bbbb1", pubkey: person.key.pubkey })).code).toBe("BAD_REQUEST");
  const dry = await person.dryRun("problem.claim", { ref: "bbbb1", pubkey: npub(person.key.pubkey) });
  expect(dry).toMatchObject({
    withoutSigner: true,
    relays: [`${relay.url}/`],
    problem: w.at("bbbb1"),
    event: { kind: 1418, pubkey: person.key.pubkey, content: "Claiming this problem." },
  });
  expect(dry.checks[0]).toBe("1 of 1 relays confirmed the state this builds on");
  expect(Object.keys(dry.event).sort()).toEqual(["content", "created_at", "kind", "pubkey", "tags"]);
  const denied = await person.fails("problem.edit", {
    ref: "bbbb1",
    title: "x",
    dryRun: true,
    pubkey: person.key.pubkey,
  });
  expect(denied.code).toBe("PERMISSION");

  await using signer = await Person.create([relay], { key: w.owner });
  signer.tamper(() => {
    throw new Error("a dry run must not sign");
  });
  const revision = await signer.dryRun("problem.edit", { ref: "bbbb1", title: "Better" });
  expect([revision.withoutSigner, revision.changed]).toEqual([undefined, ["title"]]);
  expect(relay.published).toEqual([]);
});

Deno.test("events also go to the author's write relays and to where the tagged people read", LOOSE, async () => {
  const w = world();
  await using own = TestRelay.start();
  await using inbox = TestRelay.start();
  await using unrelated = TestRelay.start();
  const person = testKey();
  const lists = [
    person.sign({ kind: 10002, tags: [["r", own.url, "write"], ["r", unrelated.url, "read"]] }),
    w.owner.sign({
      kind: 10002,
      tags: [["r", inbox.url, "read"], ["r", "ws://10.0.0.1"], ["r", unrelated.url, "write"]],
    }),
  ];
  await using relay = TestRelay.start({ events: [...w.events, ...lists] });
  await using writer = await Person.create([relay], { key: person });
  const dry = await writer.dryRun("problem.comment", { ref: "bbbb1", text: "Hi" });
  expect(dry.relays).toEqual([`${relay.url}/`, `${own.url}/`, `${inbox.url}/`]);
  expect(dry.refused).toEqual(["ws://10.0.0.1/"]);
  const { id } = await writer.write("problem.comment", { ref: "bbbb1", text: "Hi" });
  expect([own, inbox, unrelated].map((it) => it.events.some((event) => event.id === id))).toEqual([true, true, false]);
  // A problem tells nobody in particular.
  const created = await writer.dryRun("problem.create", { title: "x", parents: ["bbbb1"] });
  expect(created.relays).toEqual([`${relay.url}/`, `${own.url}/`]);
});

Deno.test(
  "an event that is published but cannot be saved here is a success with a warning, and is seen",
  LOOSE,
  async () => {
    const w = world();
    await using relay = TestRelay.start({ events: w.events });
    await using person = await Person.create([relay], { key: w.owner });
    await person.home.call("problem.list", {});
    const disk = new DatabaseSync(person.home.paths.database);
    disk.exec("CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    disk.close();
    const comment = await person.write("problem.comment", { ref: "bbbb1", text: "Still here" });
    expect(comment.relays.accepted).toEqual([`${relay.url}/`]);
    expect(comment.warnings.join()).toMatch(
      /published, but not saved in the local cache: .*disk is full.*Do not publish it again/,
    );
    await person.write("problem.edit", { ref: "bbbb1", title: "Renamed" });
    const { result } = await person.home.call("problem.show", { ref: "bbbb1" });
    expect([result.title, relay.published.length]).toEqual(["Renamed", 2]);
    // The same comment again finds the first.
    expect(await person.write("problem.comment", { ref: "bbbb1", text: "Still here" }))
      .toMatchObject({ id: comment.id, unchanged: true });
  },
);
