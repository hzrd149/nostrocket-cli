/** Ways that keys without standing, or with too little, once gained or destroyed something. */
import { expect } from "@std/expect";
import {
  actionable,
  ancestorOwners,
  ANCESTRY_LIMIT,
  assertLedgerPreserved,
  buildLedgerAdd,
  buildRevision,
  buildWorkflowEvent,
  coordinateOwner,
  descendants,
  effectiveClaim,
  indexActions,
  nextCreatedAt,
  type NostrEvent,
  openChildren,
  parseMeritRequest,
  parseRocket,
  permissions,
  type ProblemNode,
  settlePermission,
  walkTree,
} from "../mod.ts";
import {
  action,
  build,
  CLOCK,
  EDITOR,
  event,
  expectCode,
  hex,
  MAINTAINER,
  nextId,
  OUTSIDER,
  OWNER,
  problem,
  revision,
  rocketEvent,
  ROOT,
  ROOT_OWNER,
  sign,
} from "./helpers.ts";

const PROBLEM = problem(OWNER, "2");
const root = revision(ROOT, { at: 1 });
const FAR = Number.MAX_SAFE_INTEGER;
const node = (events: NostrEvent[], coordinate = PROBLEM): ProblemNode =>
  build([root, ...events]).problems.get(coordinate)!;
const title = (events: NostrEvent[]) => node(events).head?.title;
const theirTree = problem(OUTSIDER, "99");
/** A complete tree and rocket controlled by the outsider. */
const theirs = [
  revision(theirTree, { root: theirTree, parents: [], at: 1 }),
  rocketEvent("Theirs", { by: OUTSIDER, problem: theirTree, editors: [OUTSIDER] }),
];

Deno.test("children: a stranger's child neither blocks its parent nor goes unreported", () => {
  const parent = revision(PROBLEM);
  const child = problem(OUTSIDER, "66");
  const check = (...events: NostrEvent[]) => {
    const state = build([root, parent, ...events]);
    const at = state.problems.get(PROBLEM)!;
    const { blocking, unvouched } = openChildren(state, at);
    const work = actionable(state, indexActions([]), CLOCK).find((item) => item.node === at);
    expect(work !== undefined).toBe(!blocking.length);
    expect(permissions(state, at, hex("9")).actions.claim.allowed).toBe(!blocking.length);
    if (work) expect(work.unvouched).toEqual(unvouched);
    return [blocking.length, unvouched.length];
  };
  const stranger = revision(child, { parents: [PROBLEM] });
  expect(check(stranger)).toEqual([0, 1]);
  expect(check(revision(child, { parents: [PROBLEM], status: "closed" }))).toEqual([0, 0]);
  expect(check(stranger, event(5, OUTSIDER, 20, [["a", child]]))).toEqual([0, 0]);
  // Someone with standing can vouch for it by revising it, and their own children always count.
  const adopted = revision(child, { by: ROOT_OWNER, at: 20, parents: [PROBLEM], previous: stranger });
  expect(check(stranger, adopted)).toEqual([1, 0]);
  expect(check(revision(problem(OWNER, "67"), { parents: [PROBLEM] }))).toEqual([1, 0]);
  expect(check(revision(problem(ROOT_OWNER, "68"), { parents: [PROBLEM] }))).toEqual([1, 0]);
  // Under an editor list only editors have standing.
  const list = rocketEvent("R", { editors: [EDITOR] });
  expect(check(list, stranger, revision(problem(EDITOR, "69"), { parents: [PROBLEM] }))).toEqual([1, 1]);
  // Using the owner's key in a coordinate proves nothing without the owner's signature.
  const forged = revision(problem(OWNER, "70"), { by: OUTSIDER, parents: [PROBLEM], maintainers: [OUTSIDER] });
  expect(check(forged)).toEqual([0, 1]);
});

Deno.test("scale: a chain of problems with distinct owners stays linear", () => {
  const key = (index: number) => `1${index.toString(16).padStart(63, "0")}`;
  const at = (index: number) => problem(key(index), (index + 16).toString(16));
  const depth = 20_000;
  const chain = Array.from(
    { length: depth },
    (_, index) => revision(at(index), { parents: [index ? at(index - 1) : ROOT] }),
  );
  const state = build([root, ...chain]);
  expect(descendants(state, ROOT)).toHaveLength(depth);
  expect(ancestorOwners(state, at(depth - 1))).toHaveLength(ANCESTRY_LIMIT + 1);
  expect(actionable(state, indexActions([]), CLOCK).length).toBeGreaterThan(0);
});

Deno.test("ledger: votes without votepower are not embedded, and growth is limited", () => {
  const extra = [["merit", `${ROOT_OWNER}:${nextId()}:5:0:10`]];
  const rocket = parseRocket(rocketEvent("R", { extra }))!;
  const about = [["a", rocket.coordinate]];
  const request = parseMeritRequest(event(1409, OUTSIDER, 10, [...about, ["problem", "text", "x"], ["merits", "5"]]))!;
  const vote = (by: string, content = "") =>
    event(1410, by, 11, [...about, ["request", request.id], ["vote", "ratify"]], content);
  const add = (votes: NostrEvent[], maxGrowthBytes?: number) =>
    buildLedgerAdd({ rocket, request, votes, pubkey: ROOT_OWNER, createdAt: 20, maxGrowthBytes }).template;
  const real = vote(ROOT_OWNER);
  const spam = Array.from(
    { length: 200 },
    (_, index) => vote(`1${index.toString(16).padStart(63, "0")}`, "y".repeat(1000)),
  );
  expect(add([real, ...spam])).toEqual(add([real]));
  expect(expectCode("REFUSED", () => add([vote(ROOT_OWNER, "é".repeat(40_000))])).message).toContain("65536");
  expectCode("REFUSED", () => add([real], 100));
});

Deno.test("ledger: one call cannot add the same request twice", () => {
  const { event: before } = parseRocket(rocketEvent("R"))!;
  const id = nextId();
  const added = [["merit", `${OWNER}:${id}:0:0:5`], ["merit", `${OUTSIDER}:${id}:0:0:5`]];
  expectCode("REFUSED", () => assertLedgerPreserved(before, { ...before, tags: [...before.tags, ...added] }, added));
});

Deno.test("membership: a stranger's tree cannot capture or freeze a problem", () => {
  const list = rocketEvent("R", { editors: [EDITOR] });
  const real = revision(PROBLEM, { by: EDITOR, at: 20, title: "Real", genesis: hex("7"), previous: hex("7") });
  const later = revision(PROBLEM, { by: OUTSIDER, at: 30, root: theirTree, parents: [theirTree], title: "Theirs" });
  const alone = node([list, real]);
  expect([alone.head!.title, alone.resolution]).toEqual(["Real", { state: "resolved", verified: false }]);
  expect(title([list, real, ...theirs, later])).toBe("Real");
  // A backdated claim loses to a tree the reader follows, or one the owner is known to use.
  const early = revision(PROBLEM, { by: OUTSIDER, at: 2, root: theirTree, parents: [theirTree], title: "Theirs" });
  const events = [root, list, real, ...theirs, early];
  expect(build(events, { trees: [ROOT] }).problems.get(PROBLEM)!.head!.title).toBe("Real");
  expect(build([...events, revision(problem(OWNER, "50"))]).problems.get(PROBLEM)!.head!.title).toBe("Real");
  expectCode("CONFLICT", () => buildRevision(build(events), PROBLEM, OUTSIDER, { title: "x" }, 40));
});

Deno.test("removal: a genesis link does not let a removed maintainer back in", () => {
  const first = revision(PROBLEM, { at: 10, maintainers: [MAINTAINER] });
  const removed = revision(PROBLEM, { at: 20, title: "Removed", genesis: first, previous: first });
  const back = revision(PROBLEM, {
    by: MAINTAINER,
    at: 15,
    title: "Back",
    genesis: removed,
    maintainers: [MAINTAINER],
  });
  expect(title([first, removed, back])).toBe("Removed");
  // Even from a current maintainer, the link replaces only a first event.
  const kept = revision(PROBLEM, { at: 20, title: "Kept", previous: first, maintainers: [MAINTAINER] });
  expect(title([first, kept, revision(PROBLEM, { by: MAINTAINER, at: 15, genesis: kept, maintainers: [MAINTAINER] })]))
    .toBe("Kept");
});

Deno.test("removal: a parent's owner cannot undo losing that parent", () => {
  const theirs = problem(OUTSIDER, "3");
  const kept = problem(EDITOR, "4");
  const parents = [revision(theirs, { at: 2 }), revision(kept, { at: 2 })];
  const first = revision(PROBLEM, { at: 10, parents: [theirs, kept], maintainers: [MAINTAINER] });
  const move = (by: string) =>
    revision(PROBLEM, { by, at: 50, title: "Moved", previous: first, parents: [kept], maintainers: [MAINTAINER] });
  const undo = (at: number) =>
    revision(PROBLEM, {
      by: OUTSIDER,
      at,
      title: "Undone",
      previous: first,
      parents: [theirs],
      maintainers: [MAINTAINER],
    });
  for (const by of [OWNER, MAINTAINER, EDITOR]) {
    expect(title([...parents, first, move(by), undo(49)])).toBe("Moved");
  }
  // Building on the old revision later does not work either, once the owner or a maintainer has moved the problem.
  for (const by of [OWNER, MAINTAINER]) expect(title([...parents, first, move(by), undo(60)])).toBe("Moved");
  // Before any move their right is real.
  expect(title([...parents, first, undo(49)])).toBe("Undone");
  // The owner of a parent that an ancestor's owner chose has rights too.
  const rehomed = revision(PROBLEM, { by: ROOT_OWNER, at: 20, previous: first, parents: [problem(hex("9"), "5")] });
  const next = revision(PROBLEM, { by: hex("9"), at: 30, title: "Next", previous: rehomed });
  expect(title([...parents, revision(problem(hex("9"), "5"), { at: 2 }), first, rehomed, next])).toBe("Next");
});

Deno.test("maintainers: citing an unknown revision does not add any", () => {
  const first = revision(PROBLEM, { at: 10, maintainers: [MAINTAINER] });
  const listed = [MAINTAINER, OUTSIDER];
  const add = revision(PROBLEM, { by: MAINTAINER, at: 20, genesis: first, previous: hex("9"), maintainers: listed });
  const puppet = revision(PROBLEM, { by: OUTSIDER, at: 30, title: "Puppet", previous: add, maintainers: listed });
  const state = build([root, first, add, puppet]);
  const at = state.problems.get(PROBLEM)!;
  expect([at.head!.id, at.maintainers]).toEqual([add.id, [MAINTAINER]]);
  for (const by of [OWNER, MAINTAINER]) {
    const { tags } = buildRevision(state, PROBLEM, by, { title: "x" }, 40);
    expect(tags.some((tag) => tag[1] === OUTSIDER)).toBe(false);
  }
});

Deno.test("identity: a revision cannot change a problem's tree or first event, and edits never copy a change", () => {
  const first = revision(PROBLEM, { at: 10, title: "First", maintainers: [MAINTAINER] });
  const forge = (input: { root?: string; genesis?: string; extra?: string[][] }, by = MAINTAINER) =>
    revision(PROBLEM, { by, at: 20, title: "Forged", previous: first, maintainers: [MAINTAINER], ...input });
  const linked = revision(PROBLEM, {
    at: 15,
    title: "Linked",
    previous: first,
    maintainers: [MAINTAINER],
    extra: [["E", root.id, "", ROOT_OWNER]],
  });
  const cases: [NostrEvent, string][] = [
    [forge({ root: theirTree }), "Linked"],
    [forge({ genesis: hex("7") }), "Linked"],
    [forge({ extra: [["E", hex("7"), "", ROOT_OWNER]] }), "Linked"],
  ];
  for (const [forged, expected] of cases) {
    const state = build([root, ...theirs, first, linked, forged]);
    const at = state.problems.get(PROBLEM)!;
    expect([at.head!.title, at.root, at.genesisId]).toEqual([expected, ROOT, first.id]);
    expect(at.warnings).toContain("identity-altered");
  }
  // The owner may sign a revision with wrong tags by mistake; the next edit puts them right.
  const slip = revision(PROBLEM, {
    at: 30,
    root: theirTree,
    genesis: hex("7"),
    previous: first,
    extra: [["E", hex("7"), "", OUTSIDER], ["P", OUTSIDER], ["K", "1"]],
  });
  const { tags } = buildRevision(build([root, first, slip]), PROBLEM, OWNER, { title: "x" }, 40);
  const only = (name: string, marker?: string) =>
    tags.filter((tag) => tag[0] === name && (!marker || tag[3] === marker)).map((tag) => tag[1]);
  expect([only("A"), only("E"), only("K"), only("P")]).toEqual([[ROOT], [root.id], ["31971"], [ROOT_OWNER]]);
  expect([only("a", "origin"), only("e", "genesis")]).toEqual([[PROBLEM], [first.id]]);
});

Deno.test("identity: a suspended owner cannot regain control with a new first event", () => {
  const list = rocketEvent("R", { editors: [EDITOR] });
  const edited = revision(PROBLEM, { by: EDITOR, at: 20, title: "Edited", genesis: hex("7"), previous: hex("7") });
  for (const at of [5, 30]) expect(title([list, edited, revision(PROBLEM, { at, title: "Again" })])).toBe("Edited");
  // One editor's forged link does not outweigh the first event the owner and another editor agree on.
  const first = revision(PROBLEM, { at: 10 });
  const agreed = revision(PROBLEM, { by: EDITOR, at: 20, title: "Agreed", genesis: first, previous: first });
  const forged = revision(PROBLEM, { by: MAINTAINER, at: 30, title: "Forged", genesis: hex("7"), previous: agreed });
  expect(title([rocketEvent("R", { editors: [EDITOR, MAINTAINER] }), first, agreed, forged])).toBe("Agreed");
});

Deno.test("time: a far-future revision has no effect, and the owner can always recover", () => {
  const first = revision(PROBLEM, { at: 10, title: "First", maintainers: [MAINTAINER] });
  const frozen = revision(PROBLEM, {
    by: MAINTAINER,
    at: FAR,
    title: "Frozen",
    previous: first,
    maintainers: [MAINTAINER],
  });
  const state = build([root, first, frozen]);
  const at = state.problems.get(PROBLEM)!;
  expect([at.head!.title, at.revisions.length, at.warnings]).toEqual(["First", 2, ["future-revision"]]);
  const when = nextCreatedAt(CLOCK, at.head!.event);
  expect(when).toBe(CLOCK);
  const fixed = sign(buildRevision(state, PROBLEM, OWNER, { title: "Fixed", maintainers: [] }, when), OWNER);
  expect(title([first, frozen, fixed])).toBe("Fixed");
  const soon = (skew: number) => revision(PROBLEM, { at: CLOCK + skew, title: "Soon", previous: first });
  expect([title([first, soon(900)]), title([first, soon(901)])]).toEqual(["Soon", "First"]);
});

Deno.test("deletion: a suspended owner, or a far-future request, deletes nothing", () => {
  const first = revision(PROBLEM, { at: 10 });
  const edited = revision(PROBLEM, { by: EDITOR, at: 20, title: "Edited", genesis: first, previous: first });
  const all = (at: number) => event(5, OWNER, at, [["a", PROBLEM]]);
  const listed = [rocketEvent("R", { editors: [EDITOR] }), first, edited];
  expect(node([...listed, all(30)]).deletion).toBeUndefined();
  expect(node([first, all(FAR)]).deletion).toBeUndefined();
  expect(node([first, all(30)]).deletion).toBeDefined();
  // Deleting the first event leaves the editors' work, and its proof, in place.
  const partial = node([...listed, event(5, OWNER, 30, [["e", first.id]])]);
  expect([partial.head!.title, partial.resolution]).toEqual(["Edited", { state: "resolved", verified: true }]);
});

Deno.test("deletion: naming one revision removes only that revision", () => {
  const first = revision(PROBLEM, { at: 10, title: "First", maintainers: [MAINTAINER] });
  const second = revision(PROBLEM, {
    by: MAINTAINER,
    at: 20,
    title: "Second",
    previous: first,
    maintainers: [MAINTAINER],
  });
  const remove = (by: string, target: NostrEvent) => event(5, by, 30, [["e", target.id]]);
  const back = node([first, second, remove(MAINTAINER, second)]);
  expect([back.head!.title, back.deletion]).toEqual(["First", undefined]);
  expect(title([first, second, remove(OWNER, second)])).toBe("Second");
  const gone = node([first, remove(OWNER, first)]);
  expect(gone.resolution).toEqual({ state: "unresolved", reason: "deleted" });
  expect(gone.deletion).toMatchObject({ scope: "event" });
});

Deno.test("deletion: advice and the builder agree", () => {
  const state = build([root, revision(PROBLEM), event(5, OWNER, 11, [["a", PROBLEM]])]);
  const { actions, nextStatuses, canRevise } = permissions(state, state.problems.get(PROBLEM)!, OWNER);
  expect([canRevise, nextStatuses]).toEqual([false, []]);
  for (const name of ["edit", "status", "move", "accept-solution", "claim", "comment", "create-child"] as const) {
    expect(actions[name]).toMatchObject({ allowed: false, code: "CONFLICT" });
  }
  expectCode("CONFLICT", () => buildRevision(state, PROBLEM, OWNER, { status: "closed" }, 30));
  expectCode("CONFLICT", () => buildWorkflowEvent(state, PROBLEM, OWNER, { type: "comment", text: "Hi" }, 30));
});

Deno.test("rockets: a rover or deleted rocket does not govern even when the root names it", () => {
  const coordinate = `31108:${OUTSIDER}:R`;
  const named = revision(ROOT, { at: 1, extra: [["a", coordinate, "", "rocket"]] });
  const kind = (...events: NostrEvent[]) => build([named, revision(PROBLEM), ...events]).authorities.get(ROOT)!.kind;
  const plain = rocketEvent("R", { by: OUTSIDER, editors: [OUTSIDER] });
  expect(kind(plain)).toBe("editors");
  expect(kind(plain, event(5, OUTSIDER, 99, [["a", coordinate]]))).toBe("maintainers");
  const carrier = [["a", `31108:${OUTSIDER}:Big`, "", "carrier"]];
  expect(kind(rocketEvent("R", { by: OUTSIDER, editors: [OUTSIDER], extra: carrier }))).toBe("maintainers");
});

Deno.test("scale: floods of links, revisions and claims are handled", () => {
  const ids = Array.from({ length: 150_000 }, () => nextId());
  const cited = revision(PROBLEM, { previous: ids });
  const claim = action(PROBLEM, cited, OUTSIDER, 20, "claim");
  expect(effectiveClaim(node([cited]), indexActions([claim]), 30)?.eventId).toBe(claim.id);

  const size = 10_000;
  const key = (index: number) => `1${index.toString(16).padStart(63, "0")}`;
  const parents = [ROOT, ...Array.from({ length: size }, (_, index) => problem(OUTSIDER, (index + 16).toString(16)))];
  const first = revision(PROBLEM, { parents });
  const junk = Array.from({ length: size }, (_, index) => revision(PROBLEM, { by: key(index), at: 20 }));
  const claims = junk.map((_, index) => action(PROBLEM, first, key(index), 20, "claim"));
  const start = performance.now();
  const flooded = node([first, ...junk]);
  expect(effectiveClaim(flooded, indexActions(claims), 30)).toBeDefined();
  expect(performance.now() - start).toBeLessThan(5000); // Quadratic work here took far longer.
});

Deno.test("edits: unrelated tags survive title, move and repository changes", () => {
  const unrelated = [
    ["e", hex("5"), "", ROOT_OWNER],
    ["k", "1111"],
    ["a", `30617:${OUTSIDER}:f`, "", "fork"],
    ["zz"],
  ];
  const first = revision(PROBLEM, { title: "# Kept\nas is", extra: [...unrelated, ["e", root.id, "", ROOT_OWNER]] });
  const target = problem(OWNER, "3");
  const state = build([root, first, revision(target)]);
  const edit = (changes: Parameters<typeof buildRevision>[3]) => buildRevision(state, PROBLEM, OWNER, changes, 30).tags;
  const repositories = [{ coordinate: `30617:${OWNER}:r` }];
  for (const tags of [edit({ status: "closed" }), edit({ parents: [target] }), edit({ repositories })]) {
    for (const tag of [...unrelated, ["title", "# Kept\nas is"]]) expect(tags).toContainEqual(tag);
  }
  const moved = edit({ parents: [target] });
  expect(moved.some((tag) => tag[0] === "e" && tag[1] === root.id)).toBe(false);
  expect(edit({ repositories }).filter((tag) => tag[3] === "repository")).toHaveLength(1);
});

/** A chain below the root. The `index`th problem hangs from the one before it. */
const link = (index: number) => problem(`1${index.toString(16).padStart(63, "0")}`, (index + 16).toString(16));
const chain = (depth: number) =>
  Array.from({ length: depth }, (_, index) => revision(link(index), { parents: [index ? link(index - 1) : ROOT] }));

Deno.test("ancestry: the limit is exact, reported, and never applies to direct parents or maintainers", () => {
  const owner = coordinateOwner(link(0));
  const edge = ANCESTRY_LIMIT + 1; // The first link is a direct parent, which the limit does not count.
  const by = (key: string, index: number) =>
    revision(link(index), { by: key, at: 20, title: "Edited", parents: [link(index - 1)] });
  const state = build([root, ...chain(edge + 5), by(owner, edge), by(owner, edge + 1)]);
  const at = (index: number) => state.problems.get(link(index))!;
  const edited = (index: number) => at(index).head!.title === "Edited";
  expect([edited(edge), edited(edge + 1)]).toEqual([true, false]);
  // Reading and advice agree with each other.
  expect(permissions(state, at(edge), owner).canRevise).toBe(true);
  expect(permissions(state, at(edge + 1), owner).canRevise).toBe(false);
  expect(ancestorOwners(state, link(edge))).toContain(owner);
  expect(at(edge + 2).warnings).toContain("ancestry-limit");
  expect(at(5).warnings).not.toContain("ancestry-limit");

  // Every direct parent counts, however many there are and however much hangs above the first.
  const parents = [
    link(edge),
    ...Array.from({ length: 1500 }, (_, index) => problem(OWNER, (index + 9000).toString(16))),
  ];
  parents.push(problem(OUTSIDER, "3"));
  const wide = revision(PROBLEM, { parents, maintainers: [MAINTAINER] });
  for (const key of [OUTSIDER, MAINTAINER]) {
    const next = revision(PROBLEM, {
      by: key,
      at: 20,
      title: "Next",
      previous: wide,
      parents,
      maintainers: [MAINTAINER],
    });
    const full = build([root, ...chain(edge + 5), wide, next]);
    expect(full.problems.get(PROBLEM)!.head!.title).toBe("Next");
    expect(permissions(full, full.problems.get(PROBLEM)!, key).canRevise).toBe(true);
  }
});

Deno.test("ancestry: a stranger cannot lengthen what is above a problem", () => {
  const parent = problem(EDITOR, "3");
  const junk = Array.from({ length: 1200 }, (_, index) => problem(OUTSIDER, (index + 500).toString(16)));
  const long = revision(parent, { by: OUTSIDER, at: 20, parents: [...junk, ROOT], maintainers: [OUTSIDER] });
  const child = revision(PROBLEM, { parents: [parent] });
  const flood = junk.map((item) => revision(item, { at: 2 }));
  const held = build([root, revision(parent, { at: 2 }), child, ...flood, long]);
  expect(ancestorOwners(held, PROBLEM)).toEqual([EDITOR, ROOT_OWNER]);
  expect(held.problems.get(PROBLEM)!.warnings).not.toContain("ancestry-limit");
  // Nor when the parent's own events are missing.
  expect(ancestorOwners(build([root, child, ...flood, long]), PROBLEM)).toEqual([EDITOR]);
});

Deno.test("scale: a crafted chain that forces a search at every link stays fast", () => {
  const depth = 8000;
  const base = [
    root,
    revision(problem(OUTSIDER, "1"), { at: 1 }),
    revision(PROBLEM, { parents: [problem(OUTSIDER, "1")] }),
  ];
  const cases = [
    (index: number) => revision(link(index), { by: OUTSIDER, at: 20 }),
    (index: number) => revision(problem(OUTSIDER, (index + 1e6).toString(16)), { parents: [link(index)] }),
  ];
  for (const attack of cases) {
    const events = [...base, ...chain(depth), ...Array.from({ length: depth }, (_, index) => attack(index))];
    const start = performance.now();
    const state = build(events);
    actionable(state, indexActions([]), CLOCK);
    expect([...walkTree(state, ROOT)].length).toBeGreaterThan(depth);
    expect(performance.now() - start).toBeLessThan(8000); // About 1.5 s; without the limit, over 20 s.
  }
});

/** The events in several orders: as given, reversed, and shuffled the same way in every run. */
function orders(events: NostrEvent[]): NostrEvent[][] {
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const shuffled = Array.from({ length: 8 }, () => {
    const list = [...events];
    for (let index = list.length - 1; index > 0; index--) {
      const other = Math.floor(random() * (index + 1));
      [list[index], list[other]] = [list[other]!, list[index]!];
    }
    return list;
  });
  return [events, events.toReversed(), ...shuffled];
}

/** The title of the problem's head, or why it has none, which must not depend on the order of the events. */
function outcome(events: NostrEvent[]): string {
  const seen = new Set(
    orders(events).map((list) => {
      const { head, resolution } = node(list);
      return head?.title ?? (resolution.state === "unresolved" ? resolution.reason : "");
    }),
  );
  expect(seen.size).toBe(1);
  return [...seen][0]!;
}

Deno.test("ancestry: a stranger's claim about a parent that is not held takes nobody's rights away", () => {
  const parent = problem(EDITOR, "3");
  const first = revision(PROBLEM, { at: 10, title: "First", parents: [parent] });
  const by = (key: string) =>
    revision(PROBLEM, { by: key, at: 20, title: "Edited", previous: first, parents: [parent] });
  const claim = (input: { root?: string; parents: string[]; at?: number }) =>
    revision(parent, { by: OUTSIDER, at: 5, maintainers: [OUTSIDER], ...input });
  const mine = revision(problem(OUTSIDER, "8"), { at: 2 });
  const claims = [
    claim({ root: theirTree, parents: [theirTree] }),
    claim({ root: theirTree, parents: [theirTree], at: FAR }),
    claim({ parents: [problem(OUTSIDER, "8")] }),
  ];
  for (const forged of claims) {
    const around = [...theirs, mine, forged, first];
    expect(outcome([...around, by(EDITOR)])).toBe("Edited");
    const state = build([root, ...around]);
    const may = (key: string) => permissions(state, state.problems.get(PROBLEM)!, key).canRevise;
    expect([may(EDITOR), may(OUTSIDER), may(ROOT_OWNER)]).toEqual([true, false, false]);
    expect(ancestorOwners(state, PROBLEM)).toEqual([EDITOR]);
    // The claim gives its author, and the owner of the tree it names, nothing.
    expect(outcome([...around, by(OUTSIDER)])).toBe("First");
    expect(outcome([...around, by(ROOT_OWNER)])).toBe("First");

    // The same holds for settling a tie.
    const tie = ["L", "R"].map((title) => revision(PROBLEM, { at: 20, title, previous: first, parents: [parent] }));
    const tied = build([root, ...around, ...tie]);
    const settles = (key: string) => settlePermission(tied, tied.problems.get(PROBLEM)!, key).allowed;
    expect([settles(EDITOR), settles(OUTSIDER), settles(ROOT_OWNER)]).toEqual([true, false, false]);
  }
  // The parent's own owner can put it in another tree.
  const elsewhere = revision(parent, { at: 5, root: theirTree, parents: [theirTree] });
  expect(outcome([...theirs, elsewhere, first, by(EDITOR)])).toBe("First");
});

const [LEFT, RIGHT] = [problem(EDITOR, "3"), problem(OUTSIDER, "4")];
/** Two parents with different owners, and a problem that its owner moved below each in the same second. */
function tiedMoves(sides: ("L" | "R")[]) {
  const first = revision(PROBLEM, { at: 10, parents: [LEFT, RIGHT], maintainers: [MAINTAINER] });
  const moves = sides.map((title) =>
    revision(PROBLEM, {
      at: 20,
      title,
      previous: first,
      parents: [title === "L" ? LEFT : RIGHT],
      maintainers: [MAINTAINER],
    })
  );
  const at = (title: string) => moves[sides.indexOf(title as "L")]!;
  const events = [revision(LEFT, { at: 2 }), revision(RIGHT, { at: 2 }), first, ...moves];
  const next = (by: string, previous: (NostrEvent | string)[], parents = [LEFT]) =>
    revision(PROBLEM, { by, at: 30, title: "Next", previous, parents, maintainers: [MAINTAINER] });
  return { first, left: at("L"), right: at("R"), events, next };
}

Deno.test("ties: the owner of a parent in only one of the tied revisions settles nothing", () => {
  // Whichever has the greater ID.
  for (const sides of [["L", "R"], ["R", "L"]] as ("L" | "R")[][]) {
    const { first, left, right, events, next } = tiedMoves(sides);
    expect(outcome(events)).toBe("tied-heads");
    const state = build([root, ...events]);
    for (const key of [EDITOR, OUTSIDER]) {
      expect(settlePermission(state, state.problems.get(PROBLEM)!, key).allowed).toBe(false);
      for (const previous of [[], [hex("9")], [first], [left], [right], [left, right]]) {
        expect(outcome([...events, next(key, previous)])).toBe("tied-heads");
      }
    }
    // Who may revise it under both still can, also where what they built on is not held.
    for (const key of [OWNER, MAINTAINER, ROOT_OWNER]) {
      for (const previous of [[], [hex("9")], [left], [left, right]]) {
        expect(outcome([...events, next(key, previous)])).toBe("Next");
      }
    }
    // Once it is settled, only the parent it was settled on counts.
    for (const key of [OWNER, MAINTAINER, ROOT_OWNER]) {
      const merge = next(key, [left, right]);
      const after = (by: string) =>
        revision(PROBLEM, { by, at: 40, title: "After", previous: merge, parents: [LEFT], maintainers: [MAINTAINER] });
      expect(outcome([...events, merge, after(EDITOR)])).toBe("After");
      expect(outcome([...events, merge, after(OUTSIDER)])).toBe("Next");
    }
    // So it does when the owner withdraws the other one.
    const withdrawn = event(5, OWNER, 25, [["e", right.id]]);
    for (const previous of [[left], [hex("9")]]) {
      expect(outcome([...events, withdrawn, next(EDITOR, previous)])).toBe("Next");
      expect(outcome([...events, withdrawn, next(OUTSIDER, previous)])).toBe("L");
    }
  }
});

Deno.test("ties: a move that builds on another of the same second is no tie", () => {
  for (const order of [0, 1]) {
    const ids = [nextId(), nextId()];
    const { first, events, next } = tiedMoves([]);
    const move = (parent: string, previous: NostrEvent, index: number) => ({
      ...revision(PROBLEM, { at: 20, title: "Moved", previous, parents: [parent], maintainers: [MAINTAINER] }),
      id: ids[index]!,
    });
    const left = move(LEFT, first, order);
    const right = move(RIGHT, left, 1 - order);
    const moved = [...events, left, right];
    for (const previous of [[right], [hex("9")]]) {
      expect(outcome([...moved, next(OUTSIDER, previous, [RIGHT])])).toBe("Next");
      expect(outcome([...moved, next(EDITOR, previous)])).toBe("Moved");
    }
  }
});

Deno.test("ties: a maintainer's move counts before what an ancestor's owner published in the same second", () => {
  for (const order of [0, 1]) {
    const ids = [nextId(), nextId()];
    const events = [revision(LEFT, { at: 2 }), revision(RIGHT, { at: 2 })];
    const first = revision(PROBLEM, { at: 10, parents: [LEFT], maintainers: [MAINTAINER] });
    const at = (by: string, title: string, parent: string, id: string) => ({
      ...revision(PROBLEM, { by, at: 20, title, previous: first, parents: [parent], maintainers: [MAINTAINER] }),
      id,
    });
    const move = at(MAINTAINER, "Moved", RIGHT, ids[order]!);
    expect(outcome([...events, first, move, at(EDITOR, "Kept", LEFT, ids[1 - order]!)])).toBe("Moved");
    // One who is above both places does tie with it.
    expect(outcome([...events, first, move, at(ROOT_OWNER, "Kept", LEFT, ids[1 - order]!)])).toBe("tied-heads");
  }
});

Deno.test("deletion: a move that was withdrawn takes no rights away, and hides no tie before it", () => {
  const { first, left, events, next } = tiedMoves(["L", "R"]);
  const settled = events.slice(0, 3);
  const move = revision(PROBLEM, { at: 25, title: "Moved", previous: first, maintainers: [MAINTAINER] });
  const withdrawn = event(5, OWNER, 26, [["e", move.id]]);
  expect(outcome([...settled, move, next(EDITOR, [first])])).toBe("Moved");
  expect(outcome([...settled, move, withdrawn, next(EDITOR, [first])])).toBe("Next");
  expect(outcome([...events, move, withdrawn, next(EDITOR, [left])])).toBe("tied-heads");
  // With nothing else left, a deleted revision still shows who had a say.
  const gone = event(5, OWNER, 40, [["e", first.id]]);
  expect(outcome([...settled, gone, next(EDITOR, [hex("9")])])).toBe("Next");
});

Deno.test("ties: tied moves by an ancestor's owner do not shut out the owner of a parent", () => {
  const { first, events, next } = tiedMoves([]);
  const moves = ["1", "2"].map((title) =>
    revision(PROBLEM, { by: ROOT_OWNER, at: 20, title, previous: first, maintainers: [MAINTAINER] })
  );
  // As with a single such move: only the owner and maintainers take a parent's rights away.
  for (const moved of [moves.slice(1), moves]) {
    expect(outcome([...events, ...moved, next(EDITOR, [first])])).toBe("Next");
  }
});
