import { expect } from "@std/expect";
import {
  actionable,
  CLAIM_SECONDS,
  claimsBy,
  effectiveClaim,
  indexActions,
  interruptedClaims,
  type NostrEvent,
  pendingClaims,
  permissions,
  solutions,
  waitingSolutions,
} from "../mod.ts";
import {
  action,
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
} from "./helpers.ts";

const LEAF = problem(OWNER, "2");
const ME = hex("1");
const RIVAL = hex("2");
const root = revision(ROOT, { at: 1, status: "children" });
const NOW = 1000;

const read = (events: NostrEvent[], now = NOW, me = ME) => {
  const state = build([root, ...events]);
  const actions = indexActions(events);
  const node = state.problems.get(LEAF)!;
  return {
    state,
    actions,
    node,
    claim: effectiveClaim(node, actions, now),
    mine: claimsBy(state, actions, me, now).map((report) => report.state),
    work: actionable(state, actions, now).map((item) => item.node.coordinate),
  };
};

Deno.test("claims: a claim takes the problem for exactly 24 hours", () => {
  const leaf = revision(LEAF, { at: 10 });
  const claim = action(LEAF, leaf, ME, 20, "claim");
  expect(read([leaf]).work).toEqual([LEAF]);
  const held = read([leaf, claim]);
  expect(held.claim).toMatchObject({ type: "best-effort", claimant: ME, expiresAt: 20 + CLAIM_SECONDS });
  expect([held.mine, held.work]).toEqual([["active"], []]);
  expect(read([leaf, claim], 20 + CLAIM_SECONDS - 1).mine).toEqual(["active"]);
  const expired = read([leaf, claim], 20 + CLAIM_SECONDS);
  expect([expired.claim, expired.mine, expired.work]).toEqual([undefined, ["expired"], [LEAF]]);
});

Deno.test("claims: the earliest wins, then the lowest ID", () => {
  const leaf = revision(LEAF, { at: 10 });
  const rivalFirst = action(LEAF, leaf, RIVAL, 20, "claim");
  const mine = action(LEAF, leaf, ME, 20, "claim");
  expect(read([leaf, mine, rivalFirst]).claim!.claimant).toBe(RIVAL);
  expect(read([leaf, mine, rivalFirst]).mine).toEqual(["outcompeted"]);
  expect(read([leaf, action(LEAF, leaf, RIVAL, 21, "claim"), mine]).claim!.claimant).toBe(ME);
});

Deno.test("claims: an edit keeps a claim, a status change ends it", () => {
  const leaf = revision(LEAF, { at: 10 });
  const claim = action(LEAF, leaf, ME, 20, "claim");
  const edited = revision(LEAF, { at: 30, title: "Clearer", previous: leaf });
  expect(read([leaf, claim, edited]).mine).toEqual(["active"]);
  const closed = revision(LEAF, { at: 40, status: "closed", previous: edited });
  const reopened = revision(LEAF, { at: 50, previous: closed });
  expect(read([leaf, claim, edited, closed]).mine).toEqual(["superseded"]);
  expect(read([leaf, claim, edited, closed, reopened]).mine).toEqual(["superseded"]);
});

Deno.test("claims: one made on an outsider's revision, too early, or in the future does not count", () => {
  const leaf = revision(LEAF, { at: 10 });
  const fake = revision(LEAF, { by: OUTSIDER, at: 11, previous: leaf });
  expect(read([leaf, fake, action(LEAF, fake, ME, 20, "claim")]).claim).toBeUndefined();
  expect(read([leaf, action(LEAF, leaf, ME, 9, "claim")]).claim).toBeUndefined();
  const future = read([leaf, action(LEAF, leaf, ME, NOW + 1, "claim")]);
  expect([future.claim, future.mine]).toEqual([undefined, ["not-yet-valid"]]);
});

Deno.test("claims: no new claims on rfm, but a maintainer can still acknowledge incoming requests", () => {
  const leaf = revision(LEAF, { at: 10, status: "rfm" });
  const claim = action(LEAF, leaf, ME, 20, "claim");
  const asked = read([leaf, claim]);
  expect(permissions(asked.state, asked.node, RIVAL).actions.claim).toMatchObject({
    allowed: false,
    code: "INVALID_TRANSITION",
  });
  expect([asked.claim, asked.mine, asked.work]).toEqual([undefined, ["pending"], []]);
  expect(pendingClaims(asked.node, asked.actions, NOW).map((item) => item.id)).toEqual([claim.id]);
  const acknowledged = (claimant: string) =>
    revision(LEAF, { at: 30, status: "claimed", previous: leaf, extra: [["claim", claim.id, claimant]] });
  const accepted = read([leaf, claim, acknowledged(ME)]);
  expect(accepted.claim).toMatchObject({ type: "acknowledged", claimant: ME, expired: false });
  expect(accepted.mine).toEqual(["acknowledged"]);
  expect(read([leaf, claim, acknowledged(RIVAL)]).mine).toEqual(["superseded"]);
  // The deadline stays relative to the claim, regardless of the acknowledgement.
  const late = read([leaf, claim, acknowledged(ME)], 20 + CLAIM_SECONDS);
  expect([late.claim!.expired, late.mine, late.work]).toEqual([true, ["expired"], [LEAF]]);
  expect(permissions(late.state, late.node, RIVAL, late.claim).actions.claim.allowed).toBe(true);
});

Deno.test("claims: a pruned revision leaves a claim in effect until a known release", () => {
  const missing = revision(LEAF);
  const claim = action(LEAF, missing, ME, 20, "claim");
  const edit = revision(LEAF, { at: 30, previous: missing });
  expect(read([edit, claim]).mine).toEqual(["active"]);
  const closed = revision(LEAF, { at: 40, status: "closed", previous: edit });
  const reopened = revision(LEAF, { at: 50, previous: closed });
  expect(read([closed, reopened, claim]).claim).toBeUndefined();
  expect(read([closed, reopened, action(LEAF, missing, ME, 60, "claim")]).mine).toEqual(["active"]);
});

Deno.test("claims: on patched problems new claims take effect and a new patch ends them", () => {
  const patched = revision(LEAF, { status: "patched", extra: [["patch", hex("f"), RIVAL]] });
  const free = read([patched]);
  expect(free.work).toEqual([LEAF]);
  expect(permissions(free.state, free.node, ME).actions.claim.allowed).toBe(true);
  const claim = action(LEAF, patched, ME, 20, "claim");
  expect(read([patched, claim]).claim?.eventId).toBe(claim.id);
  const updated = revision(LEAF, { at: 30, status: "patched", previous: patched });
  expect(read([patched, claim, updated]).claim).toBeUndefined();
  for (const status of ["draft", "big", "closed", "children"]) {
    const blocked = revision(LEAF, { status });
    expect(read([blocked, action(LEAF, blocked, ME, 20, "claim")]).claim).toBeUndefined();
  }
});

Deno.test("claims: a new claim at the exact deadline replaces a recorded one", () => {
  const leaf = revision(LEAF);
  const first = action(LEAF, leaf, ME, 20, "claim");
  const recorded = revision(LEAF, { at: 30, previous: leaf, status: "claimed", extra: [["claim", first.id, ME]] });
  const deadline = 20 + CLAIM_SECONDS;
  const early = action(LEAF, recorded, RIVAL, deadline - 1, "claim");
  const second = action(LEAF, recorded, ME, deadline, "claim");
  const events = [leaf, first, recorded, early, second];
  expect(read(events, deadline - 1).claim?.eventId).toBe(first.id);
  const renewed = read(events, deadline);
  expect(renewed.claim?.eventId).toBe(second.id);
  expect(renewed.mine).toEqual(["active", "expired"]);
  expect(renewed.work).toEqual([]);
});

Deno.test("claims: recording a comment, solution or wrongly dated claim cannot reserve a problem", () => {
  const leaf = revision(LEAF);
  const actions = [
    action(LEAF, leaf, ME, 12),
    action(LEAF, leaf, ME, 12, "patched"),
    action(LEAF, leaf, ME, 9, "claim"),
    action(LEAF, leaf, ME, NOW + 1, "claim"),
  ];
  for (const item of actions) {
    const ack = revision(LEAF, { at: 30, previous: leaf, status: "claimed", extra: [["claim", item.id, ME]] });
    const result = read([leaf, item, ack]);
    expect(result.claim).toBeUndefined();
    expect(result.work).toEqual([LEAF]);
  }
});

Deno.test("claims: only a claimant's withdrawal releases a missing recorded claim", () => {
  const leaf = revision(LEAF);
  const claim = action(LEAF, leaf, ME, 20, "claim");
  const ack = revision(LEAF, { at: 30, previous: leaf, status: "claimed", extra: [["claim", claim.id, ME]] });
  const withdraw = (who: string) => event(5, who, 40, [["e", claim.id], ["k", "1418"]]);
  expect(read([leaf, ack]).claim?.claimant).toBe(ME);
  expect(read([leaf, ack, withdraw(RIVAL)]).work).toEqual([]);
  const released = [leaf, ack, withdraw(ME)];
  expect(read(released).work).toEqual([LEAF]);
  expect(read([...released, claim]).claim).toBeUndefined();
  const next = action(LEAF, ack, RIVAL, 41, "claim");
  expect(read([...released, next]).claim?.eventId).toBe(next.id);
});

Deno.test("claims: loose shapes are only comments", () => {
  const leaf = revision(LEAF, { at: 10 });
  const claim = action(LEAF, leaf, ME, 20, "claim");
  const variants = [
    { ...claim, kind: 1111, tags: [...claim.tags, ["claim"]] },
    { ...claim, kind: 1111, tags: [...claim.tags, ["patched"]] },
    { ...claim, tags: [...claim.tags, ["e", hex("7")]] },
    { ...claim, tags: claim.tags.filter((tag) => tag[0] !== "a") },
  ];
  for (const event of variants) expect(read([leaf, event]).claim).toBeUndefined();
});

Deno.test("claims: a tied problem is unresolved", () => {
  const leaf = revision(LEAF, { at: 10 });
  const tie = [1, 2].map(() => revision(LEAF, { at: 20, previous: leaf }));
  expect(read([leaf, action(LEAF, leaf, ME, 15, "claim"), ...tie]).mine).toEqual(["unresolved"]);
});

Deno.test("actionable: leaves only, unsolved and deeper first", () => {
  const [big, deep, solved, unproven] = ["3", "4", "5", "6"].map((id) => problem(OWNER, id)) as string[];
  const answered = revision(solved!, { at: 3 });
  const events = [
    revision(LEAF, { at: 10 }),
    revision(big!, { at: 5 }),
    revision(deep!, { at: 20, parents: [big!] }),
    answered,
    action(solved!, answered, RIVAL, 30, "patched"),
    // An unproven problem under LEAF must not take LEAF off the list.
    revision(unproven!, { by: OUTSIDER, parents: [LEAF], maintainers: [OUTSIDER] }),
  ];
  expect(read(events).work).toEqual([deep, LEAF, solved]);
});

Deno.test("solutions: one is declined when a revision after the one that recorded it reopened the problem", () => {
  const leaf = revision(LEAF, { at: 10 });
  const mine = action(LEAF, leaf, ME, 20, "patched");
  const rival = action(LEAF, leaf, RIVAL, 21, "patched");
  const patch = (by: string, solution: NostrEvent) => ["patch", solution.id, by];
  const step = (at: number, previous: NostrEvent, status = "open", ...extra: string[][]) =>
    revision(LEAF, { at, previous, status, extra });
  const waiting = (...events: NostrEvent[]) => {
    const { node, actions, state } = read([leaf, mine, rival, ...events]);
    const found = waitingSolutions(node, actions).map(({ author }) => author);
    expect(actionable(state, actions, NOW).every((item) => item.solutions === found.length)).toBe(true);
    return found;
  };
  const patched = step(30, leaf, "patched", patch(ME, mine));
  const reopened = step(40, patched);
  expect(waiting()).toEqual([RIVAL, ME]);
  expect(waiting(patched)).toEqual([RIVAL, ME]);
  expect(waiting(patched, reopened)).toEqual([RIVAL]);
  // It stays so over edits and a claim, until it is recorded again.
  const claimed = step(45, reopened, "claimed");
  expect(waiting(patched, reopened, claimed, step(50, claimed))).toEqual([RIVAL]);
  const again = step(60, reopened, "patched", patch(ME, mine));
  expect(waiting(patched, reopened, again)).toEqual([RIVAL, ME]);
  expect(waiting(patched, reopened, again, step(70, again))).toEqual([RIVAL]);
  const closed = step(30, leaf, "closed", patch(ME, mine));
  expect(waiting(closed, step(40, closed))).toEqual([RIVAL]);
  // Not when the open revision still names it, names somebody else's key, or is by a key without a say.
  expect(waiting(patched, step(40, patched, "open", patch(ME, mine)))).toEqual([RIVAL, ME]);
  const wrong = step(30, leaf, "patched", patch(RIVAL, mine));
  expect(waiting(wrong, step(40, wrong))).toEqual([RIVAL, ME]);
  const stranger = revision(LEAF, { at: 40, previous: patched, by: OUTSIDER });
  expect(waiting(patched, stranger)).toEqual([RIVAL, ME]);
  // Nor when the revision that recorded it is not held.
  expect(waiting(reopened)).toEqual([RIVAL, ME]);
});

Deno.test("solutions: while revisions are tied one is declined when all of them say so", () => {
  const leaf = revision(LEAF, { at: 10 });
  const mine = action(LEAF, leaf, ME, 20, "patched");
  const patched = revision(LEAF, { at: 30, previous: leaf, status: "patched", extra: [["patch", mine.id, ME]] });
  const reopened = revision(LEAF, { at: 40, previous: patched });
  const tied = (previous: NostrEvent, title: string) => revision(LEAF, { at: 50, previous, title });
  const declined = (...events: NostrEvent[]) => {
    const { node, actions } = read([leaf, mine, patched, reopened, ...events]);
    expect(node.head).toBeUndefined();
    return solutions(node, actions).map((item) => item.declined);
  };
  expect(declined(tied(reopened, "A"), tied(reopened, "B"))).toEqual([true]);
  expect(declined(tied(reopened, "A"), tied(leaf, "B"))).toEqual([false]);
});

Deno.test("claims: the one a solution interrupted can be returned to while its own time lasts", () => {
  const leaf = revision(LEAF, { at: 10 });
  const claim = action(LEAF, leaf, ME, 20, "claim");
  const step = (at: number, previous: NostrEvent, status: string, ...extra: string[][]) =>
    revision(LEAF, { at, previous, status, extra });
  const interrupted = (events: NostrEvent[], now = NOW) => {
    const { node, actions } = read([leaf, ...events], now);
    return interruptedClaims(node, actions, now)[0]?.eventId;
  };
  const patch = ["patch", hex("e"), ME];
  const patched = step(30, leaf, "patched", patch);
  const still = step(35, patched, "patched", patch);
  expect(interrupted([claim, patched])).toBe(claim.id);
  expect(interrupted([claim, patched, still])).toBe(claim.id);
  expect(interrupted([claim])).toBeUndefined();
  // Not for longer than it would have run, nor when it was withdrawn.
  expect(interrupted([claim, patched], 20 + CLAIM_SECONDS - 1)).toBe(claim.id);
  expect(interrupted([claim, patched], 20 + CLAIM_SECONDS)).toBeUndefined();
  expect(interrupted([patched])).toBeUndefined();
  // One made afterwards against the old revision interrupted nothing.
  expect(interrupted([action(LEAF, leaf, RIVAL, 31, "claim"), patched])).toBeUndefined();
  // Returning ends it for good; so does reopening.
  const open = step(40, patched, "open");
  expect(interrupted([claim, patched, open])).toBeUndefined();
  expect(interrupted([claim, patched, open, step(50, open, "patched", patch)])).toBeUndefined();
  // An acknowledged one, with or without its event.
  const recorded = step(25, leaf, "claimed", ["claim", claim.id, ME]);
  const after = step(30, recorded, "patched", patch);
  expect(interrupted([claim, recorded, after])).toBe(claim.id);
  expect(interrupted([recorded, after])).toBeUndefined();
  // On an rfm problem a claim that nobody acknowledged was only a request, whatever way the problem went.
  const rfm = step(15, leaf, "rfm");
  const request = action(LEAF, rfm, ME, 20, "claim");
  expect(interrupted([rfm, request, step(30, rfm, "patched", patch)])).toBeUndefined();
  const opened = step(25, rfm, "open");
  expect(interrupted([rfm, request, opened, step(30, opened, "patched", patch)])).toBeUndefined();
});

Deno.test("solutions: recorded ones are marked", () => {
  const leaf = revision(LEAF, { at: 10 });
  const proof = action(LEAF, leaf, ME, 20, "patched", "https://example.com/pr/1");
  const other = action(LEAF, leaf, RIVAL, 21, "patched");
  const patched = revision(LEAF, { at: 30, status: "patched", previous: leaf, extra: [["patch", proof.id, ME]] });
  const { node, actions } = read([leaf, proof, other, patched]);
  expect(solutions(node, actions).map((item) => [item.author, item.recorded, item.revisionId])).toEqual([
    [RIVAL, false, leaf.id],
    [ME, true, leaf.id],
  ]);
});

Deno.test("permissions: by role, under ordinary rules", () => {
  const { state, node } = read([revision(LEAF, { at: 10, maintainers: [MAINTAINER] })]);
  const can = (key?: string) => {
    const { actions } = permissions(state, node, key);
    return Object.entries(actions).filter(([, item]) => item.allowed).map(([name]) => name).sort();
  };
  const contributor = ["claim", "comment", "create-child", "solve"];
  const maintainer = [...contributor, "accept-solution", "acknowledge-claim", "edit", "move", "status"].sort();
  expect(can()).toEqual([]);
  expect(can(OUTSIDER)).toEqual(contributor);
  expect(can(MAINTAINER)).toEqual(maintainer);
  expect(can(OWNER)).toEqual([...maintainer, "maintainers"].sort());
  expect(permissions(state, node, OWNER).nextStatuses).toEqual(["big", "children", "claimed", "patched", "closed"]);
});

Deno.test("permissions: an editor list suspends the owner, with a reason", () => {
  const { state, node } = read([revision(LEAF, { at: 10 }), rocketEvent("R", { editors: [EDITOR] })]);
  const owner = permissions(state, node, OWNER);
  expect(owner.canRevise).toBe(false);
  expect(owner.actions.edit).toMatchObject({ code: "PERMISSION" });
  expect(JSON.stringify(owner.actions.edit)).toContain("suspends your owner role");
  expect(permissions(state, node, EDITOR).canRevise).toBe(true);
  expect(permissions(state, node, EDITOR).actions.maintainers.allowed).toBe(false);
});

Deno.test("permissions: nothing may be written on an unverified or tied head", () => {
  const unverified = read([revision(LEAF, { by: MAINTAINER, maintainers: [MAINTAINER] })]);
  const tied = read([revision(LEAF, { title: "L" }), revision(LEAF, { title: "R" })]);
  for (const [{ state, node }, key] of [[unverified, OWNER], [tied, RIVAL]] as const) {
    for (const item of Object.values(permissions(state, node, key).actions)) {
      expect(item).toMatchObject({ allowed: false, code: "CONFLICT" });
    }
  }
  // Whoever may settle the tie is told so.
  const { actions, nextStatuses } = permissions(tied.state, tied.node, OWNER);
  expect(Object.entries(actions).flatMap(([name, { allowed }]) => allowed ? name : [])).toEqual(["edit"]);
  expect(nextStatuses).toEqual([]);
});

Deno.test("permissions: a held problem cannot be claimed, but can be solved", () => {
  const leaf = revision(LEAF, { at: 10 });
  const { state, node, claim } = read([leaf, action(LEAF, leaf, RIVAL, 20, "claim")]);
  const { actions } = permissions(state, node, ME, claim);
  expect(actions.claim).toMatchObject({ allowed: false, code: "CONFLICT" });
  expect(actions.solve).toMatchObject({ allowed: true, note: "Someone else holds this problem." });
});
