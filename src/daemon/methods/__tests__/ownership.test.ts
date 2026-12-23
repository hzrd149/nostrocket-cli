import { expect } from "@std/expect";
import { npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import { problemAt, problemEvent, type ProblemFields, rocketEvent, testKey } from "../../../testing/events.ts";
import { LOOSE, TestHome } from "../../../testing/home.ts";
import { TestRelay } from "../../../testing/relay.ts";

const T = Math.floor(Date.now() / 1000) - 10_000;
const hex = (start: string) => start.padEnd(64, "0");

/**
 * Root (Main; Fake by a stranger) ┬ Project (Core and Twin, parts of Main; Evil by a stranger) ─ Leaf (open)
 *                                 └ Side (open)
 */
function world() {
  const [owner, stranger] = [testKey(), testKey()];
  const at = (id: string) => problemAt(owner.pubkey, hex(id));
  const top = at("aaaa1");
  const add = (fields: ProblemFields) => problemEvent(owner, { root: top, parents: [top], at: T, ...fields });
  const rocketAt = (name: string, key = owner) => `31108:${key.pubkey}:${name}`;
  const repo = (name: string, key = owner) => `30617:${key.pubkey}:${name}`;
  const part = ["a", rocketAt("Main"), "", "carrier"];
  const events = [
    problemEvent(owner, { id: hex("aaaa1"), title: "Root", status: "children", at: T }),
    add({ id: hex("bbbb1"), title: "Project", status: "children", tags: [["a", repo("shared"), "", "repository"]] }),
    add({ id: hex("bbbb2"), title: "Leaf", parents: [at("bbbb1")] }),
    add({ id: hex("cccc1"), title: "Side" }),
    rocketEvent(owner, { name: "Main", problem: top, at: T, tags: [["repo", repo("main")]] }),
    rocketEvent(owner, { name: "Core", problem: at("bbbb1"), at: T, tags: [part, ["repo", repo("core")]] }),
    rocketEvent(owner, { name: "Twin", problem: at("bbbb1"), at: T, tags: [part] }),
    rocketEvent(stranger, {
      name: "Evil",
      problem: at("bbbb1"),
      at: T,
      tags: [part, ["repo", repo("evil", stranger)]],
    }),
    rocketEvent(stranger, {
      name: "Fake",
      problem: top,
      at: T,
      tags: [["repo", repo("fake", stranger)], ["p", stranger.pubkey, "", "editor"]],
    }),
    rocketEvent(owner, { name: "Idea", at: T, tags: [["repo", repo("idea")]] }),
  ];
  return { owner, stranger, at, top, rocketAt, repo, events };
}

const codes = (result: { repositories: { coordinate: string }[] }) =>
  result.repositories.map(({ coordinate }) => coordinate.split(":")[2]);

Deno.test("context keeps the rocket that was asked for apart from the one that governs", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const { result } = await home.call("problem.context", { ref: "Leaf", rocket: "Core" });
  expect(result.rocket).toMatchObject({ name: "Main", why: expect.stringContaining("owns") });
  expect(result.selected).toMatchObject({ name: "Core", relation: "encloses", inTree: true, problem: hex("bbbb1") });
  expect(result.selected!.unvouched).toBeUndefined();
  expect(codes(result)).toEqual(["shared", "main", "core"]);
  expect(result.repositories.find((it) => it.coordinate === w.repo("core"))!.from)
    .toEqual([{ source: "selected", rocket: w.rocketAt("Core") }]);
  expect(result.repositories.find((it) => it.coordinate === w.repo("main"))!.from)
    .toEqual([{ source: "governing", rocket: w.rocketAt("Main") }]);
});

Deno.test(
  "context without --rocket names the rockets around the problem, and the code of the vouched ones",
  LOOSE,
  async () => {
    const w = world();
    await using relay = TestRelay.start({ events: w.events });
    await using home = await TestHome.create([relay]);
    const { result } = await home.call("problem.context", { ref: "Leaf" });
    expect([result.rocket!.name, result.selected, codes(result)]).toEqual(["Main", undefined, [
      "shared",
      "main",
      "core",
    ]]);
    expect(result.repositories[2].from).toEqual([{ source: "related", rocket: w.rocketAt("Core") }]);
    // Naming the one that governs says no more about which part of the project is meant; naming another part does.
    for (const [rocket, expected] of [["Main", ["shared", "main", "core"]], ["Twin", ["shared", "main"]]] as const) {
      expect([rocket, codes((await home.call("problem.context", { ref: "Leaf", rocket })).result)])
        .toEqual([rocket, expected]);
    }
    expect(result.repositories[0].from).toEqual([{ source: "ancestor", id: hex("bbbb1") }]);
    const rows = result.related!.items.map((it) => [it.name, it.relation, it.hasRepository, it.unvouched]);
    expect(rows.slice(0, 2).sort()).toEqual([
      ["Core", "encloses", true, undefined],
      ["Twin", "encloses", undefined, undefined],
    ]);
    expect(rows.slice(2).sort()).toEqual([["Evil", "encloses", true, true], ["Fake", "encloses", true, true]]);
    // From the top they are below it, or about the same problem.
    const top = (await home.call("problem.context", { ref: "Root" })).result;
    expect(Object.fromEntries(top.related!.items.map((it) => [it.name, it.relation])))
      .toEqual({ Core: "nested", Twin: "nested", Evil: "nested", Fake: "same" });
  },
);

Deno.test("an outsider's rocket gives no authority and is marked, also when it was asked for", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay], { key: nsecEncode(w.stranger.secret) });
  const plain = (await home.call("problem.context", { ref: "Leaf" })).result;
  for (const name of ["Evil", "Fake"]) {
    const { result } = await home.call("problem.context", { ref: "Leaf", rocket: name });
    expect([result.rocket, result.you, result.problem]).toEqual([plain.rocket, plain.you, plain.problem]);
    expect(result.selected).toMatchObject({ name, inTree: true, unvouched: true, note: expect.anything() });
    const own = result.repositories.filter((it) => it.from.some(({ source }) => source === "selected"));
    expect(own).toEqual([{
      coordinate: w.repo(name.toLowerCase(), w.stranger),
      from: [{ source: "selected", rocket: w.rocketAt(name, w.stranger), unvouched: true }],
    }]);
  }
  const { result: tree } = await home.call("problem.tree", { rocket: "Evil" });
  expect([tree.rocket, tree.governing]).toEqual([w.rocketAt("Evil", w.stranger), w.rocketAt("Main")]);
});

Deno.test("a stranger's rocket about their own problem below is not vouched for above it", LOOSE, async () => {
  const w = world();
  const bait = problemEvent(w.stranger, { id: hex("eeee1"), title: "Bait", root: w.top, parents: [w.at("bbbb2")] });
  const lure = rocketEvent(w.stranger, { name: "Lure", problem: problemAt(w.stranger.pubkey, hex("eeee1")) });
  await using relay = TestRelay.start({ events: [...w.events, bait, lure] });
  await using home = await TestHome.create([relay]);
  const { result } = await home.call("problem.context", { ref: "Leaf" });
  expect(result.related!.items.find(({ name }) => name === "Lure")).toMatchObject({
    relation: "nested",
    unvouched: true,
  });
});

Deno.test("a problem outside the selected rocket's tree is said to be, and gets none of its code", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  for (const [ref, relation] of [["Side", "none"], ["Root", "nested"]]) {
    const { result } = await home.call("problem.context", { ref, rocket: "Core" });
    expect(result.selected).toMatchObject({
      name: "Core",
      relation,
      inTree: false,
      note: expect.stringContaining("not"),
    });
    expect(codes(result)).toEqual(["main"]);
  }
  await expect(home.call("problem.context", { ref: "Leaf", rocket: "Idea" })).rejects.toThrow("names no problem");
});

Deno.test(
  "competing rockets: none governs until one is picked, and the other one's code stays out",
  LOOSE,
  async () => {
    const w = world();
    const rival = rocketEvent(w.owner, {
      name: "Rival",
      problem: w.top,
      tags: [["repo", w.repo("rival")], ["p", w.stranger.pubkey, "", "editor"]],
    });
    await using relay = TestRelay.start({ events: [...w.events, rival] });
    await using home = await TestHome.create([relay]);
    const plain = (await home.call("problem.context", { ref: "Leaf" })).result;
    expect([plain.rocket, codes(plain)]).toEqual([undefined, ["shared", "core"]]);
    expect(plain.related!.items.filter((it) => it.relation === "competes").map((it) => it.name).sort())
      .toEqual(["Main", "Rival"]);
    const picked = (await home.call("problem.context", { ref: "Leaf", rocket: "Rival" })).result;
    expect(picked.rocket).toMatchObject({ name: "Rival", why: expect.stringContaining("you picked it") });
    expect(picked.selected).toMatchObject({ relation: "governs", inTree: true });
    expect(picked.problem.editors).toEqual([npubEncode(w.stranger.pubkey)]);
    // Under Rival the stranger is an editor, and so has a say that vouches for their other rocket.
    expect(codes(picked)).toEqual(["shared", "rival", "core", "evil"]);
    // A part of one of them does not decide between them.
    const part = (await home.call("problem.context", { ref: "Leaf", rocket: "Core" })).result;
    expect([part.rocket, part.selected!.relation, codes(part)]).toEqual([undefined, "encloses", ["shared", "core"]]);
    const { rockets } = (await home.call("rocket.list", { stats: true })).result;
    expect(rockets.filter((it) => it.competes).map((it) => it.name).sort()).toEqual(["Main", "Rival"]);
  },
);

Deno.test(
  "rocket list: plain as before, --stats adds what there is to do, --active keeps those with work",
  LOOSE,
  async () => {
    const w = world();
    const lost = rocketEvent(w.owner, { name: "Lost", problem: w.at("9999") });
    await using relay = TestRelay.start({ events: [...w.events, lost] });
    await using home = await TestHome.create([relay]);
    const plain = (await home.call("rocket.list", {})).result;
    expect([plain.total, plain.rockets.some((it) => "startable" in it || "tree" in it)]).toEqual([7, false]);
    const { rockets } = (await home.call("rocket.list", { stats: true })).result;
    const row = (name: string) => rockets.find((it) => it.name === name)!;
    for (const name of ["Main", "Core", "Twin", "Evil", "Fake"]) {
      const { total } = (await home.call("problem.next", { rocket: name })).result;
      expect([name, row(name).startable]).toEqual([name, total]);
      const coded = (await home.call("problem.next", { rocket: name, hasRepo: true })).result;
      expect([name, row(name).startableWithRepository]).toEqual([name, coded.total]);
    }
    expect(row("Main")).toMatchObject({ tree: "whole", startable: 2, hasRepository: true });
    expect(row("Main").sharedTreeWith).toEqual([
      { coordinate: w.rocketAt("Fake", w.stranger), name: "Fake", unvouched: true },
    ]);
    expect(row("Core")).toMatchObject({ tree: "nested", startable: 1, carrier: w.rocketAt("Main") });
    expect(row("Core").sharedTreeWith).toEqual([
      { coordinate: w.rocketAt("Twin"), name: "Twin" },
      { coordinate: w.rocketAt("Evil", w.stranger), name: "Evil", unvouched: true },
    ]);
    expect([row("Core").unvouched, row("Evil").unvouched]).toEqual([undefined, true]);
    expect(row("Idea")).toMatchObject({ tree: "none", startable: 0, hasRepository: true });
    expect([row("Lost").tree, row("Lost").startable]).toEqual(["not-found", undefined]);
    const active = (await home.call("rocket.list", { active: true, limit: 2 })).result;
    expect([active.total, active.rockets.length, "tree" in active.rockets[0]]).toEqual([5, 2, false]);
  },
);

Deno.test("rocket show says who governs, what is around it, and whether anybody vouches for it", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const show = async (ref: string) => (await home.call("rocket.show", { ref })).result;
  const core = await show("Core");
  expect([core.governing!.name, core.within!.title, core.unvouched]).toEqual(["Main", "Root", undefined]);
  expect(core.related!.items.map((it) => [it.name, it.relation]).slice(0, 1)).toEqual([["Twin", "same"]]);
  const main = await show("Main");
  expect([main.governing, main.within, main.notGoverning]).toEqual([undefined, undefined, undefined]);
  expect([(await show("Evil")).unvouched, (await show("Fake")).unvouched]).toEqual([true, true]);
  expect((await show("Fake")).notGoverning).toContain("speaks for this tree");
  const idea = await show("Idea");
  expect([main.tree, core.tree, idea.tree]).toEqual(["whole", "nested", "none"]);
  expect([idea.governing, idea.related, idea.unvouched]).toEqual([undefined, undefined, undefined]);
});

Deno.test("rocket list --stats counts the code of vouched rockets below, and no stranger's", LOOSE, async () => {
  const [owner, stranger] = [testKey(), testKey()];
  const at = (id: string) => problemAt(owner.pubkey, hex(id));
  const top = at("aaaa1");
  const add = (id: string, parent = top) =>
    problemEvent(owner, { id: hex(id), title: id, root: top, parents: [parent] });
  const repo = (key: typeof owner) => ["repo", `30617:${key.pubkey}:code`];
  await using relay = TestRelay.start({
    events: [
      problemEvent(owner, { id: hex("aaaa1"), title: "Root", status: "children" }),
      add("bbbb1"),
      add("bbbb2", at("bbbb1")),
      add("cccc1"),
      rocketEvent(owner, { name: "Main", problem: top }),
      rocketEvent(owner, { name: "Core", problem: at("bbbb1"), tags: [repo(owner)] }),
      rocketEvent(owner, { name: "Plain", problem: at("bbbb1") }),
      rocketEvent(stranger, { name: "Fake", problem: top, tags: [repo(stranger)] }),
    ],
  });
  await using home = await TestHome.create([relay]);
  const { rockets } = (await home.call("rocket.list", { stats: true })).result;
  const rows = rockets.map((it) => [it.name, it.startable, it.startableWithRepository, it.hasRepository]).sort();
  expect(rows).toEqual([["Core", 1, 1, true], ["Fake", 2, 2, true], ["Main", 2, 1, false], ["Plain", 1, 0, false]]);
  for (const [rocket, , count] of rows) {
    const { total } = (await home.call("problem.next", { rocket: rocket as string, hasRepo: true })).result;
    expect([rocket, total]).toEqual([rocket, count]);
  }
});
