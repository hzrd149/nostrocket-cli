import { expect } from "@std/expect";
import { naddrEncode, neventEncode, npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import {
  actionEvent,
  problemAt,
  problemEvent,
  type ProblemFields,
  rocketEvent,
  type TestKey,
  testKey,
} from "../../../testing/events.ts";
import { eventually, LOOSE, TestHome } from "../../../testing/home.ts";
import { TestRelay } from "../../../testing/relay.ts";
import { MAX_EVENT_LENGTH } from "../../../protocol/mod.ts";
import { CliError } from "../../../rpc/errors.ts";

const NOW = Math.floor(Date.now() / 1000);
const T = NOW - 10_000;
const hex = (start: string) => start.padEnd(64, "0");

/**
 * Root ┬ Split (children) ─ Leaf (open)
 *      ├ Claimed (open, claimed by worker)
 *      ├ Solved (open, solution by worker)
 *      └ Request (rfm)
 */
function world() {
  const [owner, worker, stranger] = [testKey(), testKey(), testKey()];
  const root = problemEvent(owner, { id: hex("aaaa1"), title: "Root", status: "children", at: T });
  const top = problemAt(owner.pubkey, hex("aaaa1"));
  const add = (key: TestKey, fields: ProblemFields) => problemEvent(key, { root: top, parents: [top], ...fields });
  const split = add(owner, { id: hex("bbbb1"), title: "Split", status: "children", at: T + 1 });
  const at = (id: string) => problemAt(owner.pubkey, hex(id));
  const leaf = add(owner, {
    id: hex("bbbb2"),
    title: "Leaf",
    parents: [at("bbbb1")],
    at: T + 2,
    content: "How the\nrelay   list breaks",
  });
  const claimed = add(owner, { id: hex("cccc1"), title: "Claimed", at: T + 3 });
  const solved = add(owner, { id: hex("cccc2"), title: "Solved", at: T + 4 });
  const request = add(owner, { id: hex("dddd1"), title: "Request", status: "rfm", at: T + 5 });
  const claim = actionEvent(worker, at("cccc1"), claimed.id, { marker: "claim", at: NOW - 100 });
  const solution = actionEvent(worker, at("cccc2"), solved.id, { marker: "patched", content: "https://x.example/1" });
  const rocket = rocketEvent(owner, {
    name: "Test",
    problem: top,
    at: T,
    tags: [["mission", "Test things"], ["repo", `30617:${owner.pubkey}:code`]],
  });
  const events = [root, split, leaf, claimed, solved, request, claim, solution, rocket];
  return { owner, worker, stranger, top, at, add, root, request, leaf, claimed, claim, solution, rocket, events };
}

async function failure(promise: Promise<unknown>): Promise<CliError> {
  const error = await promise.then(() => undefined, (error) => error);
  expect(error).toBeInstanceOf(CliError);
  return error;
}

Deno.test(
  "references: coordinate, naddr, nevent, ID prefix, revision, title; several matches list candidates",
  LOOSE,
  async () => {
    const w = world();
    await using relay = TestRelay.start({ events: w.events });
    await using home = await TestHome.create([relay]);
    const show = async (ref: string) => (await home.call("problem.show", { ref })).result.title;
    const naddr = naddrEncode({ kind: 31971, pubkey: w.owner.pubkey, identifier: hex("bbbb2"), relays: [] });
    const nevent = neventEncode({ id: w.leaf.id });
    for (
      const ref of [w.at("bbbb2"), naddr, `nostr:${naddr}`, nevent, hex("bbbb2"), "bbbb2", "BBBB2", w.leaf.id, "leaf"]
    ) {
      expect([ref, await show(ref)]).toEqual([ref, "Leaf"]);
    }
    const ambiguous = await failure(show("bbbb"));
    expect([ambiguous.code, (ambiguous.data as { title: string }[]).map((item) => item.title).sort()])
      .toEqual(["AMBIGUOUS", ["Leaf", "Split"]]);
    expect((await failure(show("nothing like it"))).code).toBe("NOT_FOUND");
    expect((await failure(show("bbb"))).code).toBe("NOT_FOUND");
    expect((await failure(show(`31108:${w.owner.pubkey}:Test`))).code).toBe("BAD_REQUEST");
    const secret = nsecEncode(w.owner.secret);
    const refused = await failure(show(secret));
    expect(refused.code).toBe("BAD_REQUEST");
    expect(refused.message).not.toContain(secret);
  },
);

Deno.test("a rocket is found by name, coordinate or key; a key with several rockets is ambiguous", LOOSE, async () => {
  const w = world();
  const second = rocketEvent(w.owner, { name: "Second" });
  const imitation = rocketEvent(w.stranger, { name: "TEST" });
  await using relay = TestRelay.start({ events: [...w.events, second, imitation] });
  await using home = await TestHome.create([relay]);
  const npub = npubEncode(w.owner.pubkey);
  const show = async (ref: string) => (await home.call("rocket.show", { ref })).result.coordinate;
  const mine = `31108:${w.owner.pubkey}:Test`;
  for (const ref of [mine, "Test", `${npub}/Test`, `${w.owner.pubkey}:test`, w.rocket.id.slice(0, 16)]) {
    expect([ref, await show(ref)]).toEqual([ref, mine]);
  }
  for (const ref of [npub, w.owner.pubkey, "test"]) {
    const error = await failure(show(ref));
    expect([ref, error.code, (error.data as unknown[]).length]).toEqual([ref, "AMBIGUOUS", 2]);
  }
  // The only rocket of a key needs no name.
  expect(await show(w.stranger.pubkey)).toBe(`31108:${w.stranger.pubkey}:TEST`);
});

Deno.test("lists filter, sort newest first, and say when they were cut", LOOSE, async () => {
  const w = world();
  const other = problemEvent(w.stranger, { id: hex("eeee1"), title: "Elsewhere" });
  await using relay = TestRelay.start({ events: [...w.events, other] });
  await using home = await TestHome.create([relay], { key: "" });
  const titles = async (params: Parameters<typeof home.call<"problem.list">>[1]) => {
    const { result } = await home.call("problem.list", params);
    return result.problems.map((row) => row.title);
  };
  expect(await titles({ limit: 2 })).toEqual(["Elsewhere", "Request"]);
  const cut = (await home.call("problem.list", { rocket: "Test", limit: 2 })).result;
  expect([cut.total, cut.truncated, cut.root, cut.problems[0].root]).toEqual([6, true, hex("aaaa1"), undefined]);
  expect(cut.problems.every((row) => !("coordinate" in row) && !row.rocket)).toBe(true);
  // Outside a scope a row names the rocket of its tree.
  const [first, second] = (await home.call("problem.list", { limit: 2 })).result.problems;
  expect([first.rocket, second.rocket, second.root]).toEqual([undefined, `31108:${w.owner.pubkey}:Test`, undefined]);
  expect(await titles({ rocket: "Test", status: ["open"] })).toEqual(["Solved", "Claimed", "Leaf"]);
  expect(await titles({ parent: "bbbb1" })).toEqual(["Leaf"]);
  expect(await titles({ root: "bbbb1" })).toEqual(["Leaf", "Split"]);
  expect(await titles({ review: true })).toEqual(["Solved"]);
  const early = actionEvent(w.worker, w.at("dddd1"), w.request.id, { marker: "claim", at: NOW - 90 });
  relay.add(actionEvent(w.stranger, w.at("dddd1"), w.request.id, { marker: "claim", at: NOW - 80 }));
  relay.add(early);
  await eventually(async () => (await titles({ review: true })).length === 2, "the claims");
  const { problems } = (await home.call("problem.list", { review: true })).result;
  expect(problems.map(({ title, review, pendingClaims }) => [title, review, pendingClaims])).toEqual([
    ["Request", ["claim"], {
      total: 2,
      truncated: true,
      items: [{ id: early.id, by: npubEncode(w.worker.pubkey), at: NOW - 90 }],
    }],
    ["Solved", ["solution"], undefined],
  ]);
  expect((await home.call("problem.show", { ref: "Request" })).result.pendingClaims!.items.length).toBe(2);
  expect((await failure(titles({ status: ["opne"] }))).code).toBe("BAD_REQUEST");
  expect((await failure(titles({ mine: true }))).code).toBe("NO_SIGNER");
  const found = await home.call("problem.search", { query: "RELAY breaks" });
  expect(found.result.problems.map((row) => [row.title, row.summary])).toEqual([["Leaf", "How the relay list breaks"]]);
});

Deno.test("rows say what stands in the way", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const { problems } = (await home.call("problem.list", {})).result;
  const row = (title: string) => problems.find((item) => item.title === title)!;
  expect(row("Leaf").blocked).toBeUndefined();
  expect(row("Claimed").blocked).toEqual([expect.stringContaining(`claimed by ${npubEncode(w.worker.pubkey)}`)]);
  expect(row("Claimed").claim).toEqual({
    id: w.claim.id,
    by: npubEncode(w.worker.pubkey),
    at: NOW - 100,
    expiresAt: NOW - 100 + 86_400,
  });
  expect(row("Request").blocked).toEqual([expect.stringContaining("rfm")]);
  expect(row("Solved").solutions).toBe(1);
  const tree = async (summaries?: boolean) =>
    (await home.call("problem.tree", { rocket: "Test", summaries })).result.problems.find((it) => it.title === "Leaf")!;
  expect([(await tree()).summary, (await tree(true)).summary]).toEqual([undefined, "How the relay list breaks"]);
});

Deno.test("next: unclaimed leaves, those without a solution first, and your own claims apart", LOOSE, async () => {
  const w = world();
  // Outsiders cannot take a problem off the list by hanging one below it.
  const bait = w.add(w.stranger, { id: hex("ffff1"), title: "Bait", parents: [w.at("bbbb2")] });
  await using relay = TestRelay.start({ events: [...w.events, bait] });
  await using home = await TestHome.create([relay], { key: nsecEncode(w.worker.secret) });
  const { result } = await home.call("problem.next", { rocket: "Test" });
  expect(result.problems.map((row) => [row.title, row.depth, row.unvouched])).toContainEqual(["Leaf", 2, 1]);
  expect(result.problems.at(-1)!.title).toBe("Solved");
  expect(result.rfm).toEqual({ total: 1, list: `nostrocket problem list --status rfm --root ${hex("aaaa1")}` });
  expect((await home.call("problem.next", {})).result.rfm!.list).toContain("--all-trees");
  expect(result.problems.map((row) => row.title)).not.toContain("Claimed");
  expect(result.yours!.map((claim) => [claim.problem.title, claim.state])).toEqual([["Claimed", "active"]]);
  const claims = (await home.call("problem.claims", {})).result;
  expect([claims.key, claims.total]).toEqual([npubEncode(w.worker.pubkey), 1]);
});

Deno.test("context has everything to start with, and what the key may do", LOOSE, async () => {
  const w = world();
  const talk = Array.from(
    { length: 12 },
    (_, n) => actionEvent(w.stranger, w.at("bbbb2"), w.leaf.id, { at: T + 100 + n, content: `note ${n}` }),
  );
  const long = actionEvent(w.stranger, w.at("bbbb2"), w.leaf.id, { at: T + 200, content: "x".repeat(9_000) });
  const bait = w.add(w.stranger, { id: hex("ffff1"), title: "Bait", parents: [w.at("bbbb2")] });
  await using relay = TestRelay.start({ events: [...w.events, ...talk, long, bait] });
  await using home = await TestHome.create([relay], { key: nsecEncode(w.worker.secret) });
  const { result } = await home.call("problem.context", { ref: "Leaf" });
  expect(result.startable).toBe(true);
  expect(result.ancestors.items.map((item) => item.title)).toEqual(["Split", "Root"]);
  expect([result.children.open, result.children.unvouched!.map((item) => item.title)]).toEqual([[], ["Bait"]]);
  expect([result.rocket!.name, result.repositories]).toEqual(["Test", [{
    coordinate: `30617:${w.owner.pubkey}:code`,
    from: [{ source: "governing", rocket: `31108:${w.owner.pubkey}:Test` }],
  }]]);
  expect([result.comments.total, result.comments.truncated, result.comments.items.length]).toEqual([13, true, 3]);
  expect([result.ancestors.items.map((item) => item.parent), result.problem.parents]).toEqual([
    [true, undefined],
    undefined,
  ]);
  expect(result.problem.coordinate).toBe(w.at("bbbb2"));
  expect(JSON.stringify(result).length).toBeLessThan(6_000);
  expect([result.comments.items[0].truncated, result.comments.items[1].content]).toEqual([true, "note 11"]);
  expect(result.you.allowed).toEqual(["comment", "claim", "solve", "create-child"]);
  expect(result.you.denied.flatMap((item) => item.actions)).toContain("status");
  expect(result.you.denied.every((item) => item.reason && item.code === "PERMISSION")).toBe(true);
  const full = await home.call("problem.context", { ref: "Leaf", full: true });
  expect(full.result.comments.items[0].content.length).toBe(9_000);
  const taken = (await home.call("problem.context", { ref: "Claimed" })).result;
  // Its holder can work on it, and nobody else.
  expect([taken.startable, taken.problem.blocked, taken.problem.claim!.id]).toEqual([true, undefined, w.claim.id]);
  await using other = await TestHome.create([relay], { key: nsecEncode(w.stranger.secret) });
  const theirs = (await other.call("problem.context", { ref: "Claimed" })).result;
  expect([theirs.startable, theirs.problem.blocked]).toEqual([false, [expect.stringContaining("claimed by")]]);
});

Deno.test(
  "context of a deep problem names the nearest above it and the top, and how many there are",
  LOOSE,
  async () => {
    const w = world();
    const id = (level: number) => `7${String(level).padStart(4, "0")}`.padEnd(64, "0");
    const chain = Array.from(
      { length: 40 },
      (_, level) =>
        w.add(w.owner, { id: id(level), title: `Level ${level}`, parents: [level ? w.at(id(level - 1)) : w.top] }),
    );
    await using relay = TestRelay.start({ events: [...w.events, ...chain] });
    await using home = await TestHome.create([relay], { key: "" });
    const { ancestors } = (await home.call("problem.context", { ref: id(39) })).result;
    expect([ancestors.total, ancestors.truncated, ancestors.items.length]).toEqual([40, true, 11]);
    expect([ancestors.items[0].title, ancestors.items[0].parent, ancestors.items[10].title])
      .toEqual(["Level 38", true, "Root"]);
  },
);

Deno.test("an acknowledged claim lets its holder start, until it runs out", LOOSE, async () => {
  const w = world();
  const old = NOW - 100_000;
  const acknowledge = (at: number) => {
    const id = hex(at === old ? "eeee5" : "eeee6");
    const genesis = problemEvent(w.owner, { id, title: `Job ${at}`, status: "rfm", root: w.top, parents: [w.top], at });
    const claim = actionEvent(w.worker, w.at(id), genesis.id, { marker: "claim", at: at + 1 });
    const taken = problemEvent(w.owner, {
      id,
      title: `Job ${at}`,
      status: "claimed",
      root: w.top,
      parents: [w.top],
      previous: genesis.id,
      genesis: genesis.id,
      at: at + 2,
      tags: [["claim", claim.id, w.worker.pubkey]],
    });
    return [genesis, claim, taken];
  };
  await using relay = TestRelay.start({ events: [...w.events, ...acknowledge(old), ...acknowledge(NOW - 50)] });
  await using home = await TestHome.create([relay], { key: nsecEncode(w.worker.secret) });
  const context = async (ref: string) => (await home.call("problem.context", { ref })).result;
  const [running, over] = [await context("eeee6"), await context("eeee5")];
  expect([running.problem.claim!.acknowledged, running.startable]).toEqual([true, true]);
  expect([over.problem.claim!.expired, over.startable]).toEqual([true, true]);
  expect(over.you.allowed).toContain("claim");
  const { result } = await home.call("problem.next", {});
  expect(result.problems.map((row) => row.id)).toContain(hex("eeee5"));
});

Deno.test("a rocket below another's top is the scope that was asked for, not the tree around it", LOOSE, async () => {
  const w = world();
  const part = rocketEvent(w.owner, { name: "Part", problem: w.at("bbbb1") });
  await using relay = TestRelay.start({ events: [...w.events, part] });
  await using home = await TestHome.create([relay], { key: "" });
  const asked = [`31108:${w.owner.pubkey}:Part`, hex("bbbb1")];
  const [list, next] = [
    (await home.call("problem.list", { rocket: "Part" })).result,
    (await home.call("problem.next", { rocket: "Part" })).result,
  ];
  expect([[list.rocket, list.root], [next.rocket, next.root]]).toEqual([asked, asked]);
  const tree = (await home.call("problem.tree", { rocket: "Part" })).result;
  expect([tree.rocket, tree.root.id]).toEqual(asked);
});

Deno.test("history marks revisions without authority and says what changed", LOOSE, async () => {
  const w = world();
  const base = { id: hex("bbbb2"), root: w.top, parents: [w.at("bbbb1")], previous: w.leaf.id, genesis: w.leaf.id };
  const closed = problemEvent(w.owner, {
    ...base,
    title: "Leaf, fixed",
    status: "closed",
    at: T + 50,
    content: w.leaf.content,
  });
  const hijack = problemEvent(w.stranger, {
    ...base,
    owner: w.owner.pubkey,
    title: "Hijacked",
    maintainers: [w.stranger.pubkey],
    at: T + 60,
  });
  await using relay = TestRelay.start({ events: [...w.events, closed, hijack] });
  await using home = await TestHome.create([relay]);
  const { result } = await home.call("problem.history", { ref: w.at("bbbb2") });
  expect(result.problem.title).toBe("Leaf, fixed");
  expect(result.revisions.map(({ title, current, ignored, changed }) => ({ title, current, ignored, changed })))
    .toEqual([
      { title: "Hijacked", current: undefined, ignored: true, changed: expect.arrayContaining(["title"]) },
      { title: "Leaf, fixed", current: true, ignored: undefined, changed: ["title", "status"] },
      { title: "Leaf", current: undefined, ignored: undefined, changed: undefined },
    ]);
});

Deno.test("unverified, unresolved and deleted problems are marked plainly", LOOSE, async () => {
  const w = world();
  const helper = testKey();
  const orphan = problemEvent(helper, {
    id: hex("9999"),
    owner: w.owner.pubkey,
    title: "Orphan",
    root: w.top,
    parents: [w.top],
    maintainers: [helper.pubkey],
  });
  const tied = ["One", "Two"].map((title) =>
    problemEvent(w.owner, { id: hex("cccc2"), root: w.top, parents: [w.top], title, at: T + 90 })
  );
  const deletion = w.owner.sign({ kind: 5, tags: [["a", w.at("bbbb2")]] });
  await using relay = TestRelay.start({ events: [...w.events, orphan, ...tied, deletion] });
  await using home = await TestHome.create([relay]);
  const show = async (id: string) => (await home.call("problem.show", { ref: hex(id) })).result;
  const unproven = await show("9999");
  expect([unproven.unverified, unproven.blocked![0]]).toEqual([true, expect.stringContaining("unverified")]);
  const open = await show("cccc2");
  expect([open.status, open.candidates!.length, open.unresolved]).toEqual([
    "unresolved",
    2,
    expect.stringContaining("newest timestamp"),
  ]);
  const gone = await show("bbbb2");
  expect([gone.deleted ?? gone.unresolved, gone.blocked!.join()]).toEqual([
    expect.anything(),
    expect.stringContaining("deleted"),
  ]);
  const next = (await home.call("problem.next", {})).result.problems.map((row) => row.title);
  for (const title of ["Orphan", "One", "Two", "Leaf"]) expect(next).not.toContain(title);
});

Deno.test("two rockets with an equal claim to a tree: --rocket picks one", LOOSE, async () => {
  const w = world();
  const editor = testKey();
  const rival = rocketEvent(w.owner, { name: "Rival", problem: w.top, tags: [["p", editor.pubkey, "", "editor"]] });
  await using relay = TestRelay.start({ events: [...w.events, rival] });
  await using home = await TestHome.create([relay]);
  const plain = (await home.call("problem.show", { ref: "Leaf" })).result;
  expect([plain.rocket, plain.competingRockets!.length]).toEqual([undefined, 2]);
  const picked = (await home.call("problem.show", { ref: "Leaf", rocket: "Rival" })).result;
  expect([picked.rocket, picked.editors]).toEqual([
    `31108:${w.owner.pubkey}:Rival`,
    [npubEncode(editor.pubkey)],
  ]);
});

Deno.test("merits: ledger, request states, tally and votepower as strings", LOOSE, async () => {
  const w = world();
  const rocketAt = `31108:${w.owner.pubkey}:Coin`;
  const request = (key: TestKey, merits: number, at: number) =>
    key.sign({
      kind: 1409,
      created_at: at,
      tags: [["problem", "text", "Did work"], ["solution", "url", "https://x.example"], ["a", rocketAt], [
        "merits",
        String(merits),
      ], ["sats", String(merits)]],
    });
  const old = request(w.owner, 100, T);
  const fresh = request(w.worker, 50, T + 1);
  const vote = (key: TestKey, direction: string) =>
    key.sign({ kind: 1410, tags: [["a", rocketAt], ["request", fresh.id], ["vote", direction]] });
  const coin = rocketEvent(w.owner, {
    name: "Coin",
    tags: [["merit", `${w.owner.pubkey}:${old.id}:9007199254740991:0:100`]],
  });
  await using relay = TestRelay.start({
    events: [...w.events, coin, old, fresh, vote(w.owner, "ratify"), vote(w.stranger, "blackball")],
  });
  await using home = await TestHome.create([relay]);
  const list = (await home.call("merit.list", { rocket: "Coin" })).result;
  expect(list.requests.map((row) => row.state)).toEqual(["approved", "in-ledger"]);
  expect((await home.call("merit.list", { state: ["approved"] })).result.total).toBe(1);
  expect(list.requests.map((row) => row.merits)).toEqual(["50", "100"]);
  const { tally, solutions } = (await home.call("merit.show", { ref: fresh.id.slice(0, 12) })).result;
  expect([tally!.total, tally!.ratify, tally!.blackball, solutions[0].value]).toEqual([
    "900719925474099100",
    "900719925474099100",
    "0",
    "https://x.example",
  ]);
  expect(tally!.votes.map((item) => [item.vote, item.votepower])).toEqual([
    ["ratify", "900719925474099100"],
    ["blackball", "0"],
  ]);
  const ledger = (await home.call("rocket.merits", { ref: "Coin" })).result;
  expect([ledger.issued, ledger.holders[0].votepower]).toEqual(["100", "900719925474099100"]);
});

Deno.test("a rocket's older states are fetched by ID, and the first unknown one is named", LOOSE, async () => {
  const owner = testKey();
  const lost = rocketEvent(owner, { name: "Old", at: T });
  const middle = rocketEvent(owner, { name: "Old", at: T + 1, tags: [["parent", lost.id]] });
  const head = rocketEvent(owner, { name: "Old", at: T + 2, tags: [["parent", middle.id]] });
  await using newest = TestRelay.start({ events: [head], newestOnly: true });
  await using archive = TestRelay.start({ events: [middle] });
  archive.scopedOnly = true;
  await using home = await TestHome.create([newest, archive]);
  const { result } = await home.call("rocket.history", { ref: "Old" });
  expect(result.states.map((state) => state.id)).toEqual([head.id, middle.id]);
  expect(result.missing).toBe(lost.id);
});

Deno.test("a rocket state too large to read is announced where the one before it is shown", LOOSE, async () => {
  const owner = testKey();
  const top = problemEvent(owner, { id: "d".repeat(64), title: "Top" });
  const problem = problemAt(owner.pubkey, "d".repeat(64));
  const huge = rocketEvent(owner, {
    name: "Big",
    problem,
    at: 1_700_000_100,
    tags: [["mission", "x".repeat(MAX_EVENT_LENGTH)]],
  });
  await using full = TestRelay.start({ events: [huge] });
  await using relay = TestRelay.start({
    events: [top, rocketEvent(owner, { name: "Big", problem, at: 1_700_000_000 })],
  });
  await using home = await TestHome.create([relay, full]);
  const asked = async () => [
    await home.call("rocket.show", { ref: "Big", refresh: true }),
    await home.call("rocket.history", { ref: "Big" }),
    await home.call("rocket.merits", { ref: "Big" }),
    await home.call("problem.context", { ref: "Top" }),
  ];
  for (const { warnings } of await asked()) expect(warnings).toEqual([expect.stringContaining(huge.id)]);
  // A readable state that follows ends it.
  relay.add(rocketEvent(owner, { name: "Big", problem, at: 1_700_000_200 }));
  for (const { warnings } of await asked()) expect(warnings).toEqual([]);
});
