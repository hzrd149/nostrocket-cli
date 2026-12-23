import { DatabaseSync } from "node:sqlite";
import { expect } from "@std/expect";
import { rocketEvent, type TestKey, testKey } from "../../../testing/events.ts";
import { problemAt, problemEvent } from "../../../testing/events.ts";
import { eventually, LOOSE } from "../../../testing/home.ts";
import { Person } from "../../../testing/people.ts";
import { TestRelay } from "../../../testing/relay.ts";
import { npub } from "../../dto.ts";

const T = Math.floor(Date.now() / 1000) - 10_000;
const hex = (start: string) => start.padEnd(64, "0");
const BLOCK = `900000:${hex("ab")}`;
const ADDRESS = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";

/** A rocket whose creator and one holder have votepower, with a pending request and tags nobody knows. */
function world({ leadtime = 1, extra = [] as string[][] } = {}) {
  const [creator, holder, worker] = [testKey(), testKey(), testKey()];
  const top = problemAt(creator.pubkey, hex("aaaa1"));
  const root = problemEvent(creator, { id: hex("aaaa1"), title: "Root", at: T });
  const lots = [
    ["merit", `${creator.pubkey}:${hex("1")}:${leadtime}:0:600`, "odd", "extra"],
    ["merit", `${holder.pubkey}:${hex("2")}:${leadtime}:0:400`],
    ["merit", `${holder.pubkey}:${hex("3")}:0:0:50`],
  ];
  const odd = [["future-tag", "a", "", "b"], ["swap", "x:y"], ["product", `${hex("9")}:1000:0:0`], [
    "proof_full",
    "{}",
  ]];
  const rocket = rocketEvent(creator, {
    name: "Test",
    problem: top,
    at: T,
    tags: [["mission", "Old mission"], ...lots, ...odd, ...extra],
  });
  const coordinate = `31108:${creator.pubkey}:Test`;
  const request = worker.sign({
    kind: 1409,
    created_at: T + 10,
    tags: [["problem", "1971", top, ""], ["a", coordinate], ["merits", "250"], ["sats", "250"]],
  });
  const vote = (key: TestKey, direction: string, at = T + 20) =>
    key.sign({
      kind: 1410,
      created_at: at,
      tags: [["a", coordinate], ["request", request.id], ["e", request.id], ["vote", direction]],
    });
  return {
    creator,
    holder,
    worker,
    top,
    coordinate,
    rocket,
    request,
    vote,
    lots,
    odd,
    events: [root, rocket, request],
  };
}

/** The rocket's state as a new reader finds it, which must be this event. */
async function current(relays: TestRelay[], coordinate: string, id: string) {
  await using reader = await Person.create(relays, { signer: false });
  expect((await reader.home.call("rocket.show", { ref: coordinate })).result.revision).toBe(id);
  return relays[0].events.find((event) => event.id === id)!;
}

Deno.test("edits and editors need confirmation and carry over every merit and unknown tag", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using creator = await Person.create([relay], { key: w.creator });
  await using holder = await Person.create([relay], { key: w.holder });
  const edit = { ref: "Test", mission: "New mission", links: [{ url: "https://example.com", label: "Site" }] };
  const asked = await creator.fails("rocket.edit", edit);
  expect([asked.code, asked.data.summary]).toEqual([
    "CONFIRM_REQUIRED",
    `Publish a new state of "Test" by ${npub(w.creator.pubkey)} with another mission, links. ` +
    "Its 3 merit entries (1050 merits) are carried over",
  ]);
  expect(relay.published).toEqual([]);
  const dry = await creator.dryRun("rocket.edit", edit);
  expect([dry.needsConfirm, dry.changed]).toEqual([true, ["mission", "links"]]);

  const edited = await creator.write("rocket.edit", { ...edit, confirm: true, expect: w.rocket.id });
  const editor = testKey();
  const more = await creator.write("rocket.editors", { ref: "Test", add: [npub(editor.pubkey)], confirm: true });
  const event = await current([relay], w.coordinate, more.id);
  for (const tag of [...w.lots, ...w.odd]) expect(event.tags).toContainEqual(tag);
  expect(event.tags.filter(([name]) => name === "merit")).toEqual(w.lots);
  expect(event.tags).toContainEqual(["parent", edited.id]);
  expect(event.tags).toContainEqual(["ignition", w.rocket.id]);
  expect(event.tags).toContainEqual(["p", editor.pubkey, "", "editor"]);
  expect(await creator.write("rocket.editors", { ref: "Test", add: [editor.pubkey], confirm: true }))
    .toMatchObject({ id: more.id, unchanged: true });
  const less = await creator.write("rocket.editors", { ref: "Test", remove: [editor.pubkey], confirm: true });
  await current([relay], w.coordinate, less.id);

  expect((await creator.fails("rocket.edit", { ...edit, mission: "x", expect: w.rocket.id, confirm: true })).code)
    .toBe("CONFLICT");
  expect((await holder.fails("rocket.edit", { ...edit, confirm: true })).code).toBe("PERMISSION");
});

Deno.test("a rocket is only written when every relay answers; metadata alone can waive that", LOOSE, async () => {
  const w = world({ extra: [] });
  await using good = TestRelay.start({ events: [...w.events, w.vote(w.creator, "ratify")] });
  await using silent = TestRelay.start({ events: w.events });
  await using creator = await Person.create([good, silent], { key: w.creator });
  await creator.home.call("rocket.show", { ref: "Test" });
  silent.hang = "req";
  const edit = { ref: "Test", mission: "New", confirm: true };
  const refused = await creator.fails("rocket.edit", edit);
  expect([refused.code, refused.data.relays]).toEqual(["RELAYS_UNAVAILABLE", [`${silent.url}/ (no answer)`]]);
  expect((await creator.fails("rocket.applyMerit", { ref: w.request.id, confirm: true })).code)
    .toBe("RELAYS_UNAVAILABLE");
  const sneaky = { ref: w.request.id, confirm: true, allowMissingRelays: true };
  expect((await creator.fails("rocket.applyMerit", sneaky)).code).toBe("BAD_REQUEST");
  expect((await creator.fails("rocket.create", { name: "Two", mission: "x", confirm: true })).code)
    .toBe("RELAYS_UNAVAILABLE");
  expect([...good.published, ...silent.published]).toEqual([]);
  const forced = await creator.write("rocket.edit", { ...edit, allowMissingRelays: true });
  expect(forced.warnings.join()).toContain(silent.url);
  // With nobody answering there is nothing to waive.
  good.hang = "req";
  expect((await creator.fails("rocket.edit", { ...edit, mission: "y", allowMissingRelays: true })).code)
    .toBe("RELAYS_UNAVAILABLE");
});

Deno.test("a tip that changes before or during signing refuses", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using creator = await Person.create([relay], { key: w.creator });
  const newer = (at: number, merits: string[][]) =>
    w.creator.sign({ kind: 31108, created_at: T + at, tags: [...w.rocket.tags, ["parent", w.rocket.id], ...merits] });
  // Between working the change out and signing it: only the second question to the relays can see this one.
  const { session } = creator.home;
  const current$ = session.feed.current.bind(session.feed);
  let calls = 0;
  const lot = ["merit", `${w.worker.pubkey}:${hex("4")}:0:0:7`];
  const late = newer(5, [lot]);
  session.feed.current = async () => {
    const snapshot = await current$();
    // Once for the read, once before asking, once with the answers: the change is now worked out from those.
    if (++calls === 3) {
      relay.closeSubscriptions();
      relay.add(late);
    }
    return snapshot;
  };
  const before = await creator.fails("rocket.edit", { ref: "Test", mission: "New", confirm: true });
  expect([before.code, before.data.current, before.data.outcome]).toEqual(["CONFLICT", late.id, "not-published"]);
  session.feed.current = current$;

  // While the signer is waiting for its owner.
  const later = newer(9, [lot, ["merit", `${w.worker.pubkey}:${hex("5")}:0:0:7`]]);
  creator.tamper(async (event) => {
    relay.add(later);
    await eventually(async () => await session.store.hasEvent(later.id), "the newer state");
    return event;
  });
  expect((await creator.fails("rocket.edit", { ref: "Test", mission: "New", confirm: true })).code).toBe("CONFLICT");
  expect(relay.published).toEqual([]);
});

Deno.test("two edits at once build on each other and lose nothing", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using creator = await Person.create([relay], { key: w.creator });
  await Promise.all([
    creator.write("rocket.edit", { ref: "Test", mission: "New", confirm: true }),
    creator.write("rocket.edit", { ref: "Test", image: "https://example.com/a.png", confirm: true }),
    creator.write("rocket.applyMerit", { ref: w.request.id, overrideVotes: true, reason: "Early", confirm: true }),
  ]);
  const { tags } = relay.events.find((event) => event.kind === 31108)!;
  expect(tags).toContainEqual(["mission", "New"]);
  expect(tags).toContainEqual(["image", "https://example.com/a.png"]);
  expect(tags.filter(([name]) => name === "merit").length).toBe(4);
});

Deno.test("apply-merit follows the vote, or a published reason, and adds a request once", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using creator = await Person.create([relay], { key: w.creator });
  await using holder = await Person.create([relay], { key: w.holder });
  const ref = w.request.id;
  const pending = await creator.fails("rocket.applyMerit", { ref, confirm: true });
  expect([pending.code, pending.message]).toEqual(["REFUSED", expect.stringContaining("more than half")]);
  expect(pending.hint).toContain("--override-votes --reason");
  expect((await holder.fails("rocket.applyMerit", { ref, confirm: true })).code).toBe("PERMISSION");
  expect((await creator.fails("rocket.applyMerit", { ref, overrideVotes: true, confirm: true })).code)
    .toBe("BAD_REQUEST");

  // 400 of 1000 against blocks it; the same key can change its mind.
  expect((await holder.fails("merit.vote", { ref, direction: "blackball" })).code).toBe("CONFIRM_REQUIRED");
  const against = await holder.write("merit.vote", { ref, direction: "blackball", confirm: true });
  expect(against.note).toBe("Your votepower is 400 of 1000.");
  expect((await creator.fails("rocket.applyMerit", { ref, confirm: true })).message).toContain("blackballed");
  await holder.write("merit.vote", { ref, direction: "ratify", confirm: true });
  const own = await creator.write("merit.vote", { ref, direction: "ratify", confirm: true, bitcoin: BLOCK });
  expect(await creator.write("merit.vote", { ref, direction: "ratify", confirm: true }))
    .toMatchObject({ id: own.id, unchanged: true });

  const asked = await creator.fails("rocket.applyMerit", { ref });
  expect(asked.data.summary).toContain(
    `Issue 250 merits of "Test" by ${npub(w.creator.pubkey)} to ${npub(w.worker.pubkey)}`,
  );
  expect(asked.data.summary).toContain("approved by 1000 of 1000 votepower");
  const applied = await creator.write("rocket.applyMerit", { ref, confirm: true });
  const event = await current([relay], w.coordinate, applied.id);
  expect(event.tags.filter(([name]) => name === "merit"))
    .toEqual([...w.lots, ["merit", `${w.worker.pubkey}:${ref}:0:0:250`]]);
  for (const tag of w.odd) expect(event.tags).toContainEqual(tag);
  const proof = JSON.parse(event.tags.findLast(([name]) => name === "proof_full")![1]);
  expect([proof.kind, proof.tags.filter(([name]: string[]) => name === "vote").length]).toEqual([1411, 2]);
  expect((await creator.fails("rocket.applyMerit", { ref, confirm: true })).message).toContain("already in the ledger");
  expect((await holder.fails("merit.vote", { ref, direction: "ratify", confirm: true })).code).toBe("CONFLICT");
});

Deno.test("without votepower only an override issues merits; a bloom filter forbids it", LOOSE, async () => {
  const none = world({ leadtime: 0 });
  await using relay = TestRelay.start({ events: none.events });
  await using creator = await Person.create([relay], { key: none.creator });
  const params = { ref: none.request.id, confirm: true };
  expect((await creator.fails("rocket.applyMerit", params)).message).toContain("nobody in this rocket holds votepower");
  const vote = await creator.write("merit.vote", { ...params, direction: "ratify" });
  expect(vote.note).toContain("counts for nothing");
  const applied = await creator.write("rocket.applyMerit", { ...params, overrideVotes: true, reason: "No voters yet" });
  expect(JSON.stringify((await current([relay], none.coordinate, applied.id)).tags)).toContain("No voters yet");

  const bloom = world({ extra: [["bloom", "abc"]] });
  await using other = TestRelay.start({ events: bloom.events });
  await using keeper = await Person.create([other], { key: bloom.creator });
  const refused = await keeper.fails("rocket.applyMerit", {
    ref: bloom.request.id,
    confirm: true,
    overrideVotes: true,
    reason: "x",
  });
  expect([refused.code, refused.message]).toEqual(["REFUSED", expect.stringContaining("bloom")]);
});

Deno.test("create: a new name once; never over an existing ledger", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using creator = await Person.create([relay], { key: w.creator });
  const params = { name: "Second", mission: "Go further", carrier: "Test", confirm: true };
  expect((await creator.fails("rocket.create", { ...params, confirm: false })).code).toBe("CONFIRM_REQUIRED");
  const created = await creator.write("rocket.create", params);
  const event = await current([relay], created.rocket!, created.id);
  expect(event.tags).toContainEqual(["a", w.coordinate, "", "carrier"]);
  expect(await creator.write("rocket.create", params)).toMatchObject({ id: created.id, unchanged: true });
  const over = await creator.fails("rocket.create", { ...params, name: "Test" });
  expect([over.code, over.hint]).toEqual(["CONFLICT", `Change it with \`nostrocket rocket edit ${w.coordinate}\`.`]);
  // A stranger's rocket about this tree would govern nothing, and says so.
  await using stranger = await Person.create([relay]);
  const mine = await stranger.write("rocket.create", { name: "Mine", mission: "x", problem: "aaaa1", confirm: true });
  expect(mine.warnings.join()).toContain("will not speak for the tree");
});

Deno.test("merit requests, products, auctions and addresses", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using holder = await Person.create([relay], { key: w.holder });
  const request = {
    rocket: "Test",
    problem: "aaaa1",
    merits: 100,
    solutionUrl: "https://example.com/pull/1",
  };
  const made = await holder.write("merit.request", request);
  expect((await holder.home.call("merit.show", { ref: made.id })).result).toMatchObject({
    merits: "100",
    state: "pending",
  });
  expect(await holder.write("merit.request", request)).toMatchObject({ id: made.id, unchanged: true });
  expect((await holder.write("merit.request", { ...request, merits: 101 })).warnings.join()).toContain(made.id);
  expect((await holder.fails("merit.request", { rocket: "Test", merits: 1 })).code).toBe("BAD_REQUEST");
  expect((await holder.fails("merit.request", { ...request, merits: 0 })).code).toBe("BAD_REQUEST");

  const product = await holder.write("product.create", { rocket: "Test", name: "[Shirt] SIZE: S" });
  const products = (await holder.home.call("product.list", {})).result.products;
  expect(products.map(({ id, listed }) => [id, listed])).toEqual([[product.id, false]]);
  expect((await holder.fails("product.create", { rocket: "Test", name: "x", cover: "http://a.b" })).code)
    .toBe("BAD_REQUEST");

  // The holder's lot `2…` has leadtime, `3…` does not, and `1…` is the creator's.
  const sale = (lot: string) => {
    const event = w.worker.sign({
      kind: 1409,
      tags: [["problem", "text", lot], ["a", w.coordinate], ["merits", "1"]],
    });
    relay.add(event);
    return event;
  };
  const lots = { locked: sale("2"), free: sale("3"), foreign: sale("1") };
  relay.add(w.creator.sign({
    kind: 31108,
    created_at: T + 50,
    tags: [
      ...w.rocket.tags.filter(([name]) => name !== "merit"),
      ["merit", `${w.holder.pubkey}:${lots.locked.id}:2:0:400`],
      ["merit", `${w.holder.pubkey}:${lots.free.id}:0:0:50`],
      ["merit", `${w.creator.pubkey}:${lots.foreign.id}:0:0:600`],
    ],
  }));
  const auction = (id: string) => ({
    rocket: "Test",
    requests: [id],
    startPrice: 500,
    endPrice: 100,
    address: ADDRESS,
    bitcoin: BLOCK,
  });
  await eventually(async () => await holder.home.session.store.hasEvent(lots.foreign.id), "the requests");
  const asked = await holder.fails("auction.create", auction(lots.free.id));
  expect([asked.code, asked.message]).toEqual(["CONFIRM_REQUIRED", expect.stringContaining(ADDRESS)]);
  const offer = await holder.write("auction.create", { ...auction(lots.free.id), confirm: true });
  expect((await holder.home.call("auction.list", {})).result.auctions).toMatchObject([
    { id: offer.id, merits: "50", ownsLots: true },
  ]);
  expect((await holder.fails("auction.create", { ...auction(lots.locked.id), confirm: true })).code).toBe("REFUSED");
  expect((await holder.fails("auction.create", { ...auction(lots.foreign.id), confirm: true })).code)
    .toBe("PERMISSION");

  const address = await holder.write("address.create", { address: ADDRESS });
  expect(await holder.write("address.create", { address: ADDRESS })).toMatchObject({ id: address.id, unchanged: true });
  expect((await holder.fails("address.create", { address: "nonsense" })).code).toBe("BAD_REQUEST");
  expect((await holder.home.call("address.list", {})).result.addresses).toMatchObject([{ id: address.id }]);
});

Deno.test("a rocket state nobody confirmed is uncertain, and running the command again is safe", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using creator = await Person.create([relay], { key: w.creator });
  const edit = { ref: "Test", mission: "New", confirm: true };
  relay.hang = "publish";
  const error = await creator.fails("rocket.edit", edit);
  expect([error.code, error.data.outcome, error.data.retry]).toEqual(["UNCERTAIN", "uncertain", "safe"]);
  relay.hang = undefined;
  expect(await creator.write("rocket.edit", edit)).toMatchObject({ id: error.data.id, unchanged: true });
  expect(new Set(relay.published.map((event) => event.id)).size).toBe(1);
});

Deno.test("a relay that takes the event and hangs up leaves it uncertain", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using creator = await Person.create([relay], { key: w.creator });
  relay.hang = "publish";
  const failing = creator.fails("rocket.edit", { ref: "Test", mission: "New", confirm: true });
  await eventually(() => relay.published.length > 0, "the event");
  await relay.goOffline();
  expect((await failing).code).toBe("UNCERTAIN");
});

Deno.test("a daemon that cannot save what it learns does not change a ledger", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using person = await Person.create([relay], { key: w.creator });
  await person.home.call("rocket.show", { ref: "Test" });
  const disk = new DatabaseSync(person.home.paths.database);
  disk.exec("CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  const vote = w.vote(w.holder, "ratify");
  relay.add(vote);
  const votes = async () =>
    (await person.home.call("merit.show", { ref: w.request.id, refresh: true })).result.tally?.votes ?? [];
  expect((await votes()).length).toBe(1);
  relay.add(w.holder.sign({ kind: 5, created_at: T + 30, tags: [["e", vote.id], ["k", "1410"]] }));
  relay.forget(vote.id);
  expect((await votes()).length).toBe(0);
  for (const method of ["rocket.applyMerit", "rocket.edit"] as const) {
    const params = method === "rocket.edit" ? { ref: "Test", mission: "New" } : { ref: w.request.id };
    relay.add(w.vote(w.creator, "ratify", T + 40));
    const { code, data, message } = await person.fails(method, { ...params, confirm: true } as never);
    expect([code, data.outcome, data.retry]).toEqual(["REFUSED", "not-published", "safe"]);
    expect(message).toContain("disk is full");
  }
  expect(relay.published).toEqual([]);
  disk.exec("DROP TRIGGER full");
  disk.close();
  await person.write("rocket.edit", { ref: "Test", mission: "New", confirm: true });
  expect(relay.published.length).toBe(1);
});
