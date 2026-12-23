import { expect } from "@std/expect";
import {
  ancestors,
  buildRevision,
  children,
  descendants,
  detached,
  type NostrEvent,
  parseProblem,
  type ProblemNode,
  settlePermission,
  statusCounts,
  walkTree,
} from "../mod.ts";
import {
  build,
  EDITOR,
  event,
  hex,
  MAINTAINER,
  OUTSIDER,
  OWNER,
  problem,
  revision,
  rocketEvent,
  ROOT,
  ROOT_OWNER,
  sign,
} from "./helpers.ts";

const CHILD = problem(OWNER, "2");
const root = revision(ROOT, { at: 1, title: "Root" });
const node = (events: NostrEvent[], coordinate = CHILD): ProblemNode =>
  build([root, ...events]).problems.get(coordinate)!;

Deno.test("parse: other uses of the kind and malformed events are not problems", () => {
  const id = hex("5");
  expect(parseProblem(event(31971, OWNER, 1, [["d", "npub1:not-hex"], ["title", "x"]]))).toBeUndefined();
  expect(parseProblem(event(31971, OWNER, 1, [["d", id], ["status", "open"]]))).toBeUndefined();
  expect(parseProblem(event(31971, OWNER, 1, [["d", id], ["a", problem(OWNER, "9"), "", "origin"]]))).toBeUndefined();
  expect(parseProblem(event(1, OWNER, 1, [["d", id], ["title", "x"]]))).toBeUndefined();
  const broken = [
    null,
    {},
    { kind: 31971 },
    { ...root, tags: [null] },
    { ...root, tags: [[1]] },
    {
      ...root,
      created_at: "1",
    },
    { kind: 31108, tags: 4 },
    { kind: 5 },
  ] as unknown as NostrEvent[];
  expect(build([...broken, root]).problems.size).toBe(1);
});

Deno.test("parse: an event without an origin belongs to its author", () => {
  const parsed = parseProblem(event(31971, OWNER, 1, [["d", hex("5")], ["title", "Legacy"]]))!;
  expect(parsed.coordinate).toBe(`31971:${OWNER}:${hex("5")}`);
});

Deno.test("parse: title falls back to tldr, para, then content", () => {
  const base = [["d", hex("5")], ["a", `31971:${OWNER}:${hex("5")}`, "", "origin"]];
  const title = (tags: string[][], content = "") => parseProblem(event(31971, OWNER, 1, [...base, ...tags], content))!;
  expect(title([["title", " A "], ["tldr", "B"]]).title).toBe("A");
  expect(title([["title", " "], ["para", "C"], ["tldr", "B"]]).title).toBe("B");
  expect(title([["para", "C"]], "D").title).toBe("C");
  expect(title([], "\n## D\nmore").title).toBe("D");
  expect(title([]).title).toBe("Untitled problem");
});

Deno.test("parse: both spellings of a parent tag, and no self-parent", () => {
  const parsed = parseProblem(revision(CHILD, {
    parents: [],
    extra: [["a", ROOT, "parent"], ["a", problem(OWNER, "3"), "wss://r", "parent"], ["a", CHILD, ""]],
  }))!;
  expect(parsed.parents.sort()).toEqual([ROOT, problem(OWNER, "3")].sort());
});

Deno.test("trust: naming yourself as maintainer does not take over a problem", () => {
  const genesis = revision(CHILD, { at: 10, title: "Real" });
  const hijack = revision(CHILD, { by: OUTSIDER, at: 99, title: "Mine", previous: genesis, maintainers: [OUTSIDER] });
  const result = node([genesis, hijack]);
  expect(result.head!.title).toBe("Real");
  expect(result.resolution).toEqual({ state: "resolved", verified: true });
  expect(result.revisions).toHaveLength(2);
  expect(result.trusted.has(hijack.id)).toBe(false);
  // Nor does an unmarked `p` tag, which would mean "a parent's owner".
  expect(node([genesis, revision(CHILD, { by: OUTSIDER, at: 99, extra: [["p", OUTSIDER]] })]).head!.title).toBe("Real");
});

Deno.test("trust: naming yourself as a parent's owner does not take over a problem", () => {
  const genesis = revision(CHILD, { at: 10, title: "Real" });
  const own = problem(OUTSIDER, "66");
  const hijack = revision(CHILD, { by: OUTSIDER, at: 99, title: "Mine", previous: genesis, parents: [own] });
  expect(node([genesis, hijack, revision(own, { at: 2 })]).head!.title).toBe("Real");
});

Deno.test("trust: an outsider's previous and genesis links do not hide the head", () => {
  const genesis = revision(CHILD, { at: 10, title: "First" });
  const head = revision(CHILD, { at: 20, title: "Second", previous: genesis, genesis });
  const hide = revision(CHILD, { by: OUTSIDER, at: 5, previous: head, genesis: head, maintainers: [OUTSIDER] });
  expect(node([genesis, head, hide]).head!.title).toBe("Second");
});

Deno.test("trust: maintainers and owners of ancestors may revise", () => {
  const genesis = revision(CHILD, { at: 10, maintainers: [MAINTAINER] });
  const byMaintainer = revision(CHILD, {
    by: MAINTAINER,
    at: 20,
    title: "M",
    previous: genesis,
    maintainers: [MAINTAINER],
  });
  const byAncestor = revision(CHILD, {
    by: ROOT_OWNER,
    at: 30,
    title: "R",
    previous: byMaintainer,
    maintainers: [MAINTAINER],
  });
  expect(node([genesis, byMaintainer]).head!.title).toBe("M");
  expect(node([byAncestor, genesis, byMaintainer]).head!.title).toBe("R");

  // Two levels up, through a parent somebody else owns.
  const middle = problem(EDITOR, "3");
  const leaf = problem(OWNER, "4");
  const first = revision(leaf, { at: 10, parents: [middle] });
  const deep = revision(leaf, { by: ROOT_OWNER, at: 20, title: "Deep", previous: first, parents: [middle] });
  expect(node([revision(middle), first, deep], leaf).head!.title).toBe("Deep");
  // Without the middle problem the link to the root is unproven.
  expect(node([first, deep], leaf).head!.title).toBe("Untitled");
});

Deno.test("trust: only the owner changes maintainers, and removal cannot be dodged", () => {
  const genesis = revision(CHILD, { at: 10, title: "First", maintainers: [MAINTAINER] });
  const delegate = revision(CHILD, {
    by: MAINTAINER,
    at: 20,
    title: "Second",
    previous: genesis,
    maintainers: [EDITOR],
  });
  const delegated = revision(CHILD, { by: EDITOR, at: 30, title: "Third", previous: delegate, maintainers: [EDITOR] });
  const altered = node([genesis, delegate, delegated]);
  expect(altered.head!.title).toBe("Second");
  expect(altered.maintainers).toEqual([MAINTAINER]);
  expect(altered.warnings).toContain("maintainer-list-altered");

  const removal = revision(CHILD, { at: 40, title: "Removed", previous: genesis });
  const late = revision(CHILD, { by: MAINTAINER, at: 50, title: "Late", previous: genesis, maintainers: [MAINTAINER] });
  const backdated = revision(CHILD, { by: MAINTAINER, at: 11, title: "Backdated", previous: removal });
  expect(node([genesis, removal, late, backdated]).head!.title).toBe("Removed");
});

Deno.test("trust: without an owner event the result is unverified, never trusted", () => {
  const claimed = revision(CHILD, { by: MAINTAINER, title: "Perhaps", previous: hex("9"), maintainers: [MAINTAINER] });
  const result = node([claimed]);
  expect(result.resolution).toEqual({ state: "resolved", verified: false });
  expect(result.head!.title).toBe("Perhaps");
  const stranger = node([revision(CHILD, { by: OUTSIDER })]);
  expect(stranger.resolution).toEqual({ state: "unresolved", reason: "no-trusted-revision" });
  expect(stranger.candidates).toHaveLength(1);
});

Deno.test("heads: a tie is unresolved, keeps its place in the tree, and spares the rest", () => {
  const genesis = revision(CHILD, { at: 10 });
  const left = revision(CHILD, { at: 20, title: "L", previous: genesis });
  const right = revision(CHILD, { at: 20, title: "R", previous: genesis });
  const other = problem(OWNER, "3");
  const state = build([root, genesis, left, right, revision(other)]);
  const tied = state.problems.get(CHILD)!;
  expect(tied.resolution).toEqual({ state: "unresolved", reason: "tied-heads" });
  expect(tied.candidates.map((item) => item.title).sort()).toEqual(["L", "R"]);
  expect(children(state, ROOT)).toHaveLength(2);
  expect(state.problems.get(other)!.resolution.state).toBe("resolved");
  const merge = revision(CHILD, { at: 30, title: "Merged", previous: [left, right] });
  expect(node([genesis, left, right, merge]).head!.title).toBe("Merged");
});

Deno.test("heads: a missing first event is reported but does not block", () => {
  const result = node([revision(CHILD, { at: 20, title: "Later", previous: hex("8"), genesis: hex("9") })]);
  expect(result.head!.title).toBe("Later");
  expect(result.genesisId).toBe(hex("9"));
  expect(result.warnings).toEqual(["genesis-not-held"]);
});

Deno.test("editors: the list replaces owner and maintainer rights below the root", () => {
  const rocket = rocketEvent("R", { editors: [EDITOR] });
  const genesis = revision(CHILD, { at: 10, title: "First", maintainers: [MAINTAINER] });
  const edited = revision(CHILD, { by: EDITOR, at: 20, title: "Edited", previous: genesis, genesis });
  const byOwner = revision(CHILD, { at: 30, title: "Owner", previous: edited, genesis });
  const byMaintainer = revision(CHILD, { by: MAINTAINER, at: 31, title: "M", previous: edited, genesis });
  const all = [rocket, genesis, edited, byOwner, byMaintainer];
  expect(node(all).head!.title).toBe("Edited");
  expect(node(all).authority.kind).toBe("editors");
  expect(node([rocket, genesis, byOwner, byMaintainer]).head!.title).toBe("First");
  // Removing the editor from the list also removes their revisions.
  expect(node([rocketEvent("R", { at: 6, editors: [hex("1")] }), ...all]).head!.title).toBe("First");
  // The root is exempt: its owner still speaks for it.
  const restated = revision(ROOT, { at: 40, title: "Restated", previous: root });
  expect(node([rocket, restated], ROOT).head!.title).toBe("Restated");
});

Deno.test("editors: a forged first event does not win", () => {
  const rocket = rocketEvent("R", { editors: [EDITOR] });
  const forged = revision(CHILD, { by: OUTSIDER, at: 1, title: "Forged", maintainers: [OUTSIDER] });
  const genesis = revision(CHILD, { at: 10, title: "First" });
  expect(node([rocket, forged, genesis]).head!.title).toBe("First");
  const edited = revision(CHILD, { by: EDITOR, at: 20, title: "Edited", previous: genesis, genesis });
  expect(node([rocket, forged, edited]).head!.title).toBe("Edited");
  // Alone, it is shown as unproven rather than as the problem's text.
  expect(node([rocket, forged]).resolution).toEqual({ state: "resolved", verified: false });

  // The owner is not an editor. Republishing a "first" event replaces the real one on relays, but not the record of it.
  const again = revision(CHILD, { at: 30, title: "Again" });
  expect(node([rocket, edited, again]).head!.title).toBe("Edited");
});

Deno.test("editors: a later owner revision stands in when nothing else is held", () => {
  const later = revision(CHILD, { at: 30, title: "Later", previous: hex("8"), genesis: hex("9") });
  const result = node([rocketEvent("R", { editors: [EDITOR] }), later]);
  expect(result.head!.title).toBe("Later");
  expect(result.warnings).toContain("stand-in-genesis");
});

Deno.test("ties: only what every tied head agrees on lets a key settle one", () => {
  const [ELSE_OWNER, ONE, BOTH] = ["6", "7", "8"].map(hex);
  const elsewhere = problem(ELSE_OWNER, "77");
  const places = [revision(ROOT), revision(elsewhere, { at: 5 })];
  const genesis = revision(CHILD, { at: 10, maintainers: [ONE, BOTH] });
  const tie = [
    revision(CHILD, { at: 20, title: "L", previous: genesis, genesis, maintainers: [ONE, BOTH] }),
    revision(CHILD, { at: 20, title: "R", previous: genesis, genesis, maintainers: [BOTH], parents: [elsewhere] }),
  ];
  const state = build([...places, genesis, ...tie]);
  const tied = state.problems.get(CHILD)!;
  const may = (key: string) => settlePermission(state, tied, key).allowed;
  // On one list only, or above one of the two places only, is not enough.
  expect([OWNER, BOTH, ONE, ELSE_OWNER, OUTSIDER].map(may)).toEqual([true, true, false, false, false]);
  expect(may(ROOT_OWNER)).toBe(true); // Above both.

  // Judged by the choice, a merge counts for whoever may, and changes nothing for the others.
  for (const [key, counts] of [[OWNER, true], [BOTH, true], [ROOT_OWNER, true], [ONE, false]] as const) {
    const on = build([...places, genesis, ...tie], { choices: new Map([[CHILD, tie[0].id]]) });
    expect(on.problems.get(CHILD)!.head!.id).toBe(tie[0].id);
    const others = [{ id: tie[1].id, author: OWNER }];
    const merge = key === ONE
      ? revision(CHILD, { by: ONE, at: 30, previous: tie, genesis })
      : sign(buildRevision(on, CHILD, key, {}, 30, others), key);
    const next = build([...places, genesis, ...tie, merge]).problems.get(CHILD)!;
    expect([next.head?.id === merge.id, next.maintainers]).toEqual([counts, key === OWNER ? next.maintainers : [BOTH]]);
  }
  // A choice that is not among the tied heads picks nothing.
  expect(build([...places, genesis, ...tie], { choices: new Map([[CHILD, genesis.id]]) }).problems.get(CHILD)!.head)
    .toBeUndefined();
});

Deno.test("ties: of hundreds only some are cited, the owner's first, and the merge still settles them", () => {
  const genesis = revision(CHILD, { at: 10, maintainers: [MAINTAINER] });
  const link = { at: 20, previous: genesis, genesis, maintainers: [MAINTAINER] };
  const flood = Array.from({ length: 300 }, () => revision(CHILD, { ...link, by: MAINTAINER }));
  const [mine, chosen] = [revision(CHILD, link), revision(CHILD, link)];
  const events = [revision(ROOT), genesis, ...flood, mine, chosen];
  const on = build(events, { choices: new Map([[CHILD, chosen.id]]) });
  const others = [...flood, mine].map(({ id, pubkey }) => ({ id, author: pubkey }));
  const merge = sign(buildRevision(on, CHILD, OWNER, {}, 30, others), OWNER);
  const cited = merge.tags.filter((tag) => tag[3] === "previous").map((tag) => tag[1]);
  expect([cited.length, cited.slice(0, 2)]).toEqual([51, [chosen.id, mine.id]]);
  const { head, resolution } = build([...events, merge]).problems.get(CHILD)!;
  expect([head?.id, resolution]).toEqual([merge.id, { state: "resolved", verified: true }]);
});

Deno.test("ties: with editors only they settle one; without an owner's event nobody does", () => {
  const genesis = revision(CHILD, { at: 10, maintainers: [MAINTAINER] });
  const tie = ["L", "R"].map((title) => revision(CHILD, { by: EDITOR, at: 20, title, previous: genesis, genesis }));
  const state = build([revision(ROOT), rocketEvent("R", { editors: [EDITOR] }), genesis, ...tie]);
  const may = (key: string) => settlePermission(state, state.problems.get(CHILD)!, key).allowed;
  expect([EDITOR, OWNER, MAINTAINER, ROOT_OWNER].map(may)).toEqual([true, false, false, false]);
  const claimed = ["L", "R"].map((title) => revision(CHILD, { by: OUTSIDER, at: 20, title, maintainers: [OUTSIDER] }));
  const unproven = build([revision(ROOT), ...claimed]);
  for (const key of [OUTSIDER, ROOT_OWNER, OWNER]) {
    expect(settlePermission(unproven, unproven.problems.get(CHILD)!, key).allowed).toBe(false);
  }
});

Deno.test("editors: tied editor revisions are unresolved", () => {
  const genesis = revision(CHILD, { at: 10 });
  const tie = ["L", "R"].map((title) => revision(CHILD, { by: EDITOR, at: 20, title, previous: genesis, genesis }));
  expect(node([rocketEvent("R", { editors: [EDITOR] }), genesis, ...tie]).resolution).toEqual({
    state: "unresolved",
    reason: "tied-heads",
  });
});

Deno.test("rockets: an outsider's rocket can neither govern a tree nor cancel its list", () => {
  const genesis = revision(CHILD, { at: 10, title: "First" });
  const attack = rocketEvent("Evil", { by: OUTSIDER, editors: [OUTSIDER] });
  const hijack = revision(CHILD, { by: OUTSIDER, at: 99, title: "Mine", previous: genesis });
  const alone = node([attack, genesis, hijack]);
  expect(alone.head!.title).toBe("First");
  expect(alone.authority.kind).toBe("maintainers");
  expect(alone.authority.ignored).toHaveLength(1);
  const both = node([rocketEvent("R", { editors: [EDITOR] }), attack, genesis, hijack]);
  expect(both.head!.title).toBe("First");
  expect([...both.authority.editors]).toEqual([EDITOR]);
});

Deno.test("rockets: naming, competing claims, views, rovers and missing rockets", () => {
  const list = (events: NostrEvent[], views?: Map<string, string>) => build(events, { views }).authorities.get(ROOT)!;
  const child = revision(CHILD);
  const first = rocketEvent("A", { editors: [EDITOR] });
  const second = rocketEvent("B", { editors: [MAINTAINER] });
  const both = list([root, child, first, second]);
  expect([both.kind, both.competing.length]).toEqual(["maintainers", 2]);
  const chosen = list([root, child, first, second], new Map([[ROOT, `31108:${ROOT_OWNER}:B`]]));
  expect([...chosen.editors]).toEqual([MAINTAINER]);

  const elsewhere = rocketEvent("Named", { by: OUTSIDER, editors: [OUTSIDER], problem: "" });
  const named = revision(ROOT, { at: 1, extra: [["a", `31108:${OUTSIDER}:Named`, "", "rocket"]] });
  expect([...list([named, child, elsewhere, first]).editors]).toEqual([OUTSIDER]);
  expect(list([named, child]).missing).toEqual([`31108:${OUTSIDER}:Named`]);

  const rover = rocketEvent("Rover", { editors: [EDITOR], extra: [["a", `31108:${ROOT_OWNER}:A`, "", "carrier"]] });
  expect(list([root, child, rover]).kind).toBe("maintainers");
});

Deno.test("roots: a problem with no owner event joins a tree only on its editors' word", () => {
  const rocket = rocketEvent("R", { editors: [EDITOR] });
  const edited = revision(CHILD, { by: EDITOR, title: "Edited", genesis: hex("9"), previous: hex("9") });
  const junk = revision(CHILD, { by: OUTSIDER, at: 50, root: problem(OUTSIDER, "77") });
  const result = node([rocket, edited, junk]);
  expect([result.head!.title, result.root]).toEqual(["Edited", ROOT]);

  const theirRoot = problem(OUTSIDER, "77");
  const theirs = [
    revision(theirRoot, { root: theirRoot, parents: [] }),
    rocketEvent("X", { by: OUTSIDER, editors: [OUTSIDER], problem: theirRoot }),
  ];
  // Their tree cannot dislodge the older claim. Neither is proven, whichever is shown.
  const contested = node([rocket, edited, junk, ...theirs]);
  expect([contested.head!.title, contested.root]).toEqual(["Edited", ROOT]);
  expect(contested.resolution).toEqual({ state: "resolved", verified: false });
  // With the owner's event held, the other tree has no say.
  expect(node([rocket, edited, junk, ...theirs, revision(CHILD, { at: 1 })]).head!.title).toBe("Edited");
});

Deno.test("graph: several parents, each problem listed once", () => {
  const [left, right, leaf] = ["3", "4", "5"].map((id) => problem(OWNER, id)) as [string, string, string];
  const state = build([
    root,
    revision(left, { title: "L" }),
    revision(right, { title: "R" }),
    revision(leaf, { parents: [left, right] }),
  ]);
  expect(descendants(state, ROOT)).toHaveLength(3);
  expect(ancestors(state, leaf).map((item) => item.coordinate).sort()).toEqual([left, right, ROOT].sort());
  const rows = [...walkTree(state, ROOT)];
  expect(rows.map((row) => row.depth)).toEqual([0, 1, 2, 1, 2]);
  expect(rows.map((row) => row.repeated)).toEqual([false, false, false, false, true]);
  expect(statusCounts(state, ROOT).open).toBe(4);
});

Deno.test("graph: a cycle is flagged and nothing loops", () => {
  const [a, b, tail] = ["3", "4", "5"].map((id) => problem(OWNER, id)) as [string, string, string];
  const state = build([
    root,
    revision(a, { parents: [ROOT, b] }),
    revision(b, { parents: [a] }),
    revision(tail, { parents: [b] }),
    revision(a, { by: OUTSIDER, at: 99, title: "Mine" }),
  ]);
  expect(state.problems.get(a)!.warnings).toContain("cycle");
  expect(state.problems.get(b)!.warnings).toContain("cycle");
  expect(state.problems.get(tail)!.warnings).not.toContain("cycle");
  expect(state.problems.get(ROOT)!.warnings).not.toContain("cycle");
  expect(descendants(state, a).map((item) => item.coordinate)).not.toContain(a);
  expect([...walkTree(state, ROOT)]).toHaveLength(5);
  expect(state.problems.get(a)!.head!.title).toBe("Untitled");
});

Deno.test("graph: trees stay apart in one mixed list", () => {
  const other = problem(OUTSIDER, "70");
  const intruder = problem(OUTSIDER, "71");
  const state = build([
    root,
    revision(CHILD),
    revision(other, { root: other, parents: [] }),
    revision(intruder, { root: other, parents: [other, ROOT] }),
  ]);
  expect(state.roots.sort()).toEqual([ROOT, other].sort());
  expect(children(state, ROOT).map((item) => item.coordinate)).toEqual([CHILD]);
  const lost = problem(OWNER, "8");
  const orphaned = build([root, revision(lost, { parents: [problem(OWNER, "404")] })]);
  expect(detached(orphaned, ROOT).map((item) => item.coordinate)).toEqual([lost]);
});

Deno.test("deletions: only the author's, and only at or after the head", () => {
  const genesis = revision(CHILD, { at: 10 });
  const remove = (by: string, at: number) => event(5, by, at, [["a", CHILD]], "done");
  expect(node([genesis, remove(OUTSIDER, 20)]).deletion).toBeUndefined();
  expect(node([genesis, remove(OWNER, 9)]).deletion).toBeUndefined();
  expect(node([genesis, remove(OWNER, 30), remove(OWNER, 20)]).deletion).toMatchObject({
    createdAt: 20,
    reason: "done",
  });
});

Deno.test("deletions: a problem without any revision left stays where it last was", () => {
  const [before, last, side, leaf] = ["3", "4", "5", "6"].map((id) => problem(OWNER, id)) as [
    string,
    string,
    string,
    string,
  ];
  const first = revision(CHILD, { at: 10, parents: [before] });
  const second = revision(CHILD, { at: 20, parents: [last], previous: first });
  const remove = (...targets: NostrEvent[]) => event(5, OWNER, 40, targets.map(({ id }) => ["e", id]));
  const others = [root, revision(before), revision(last), revision(side), revision(leaf, { parents: [CHILD] })];
  const places = (events: NostrEvent[]) => {
    const states = [events, events.toReversed()].map((list) => build([...others, ...list]));
    const found = states.map((state) =>
      [before, last, side].filter((parent) => children(state, parent).some((item) => item.coordinate === CHILD))
    );
    expect(found[0]).toEqual(found[1]);
    return { state: states[0]!, under: found[0] };
  };
  const { state, under } = places([first, second, remove(first, second)]);
  expect(state.problems.get(CHILD)!.resolution).toEqual({ state: "unresolved", reason: "deleted" });
  expect(under).toEqual([last]);
  expect([statusCounts(state, before), statusCounts(state, last)]).toMatchObject([
    { open: 1, unresolved: 0 },
    { open: 2, unresolved: 1 },
  ]);
  // It and the living problem below it are still found from the root.
  expect(descendants(state, ROOT).map((item) => item.coordinate)).toContain(leaf);
  expect(detached(state, ROOT)).toEqual([]);

  // An old place no longer makes a loop.
  const under6 = revision(CHILD, { at: 10, parents: [leaf] });
  const out = revision(CHILD, { at: 20, parents: [last], previous: under6 });
  expect(places([under6, out, remove(under6, out)]).state.problems.get(CHILD)!.warnings).not.toContain("cycle");

  // A tie is shown in every place it may be in, without those of deleted revisions.
  const third = revision(CHILD, { at: 20, parents: [side], previous: first });
  expect(places([first, second, third]).under).toEqual([last, side]);
  expect(places([first, second, third, remove(first)]).under).toEqual([last, side]);
  expect(places([first, second, third, remove(second)]).under).toEqual([side]);
  expect(places([first, second, third, remove(first, second, third)]).under).toEqual([last, side]);
});

Deno.test("the order of events does not change the result", () => {
  const genesis = revision(CHILD, { at: 10, maintainers: [MAINTAINER] });
  const next = revision(CHILD, { by: MAINTAINER, at: 20, previous: genesis, maintainers: [MAINTAINER] });
  const last = revision(CHILD, { by: ROOT_OWNER, at: 30, previous: next, maintainers: [MAINTAINER] });
  const events = [root, genesis, next, last, rocketEvent("R")];
  const summary = (list: NostrEvent[]) =>
    [...build(list).problems.values()].map((item) => [item.coordinate, item.head?.id, item.children]);
  expect(summary(events.toReversed())).toEqual(summary(events));
});

Deno.test("a very deep chain does not overflow the stack", () => {
  const depth = 20_000;
  const at = (index: number) => problem(OWNER, (index + 16).toString(16));
  const events = Array.from(
    { length: depth },
    (_, index) => revision(at(index), { parents: [index ? at(index - 1) : ROOT] }),
  );
  const deepest = revision(at(depth - 1), { by: ROOT_OWNER, at: 20, title: "Too far", parents: [at(depth - 2)] });
  const near = revision(at(500), { by: ROOT_OWNER, at: 20, title: "Reached", parents: [at(499)] });
  const state = build([root, ...events, deepest, near]);
  expect(state.problems.get(at(500))!.head!.title).toBe("Reached");
  // An owner beyond the limit has no authority, and the problem says so.
  expect(state.problems.get(at(depth - 1))!.head!.title).toBe("Untitled");
  expect(state.problems.get(at(depth - 1))!.warnings).toContain("ancestry-limit");
  expect(descendants(state, ROOT)).toHaveLength(depth);
});
