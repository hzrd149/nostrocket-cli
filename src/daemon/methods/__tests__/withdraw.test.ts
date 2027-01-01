import { expect } from "@std/expect";
import { actionEvent, problemAt, problemEvent, testKey } from "../../../testing/events.ts";
import { LOOSE } from "../../../testing/home.ts";
import { Person } from "../../../testing/people.ts";
import { TestRelay } from "../../../testing/relay.ts";

const ref = "b".repeat(64);
const now = Math.floor(Date.now() / 1000);

function world() {
  const owner = testKey();
  const claimant = testKey();
  const root = problemEvent(owner, { id: "a".repeat(64), status: "children", at: now - 100 });
  const parent = problemAt(owner.pubkey, "a".repeat(64));
  const problem = problemAt(owner.pubkey, ref);
  const leaf = problemEvent(owner, { id: ref, root: parent, parents: [parent], at: now - 90 });
  const claim = actionEvent(claimant, problem, leaf.id, { marker: "claim", at: now - 80 });
  const solution = actionEvent(claimant, problem, leaf.id, { marker: "patched", at: now - 70 });
  return { owner, claimant, problem, parent, leaf, claim, solution, events: [root, leaf, claim, solution] };
}

Deno.test("withdrawals: only your own claims and solutions, each with its own deletion kind tag", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using owner = await Person.create([relay], { key: w.owner });
  await using worker = await Person.create([relay], { key: w.claimant });
  expect((await owner.fails("problem.withdraw", { solution: w.solution.id })).code).toBe("PERMISSION");
  expect((await owner.fails("problem.unclaim", { ref })).code).toBe("NOT_FOUND");
  expect((await worker.fails("problem.withdraw", { solution: w.claim.id })).code).toBe("NOT_FOUND");
  expect((await worker.fails("problem.unclaim", { ref, claim: w.solution.id })).code).toBe("NOT_FOUND");
  const preview = await worker.dryRun("problem.unclaim", { ref });
  expect(preview.event).toMatchObject({ kind: 5, content: "", pubkey: w.claimant.pubkey });
  expect(preview.event.tags).toContainEqual(["e", w.claim.id]);
  expect(preview.event.tags).toContainEqual(["k", "1418"]);
  expect(relay.published).toHaveLength(0);
  await worker.write("problem.withdraw", { solution: w.solution.id.slice(0, 12) });
  expect(relay.published[0].kind).toBe(5);
  expect(relay.published[0].tags).toContainEqual(["e", w.solution.id]);
  expect(relay.published[0].tags).toContainEqual(["k", "1419"]);
  await worker.write("problem.unclaim", { ref });
  expect(relay.published[1].tags).toEqual(preview.event.tags);
  expect((await worker.fails("problem.withdraw", { solution: w.solution.id })).code).toBe("NOT_FOUND");
  expect((await worker.fails("problem.unclaim", { ref })).code).toBe("NOT_FOUND");
  expect(relay.published).toHaveLength(2);
  await using fresh = await Person.create([relay], { signer: false });
  const { result } = await fresh.home.call("problem.show", { ref });
  expect(result.solutions.total).toBe(0);
  expect(result.claim).toBeUndefined();
  expect(result.revision).toBe(w.leaf.id);
});

Deno.test(
  "unclaim: an acknowledged claim can be released without a maintainer reopening the problem",
  LOOSE,
  async () => {
    const w = world();
    const ack = problemEvent(w.owner, {
      id: ref,
      root: w.parent,
      parents: [w.parent],
      previous: w.leaf.id,
      at: now - 10,
      status: "claimed",
      tags: [["claim", w.claim.id, w.claimant.pubkey]],
    });
    await using relay = TestRelay.start({ events: [...w.events, ack] });
    await using worker = await Person.create([relay], { key: w.claimant });
    await worker.write("problem.unclaim", { ref });
    await using other = await Person.create([relay]);
    const preview = await other.dryRun("problem.claim", { ref });
    expect(preview.event.kind).toBe(1418);
  },
);

Deno.test("unclaim: multiple unexpired claims require a choice", LOOSE, async () => {
  const w = world();
  const other = actionEvent(w.claimant, w.problem, w.leaf.id, { marker: "claim", at: now - 75 });
  await using relay = TestRelay.start({ events: [...w.events, other] });
  await using worker = await Person.create([relay], { key: w.claimant });
  expect((await worker.fails("problem.unclaim", { ref })).code).toBe("AMBIGUOUS");
  const preview = await worker.dryRun("problem.unclaim", { ref, claim: other.id });
  expect(preview.event.tags).toContainEqual(["e", other.id]);
});
