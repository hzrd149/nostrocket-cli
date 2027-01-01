import { expect } from "@std/expect";
import {
  ancestorOwners,
  buildChildProblem,
  buildRevision,
  buildRootProblem,
  buildWorkflowEvent,
  canTransition,
  createProblemId,
  effectiveClaim,
  indexActions,
  nextCreatedAt,
  type NostrEvent,
  parseProblem,
  PROBLEM_STATUSES,
  type ProblemChanges,
} from "../mod.ts";
import {
  action,
  build,
  expectCode,
  hex,
  MAINTAINER,
  OUTSIDER,
  OWNER,
  problem,
  revision,
  ROOT,
  ROOT_OWNER,
  sign,
} from "./helpers.ts";

const LEAF = problem(OWNER, "2");
const root = revision(ROOT, { at: 1 });
const extra = [["custom", "kept", "x"], ["client", "someone"], ["para", "Short"], ["bitcoin", `900000:${hex("0")}`]];
const leaf = revision(LEAF, { at: 10, title: "Leaf", maintainers: [OWNER, ROOT_OWNER, MAINTAINER], extra });
const tagsOf = (tags: string[][], name: string, marker?: string) =>
  tags.filter((tag) => tag[0] === name && (marker === undefined || tag[3] === marker));

const revise = (changes: ProblemChanges, by = OWNER, events: NostrEvent[] = [leaf], at = 100) =>
  buildRevision(build([root, ...events]), LEAF, by, changes, at);

Deno.test("summary and description stay apart, also in a problem whose body is in its para tags", () => {
  const only = parseProblem(revision(ROOT, { extra: [["para", "Short"]] }))!;
  expect([only.summary, only.description]).toEqual(["Short", ""]);
  const old = revision(ROOT, { extra: [["para", "First"], ["para", "Second"]] });
  expect(parseProblem(old)!.description).toBe("First\n\nSecond");
  const next = parseProblem(sign(buildRevision(build([old]), ROOT, ROOT_OWNER, { summary: "New" }, 20), ROOT_OWNER))!;
  expect([next.summary, next.description]).toEqual(["New", "First\n\nSecond"]);
});

Deno.test("create: a root, then a child, then a revision each resolve to themselves", () => {
  const id = createProblemId(new Uint8Array(32).fill(7));
  const first = sign(buildRootProblem({ pubkey: OWNER, problemId: id, title: " Root ", createdAt: 5 }), OWNER);
  const rootCoordinate = `31971:${OWNER}:${id}`;
  expect(tagsOf(first.tags, "E")).toEqual([]);
  let state = build([first]);
  expect(state.problems.get(rootCoordinate)).toMatchObject({ isRoot: true, genesisId: first.id, warnings: [] });

  const childId = createProblemId(new Uint8Array(32).fill(8));
  const draft = { pubkey: OUTSIDER, problemId: childId, title: "Child", description: " Text ", createdAt: 6 };
  const child = sign(buildChildProblem(state, [rootCoordinate], draft), OUTSIDER);
  const coordinate = `31971:${OUTSIDER}:${childId}`;
  state = build([first, child]);
  const node = state.problems.get(coordinate)!;
  expect(node).toMatchObject({ root: rootCoordinate, parents: [rootCoordinate] });
  expect(ancestorOwners(state, coordinate)).toEqual([OWNER]);
  expect(node.maintainers).toEqual([OUTSIDER, OWNER]);
  expect(tagsOf(child.tags, "E")[0]).toEqual(["E", first.id, "", OWNER]);

  const next = sign(buildRevision(state, coordinate, OWNER, { title: "Better" }, 7), OWNER);
  expect(tagsOf(next.tags, "e", "genesis")[0]).toEqual(["e", child.id, "", "genesis", OUTSIDER]);
  expect(tagsOf(next.tags, "e", "previous")[0]).toEqual(["e", child.id, "", "previous", OUTSIDER]);
  expect(build([first, child, next]).problems.get(coordinate)!.head!.title).toBe("Better");

  const rootNext = buildRevision(state, rootCoordinate, OWNER, { description: "More" }, 7);
  expect(tagsOf(rootNext.tags, "E")).toEqual([["E", first.id, "", OWNER]]);
});

Deno.test("create: children follow their parent's default status and may have several parents", () => {
  const state = build([root, leaf, revision(problem(OWNER, "3"), { extra: [["child_status", "rfm"]] })]);
  const draft = { pubkey: OUTSIDER, problemId: hex("5"), title: "C", createdAt: 20 };
  const child = buildChildProblem(state, [problem(OWNER, "3"), LEAF], draft);
  expect(tagsOf(child.tags, "status")).toEqual([["status", "rfm"]]);
  expect(tagsOf(child.tags, "k")).toHaveLength(1);
  expect(tagsOf(child.tags, "p").filter((tag) => !tag[3])).toEqual([["p", OWNER, ""]]);
  expectCode("NOT_FOUND", () => buildChildProblem(state, [problem(OWNER, "9")], draft));
  expectCode("BAD_REQUEST", () => buildChildProblem(state, [LEAF, LEAF], draft));
  expectCode("BAD_REQUEST", () => buildChildProblem(state, [LEAF], { ...draft, title: " " }));
});

Deno.test("revise: only what changed differs", () => {
  const next = revise({ title: "New" }, MAINTAINER);
  const links = [
    ["e", leaf.id, "", "genesis", OWNER],
    ["e", leaf.id, "", "previous", OWNER],
  ];
  const withoutRootLink = next.tags.filter((tag) => tag[0] !== "E" && tag[0] !== "K" && tag[0] !== "P");
  expect(withoutRootLink).toEqual([
    ...leaf.tags.map((tag) => tag[0] === "title" ? ["title", "New"] : tag),
    ...links,
  ]);
  expect(next.content).toBe(leaf.content);
  expect(tagsOf(next.tags, "E")).toEqual([["E", root.id, "", ROOT_OWNER]]);
  // A second revision replaces the links instead of adding to them, and keeps the original first event.
  const signed = sign(next, MAINTAINER);
  const again = revise({ description: "Text" }, OWNER, [leaf, signed], 101);
  expect(tagsOf(again.tags, "e")).toEqual([
    ["e", leaf.id, "", "genesis", OWNER],
    ["e", signed.id, "", "previous", MAINTAINER],
  ]);
});

Deno.test("revise: only the owner changes maintainers, and required ones stay", () => {
  const keys = (tags: string[][]) => tagsOf(tags, "p", "maintainer").map((tag) => tag[1]);
  expect(keys(revise({ title: "x" }, MAINTAINER).tags)).toEqual([OWNER, ROOT_OWNER, MAINTAINER]);
  expect(keys(revise({ maintainers: [OUTSIDER] }).tags)).toEqual([OWNER, ROOT_OWNER, OUTSIDER]);
  expectCode("PERMISSION", () => revise({ maintainers: [OUTSIDER] }, MAINTAINER));
  // A maintainer's altered list is put right by the next revision.
  const altered = revision(LEAF, { by: MAINTAINER, at: 20, previous: leaf, maintainers: [MAINTAINER, OUTSIDER] });
  expect(keys(revise({}, MAINTAINER, [leaf, altered]).tags).sort()).toEqual([OWNER, ROOT_OWNER, MAINTAINER].sort());
});

Deno.test("revise: refuses strangers, stale timestamps, unknown problems and unproven heads", () => {
  expectCode("PERMISSION", () => revise({ title: "x" }, OUTSIDER));
  expectCode("CONFLICT", () => revise({ title: "x" }, OWNER, [leaf], 10));
  expect(nextCreatedAt(5, { created_at: 10 })).toBe(11);
  expectCode("NOT_FOUND", () => revise({}, OWNER, []));
  expectCode("CONFLICT", () => revise({}, MAINTAINER, [revision(LEAF, { by: MAINTAINER, maintainers: [MAINTAINER] })]));
  const tie = [revision(LEAF, { at: 20, previous: leaf }), revision(LEAF, { at: 20, previous: leaf })];
  expectCode("CONFLICT", () => revise({}, OWNER, [leaf, ...tie]));
});

Deno.test("revise: the lifecycle table is enforced", () => {
  const claim = { eventId: hex("7"), claimant: OUTSIDER };
  const patches = [{ eventId: hex("8"), author: OUTSIDER }];
  for (const from of PROBLEM_STATUSES) {
    const records = from === "claimed"
      ? [["claim", claim.eventId, OUTSIDER]]
      : from === "patched"
      ? [["patch", hex("8"), OUTSIDER]]
      : [];
    const head = revision(LEAF, { at: 10, status: from, extra: records });
    for (const to of PROBLEM_STATUSES) {
      const changes = { status: to, ...(to === "claimed" ? { claim } : {}), ...(to === "patched" ? { patches } : {}) };
      const run = () => revise(changes, OWNER, [head]);
      if (!canTransition(from, to)) {
        expectCode("INVALID_TRANSITION", run);
        continue;
      }
      const { tags } = run();
      expect(tagsOf(tags, "status")).toEqual([["status", to]]);
      expect(tagsOf(tags, "claim")).toHaveLength(to === "claimed" || (from === "claimed" && to !== "open") ? 1 : 0);
      expect(tagsOf(tags, "patch")).toHaveLength(to === "patched" || (from === "patched" && to === "closed") ? 1 : 0);
    }
  }
  expect(canTransition("closed", "claimed")).toBe(false);
});

Deno.test("revise: claimed and patched need what they refer to", () => {
  expectCode("BAD_REQUEST", () => revise({ status: "claimed" }));
  expectCode("BAD_REQUEST", () => revise({ status: "patched" }));
  expectCode("BAD_REQUEST", () => revise({ claim: { eventId: hex("7"), claimant: OUTSIDER } }));
  expectCode("BAD_REQUEST", () => revise({ patches: [{ eventId: hex("7"), author: OUTSIDER }] }));
});

Deno.test("move: replaces the parent group and refuses cycles, other trees and root moves", () => {
  const target = problem(OUTSIDER, "3");
  const below = problem(OWNER, "4");
  const foreign = problem(OUTSIDER, "70");
  const events = [
    leaf,
    revision(target),
    revision(below, { parents: [LEAF] }),
    revision(foreign, { root: foreign, parents: [] }),
  ];
  const { tags } = revise({ parents: [target] }, OWNER, events);
  expect(tagsOf(tags, "a").filter((tag) => !tag[3])).toEqual([["a", target, ""]]);
  expect(tagsOf(tags, "p").filter((tag) => !tag[3])).toEqual([["p", OUTSIDER, ""]]);
  expect(tagsOf(tags, "p", "maintainer").map((tag) => tag[1])).toContain(OUTSIDER);
  expect(tagsOf(tags, "custom")).toHaveLength(1);
  const moved = sign(revise({ parents: [target] }, OWNER, events), OWNER);
  expect(build([root, ...events, moved]).problems.get(LEAF)!.parents).toEqual([target]);
  // Moving again must not leave the first move's tags behind.
  const back = revise({ parents: [ROOT] }, OWNER, [...events, moved], 200);
  expect(JSON.stringify(back.tags)).not.toContain(target);
  for (const parents of [[below], [LEAF], [foreign], []]) {
    expectCode("BAD_REQUEST", () => revise({ parents }, OWNER, events));
  }
  const state = build([root, ...events]);
  expectCode("BAD_REQUEST", () => buildRevision(state, ROOT, ROOT_OWNER, { parents: [LEAF] }, 100));
});

Deno.test("workflow: comments, claims and solutions refer to the head", () => {
  const state = build([root, leaf]);
  const claim = buildWorkflowEvent(state, LEAF, OUTSIDER, { type: "claim" }, 20);
  expect(claim.tags).toEqual([
    ["a", LEAF, ""],
    ["e", leaf.id, "", OWNER],
    ["p", OWNER, ""],
  ]);
  const signed = sign(claim, OUTSIDER);
  const held = effectiveClaim(state.problems.get(LEAF)!, indexActions([signed]), 30)!;
  expect(held.eventId).toBe(signed.id);
  expectCode("CONFLICT", () => buildWorkflowEvent(state, LEAF, hex("9"), { type: "claim" }, 31, held));
  const proof = "https://example.com/pr/1";
  const solved = buildWorkflowEvent(state, LEAF, OUTSIDER, { type: "patched", proof, text: "Done" }, 20);
  expect([solved.content, solved.tags.at(-1)]).toEqual(["Done", ["r", proof]]);
  const more = "https://example.com/work";
  const multi = buildWorkflowEvent(state, LEAF, OUTSIDER, { type: "patched", proof: [proof, more, proof] }, 20);
  expect(multi.tags.filter(([name]) => name === "r")).toEqual([["r", proof], ["r", more]]);
  const plain = buildWorkflowEvent(state, LEAF, OUTSIDER, { type: "patched", text: "**Done**" }, 20);
  expect(plain.content).toBe("**Done**");
  expect(plain.tags.some(([name]) => name === "r")).toBe(false);
  expectCode("BAD_REQUEST", () => buildWorkflowEvent(state, LEAF, OUTSIDER, { type: "patched" }, 20));
  for (const bad of ["javascript:alert(1)", "nope", "http://example.com/pr/1", "https://u:p@example.com"]) {
    expectCode("BAD_REQUEST", () => buildWorkflowEvent(state, LEAF, OUTSIDER, { type: "patched", proof: bad }, 20));
  }
  expectCode("BAD_REQUEST", () => buildWorkflowEvent(state, LEAF, OUTSIDER, { type: "comment", text: " " }, 20));
  expectCode("CONFLICT", () => buildWorkflowEvent(state, LEAF, OUTSIDER, { type: "claim" }, 9));
  const closed = build([root, revision(LEAF, { status: "closed" })]);
  expectCode("INVALID_TRANSITION", () => buildWorkflowEvent(closed, LEAF, OUTSIDER, { type: "claim" }, 20));
});

Deno.test("acknowledging a claim round-trips", () => {
  const claim = action(LEAF, leaf, OUTSIDER, 20, "claim");
  const next = sign(
    revise({ status: "claimed", claim: { eventId: claim.id, claimant: OUTSIDER } }, MAINTAINER),
    MAINTAINER,
  );
  const node = build([root, leaf, next]).problems.get(LEAF)!;
  expect(effectiveClaim(node, indexActions([claim]), 200)).toMatchObject({ type: "acknowledged", claimant: OUTSIDER });
});
