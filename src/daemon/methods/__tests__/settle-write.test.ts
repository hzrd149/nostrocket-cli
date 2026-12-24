/** Ties, whole trees changing hands, and what a write tells its caller to do next. */
import { expect } from "@std/expect";
import { actionEvent, problemAt, problemEvent, rocketEvent, testKey } from "../../../testing/events.ts";
import { eventually, LOOSE } from "../../../testing/home.ts";
import { affectedChange } from "../../../rpc/affected.ts";
import { expectHead, Person } from "../../../testing/people.ts";
import { TestRelay } from "../../../testing/relay.ts";
import { buildProblemState } from "../../../protocol/mod.ts";
import { affected, npub } from "../../dto.ts";
import type { Snapshot } from "../../view.ts";
import { ask, WRITE_TIMINGS } from "../ask.ts";
import { createPool } from "../../pool.ts";

const now = () => Math.floor(Date.now() / 1000);
const T = now() - 10_000;
const hex = (start: string) => start.padEnd(64, "0");
const ROOT = hex("aaaa1");
const ID = hex("bbbb1");

/** A problem below a root with two revisions of the same second: the owner's title and the maintainer's status. */
function tie() {
  const [top, owner, maintainer, stranger] = [testKey(), testKey(), testKey(), testKey()];
  const root = problemEvent(top, { id: ROOT, title: "Root", status: "children", at: T });
  const problem = problemAt(owner.pubkey, ID);
  const place = {
    id: ID,
    owner: owner.pubkey,
    root: problemAt(top.pubkey, ROOT),
    parents: [problemAt(top.pubkey, ROOT)],
  };
  const maintainers = [maintainer.pubkey];
  const first = problemEvent(owner, { ...place, title: "First", maintainers, at: T });
  const link = { ...place, maintainers, previous: first.id, genesis: first.id, at: T + 10 };
  const left = problemEvent(owner, { ...link, title: "Left" });
  const right = problemEvent(maintainer, { ...link, title: "First", status: "big" });
  return { top, owner, maintainer, stranger, problem, root, first, left, right, events: [root, first, left, right] };
}

Deno.test("a tie names its candidates and the command; whoever may revise the problem settles it", LOOSE, async () => {
  const w = tie();
  for (const key of [w.owner, w.maintainer, w.top]) {
    await using relay = TestRelay.start({ events: w.events });
    await using person = await Person.create([relay], { key });
    const { result: shown } = await person.home.call("problem.show", { ref: ID });
    const settle = (id: string) => `nostrocket problem edit ${ID} --expect ${id}`;
    const wanted = [
      expect.objectContaining({ revision: w.left.id, by: npub(w.owner.pubkey), changed: ["title"] }),
      expect.objectContaining({ revision: w.right.id, changed: ["status"], settle: settle(w.right.id) }),
    ];
    expect(shown.candidates).toEqual(expect.arrayContaining(wanted));
    const { result: context } = await person.home.call("problem.context", { ref: ID });
    expect([context.you.allowed, context.problem.candidates!.length]).toEqual([["edit"], 2]);
    const refused = await person.fails("problem.status", { ref: ID, status: "closed" });
    expect([refused.code, refused.data.candidates, refused.hint]).toEqual([
      "CONFLICT",
      expect.arrayContaining(wanted),
      expect.stringContaining(settle(w.left.id)),
    ]);
    expect((await person.fails("problem.edit", { ref: ID, expect: w.first.id })).message).toContain("names none");

    const settled = await person.write("problem.edit", { ref: ID, expect: w.right.id.slice(0, 12) });
    const event = relay.events.find(({ id }) => id === settled.id)!;
    expect(event.tags.filter((tag) => tag[3] === "previous").map((tag) => tag[1])).toEqual([w.right.id, w.left.id]);
    expect([event.created_at > w.right.created_at, settled.status]).toEqual([true, "big"]);
    expect(settled.note).toContain(w.left.id);
    await expectHead([relay], w.problem, settled.id);
    // Again is a retry, and other writes work.
    expect(await person.write("problem.edit", { ref: ID, expect: w.right.id }))
      .toMatchObject({ id: settled.id, unchanged: true });
    await person.write("problem.edit", { ref: ID, title: "Next" });
  }
});

Deno.test("tied revisions show the values in which they differ, from where they do", LOOSE, async () => {
  const w = tie();
  const start = "Same words. ".repeat(100);
  const place = { id: ID, owner: w.owner.pubkey, root: problemAt(w.top.pubkey, ROOT), at: T + 20, title: "First" };
  const link = { ...place, parents: [place.root], previous: w.right.id, genesis: w.first.id };
  const [left, right] = [
    problemEvent(w.owner, { ...link, content: `${start}Left ${"x".repeat(900)}`, maintainers: [w.maintainer.pubkey] }),
    problemEvent(w.owner, { ...link, content: `${start}Right`, maintainers: [] }),
  ];
  await using relay = TestRelay.start({ events: [...w.events, left, right] });
  await using person = await Person.create([relay], { key: w.owner });
  const values = async (full: boolean) => {
    const { candidates = [] } = (await person.home.call("problem.show", { ref: ID, full })).result;
    return [left, right].map(({ id }) => candidates.find(({ revision }) => revision === id)!.values!);
  };
  const [ours, theirs] = await values(false);
  expect([Object.keys(ours), theirs.maintainers]).toEqual([["description", "maintainers"], []]);
  expect(ours.maintainers).toEqual([npub(w.maintainer.pubkey)]);
  expect(ours.description).toMatch(/^….*Left x+…$/);
  expect([ours.description.length < 310, theirs.description]).toEqual([true, expect.stringMatching(/^….*Right$/)]);
  expect((await values(true))[0].description).toBe(left.content);
  const { hint } = await person.fails("problem.status", { ref: ID, status: "closed" });
  expect(hint).toContain("They differ in description, maintainers");
  // What strangers wrote is in the details, not among our own words.
  expect(hint).not.toContain("Same words");
});

Deno.test("a declined solution no longer waits for a maintainer", LOOSE, async () => {
  const w = tie();
  const solution = (key: typeof w.owner, at: number) =>
    actionEvent(key, w.problem, w.first.id, { marker: "patched", content: "https://x.example/1", at });
  const bad = solution(w.stranger, T + 20);
  await using relay = TestRelay.start({ events: [w.root, w.first, bad] });
  await using person = await Person.create([relay], { key: w.owner });
  const waiting = async () => {
    const { problems } = (await person.home.call("problem.list", { review: true })).result;
    return problems.map(({ review, solutions }) => [review, solutions]);
  };
  const next = async () => (await person.home.call("problem.next", {})).result.problems[0].solutions;
  expect([await waiting(), await next()]).toEqual([[[["solution"], 1]], 1]);
  await person.write("problem.status", { ref: ID, status: "patched", solutions: [bad.id] });
  await person.write("problem.status", { ref: ID, status: "open" });
  expect([await waiting(), await next()]).toEqual([[], undefined]);
  for (const method of ["problem.show", "problem.context"] as const) {
    const { solutions } = (await person.home.call(method, { ref: ID })).result;
    expect(solutions.items.map(({ id, declined }) => [id, declined])).toEqual([[bad.id, true]]);
  }
  // Another one waits again, and only that one counts.
  relay.add(solution(w.stranger, now()));
  await eventually(async () => (await waiting()).length === 1, "the second solution");
  expect(await waiting()).toEqual([[["solution"], 1]]);
});

Deno.test("a tie is settled together with a change, by nobody without the right to", LOOSE, async () => {
  const w = tie();
  await using relay = TestRelay.start({ events: w.events });
  await using stranger = await Person.create([relay], { key: w.stranger });
  const denied = await stranger.fails("problem.edit", { ref: ID, expect: w.left.id });
  expect([denied.code, denied.data.may]).toEqual([
    "PERMISSION",
    expect.objectContaining({
      owner: npub(w.owner.pubkey),
      maintainers: [npub(w.maintainer.pubkey)],
    }),
  ]);
  await using maintainer = await Person.create([relay], { key: w.maintainer });
  // The maintainer list is still the owner's alone.
  const list = { ref: ID, add: [w.stranger.pubkey], expect: w.left.id };
  expect((await maintainer.fails("problem.maintainers", list)).code).toBe("PERMISSION");
  const closed = await maintainer.write("problem.status", { ref: ID, status: "closed", expect: w.left.id });
  expect(closed).toMatchObject({ status: "closed", changed: ["status"] });
  await expectHead([relay], w.problem, closed.id);
});

Deno.test("settling on one's own title does not bring a removed maintainer back", LOOSE, async () => {
  const w = tie();
  const gone = problemEvent(w.owner, {
    id: ID,
    root: problemAt(w.top.pubkey, ROOT),
    parents: [problemAt(w.top.pubkey, ROOT)],
    title: "First",
    previous: w.first.id,
    genesis: w.first.id,
    at: T + 10,
  });
  await using relay = TestRelay.start({ events: [w.root, w.first, w.right, gone] });
  await using maintainer = await Person.create([relay], { key: w.maintainer });
  // Removed in the same second as their own revision, which therefore no longer counts.
  expect((await maintainer.fails("problem.edit", { ref: ID, title: "Mine" })).code).toBe("PERMISSION");
});

Deno.test(
  "the owner's own tied lists count only where they agree, and the result says who is left out",
  LOOSE,
  async () => {
    const w = tie();
    const kept = testKey();
    const top = problemAt(w.top.pubkey, ROOT);
    const place = {
      id: ID,
      owner: w.owner.pubkey,
      root: top,
      parents: [top],
      previous: w.first.id,
      genesis: w.first.id,
    };
    const both = [w.maintainer.pubkey, kept.pubkey];
    const old = problemEvent(w.owner, { ...place, title: "New title", maintainers: both, at: T + 10 });
    const removal = problemEvent(w.owner, { ...place, title: "First", maintainers: [kept.pubkey], at: T + 10 });
    for (const key of [w.owner, kept]) {
      await using relay = TestRelay.start({ events: [w.root, w.first, old, removal] });
      await using person = await Person.create([relay], { key });
      const settled = await person.write("problem.edit", { ref: ID, expect: old.id });
      expect(settled.note).toContain(`nostrocket problem maintainers add ${ID} ${npub(w.maintainer.pubkey)}`);
      const { result } = await person.home.call("problem.show", { ref: ID });
      expect([result.title, result.maintainers!.includes(npub(w.maintainer.pubkey))]).toEqual(["New title", false]);
      expect(result.maintainers).toContain(npub(kept.pubkey));
      await using removed = await Person.create([relay], { key: w.maintainer });
      expect((await removed.fails("problem.edit", { ref: ID, title: "Back" })).code).toBe("PERMISSION");
    }
  },
);

Deno.test("a maintainer who floods the problem can still be removed, and then holds nothing up", LOOSE, async () => {
  const w = tie();
  const top = problemAt(w.top.pubkey, ROOT);
  const link = { id: ID, owner: w.owner.pubkey, root: top, parents: [top], previous: w.first.id, genesis: w.first.id };
  await using relay = TestRelay.start({ events: [w.root, w.first, w.left], maxLimit: 60 });
  for (let at = 0; at < 150; at++) {
    relay.add(problemEvent(w.maintainer, { ...link, title: `${at}`, maintainers: [w.maintainer.pubkey], at: T + 10 }));
  }
  // Nor does an event nobody can read help them.
  relay.add(problemEvent(w.maintainer, { ...link, content: "x".repeat(520_000), at: T + 11 }));
  await using owner = await Person.create([relay], { key: w.owner });
  const refused = await owner.fails("problem.edit", { ref: ID, expect: w.left.id });
  expect(["RELAYS_UNAVAILABLE", "REFUSED"]).toContain(refused.code);
  const remove = { ref: ID, remove: [w.maintainer.pubkey], expect: w.left.id };
  const removed = await owner.write("problem.maintainers", remove);
  const event = relay.events.find(({ id }) => id === removed.id)!;
  expect(event.tags.filter((tag) => tag[3] === "previous").length).toBeLessThanOrEqual(51);
  expect(JSON.stringify(event).length).toBeLessThan(12_000);
  await expectHead([relay], w.problem, removed.id);
  const next = await owner.write("problem.edit", { ref: ID, title: "Calm again" });
  await expectHead([relay], w.problem, next.id);
  await using above = await Person.create([relay], { key: w.top });
  await above.write("problem.create", { title: "Child", parents: [ID] });
});

Deno.test("when neither side of a race wins, the error names the command that settles it", LOOSE, async () => {
  const w = tie();
  await using relay = TestRelay.start({ events: [w.root, w.first] });
  await using owner = await Person.create([relay], { key: w.owner });
  const add = relay.add.bind(relay);
  relay.add = (event) => {
    relay.add = add;
    const rival = { id: ID, owner: w.owner.pubkey, root: problemAt(w.top.pubkey, ROOT), previous: w.first.id };
    add(problemEvent(w.maintainer, {
      ...rival,
      parents: [problemAt(w.top.pubkey, ROOT)],
      genesis: w.first.id,
      title: "Rival",
      at: event.created_at,
    }));
    return add(event);
  };
  const failed = await owner.fails("problem.edit", { ref: ID, title: "Mine" });
  expect([failed.code, failed.data.outcome, failed.data.reapply]).toEqual(["CONFLICT", "unresolved", undefined]);
  const command = `nostrocket problem edit ${ID} --expect ${failed.data.id}`;
  expect(failed.hint).toContain(command);
  const settled = await owner.write("problem.edit", { ref: ID, expect: failed.data.id as string });
  await expectHead([relay], w.problem, settled.id);
});

Deno.test("a declined solution neither waits nor stands in the way of accepting another", LOOSE, async () => {
  const w = tie();
  await using relay = TestRelay.start({ events: [w.root, w.first] });
  await using worker = await Person.create([relay]);
  await using maintainer = await Person.create([relay], { key: w.maintainer });
  const solve = (at: string) => worker.write("problem.solve", { ref: ID, proof: `https://example.com/${at}` });
  const [bad, good] = [await solve("bad"), await solve("good")];
  const several = await maintainer.fails("problem.accept", { ref: ID });
  expect([several.code, several.hint]).toEqual(["AMBIGUOUS", expect.stringContaining("Name the accepted ones")]);
  const choice = await maintainer.fails("problem.status", { ref: ID, status: "patched" });
  expect(choice.hint).toContain("Name the ones under review");
  expect(choice.data).toContainEqual(
    expect.objectContaining({ id: bad.id, by: npub(worker.key.pubkey), proof: "https://example.com/bad" }),
  );
  const idle = await maintainer.write("problem.status", { ref: ID, status: "open" });
  expect(idle).toMatchObject({ unchanged: true, note: expect.stringMatching(/ patched --solution \w+`.* open`/) });
  await maintainer.write("problem.status", { ref: ID, status: "patched", solutions: [bad.id] });
  await maintainer.write("problem.status", { ref: ID, status: "open" });
  const accepted = await maintainer.write("problem.accept", { ref: ID });
  const recorded = () => relay.published.at(-1)!.tags.filter(([name]) => name === "patch").map((tag) => tag[1]);
  expect([accepted.status, recorded()]).toEqual(["closed", [good.id]]);
  await maintainer.write("problem.status", { ref: ID, status: "open" });
  const none = await maintainer.fails("problem.accept", { ref: ID });
  expect([none.code, none.message]).toEqual(["NOT_FOUND", "Every proposed solution was declined"]);
  expect((await maintainer.write("problem.status", { ref: ID, status: "open" })).note).not.toContain("--solution");
  await maintainer.write("problem.accept", { ref: ID, solutions: [bad.id] });
  expect(recorded()).toEqual([bad.id]);
});

Deno.test("declining a solution can keep the claim it interrupted, or end it and say whose it was", LOOSE, async () => {
  for (const status of ["open", "rfm"]) {
    const w = tie();
    const place = { id: ID, root: problemAt(w.top.pubkey, ROOT), parents: [problemAt(w.top.pubkey, ROOT)] };
    const first = problemEvent(w.owner, { ...place, status, maintainers: [w.maintainer.pubkey], at: T });
    await using relay = TestRelay.start({ events: [w.root, first] });
    await using worker = await Person.create([relay]);
    await using maintainer = await Person.create([relay], { key: w.maintainer });
    const you = async () => (await maintainer.home.call("problem.context", { ref: ID, refresh: true })).result.you;
    const claim = await worker.write("problem.claim", { ref: ID });
    if (status === "rfm") await maintainer.write("problem.ackClaim", { ref: ID });
    const { id } = await worker.write("problem.solve", { ref: ID, proof: "https://example.com/1" });
    const patch = { ref: ID, status: "patched", solutions: [id] };
    const patched = await maintainer.write("problem.status", patch);
    const who = npub(worker.key.pubkey);
    expect(patched.next).toBe(`nostrocket context ${ID}`);
    expect(patched.note).toMatch(
      new RegExp(`ack-claim ${ID} --claim ${claim.id}. keeps the claim of ${who}.* open. ends that claim`),
    );
    const now = await you();
    const acknowledged = status === "rfm";
    expect([now.statuses.includes("claimed"), now.allowed.includes("acknowledge-claim")]).toEqual([acknowledged, true]);
    expect(now.notes!["acknowledge-claim"]).toContain(who);
    // It is the maintainer's to give back, not the claimant's to take.
    expect((await worker.fails("problem.ackClaim", { ref: ID })).code).toBe("PERMISSION");
    expect((await worker.fails("problem.claim", { ref: ID })).code).toBe("INVALID_TRANSITION");

    // Anybody can publish a claim dated before the solution, so one that nobody acknowledged has to be named.
    const rival = actionEvent(testKey(), w.problem, first.id, { marker: "claim", at: T + 1 });
    relay.add(rival);
    const named = { ref: ID, claim: claim.id };
    if (!acknowledged) {
      for (
        const failed of [
          await maintainer.fails("problem.ackClaim", { ref: ID }),
          await maintainer.fails("problem.status", { ref: ID, status: "claimed" }),
        ]
      ) {
        expect([failed.code, failed.message]).toEqual(["CONFLICT", expect.stringContaining("date their claims")]);
        expect(failed.data).toMatchObject([{ id: rival.id, by: npub(rival.pubkey), at: T + 1 }, { id: claim.id }]);
        expect(failed.hint).toContain(`ack-claim ${ID} --claim ${claim.id}\` (${who}, dated `);
      }
    } else expect((await maintainer.fails("problem.ackClaim", { ref: ID, claim: rival.id })).code).toBe("CONFLICT");
    const plan = await maintainer.dryRun("problem.ackClaim", acknowledged ? { ref: ID } : named);
    const gives = `Gives the problem to ${who} by claim ${claim.id}`;
    expect([plan.recordsClaim, plan.summary, plan.note])
      .toEqual([{ id: claim.id, by: who }, expect.stringContaining(gives), expect.stringContaining(gives)]);
    const back = await maintainer.write("problem.ackClaim", acknowledged ? { ref: ID } : named);
    expect(back.recordsClaim).toEqual({ id: claim.id, by: who });
    expect([back.status, back.endsClaim, back.note]).toEqual([
      "claimed",
      acknowledged ? undefined : expect.objectContaining({ id: rival.id }),
      expect.stringContaining("counts as declined"),
    ]);
    const shown = (await worker.home.call("problem.show", { ref: ID, refresh: true })).result;
    expect(shown.claim).toMatchObject({ id: claim.id, by: who, expiresAt: claim.expiresAt });
    expect([shown.solutions.items[0].declined, shown.review]).toEqual([true, undefined]);

    // The status does the same; reopening ends the claim.
    await maintainer.write("problem.status", patch);
    expect((await maintainer.write("problem.status", { ref: ID, status: "claimed" })).status).toBe("claimed");
    await maintainer.write("problem.status", patch);
    const open = { ref: ID, status: "open" };
    const dry = await maintainer.dryRun("problem.status", open);
    expect([dry.endsClaim?.by, dry.note, dry.summary])
      .toEqual([who, expect.stringContaining(who), expect.stringContaining(`ends the claim of ${who}`)]);
    const opened = await maintainer.write("problem.status", open);
    expect([opened.endsClaim?.id, opened.note]).toEqual([claim.id, expect.stringContaining(who)]);
    expect((await maintainer.fails("problem.ackClaim", { ref: ID })).code).toBe("NOT_FOUND");
  }
});

Deno.test(
  "acknowledging always says who gets the problem, and a single unacknowledged claim has to be named too",
  LOOSE,
  async () => {
    const w = tie();
    const claim = actionEvent(testKey(), w.problem, w.first.id, { marker: "claim", at: T + 5 });
    await using relay = TestRelay.start({ events: [w.root, w.first, claim] });
    await using maintainer = await Person.create([relay], { key: w.maintainer });
    const given = { id: claim.id, by: npub(claim.pubkey) };
    const open = await maintainer.write("problem.ackClaim", { ref: ID });
    expect([open.recordsClaim, open.note]).toEqual([given, expect.stringContaining(given.by)]);
    const again = await maintainer.write("problem.ackClaim", { ref: ID });
    expect([again.unchanged, again.recordsClaim, again.note]).toEqual([true, given, expect.stringContaining(given.by)]);

    const solution = actionEvent(testKey(), w.problem, w.first.id, { marker: "patched", at: T + 6 });
    const patched = problemEvent(w.owner, {
      id: ID,
      root: problemAt(w.top.pubkey, ROOT),
      parents: [problemAt(w.top.pubkey, ROOT)],
      maintainers: [w.maintainer.pubkey],
      status: "patched",
      previous: w.first.id,
      genesis: w.first.id,
      at: T + 10,
      tags: [["patch", solution.id, solution.pubkey]],
    });
    await using other = TestRelay.start({ events: [w.root, w.first, claim, solution, patched] });
    await using person = await Person.create([other], { key: w.maintainer });
    expect((await person.fails("problem.ackClaim", { ref: ID })).data).toMatchObject([given]);
    expect((await person.write("problem.ackClaim", { ref: ID, claim: claim.id })).recordsClaim).toEqual(given);
  },
);

Deno.test(
  "merits that were paid without a problem, or to others for lost requests, are mentioned; founding ones are not",
  LOOSE,
  async () => {
    const w = tie();
    const [solver, other, creator] = [testKey(), testKey(), testKey()];
    const rocket = `31108:${creator.pubkey}:R`;
    const request = (key: ReturnType<typeof testKey>, at: number, about: string[]) =>
      key.sign({ kind: 1409, created_at: at, tags: [about, ["a", rocket], ["merits", "5"]] });
    const vague = request(solver, T + 1, ["problem", "text", "Work"]);
    const asked = request(solver, T + 2, ["problem", "1971", w.problem]);
    const cautions = async (lot: string, at = T) => {
      const tags = [["mission", "M"], ["merit", lot]];
      const events = [w.root, w.first, vague, asked, rocketEvent(creator, { name: "R", at, tags })];
      await using relay = TestRelay.start({ events });
      await using person = await Person.create([relay], { key: creator });
      const { message } = await person.fails("merit.vote", { ref: asked.id, direction: "ratify" });
      return message.split("Caution: ")[1];
    };
    expect(await cautions(`${solver.pubkey}:${hex("1")}:1:0:9`)).not.toMatch(/cannot be found|name no tracked/);
    expect(await cautions(`${other.pubkey}:${hex("2")}:0:0:9`))
      .toContain(`9 merits were issued to ${npub(other.pubkey)} for requests that cannot be found`);
    // The rocket's first state, from before the problem existed.
    expect(await cautions(`${other.pubkey}:${hex("2")}:0:0:9`, T - 5000)).not.toContain("cannot be found");
    expect(await cautions(`${solver.pubkey}:${vague.id}:0:0:5`))
      .toContain(
        `${npub(solver.pubkey)} was already paid 5 merits for requests that name no tracked problem: ${vague.id}`,
      );
  },
);

Deno.test("a claim that was withdrawn or has run out is not given back", LOOSE, async () => {
  const w = tie();
  const worker = testKey();
  const proof = actionEvent(worker, w.problem, w.first.id, {
    marker: "patched",
    at: T + 6,
    content: "https://a.example",
  });
  const patched = problemEvent(w.owner, {
    id: ID,
    root: problemAt(w.top.pubkey, ROOT),
    parents: [problemAt(w.top.pubkey, ROOT)],
    maintainers: [w.maintainer.pubkey],
    status: "patched",
    previous: w.first.id,
    genesis: w.first.id,
    at: T + 10,
    tags: [["patch", proof.id, worker.pubkey]],
  });
  const claim = actionEvent(worker, w.problem, w.first.id, { marker: "claim", at: T + 5 });
  const fails = async (relay: TestRelay) => {
    await using person = await Person.create([relay], { key: w.maintainer });
    const { you } = (await person.home.call("problem.context", { ref: ID })).result;
    expect([you.statuses, you.allowed.includes("acknowledge-claim")]).toEqual([["open", "closed"], false]);
    expect((await person.fails("problem.ackClaim", { ref: ID })).code).toBe("NOT_FOUND");
    expect((await person.fails("problem.status", { ref: ID, status: "claimed" })).code).toBe("BAD_REQUEST");
    const opened = await person.write("problem.status", { ref: ID, status: "open" });
    expect(opened.endsClaim).toBeUndefined();
  };
  const events = [w.root, w.first, proof, patched];
  {
    const withdrawn = worker.sign({ kind: 5, created_at: T + 11, tags: [["e", claim.id], ["k", "1418"]] });
    await using relay = TestRelay.start({ events: [...events, claim, withdrawn] });
    await fails(relay);
  }
  await using relay = TestRelay.start({ events });
  await fails(relay);
  // Withdrawn while the maintainer signs.
  await using late = TestRelay.start({ events: [...events, claim] });
  await using person = await Person.create([late], { key: w.maintainer });
  person.tamper((event) => {
    late.add(worker.sign({ kind: 5, tags: [["e", claim.id], ["k", "1418"]] }));
    return event;
  });
  expect((await person.fails("problem.ackClaim", { ref: ID, claim: claim.id })).code).toBe("CONFLICT");
  expect(late.published).toEqual([]);
});

Deno.test("a write that finds no relay and nothing cached says that nothing was published", LOOSE, async () => {
  const w = tie();
  const relay = TestRelay.start({ events: [w.root, w.first] });
  await relay[Symbol.asyncDispose]();
  await using person = await Person.create([relay]);
  for (
    const failed of [
      await person.fails("problem.claim", { ref: ID }),
      await person.fails("problem.create", { title: "New", parents: [ID] }),
      await person.fails("problem.create", { title: "New", root: true }),
      await person.fails("merit.request", { rocket: "R", problemText: "x", merits: 1 }),
    ]
  ) {
    expect([failed.code, failed.data.outcome, failed.data.retry]).toEqual([
      "RELAYS_UNAVAILABLE",
      "not-published",
      "safe",
    ]);
  }
});

Deno.test(
  "merits: whoever votes or issues is told when the requester did not solve it or it was paid",
  LOOSE,
  async () => {
    const w = tie();
    const [solver, other, creator] = [testKey(), testKey(), testKey()];
    const rocket = `31108:${creator.pubkey}:R`;
    const ask = (key: ReturnType<typeof testKey>, at: number) =>
      key.sign({ kind: 1409, created_at: at, tags: [["problem", "1971", w.problem], ["a", rocket], ["merits", "5"]] });
    const [paid, second, foreign] = [ask(solver, T + 30), ask(solver, T + 31), ask(other, T + 32)];
    const closed = problemEvent(w.owner, {
      id: ID,
      root: problemAt(w.top.pubkey, ROOT),
      parents: [problemAt(w.top.pubkey, ROOT)],
      title: "First",
      status: "closed",
      previous: w.first.id,
      genesis: w.first.id,
      at: T + 20,
      tags: [["patch", hex("e"), solver.pubkey]],
    });
    const state = (...merits: string[][]) =>
      rocketEvent(creator, { name: "R", at: T + merits.length, tags: [["mission", "M"], ...merits] });
    const events = [w.root, w.first, closed, paid, second, foreign];
    await using relay = TestRelay.start({ events: [...events, state()] });
    await using person = await Person.create([relay], { key: creator });
    const issue = { overrideVotes: true, reason: "Agreed" };
    const fine = await person.fails("rocket.applyMerit", { ref: paid.id, ...issue });
    expect([fine.code, fine.message.includes("Caution")]).toEqual(["CONFIRM_REQUIRED", false]);
    await person.write("rocket.applyMerit", { ref: paid.id, ...issue, confirm: true });
    const again = await person.fails("rocket.applyMerit", { ref: second.id, ...issue });
    expect(again.message).toContain(`already issued: 5 to ${npub(solver.pubkey)} for request ${paid.id}`);
    const show = async (ref: string) => (await person.home.call("merit.show", { ref })).result.cautions;
    expect((await show(foreign.id))!.join()).toMatch(/did not solve the problem.*already issued/);
    expect(await show(paid.id)).toBeUndefined();
    const vote = { ref: foreign.id, direction: "ratify" } as const;
    expect((await person.fails("merit.vote", vote)).message).toContain("did not solve the problem");
    const voted = await person.write("merit.vote", { ...vote, confirm: true });
    expect(voted.warnings.join()).toMatch(/did not solve the problem.*already issued/);
    const asked = await person.write("merit.request", { rocket: "R", problem: ID, merits: 1 });
    expect(asked.warnings.join()).toMatch(/did not solve the problem.*already issued/);
    // Deleting the paid request does not hide that it was paid.
    const nameless = solver.sign({
      kind: 1409,
      created_at: T + 33,
      tags: [["problem", "text", "Work"], ["a", rocket], ["merits", "5"]],
    });
    relay.add(nameless);
    relay.add(solver.sign({ kind: 5, tags: [["e", paid.id], ["k", "1409"]] }));
    for (const ref of [second.id, nameless.id]) {
      const { message } = await person.fails("rocket.applyMerit", { ref, ...issue });
      expect(message).toContain(`5 merits were issued to ${npub(solver.pubkey)} for requests that cannot be found`);
      expect(message.includes("names no tracked problem")).toBe(ref === nameless.id);
    }
    expect((await show(second.id))!.join()).toContain("cannot be found");
  },
);

Deno.test("affected problems that are not listed are owned up to", () => {
  const owner = testKey();
  const problems = Array.from({ length: 11 }, (_, at) => problemEvent(owner, { id: hex(`cc${at}a`), at: T }));
  const renamed = problems.map((old, at) =>
    problemEvent(owner, { id: hex(`cc${at}a`), title: "New", at: T + 1, previous: old.id, genesis: old.id })
  );
  const snapshot = (events: typeof problems) => ({ state: buildProblemState(events, now()) }) as Snapshot;
  const change = (count: number) =>
    affected(snapshot(problems.slice(0, count)), snapshot([...problems.slice(0, count), ...renamed.slice(0, count)]))!;
  expect([change(11).total, change(11).problems.length, change(11).truncated]).toEqual([11, 10, true]);
  expect(change(10).truncated).toBeUndefined();
});

Deno.test("affected problems whose text alone changes say what changes", () => {
  const row = { id: ID, title: "T", status: "open", newStatus: "open" };
  expect(affectedChange({ ...row, changed: ["description", "maintainers"] })).toBe(
    "stays open, changes description, maintainers",
  );
  expect(affectedChange({ ...row, newStatus: "closed", newTitle: "N", changed: ["title", "status", "summary"] })).toBe(
    'open -> closed, titled "N", changes summary',
  );
  expect(affectedChange(row)).toBe("stays open, says the same");
});

Deno.test("a revision is built again when the relays have a newer one after signing", LOOSE, async () => {
  const w = tie();
  await using relay = TestRelay.start({ events: [w.root, w.first] });
  relay.refuseWhen = (filters) => filters.some((it) => it.since && !it.authors) ? "blocked: no live" : undefined;
  await using maintainer = await Person.create([relay], { key: w.maintainer });
  maintainer.tamper((event) => {
    relay.add(w.left);
    return event;
  });
  const failed = await maintainer.fails("problem.edit", { ref: ID, title: "Mine" });
  expect([failed.code, failed.data.outcome, relay.published]).toEqual(["CONFLICT", "not-published", []]);
});

Deno.test("another editor list says which problems it changes before it is confirmed", LOOSE, async () => {
  const w = tie();
  const editor = testKey();
  const closed = problemEvent(w.owner, {
    id: ID,
    root: problemAt(w.top.pubkey, ROOT),
    parents: [problemAt(w.top.pubkey, ROOT)],
    title: "Renamed",
    status: "closed",
    previous: w.first.id,
    genesis: w.first.id,
    at: T + 20,
  });
  const top = problemAt(w.top.pubkey, ROOT);
  const rocket = rocketEvent(w.top, { name: "R", problem: top, at: T, tags: [["mission", "M"]] });
  const change = {
    id: ID,
    title: "Renamed",
    status: "closed",
    newStatus: "open",
    newTitle: "First",
    changed: ["title", "status", "maintainers"],
  };
  await using relay = TestRelay.start({ events: [w.root, w.first, closed, rocket] });
  await using creator = await Person.create([relay], { key: w.top });
  const add = { ref: "R", add: [editor.pubkey] };
  const asked = await creator.fails("rocket.editors", add);
  expect([asked.code, asked.data.affected]).toEqual(["CONFIRM_REQUIRED", { total: 1, problems: [change] }]);
  expect(asked.message).toContain(`bbbb1000 "Renamed" closed -> open, titled "First"`);
  expect((await creator.dryRun("rocket.editors", add)).affected?.total).toBe(1);
  await creator.write("rocket.editors", { ...add, confirm: true });
  expect((await creator.home.call("problem.show", { ref: ID })).result.status).toBe("open");

  await using fresh = TestRelay.start({ events: [w.root, w.first, closed] });
  await using other = await Person.create([fresh], { key: w.top });
  const create = { name: "S", mission: "M", problem: ROOT };
  expect((await other.fails("rocket.create", create)).data.affected).toBeUndefined();
  expect((await other.fails("rocket.create", { ...create, editors: [editor.pubkey] })).data.affected)
    .toEqual({ total: 1, problems: [change] });
});

Deno.test("claims say how they stand, who is ahead, and what to run next", LOOSE, async () => {
  const [owner, early] = [testKey(), testKey()];
  const root = problemEvent(owner, { id: ROOT, status: "children", at: T });
  const top = problemAt(owner.pubkey, ROOT);
  const place = { id: ID, root: top, parents: [top], at: T };
  const problem = problemAt(owner.pubkey, ID);
  {
    const asked = problemEvent(owner, { ...place, status: "rfm" });
    await using relay = TestRelay.start({
      events: [root, asked, actionEvent(early, problem, asked.id, { marker: "claim", at: T + 5 })],
    });
    await using worker = await Person.create([relay]);
    expect((await worker.dryRun("problem.claim", { ref: ID })).next).toBeUndefined();
    const claim = await worker.write("problem.claim", { ref: ID });
    expect(claim).toMatchObject({ claimState: "pending", ahead: [npub(early.pubkey)] });
    expect(claim.next).toMatch(
      /^nostrocket watch --problem \w+ --type status --cursor [\w-]+ --since \d+ --once --timeout 10m --json$/,
    );
    // The acknowledgement may come before the watch starts.
    expect(claim.next).toContain(`--since ${asked.created_at + 1} `);
    const { you } = (await worker.home.call("problem.context", { ref: ID })).result;
    expect(you.allowed).not.toContain("claim");
    expect(you.denied.find(({ actions }) => actions.includes("claim"))!.reason).toContain(npub(early.pubkey));
  }
  const open = problemEvent(owner, place);
  await using relay = TestRelay.start({ events: [root, open] });
  relay.refuseWhen = (filters) => filters.some((it) => it.since && !it.authors) ? "blocked: no live" : undefined;
  await using worker = await Person.create([relay]);
  const add = relay.add.bind(relay);
  relay.add = (event) => {
    relay.add = add;
    add(actionEvent(early, problem, open.id, { marker: "claim", at: T + 5 }));
    return add(event);
  };
  const lost = await worker.write("problem.claim", { ref: ID });
  expect(lost).toMatchObject({ claimState: "outcompeted", holder: npub(early.pubkey), next: "nostrocket next" });

  await using mine = await Person.create([relay], { key: owner });
  const { you } = (await mine.home.call("problem.context", { ref: ID })).result;
  expect(you.statuses).toEqual(["big", "children", "closed"]);
  // No live updates, but every write asks: nothing to warn about.
  expect((await mine.write("problem.edit", { ref: ID, title: "New" })).warnings).toEqual([]);
  const solution = await worker.write("problem.solve", { ref: ID, proof: "https://example.com/1" });
  expect(solution.next).toContain("--once --timeout 10m");
  const after = (await mine.home.call("problem.context", { ref: ID, refresh: true })).result;
  expect(after.you.statuses).toContain("patched");
});

Deno.test(
  "a withdrawn claim is found even among many, and a withdrawal alone is no stream of claims",
  LOOSE,
  async () => {
    const owner = testKey();
    const asked = problemEvent(owner, { id: ID, status: "rfm", at: T });
    const problem = problemAt(owner.pubkey, ID);
    const claims = Array.from({ length: 60 }, (_, at) => {
      const key = testKey();
      return { key, event: actionEvent(key, problem, asked.id, { marker: "claim", at: T + at }) };
    });
    const last = claims.at(-1)!;
    await using relay = TestRelay.start({ events: [asked, ...claims.map(({ event }) => event)] });
    relay.refuseWhen = (filters) => filters.some((it) => it.since && !it.authors) ? "blocked: no live" : undefined;
    await using person = await Person.create([relay], { key: owner });
    await person.home.call("problem.show", { ref: ID });
    for (const { key, event } of [last, claims[0]]) {
      relay.add(
        key.sign({ kind: 5, tags: [["e", event.id], ["k", "1418"]] }),
      );
    }
    expect((await person.fails("problem.ackClaim", { ref: ID, claim: last.event.id })).code).toBe("NOT_FOUND");
    const { warnings } = await person.write("problem.ackClaim", { ref: ID });
    expect(warnings).toEqual([]);
    expect(relay.published[0].tags.find(([name]) => name === "claim")![1]).toBe(claims[1].event.id);
  },
);

Deno.test("ask: a page shorter than one before it is whole", LOOSE, async () => {
  const key = testKey();
  Object.assign(WRITE_TIMINGS, { answer: 800, grace: 200, settle: 200 });
  const same = Array.from({ length: 25 }, (_, at) => key.sign({ kind: 1, created_at: T, content: `${at}` }));
  const later = Array.from({ length: 10 }, (_, at) => key.sign({ kind: 1, created_at: T + 1 + at }));
  const pool = createPool();
  const cut = async (events: typeof same, maxLimit?: number) => {
    await using relay = TestRelay.start({ events, maxLimit });
    const [answer] = await ask(
      [{ relay: pool.relay(relay.url), filters: [{ authors: [key.pubkey] }] }],
      () => {},
      true,
    );
    return answer.truncated.length > 0;
  };
  expect([await cut([...later, ...same]), await cut([...later, ...same], 22), await cut(same, 25)])
    .toEqual([false, true, true]);
  pool.close();
});

Deno.test(
  "comments may have long paragraphs; what is refused says who may, and requests name the status apart",
  LOOSE,
  async () => {
    const w = tie();
    await using relay = TestRelay.start({
      events: [w.root, w.first, rocketEvent(w.top, { name: "R", at: T, tags: [["mission", "M"]] })],
    });
    await using stranger = await Person.create([relay], { key: w.stranger });
    await stranger.write("problem.comment", { ref: ID, text: "ä".repeat(60_000) });
    expect((await stranger.fails("problem.comment", { ref: ID, text: "ä".repeat(60_001) })).message).toContain("60000");
    const request = await stranger.write("merit.request", { rocket: "R", problem: ID, merits: 5 });
    expect([request.status, request.problemStatus]).toEqual([undefined, "open"]);
    const denied = await stranger.fails("problem.edit", { ref: ID, title: "x" });
    expect(denied.data.may).toEqual({
      owner: npub(w.owner.pubkey),
      maintainers: [npub(w.maintainer.pubkey)],
      ancestorOwners: [npub(w.top.pubkey)],
    });
    await using creator = await Person.create([relay], { key: w.top });
    const refused = await creator.fails("rocket.applyMerit", { ref: request.id, confirm: true });
    expect([refused.code, refused.message]).toEqual(["REFUSED", expect.stringContaining("merits times leadtime")]);
    await using owner = await Person.create([relay], { key: w.owner });
    expect((await owner.write("problem.maintainers", { ref: ID, add: [w.stranger.pubkey] })).note)
      .toContain("this problem only");
    const short = await owner.write("problem.edit", { ref: ID, summary: "Short" });
    expect(short.changed).toEqual(["summary"]);
    const { result } = await owner.home.call("problem.show", { ref: ID });
    expect([result.summary, result.description]).toEqual(["Short", undefined]);
  },
);
