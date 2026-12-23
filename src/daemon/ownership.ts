/**
 * Whose problem is this, and where is its code? Pure functions from a snapshot to the rockets and repositories that
 * belong to a problem. They only describe: which rocket has authority is settled in the protocol library, and nothing
 * here changes it.
 *
 * Anybody can publish a rocket about somebody else's problem, naming any repository, and people clone what is listed.
 * So every repository says who names it, and those of rockets that nobody vouches for are left out unless asked for.
 */
import {
  actionable,
  ancestors,
  coordinateOwner,
  descendants,
  type ProblemNode,
  type ProblemState,
  type Rocket,
} from "../protocol/mod.ts";
import { mayRevise } from "../protocol/authority.ts";
import { compareText } from "../protocol/types.ts";
import type {
  GoverningRocket,
  Listing,
  RelatedRocket,
  RepositorySource,
  RocketRelation,
  RocketStats,
  RocketTree,
  SelectedRocket,
  SourcedRepository,
} from "../rpc/types.ts";
import { npub, page, problemId, rocketRow } from "./dto.ts";
import type { Snapshot } from "./view.ts";

/** Strangers can publish any number of rockets about a problem. */
const MAX_RELATED = 10;

/** Rockets by the problem they are about. */
export type RocketIndex = ReadonlyMap<string, readonly Rocket[]>;

/** Every rocket that is not deleted, by the problem it is about. Build it once per answer. */
export function indexRockets({ state, deletedRockets }: Snapshot): RocketIndex {
  const index = new Map<string, Rocket[]>();
  for (const rocket of state.rockets.values()) {
    if (!rocket.problem || deletedRockets.has(rocket.coordinate)) continue;
    const list = index.get(rocket.problem.coordinate);
    if (list) list.push(rocket);
    else index.set(rocket.problem.coordinate, [rocket]);
  }
  return index;
}

/**
 * Whether somebody with a say over a problem stands behind a rocket: its creator may revise the problem or created the
 * governing rocket, or the problem itself names the rocket. The carrier a rocket names proves nothing.
 */
export function isVouched(state: ProblemState, problem: string, rocket: Rocket): boolean {
  const node = state.problems.get(problem);
  const authority = node?.authority ?? state.authorities.get(problem);
  if (authority?.rocket && coordinateOwner(authority.rocket) === rocket.author) return true;
  if (authority?.competing.includes(rocket.coordinate)) return true;
  if (!node) return coordinateOwner(problem) === rocket.author;
  const { resolution, head } = node;
  if (resolution.state === "resolved" && resolution.verified) {
    if (head?.rockets.some(({ coordinate }) => coordinate === rocket.coordinate)) return true;
  }
  // Without an event of the owner the maintainers are only what somebody says they are.
  return (node.proven || authority?.kind === "editors") && mayRevise(state, node, rocket.author);
}

/** Problems above this one, nearest first, then its root. Those of tied revisions count, as they do in a tree. */
function above(state: ProblemState, node: ProblemNode): string[] {
  const found = new Set<string>();
  const queue = [node];
  for (const { isRoot, head, candidates, trusted } of queue) {
    if (isRoot) continue;
    const revisions = head ? [head] : candidates.filter(({ id }) => trusted.has(id));
    for (const parent of revisions.flatMap(({ parents }) => parents)) {
      const next = state.problems.get(parent);
      if (!next || next.root !== node.root || parent === node.coordinate || found.has(parent)) continue;
      found.add(parent);
      queue.push(next);
    }
  }
  if (node.root && !node.isRoot) found.add(node.root);
  return [...found];
}

/** The rocket that speaks for a problem's tree, and why it is that one. */
function governingRocket(state: ProblemState, { root, authority }: ProblemNode): GoverningRocket | undefined {
  const rocket = authority.rocket ? state.rockets.get(authority.rocket) : undefined;
  if (!rocket || !root) return undefined;
  const { problem: _problem, ...row } = rocketRow(rocket);
  const why = authority.competing.length
    ? `you picked it from ${authority.competing.length} rockets with an equal right to the tree`
    : state.problems.get(root)?.head?.rockets.some(({ coordinate }) => coordinate === rocket.coordinate)
    ? "the problem at the top of the tree names it"
    : coordinateOwner(root) === rocket.author
    ? "its creator owns the problem at the top of the tree"
    : "its creator maintains the problem at the top of the tree";
  return { ...row, why };
}

/** The rockets around one problem. */
export interface ProblemRockets {
  /** The one that speaks for the tree. */
  governing?: GoverningRocket;
  /** The one asked for, also when it governs or has nothing to do with the problem. */
  selected?: SelectedRocket;
  /** The others about this problem, one above it or one below it. */
  related?: Listing & { items: RelatedRocket[] };
}

/**
 * Which rockets have to do with a problem, and how. `selected` is the rocket the reader asked for or, with `setBy`,
 * the one that a project file or a git remote points to.
 */
export function problemRockets(
  { state, deletedRockets }: Snapshot,
  node: ProblemNode,
  index: RocketIndex,
  selected?: Rocket,
  setBy?: string,
): ProblemRockets {
  const places = new Map<string, RocketRelation>([[node.coordinate, "same"]]);
  for (const coordinate of above(state, node)) places.set(coordinate, "encloses");
  for (const { coordinate } of descendants(state, node.coordinate)) {
    if (!places.has(coordinate)) places.set(coordinate, "nested");
  }
  const { rocket: governor, competing } = node.authority;
  const relationOf = (rocket: Rocket): RocketRelation =>
    rocket.coordinate === governor
      ? "governs"
      : competing.includes(rocket.coordinate)
      ? "competes"
      : places.get(rocket.problem?.coordinate ?? "") ?? "none";
  const vouched = (rocket: Rocket, relation: RocketRelation) =>
    relation === "governs" || relation === "competes" ||
    // Whoever adds a problem below this one has a say there, but not here.
    isVouched(state, relation === "nested" ? node.coordinate : rocket.problem!.coordinate, rocket);

  const others = new Set([
    ...competing.flatMap((coordinate) => state.rockets.get(coordinate) ?? []),
    ...[...places.keys()].flatMap((coordinate) => index.get(coordinate) ?? []),
  ]);
  const rows = [...others].filter(({ coordinate }) => coordinate !== governor && coordinate !== selected?.coordinate)
    .map((rocket): RelatedRocket => {
      const relation = relationOf(rocket);
      return {
        coordinate: rocket.coordinate,
        name: rocket.name,
        creator: npub(rocket.author),
        relation,
        ...(rocket.problem ? { problem: problemId(rocket.problem.coordinate) } : {}),
        ...(rocket.repositories.length ? { hasRepository: true } : {}),
        ...(vouched(rocket, relation) ? {} : { unvouched: true }),
      };
    }).sort((a, b) => Number(a.unvouched ?? false) - Number(b.unvouched ?? false));
  const governing = governingRocket(state, node);

  const describe = (rocket: Rocket): SelectedRocket => {
    const relation = relationOf(rocket);
    const inTree = relation !== "nested" && relation !== "none";
    const unvouched = inTree && !vouched(rocket, relation);
    // Nobody asked for a rocket with `setBy`, so that a problem is not in its tree is nothing to act on.
    const notes = [
      ...(relation === "none" && !setBy
        ? ["This problem is not in this rocket's tree; its repositories are left out."]
        : []),
      ...(relation === "nested" && !setBy
        ? ["This problem is above the one this rocket is about, not in its tree; its repositories are left out."]
        : []),
      ...(unvouched
        ? ["Nobody with a say over the problem it is about vouches for it. Check its repositories before you use them."]
        : []),
      ...(relation === "competes"
        ? ["Others have an equal right to the tree. None speaks for it unless you name one with --rocket."]
        : []),
      ...(deletedRockets.has(rocket.coordinate) ? ["Its creator deleted it."] : []),
    ];
    return {
      ...rocketRow(rocket),
      relation,
      inTree,
      ...(setBy ? { setBy } : {}),
      ...(unvouched ? { unvouched: true } : {}),
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  };
  const { items, ...counts } = page(rows, MAX_RELATED);
  return {
    ...(governing ? { governing } : {}),
    ...(selected ? { selected: describe(selected) } : {}),
    ...(items.length ? { related: { ...counts, items } } : {}),
  };
}

/**
 * Where a problem's code is, and who says so: the problem, those above it, the governing rocket and the one asked for,
 * unless the problem is not in its tree. Where no part of the tree was asked for, also the vouched rockets about this
 * problem or one above it: a project often keeps its code there. Each kind of source is named once, the nearest.
 */
function problemRepositories(
  { state }: Snapshot,
  node: ProblemNode,
  { governing, selected, related }: ProblemRockets,
): SourcedRepository[] {
  const found = new Map<string, SourcedRepository>();
  const add = (repositories: Rocket["repositories"] | undefined, from: RepositorySource) => {
    for (const { coordinate, relay } of repositories ?? []) {
      const entry = found.get(coordinate) ?? { coordinate, ...(relay ? { relay } : {}), from: [] };
      if (!entry.from.some(({ source }) => source === from.source)) entry.from.push(from);
      found.set(coordinate, entry);
    }
  };
  const doubt = ({ resolution }: ProblemNode) =>
    resolution.state === "resolved" && !resolution.verified ? { unverified: true as const } : {};
  add(node.head?.repositories, { source: "problem", ...doubt(node) });
  for (const item of ancestors(state, node.coordinate)) {
    add(item.head?.repositories, { source: "ancestor", id: item.problemId, ...doubt(item) });
  }
  if (governing) {
    add(state.rockets.get(governing.coordinate)?.repositories, { source: "governing", rocket: governing.coordinate });
  }
  if (selected?.inTree && selected.coordinate !== governing?.coordinate) {
    add(state.rockets.get(selected.coordinate)?.repositories, {
      source: "selected",
      rocket: selected.coordinate,
      ...(selected.unvouched ? { unvouched: true } : {}),
    });
  } else {
    for (const { coordinate, relation, unvouched } of related?.items ?? []) {
      if (unvouched || (relation !== "same" && relation !== "encloses")) continue;
      add(state.rockets.get(coordinate)?.repositories, { source: "related", rocket: coordinate });
    }
  }
  return [...found.values()];
}

/** The rockets around a problem, and where its code is. */
export type Surroundings = ProblemRockets & { repositories: SourcedRepository[] };

/** What is around the problems of one answer, each looked up once. */
export function surroundings(
  snapshot: Snapshot,
  selected?: Rocket,
  setBy?: string,
): (node: ProblemNode) => Surroundings {
  const index = indexRockets(snapshot);
  const known = new Map<string, Surroundings>();
  return (node) => {
    const held = known.get(node.coordinate);
    if (held) return held;
    const rockets = problemRockets(snapshot, node, index, selected, setBy);
    const found = { ...rockets, repositories: problemRepositories(snapshot, node, rockets) };
    known.set(node.coordinate, found);
    return found;
  };
}

/**
 * The problems at or below a coordinate that can be started, by the rules of `next`; `undefined` when the problem is
 * not held. Each tree is searched once, however many rockets are about it.
 */
export function startableFinder(
  { state, actions }: Snapshot,
  now: number,
): (top: string) => readonly ProblemNode[] | undefined {
  const found = new Map<string, readonly ProblemNode[]>();
  return (top) => {
    if (!state.problems.has(top)) return undefined;
    const nodes = found.get(top) ?? actionable(state, actions, now, top).map(({ node }) => node);
    found.set(top, nodes);
    return nodes;
  };
}

/**
 * Whether `next --rocket --has-repo` would keep a problem of a rocket's tree. `around` has no rocket selected, so that
 * what is around a problem is looked up once for all rockets; the rules are those of {@link problemRepositories}.
 */
function hasCode(rocket: Rocket, { governing, repositories }: Surroundings): boolean {
  if (rocket.repositories.length) return true;
  // Another part of the project than the one that governs hides the code of its other parts.
  return governing?.coordinate === rocket.coordinate
    ? repositories.length > 0
    : repositories.some(({ from }) => from.some(({ source }) => source !== "related"));
}

/** Where the tree of a rocket is. */
export function rocketTree({ problems }: ProblemState, { problem }: Rocket): RocketTree {
  if (!problem) return "none";
  const node = problems.get(problem.coordinate);
  return !node ? "not-found" : node.isRoot || !node.root ? "whole" : "nested";
}

/** What `rocket list --stats` adds to a row. */
export function rocketStats(
  { state }: Snapshot,
  rocket: Rocket,
  index: RocketIndex,
  startable: (top: string) => readonly ProblemNode[] | undefined,
  around: (node: ProblemNode) => Surroundings,
): RocketStats {
  const tree = rocketTree(state, rocket);
  const hasRepository = rocket.repositories.length > 0;
  const top = rocket.problem?.coordinate;
  if (!top) return { tree, startable: 0, startableWithRepository: 0, hasRepository };
  const nodes = startable(top);
  const doubt = (other: Rocket) => isVouched(state, top, other) ? {} : { unvouched: true as const };
  const sharing = (index.get(top) ?? []).filter(({ coordinate }) => coordinate !== rocket.coordinate)
    .map((other) => ({ coordinate: other.coordinate, name: other.name, ...doubt(other) }))
    .sort((a, b) => Number("unvouched" in a) - Number("unvouched" in b) || compareText(a.coordinate, b.coordinate));
  return {
    tree,
    ...(nodes
      ? {
        startable: nodes.length,
        startableWithRepository: nodes.filter((node) => hasCode(rocket, around(node))).length,
      }
      : {}),
    hasRepository,
    ...doubt(rocket),
    ...(state.authorities.get(top)?.competing.includes(rocket.coordinate) ? { competes: true } : {}),
    ...(sharing.length ? { sharedTreeWith: sharing.slice(0, MAX_RELATED) } : {}),
    ...(sharing.length > MAX_RELATED ? { sharedTreeTotal: sharing.length } : {}),
  };
}
