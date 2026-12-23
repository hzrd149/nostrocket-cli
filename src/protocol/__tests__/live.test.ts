/** Real signed events saved from wss://relay.routstr.com and wss://nos.lol. See `fixtures/`. */
import { expect } from "@std/expect";
import { verifyEvent } from "applesauce-core/helpers/event";
import {
  actionable,
  buildProblemState,
  buildRevision,
  buildRocketEdit,
  descendants,
  indexActions,
  type NostrEvent,
  parseAuction,
  parseMeritRequest,
  parseMeritVote,
  parsePaymentAddress,
  parseProduct,
  tallyVotes,
} from "../mod.ts";
import { fixture, problem, revision, ROOT } from "./helpers.ts";

const PUBLISHER = "4bf150c3df7c821233a3525e2039cebaafa63504f4644304fc507a2cf0f121dd";
const ROUTSTR = `31971:${PUBLISHER}:6181e56573a644d58a9ac41109516bc4e21b9b98a3aac3799d30f57355300885`;
/** Just after the newest fixture. */
const NOW = 1_797_900_000;
const tree = fixture("routstr-tree");
const misc = fixture("misc");

Deno.test("live: every fixture is a genuine signed event", () => {
  for (const event of [...tree, ...misc]) expect(verifyEvent(event)).toBe(true);
});

Deno.test("live: the Routstr tree resolves under its rocket's editor list", () => {
  const state = buildProblemState(tree, NOW);
  const root = state.problems.get(ROUTSTR)!;
  expect(root.resolution).toEqual({ state: "resolved", verified: true });
  expect(root.authority).toMatchObject({ kind: "editors", rocket: `31108:${PUBLISHER}:Routstr` });
  expect(state.problems.size).toBe(77);
  expect(descendants(state, ROUTSTR)).toHaveLength(74);
  // One problem has only a revision signed by a key that is neither its owner nor an editor.
  const open = [...state.problems.values()].filter((node) => node.resolution.state === "unresolved");
  expect(open.map((node) => node.problemId.slice(0, 8))).toEqual(["a7838b5b"]);
  expect(actionable(state, indexActions(misc), NOW, ROUTSTR).length).toBeGreaterThan(10);
});

Deno.test("live: an ancestor's owner revises problems under ordinary rules", () => {
  const nodes = [...buildProblemState(misc, NOW).problems.values()].filter((node) => node.owner.startsWith("f07e0b1a"));
  const revised = nodes.filter((node) => node.head!.author !== node.owner);
  expect(revised).toHaveLength(4);
  expect(revised.every((node) => node.head!.author.startsWith("d91191e3"))).toBe(true);
});

Deno.test("live: edits to real events keep every tag", () => {
  const state = buildProblemState([...tree, ...misc], NOW);
  const rocket = state.rockets.get(`31108:${PUBLISHER}:Routstr`)!;
  expect([rocket.merits.length, rocket.malformedMerits]).toEqual([92, 0]);
  const edited = buildRocketEdit(rocket, PUBLISHER, { mission: "Changed" }, rocket.createdAt + 1);
  const differing = edited.tags.filter((tag, index) =>
    JSON.stringify(tag) !== JSON.stringify(rocket.event.tags[index])
  );
  expect(differing.map((tag) => tag[0])).toEqual(["parent", "mission"]);
  for (const node of state.problems.values()) {
    if (node.resolution.state !== "resolved" || node.root !== ROUTSTR) continue;
    const next = buildRevision(state, node.coordinate, PUBLISHER, {}, node.head!.createdAt + 1);
    const kept = new Set(next.tags.map((tag) => JSON.stringify(tag)));
    const lost = node.head!.event.tags.filter((tag) => !kept.has(JSON.stringify(tag)));
    const links = (tag: string[]) => ["genesis", "previous"].includes(tag[3] ?? "");
    // One published `E` tag holds a truncated ID, which a revision puts right.
    const broken = (tag: string[]) => tag[0] === "E" && tag[1]?.length !== 64;
    expect(lost.filter((tag) => !links(tag) && !broken(tag))).toEqual([]);
  }
});

Deno.test("live: merit and commerce events parse, and no votepower exists", () => {
  const of = (kind: number) => misc.filter((event) => event.kind === kind);
  expect(of(1409).every(parseMeritRequest)).toBe(true);
  expect(of(1409).some((event) => parseMeritRequest(event)!.problem)).toBe(true);
  expect(of(1410).every(parseMeritVote)).toBe(true);
  expect(of(1412).every(parseAuction)).toBe(true);
  expect(of(1413).every(parsePaymentAddress)).toBe(true);
  expect(of(1908).every(parseProduct)).toBe(true);
  const nostrocket = [...buildProblemState(misc, NOW).rockets.values()].find((rocket) => rocket.name === "NOSTROCKET")!;
  expect(nostrocket.hasBloom).toBe(true);
  expect(tallyVotes(nostrocket, parseMeritVote(of(1410)[0]!)!.requestId, misc).outcome).toBe("no-votepower");
});

/** 5,000 events in 50 trees: chains and branches, revised problems, and an outsider's revision on every tenth. */
function largeSet(): NostrEvent[] {
  const events: NostrEvent[] = [];
  for (let tree = 0; events.length < 5000; tree++) {
    const owner = (tree + 1).toString(16).padStart(64, "a");
    const root = problem(owner, "1");
    events.push(revision(root, { root, parents: [] }));
    for (let index = 2; index <= 50; index++) {
      const coordinate = problem(owner, index.toString(16));
      const parents = [problem(owner, Math.floor(index / 2).toString(16))];
      const first = revision(coordinate, { root, parents });
      const by = index % 10 ? owner : ROOT.split(":")[1]!;
      events.push(first, revision(coordinate, { root, parents, by, at: 20, previous: first, genesis: first }));
    }
  }
  return events.slice(0, 5000);
}

Deno.test("speed: 5,000 events resolve quickly", () => {
  const events = largeSet();
  const times: number[] = [];
  for (let run = 0; run < 15; run++) {
    const start = performance.now();
    expect(buildProblemState(events, NOW).problems.size).toBeGreaterThan(2000);
    times.push(performance.now() - start);
  }
  const median = times.sort((a, b) => a - b)[7]!;
  console.log(
    `buildProblemState: 5,000 events, median ${median.toFixed(1)} ms, slowest ${times.at(-1)!.toFixed(1)} ms`,
  );
  expect(median).toBeLessThan(250); // The target is 50 ms; the margin is for slow, shared CI machines.
});
