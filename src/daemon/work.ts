/**
 * Choosing a problem to work on: what narrows the work list, why a problem ranks where it does, and what to know before
 * taking it. Pure functions from a snapshot. The order itself is the protocol library's `compareWork`.
 *
 * Notes are the daemon's own words. Nothing a stranger wrote, names and titles included, goes into them.
 */
import {
  type ActionableProblem,
  ancestors,
  compareWork,
  expiredClaims,
  isVouchedChild,
  openChildren,
  type ProblemNode,
  type ProblemState,
  solutions,
  waitingSolutions,
} from "../protocol/mod.ts";
import { CliError } from "../rpc/errors.ts";
import type {
  GoverningRocket,
  NextList,
  ProblemContext,
  ProblemRef,
  SelectedRocket,
  SourcedRepository,
  WorkContext,
  WorkFilters,
  WorkNote,
  WorkRow,
} from "../rpc/types.ts";
import { isoTime, page, problemId, problemRef, problemRow, standing, warningText } from "./dto.ts";
import type { Surroundings } from "./ownership.ts";
import type { Snapshot } from "./view.ts";

/** The nearest ones; the top of the tree comes on top of that. */
const ANCESTORS = 10;
/** Nothing published about a problem for this long is worth a word. */
const STALE_DAYS = 90;
/** Characters of an ancestor's ID, unless more are needed to tell them apart. */
const SHORT_ID = 8;

type Around = (node: ProblemNode) => Surroundings;

/** Finds the words in a problem: how many are in its title, or `undefined` unless all of them occur somewhere. */
export function searcher(query: string): (node: ProblemNode) => number | undefined {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) throw new CliError("BAD_REQUEST", "Give at least one word to search for");
  return (node) => {
    const head = node.head ?? node.candidates[0] ?? node.revisions[0];
    if (!head) return undefined;
    const title = head.title.toLowerCase();
    const text = `${title}\n${head.summary ?? ""}\n${head.description}`.toLowerCase();
    return words.every((word) => text.includes(word)) ? words.filter((word) => title.includes(word)).length : undefined;
  };
}

/** Whether a problem passes all filters. */
export function workFilter(
  { search, hasRepo, updatedSince }: WorkFilters,
): (node: ProblemNode, around: Around) => boolean {
  const find = search === undefined ? undefined : searcher(search);
  if (updatedSince !== undefined && Number.isNaN(new Date(updatedSince * 1000).getTime())) {
    throw new CliError("BAD_REQUEST", "updatedSince must be a unix time in seconds");
  }
  return (node, around) =>
    (!find || find(node) !== undefined) &&
    (updatedSince === undefined || (node.head?.createdAt ?? 0) >= updatedSince) &&
    (!hasRepo || around(node).repositories.length > 0);
}

/** The nearest of the problems above one, and the top of the tree, which is the last of them. */
export function nearest(above: readonly ProblemNode[]) {
  const { items, total, truncated } = page(above, ANCESTORS);
  const top = above.slice(ANCESTORS).filter((node) => node.isRoot);
  const shown = [...items, ...top];
  return { items: shown, total, ...(truncated && shown.length < total ? { truncated } : {}) };
}

const count = (number: number, one: string, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;
const day = (seconds: number) => isoTime(seconds).slice(0, 10);

/** Why a problem comes after the one before it, by the comparison that sorted them. */
function rank(items: readonly ActionableProblem[], at: number): NonNullable<WorkRow["rank"]> {
  const [before, item] = [items[at - 1], items[at]];
  if (!before) return { place: 1, note: "nothing here ranks before it" };
  const { by } = compareWork(before, item);
  const notes = {
    solutions: `has ${count(item.solutions, "proposed solution")}, the one before it none`,
    depth: `at depth ${item.depth}, the one before it at ${before.depth}`,
    age: "newer than the one before it",
    id: "as old as the one before it; the IDs decide",
  };
  return { place: at + 1, by, note: notes[by] };
}

function repositoryNotes({ repositories, related }: Surroundings): WorkNote[] {
  if (!repositories.length) {
    const others = (related?.items ?? []).filter((rocket) => rocket.hasRepository);
    const vouched = others.filter((rocket) => !rocket.unvouched).length;
    const elsewhere = vouched
      ? ` ${count(vouched, "other rocket")} around it ${
        vouched === 1 ? "has" : "have"
      } code: see \`related\` in its context.`
      : others.length
      ? " Only rockets that nobody vouches for name one."
      : "";
    return [{ code: "no-repository", note: `No repository is known.${elsewhere}` }];
  }
  const doubtful = repositories.filter(({ from }) => from.every((it) => "unverified" in it || "unvouched" in it));
  if (!doubtful.length) return [];
  return [{
    code: "doubtful-repository",
    note: `Nobody with a proven say over the problem names ${
      doubtful.length < repositories.length
        ? `${doubtful.length} of its ${repositories.length} repositories`
        : "its code"
    }. Check before you run it.`,
  }];
}

/**
 * Whether a chain of parents leads to the top of the tree in which every problem counts as a part of the one above it.
 * Anybody can add a problem to a tree, and more below their own. If there is none, either an outsider's link is in the
 * way, or a chain ends at a problem that is not held or settled, which says nothing about who added it.
 */
function endorsement(state: ProblemState, node: ProblemNode): "added-by-outsider" | "not-in-tree" | undefined {
  const queue = new Set([node]);
  let outside = false;
  for (const child of queue) {
    if (child.isRoot) return undefined;
    // Without a current revision only the tree still shows where a problem hangs.
    const parents = child.head
      ? child.parents.flatMap((coordinate) => state.problems.get(coordinate) ?? [])
      : [...state.problems.values()].filter(({ children }) => children.includes(child.coordinate));
    for (const parent of parents) {
      if (parent.root !== node.root) continue;
      if (isVouchedChild(state, parent, child)) queue.add(parent);
      else outside = true;
    }
  }
  return outside ? "added-by-outsider" : "not-in-tree";
}

const ENDORSEMENT = {
  "added-by-outsider": "Nobody with a say over the tree is known to have added it, or a problem above it.",
  "not-in-tree": "No known chain of parents leads to the top of its tree, so nobody there is known to stand behind it.",
};

/** What to know about a problem before working on it, as far as the events tell. Also right when nobody can start. */
function workNotes(
  snapshot: Snapshot,
  node: ProblemNode,
  around: Surroundings,
  { me, now }: { me?: string; now: number },
): WorkNote[] {
  const { actions } = snapshot;
  const waiting = waitingSolutions(node, actions).length;
  const { unvouched } = openChildren(snapshot.state, node);
  const over = node.head?.status === "closed" || node.deletion !== undefined;
  const notes: WorkNote[] = [];
  const add = (code: WorkNote["code"], note: string) => notes.push({ code, note });
  if (!me) add("no-signer", "No signer is set up, so you can read but not claim or solve.");
  else {
    const refusal = standing(snapshot, node, me, now).denied.find((entry) => entry.actions.includes("claim"));
    if (refusal) add("cannot-claim", refusal.reason);
  }
  const doubt = endorsement(snapshot.state, node);
  if (doubt) add(doubt, ENDORSEMENT[doubt]);
  notes.push(...repositoryNotes(around));
  const declined = solutions(node, actions).filter((solution) => solution.declined).length;
  if (waiting) {
    add(
      "solutions-waiting",
      `${count(waiting, "proposed solution waits", "proposed solutions wait")} for a maintainer.`,
    );
  }
  if (declined) add("solutions-declined", `A maintainer declined ${count(declined, "solution")}.`);
  const expired = expiredClaims(node, actions, now);
  if (expired.length && !over) {
    add(
      "claims-expired",
      `${count(expired.length, "claim")} ran out, the last made on ${day(expired.at(-1)!.createdAt)}.`,
    );
  }
  if (unvouched.length) {
    add(
      "outsider-children",
      `${count(unvouched.length, "open child was", "open children were")} added by outsiders; that does not split it.`,
    );
  }
  const { competing, rocket } = node.authority;
  // With one picked, that one does.
  if (competing.length && !rocket) {
    add("rockets-compete", `${competing.length} rockets have an equal right to the tree, so none speaks for it.`);
  }
  const revisions = node.head ? [node.head] : node.candidates;
  const last = [...revisions, ...actions.get(node.coordinate) ?? []].map(({ createdAt }) => createdAt)
    .filter((at) => at <= now).reduce((latest, at) => Math.max(latest, at), 0);
  if (last && !over && now - last > STALE_DAYS * 86_400) {
    add("stale", `Nothing was published about it since ${day(last)}.`);
  }
  for (const warning of node.warnings) add(warning, warningText(warning));
  return notes;
}

/**
 * What the rest of `context` says already: `you`, `repositories`, `problem.review`, `children.unvouched`. The warnings
 * are in `problem.warnings`.
 */
const SAID: ReadonlySet<WorkNote["code"]> = new Set<WorkNote["code"]>([
  "no-signer",
  "cannot-claim",
  "no-repository",
  "solutions-waiting",
  "outsider-children",
]);

/** The notes for `context`, without those that repeat a field of it. */
export function contextNotes(
  snapshot: Snapshot,
  node: ProblemNode,
  around: Surroundings,
  viewer: { me?: string; now: number },
): Pick<ProblemContext, "notes"> {
  const warnings: readonly string[] = node.warnings;
  return some(
    "notes",
    workNotes(snapshot, node, around, viewer).filter(({ code }) => !SAID.has(code) && !warnings.includes(code)),
  );
}

/** Split lists into what all of them have and what each has on top. */
function common<T>(lists: readonly (readonly T[])[]): { all: T[]; rest: T[][] } {
  const key = (item: T) => JSON.stringify(item);
  const [first = [], ...others] = lists.map((list) => new Set(list.map(key)));
  const everywhere = new Set([...first].filter((item) => others.every((other) => other.has(item))));
  const [head = []] = lists;
  return {
    all: head.filter((item) => everywhere.has(key(item))),
    rest: lists.map((list) => list.filter((item) => !everywhere.has(key(item)))),
  };
}

const some = <K extends string, T>(key: K, items: readonly T[]): { [P in K]?: T[] } =>
  (items.length ? { [key]: [...items] } : {}) as { [P in K]?: T[] };

/** The shortest beginnings, from {@link SHORT_ID} characters, that tell these IDs apart. */
function shortIds(ids: readonly string[]): (id: string) => string {
  let length = SHORT_ID;
  while (length < 64 && new Set(ids.map((id) => id.slice(0, length))).size < ids.length) length++;
  return (id) => id.slice(0, length);
}

/** What is around the rows: everything several may share is said once, and the rows point to it. */
function workContext(
  snapshot: Snapshot,
  nodes: readonly ProblemNode[],
  around: Around,
  { me, now }: { me?: string; now: number },
): { context: WorkContext; rows: Partial<WorkRow>[] } {
  const above = nodes.map((node) => nearest(ancestors(snapshot.state, node.coordinate)));
  const refs = new Map<string, ProblemRef>();
  for (const { coordinate } of above.flatMap(({ items }) => items)) {
    if (!refs.has(coordinate)) refs.set(coordinate, problemRef(snapshot, coordinate));
  }
  const short = shortIds([...refs.values()].map(({ id }) => id));
  const governing = new Map<string, GoverningRocket>();
  const repositories = new Map<string, SourcedRepository>();
  const places = nodes.map((node) => {
    const { governing: rocket, repositories: found } = around(node);
    if (rocket) governing.set(rocket.coordinate, rocket);
    for (const repository of found) repositories.set(JSON.stringify(repository), repository);
    const order = [...repositories.keys()];
    return found.map((repository) => order.indexOf(JSON.stringify(repository)));
  });
  const selected = nodes.flatMap((node) => around(node).selected ?? []);
  const alike = new Set(selected.map((rocket) => JSON.stringify(rocket))).size < 2;
  const withoutRelation = ({ relation: _relation, inTree: _inTree, note: _note, ...row }: SelectedRocket) => row;
  /** What `governing` says already is not repeated. */
  const brief = (rocket: SelectedRocket): Partial<SelectedRocket> => {
    if (!governing.has(rocket.coordinate)) return rocket;
    const { coordinate, relation, inTree, setBy, note } = rocket;
    return { coordinate, relation, inTree, ...(setBy ? { setBy } : {}), ...(note ? { note } : {}) };
  };
  const yours = nodes.map((node) => standing(snapshot, node, me, now));
  const [roles, allowed] = [common(yours.map((it) => it.roles)), common(yours.map((it) => it.allowed))];
  const { key } = yours[0];
  return {
    context: {
      ...some("governing", [...governing.values()]),
      ...(selected.length ? { selected: alike ? brief(selected[0]) : withoutRelation(selected[0]) } : {}),
      ancestors: [...refs.values()].map((ref) => ({ ...ref, id: short(ref.id) })),
      repositories: [...repositories.values()],
      unclaimed: true,
      you: { ...(key ? { key } : {}), ...some("roles", roles.all), allowed: allowed.all },
    },
    rows: nodes.map((node, at) => {
      const length = node.head?.description.length ?? 0;
      const own = { ...some("roles", roles.rest[at]), ...some("allowed", allowed.rest[at]) };
      return {
        above: above[at].items.map(({ coordinate }) => short(problemId(coordinate))),
        ...(above[at].truncated ? { aboveTotal: above[at].total } : {}),
        repositories: places[at],
        ...(length ? { descriptionLength: length } : {}),
        ...(alike ? {} : { relation: selected[at].relation }),
        ...(Object.keys(own).length ? { you: own } : {}),
      };
    }),
  };
}

/** The rows of `next`, with as much about each as was asked for. */
export function describeWork(
  snapshot: Snapshot,
  items: readonly ActionableProblem[],
  around: Around,
  { explain, withContext, ...viewer }: { explain?: boolean; withContext?: boolean; me?: string; now: number },
): { rows: WorkRow[] } & Pick<NextList, "notes" | "context"> {
  const notes = explain || withContext
    ? items.map(({ node }) => workNotes(snapshot, node, around(node), viewer))
    : items.map(() => []);
  // With a single row there is nothing to save.
  const { all, rest } = items.length > 1 ? common(notes) : { all: [], rest: notes };
  const wide = withContext && items.length
    ? workContext(snapshot, items.map(({ node }) => node), around, viewer)
    : undefined;
  return {
    ...some("notes", all),
    ...(wide ? { context: wide.context } : {}),
    rows: items.map((item, at) => {
      const row = problemRow(snapshot, item.node, viewer.now);
      const { descriptionLength, ...more } = wide?.rows[at] ?? {};
      return {
        ...row,
        depth: item.depth,
        ...(item.unvouched.length ? { unvouched: item.unvouched.length } : {}),
        ...(explain ? { rank: rank(items, at) } : {}),
        ...more,
        ...(descriptionLength !== undefined && descriptionLength > (row.summary?.length ?? 0)
          ? { descriptionLength }
          : {}),
        ...some("notes", rest[at]),
      };
    }),
  };
}
