/**
 * The current state of every problem tree in a mixed list of events.
 *
 * ## Who is trusted
 *
 * Authority is never read from the event being judged: anyone can publish a revision that names themselves as its
 * maintainer. Each coordinate starts from the events its owner signed and replays the rest in time order. Another key's
 * revision counts only if the owner's latest list at that point names the key, or the key owns an ancestor of the
 * problem as the trusted revisions it builds on describe it. Only the owner's own revisions set the maintainer list.
 * Untrusted revisions are kept for history but have no other effect, so their `previous` links cannot hide a real head.
 *
 * Where the tree's rocket publishes an `editor` list, that list replaces those rules for everything but the root: only
 * editors may revise, and the owner-signed first event stays as the fallback.
 *
 * Without any event signed by the owner nothing can be proven, so the result is never `verified`.
 *
 * A problem's tree and first event never change. The owner's oldest held event establishes them, and another key's
 * revision that says otherwise is not trusted.
 */
import {
  coordinateDeletion,
  deletionFor,
  type DeletionIndex,
  type DeletionMark,
  indexDeletions,
  revisionDeletion,
} from "./deletions.ts";
import { parseProblem, PROBLEM_STATUSES, type ProblemRevision, type ProblemStatus } from "./problem.ts";
import { type Rocket, selectRockets } from "./rocket.ts";
import { compareText, coordinateOwner, isFuture, newestFirst, type NostrEvent, PROBLEM_KIND } from "./types.ts";

/** Which rules decide who may revise the problems in a tree. */
export interface TreeAuthority {
  /** `editors` when the governing rocket declares a list, otherwise ordinary NIP-1971 rules. */
  kind: "maintainers" | "editors";
  /** The rocket that speaks for this tree, with or without an editor list. */
  rocket?: string;
  /** Editor keys; empty for `maintainers`. */
  editors: ReadonlySet<string>;
  /** Rockets with an equal right to speak for the tree. More than one means none governs until the reader picks. */
  competing: string[];
  /** Rockets that point at this tree but whose author has no standing in it. They have no effect. */
  ignored: string[];
  /** Rockets the root names that are not among the events. Load them: they may carry an editor list. */
  missing: string[];
}

export type UnresolvedReason =
  /** Two or more trusted heads share the newest timestamp. */
  | "tied-heads"
  /** No revision here is signed by anyone with standing. */
  | "no-trusted-revision"
  /** Every trusted revision was deleted by its author. */
  | "deleted";

export type ProblemWarning =
  /** On, or between, cycles of parent links. */
  | "cycle"
  /** A graph root that names parents; they are ignored. */
  | "root-has-parents"
  /** The first event is not held, so creation details are the oldest known instead. */
  | "genesis-not-held"
  /** An editor list is in force and only a later owner revision is held; it stands in for the first event. */
  | "stand-in-genesis"
  /** A non-owner revision changed the maintainer list. NIP-1971 reserves that to the owner, so it has no effect. */
  | "maintainer-list-altered"
  /** Someone with standing published a revision that names another tree or first event. */
  | "identity-altered"
  /** A revision is dated more than 15 minutes ahead. It is listed but has no effect until its time comes. */
  | "future-revision"
  /** Too many ancestors to check them all. Owners beyond `ANCESTRY_LIMIT` have no authority here. */
  | "ancestry-limit";

export type ProblemResolution =
  /** `verified` is false when no event proves the author's standing. Never write on top of such a head. */
  | { state: "resolved"; verified: boolean }
  | { state: "unresolved"; reason: UnresolvedReason };

export interface ProblemNode {
  coordinate: string;
  owner: string;
  problemId: string;
  /** Graph root this problem belongs to, when one is declared. */
  root?: string;
  isRoot: boolean;
  /** An event signed by the owner is held. Without one, nothing here is proven, not even who may revise it. */
  proven: boolean;
  resolution: ProblemResolution;
  /** The selected revision; absent when unresolved. */
  head?: ProblemRevision;
  /** What to show when unresolved: the tied heads, or whatever was published. */
  candidates: ProblemRevision[];
  /** Every held revision, newest first, trusted or not. */
  revisions: ProblemRevision[];
  /** Revisions whose author had standing, by ID. Includes ones since deleted. */
  trusted: ReadonlyMap<string, ProblemRevision>;
  /** Author withdrawals of recorded claims, retained even when their target events are gone. */
  withdrawals?: ReadonlyMap<string, DeletionMark>;
  authority: TreeAuthority;
  /** The owner's latest list. On an unverified problem it is only what the shown revision says, and proves nothing. */
  maintainers: string[];
  /** Parents named by the head. Some may not be held. */
  parents: string[];
  /**
   * Coordinates whose head, or tied heads, name this problem as a parent within the same tree. Where every trusted
   * revision was deleted, what was the head before counts.
   */
  children: string[];
  /** First event of this problem, as the owner's oldest held event establishes it. */
  genesisId?: string;
  /** First event of the graph root, as this problem's owner recorded it. */
  rootGenesisId?: string;
  /** When the oldest trusted revision was published. */
  createdAt?: number;
  deletion?: DeletionMark;
  warnings: ProblemWarning[];
}

export interface ProblemState {
  problems: ReadonlyMap<string, ProblemNode>;
  rockets: ReadonlyMap<string, Rocket>;
  /** Coordinates of graph roots that are held. */
  roots: string[];
  /** Authority per graph root, including roots that are referenced but not held. */
  authorities: ReadonlyMap<string, TreeAuthority>;
}

export interface BuildStateOptions {
  /** Reader's choice of governing rocket per root coordinate, for trees that several rockets claim. */
  views?: ReadonlyMap<string, string>;
  /**
   * Graph roots the reader follows, most important first. When no owner event says which tree a problem belongs to and
   * several claim it, these win, because nothing in the claims themselves can be trusted to decide.
   */
  trees?: readonly string[];
  /** The tied head to build on, per problem: what somebody who settles a tie goes by. Ignored when it is not one. */
  choices?: ReadonlyMap<string, string>;
}

/**
 * How many parent links one search for ancestors follows above a problem's direct parents. Past it, an ancestor's owner
 * is not recognised, so nobody can make a reader do unbounded work with a very long chain. Every search has the whole
 * allowance to itself. Direct parents are always all checked.
 */
export const ANCESTRY_LIMIT = 1000;

/** A problem as the search for ancestors sees it. */
interface Place {
  coordinate: string;
  owner: string;
  /** An event signed by the owner is held. Without one, `root` is only what somebody claims. */
  proven: boolean;
  root?: string;
  /** Places its verified head hangs from. Absent until that is settled. */
  above?: readonly Place[];
  /** The last `searchAbove` to reach it. */
  seen?: number;
}

interface Group extends Place {
  /** Newest first. */
  revisions: ProblemRevision[];
  byId: Map<string, ProblemRevision>;
  /** Revisions not dated in the future, newest first. Only these can have any effect. */
  usable: ProblemRevision[];
  /** Usable revisions signed by the owner, oldest first. */
  owned: ProblemRevision[];
  root?: string;
}

interface Trust {
  trusted: ProblemRevision[];
  genesisId?: string;
  warnings: ProblemWarning[];
}

interface Resolved extends Trust {
  resolution: ProblemResolution;
  head?: ProblemRevision;
  candidates: ProblemRevision[];
  maintainers: string[];
  deletion?: DeletionMark;
  /** Parents of a verified head: the links that ancestry may follow. */
  links: string[];
}

/** Asks for a problem that is not settled yet and is answered with the places above it. */
type Walk<T> = Generator<Place, T, readonly Place[]>;

interface Context {
  /** The head picked among tied ones. */
  choice?: string;
  authority?: TreeAuthority;
  deletions: DeletionIndex;
  place: (coordinate: string) => Place;
  /** Owners of every coordinate that any revision names as a parent. Nobody else can own an ancestor. */
  parentOwners: ReadonlySet<string>;
}

const oldestFirst = (a: ProblemRevision, b: ProblemRevision) => a.createdAt - b.createdAt || compareText(a.id, b.id);
const isGenesis = (revision: ProblemRevision) => !revision.previousIds.length && !revision.genesisId;

/** Newest live revision that no other live one builds on. Equal newest timestamps stay unresolved. */
function selectHead(live: readonly ProblemRevision[]): ProblemRevision[] {
  const superseded = new Set<string>();
  const firsts = new Set(live.filter(isGenesis).map((revision) => revision.id));
  for (const { id, previousIds, genesisId } of live) {
    for (const previous of previousIds) if (previous !== id) superseded.add(previous);
    // Only a first event is replaced by being named as one; the link says nothing about a later revision.
    if (genesisId && genesisId !== id && firsts.has(genesisId)) superseded.add(genesisId);
  }
  const heads = live.filter((revision) => !superseded.has(revision.id));
  const newest = heads.reduce((max, revision) => Math.max(max, revision.createdAt), -1);
  return heads.filter((revision) => revision.createdAt === newest);
}

/** Revisions whose author names themselves as a maintainer or as a parent's owner. This proves nothing. */
const selfDeclared = (revisions: readonly ProblemRevision[]): ProblemRevision[] =>
  revisions.filter((revision) =>
    revision.maintainers.includes(revision.author) ||
    revision.parents.some((parent) => coordinateOwner(parent) === revision.author)
  );

/** What the owner's oldest held event says the first event is. */
function ownerGenesis(owned: readonly ProblemRevision[]): string | undefined {
  for (const revision of owned) {
    if (isGenesis(revision)) return revision.id;
    if (revision.genesisId) return revision.genesisId;
  }
  return undefined;
}

/** What the owner recorded as the graph root's first event. */
const ownerRootGenesis = (group: Group): string | undefined =>
  group.owned.find((revision) => revision.rootGenesisId)?.rootGenesisId;

/** The owner's latest list. Owner revisions tied on one second are a fork, so only keys both agree on count. */
function ownerMaintainers(owned: readonly ProblemRevision[]): string[] {
  const latest = owned.at(-1);
  if (!latest) return [];
  const tied = owned.filter((revision) => revision.createdAt === latest.createdAt);
  return latest.maintainers.filter((key) => tied.every((revision) => revision.maintainers.includes(key)));
}

/**
 * Whether a place can be an ancestor in this tree. Only its owner can say that it is in another: without an event of
 * theirs its owner stands, whatever others claim about it, and nothing above it counts.
 */
const inTree = (place: Place, root: string | undefined): boolean => !place.proven || place.root === root;

/** Owners of the given parents and of what is above them, up to the limit. Runs while the tree is being settled. */
function* ownersAbove(parents: readonly Place[], root: string | undefined): Walk<Set<string>> {
  const owners = new Set<string>();
  const seen = new Set(parents);
  let links = 0;
  for (const place of seen) { // A set may grow while it is iterated.
    if (!inTree(place, root)) continue;
    // A trusted revision names its direct parent's owner inside the coordinate, so that much holds even when the parent
    // is missing or part of a cycle. Nothing above it does.
    owners.add(place.owner);
    if (links >= ANCESTRY_LIMIT) continue;
    for (const above of place.above ?? (yield place)) {
      if (links++ >= ANCESTRY_LIMIT) break;
      seen.add(above);
    }
  }
  return owners;
}

let searches = 0;

/** The same search over a settled tree. Stops when `visit` returns true. Returns whether the limit cut it short. */
function searchAbove(from: Place, visit: (place: Place) => boolean): boolean {
  const search = ++searches;
  const queue: Place[] = [];
  const reach = (place: Place) => {
    if (place.seen === search) return;
    place.seen = search;
    queue.push(place);
  };
  for (const parent of from.above ?? []) reach(parent);
  let links = 0;
  let cut = false;
  for (const place of queue) {
    if (!inTree(place, from.root)) continue;
    if (visit(place)) return cut;
    for (const above of place.above ?? []) {
      if (links >= ANCESTRY_LIMIT) {
        cut = true;
        break;
      }
      links++;
      reach(above);
    }
  }
  return cut;
}

/** Where trusted revisions of one second put a problem: the parents in each of `heads`. */
interface Assignment {
  at: number;
  /** Whether `heads` still stand. If not, every such revision so far was deleted. */
  live: boolean;
  /** More than one when they are tied. */
  heads: readonly ProblemRevision[];
  /** Whether a key owns an ancestor under every one of them, as far as worked out. */
  standing: Map<string, boolean>;
}

/**
 * What applies after the trusted revisions of one more second. A deleted one moves nothing and takes no part in a tie,
 * as for the head. Only while there has been no other does it still show who had standing.
 */
function assign(
  before: Assignment | undefined,
  at: number,
  revisions: readonly ProblemRevision[],
  deletions: DeletionIndex,
): Assignment {
  const left = revisions.filter((revision) => !revisionDeletion(deletions, revision.event));
  const live = left.length > 0;
  if (!live && before?.live) return before;
  return { at, live, heads: selectHead(live ? left : revisions), standing: new Map() };
}

function* trustMaintainers(group: Group, isRoot: boolean, context: Context): Walk<Trust> {
  const { owner, byId } = group;
  const genesisId = ownerGenesis(group.owned);
  const rootGenesisId = isRoot ? genesisId : ownerRootGenesis(group);
  const warnings = new Set<ProblemWarning>();
  // A revision cannot precede what it builds on, whatever its clock says. Judging it at the later time stops a removed
  // maintainer from backdating a revision to before their removal.
  const timeline = group.usable.map((revision) => {
    let at = revision.createdAt;
    if (revision.author !== owner) {
      for (const id of revision.previousIds) at = Math.max(at, byId.get(id)?.createdAt ?? at);
      if (revision.genesisId) at = Math.max(at, byId.get(revision.genesisId)?.createdAt ?? at);
    }
    return { revision, at, rank: revision.author === owner ? 0 : 1 };
  }).sort((a, b) => a.at - b.at || a.rank - b.rank || compareText(a.revision.id, b.revision.id));

  const trusted = new Map<string, ProblemRevision>();
  const times = new Map<string, number>();
  let maintainers = new Set<string>();
  let ownerAt = -1;
  /** By the latest trusted revisions, whoever signed them. */
  let latest: Assignment | undefined;
  /** By the latest of the owner and maintainers. Unlike an ancestor's, their moves take away a parent's rights. */
  let binding: Assignment | undefined;
  // Revisions mostly keep their parents, so search once per set of parents.
  const above = new Map<string, Set<string>>();
  function* ownsAncestor(key: string, of: ProblemRevision): Walk<boolean> {
    if (of.parents.some((parent) => coordinateOwner(parent) === key && inTree(context.place(parent), group.root))) {
      return true;
    }
    const parents = of.parents.join();
    let owners = above.get(parents);
    if (!owners) above.set(parents, owners = yield* ownersAbove(of.parents.map(context.place), group.root));
    return owners.has(key);
  }
  function* ownsAncestorOfAll(key: string, { heads, standing }: Assignment): Walk<boolean> {
    let stands = standing.get(key);
    if (stands === undefined) {
      stands = true;
      for (const head of heads) if (!(stands = yield* ownsAncestor(key, head))) break;
      standing.set(key, stands);
    }
    return stands;
  }
  function* mayActAsAncestor(revision: ProblemRevision): Walk<boolean> {
    const key = revision.author;
    if (isRoot || !context.parentOwners.has(key)) return false;
    const cited = revision.previousIds.flatMap((id) => trusted.get(id) ?? []);
    if (!cited.length) {
      return (binding !== undefined && (yield* ownsAncestorOfAll(key, binding))) ||
        (latest !== undefined && (yield* ownsAncestorOfAll(key, latest)));
    }
    for (const previous of cited) if (!(yield* ownsAncestor(key, previous))) return false;
    if (!binding?.live) return true;
    // Building on an old revision does not undo a move the owner or a maintainer has made since.
    const { at, heads } = binding;
    if (cited.some((previous) => times.get(previous.id)! < at)) return yield* ownsAncestorOfAll(key, binding);
    // Nor does building on one of several tied revisions settle the tie for those who have no say under the others.
    if (cited.some((previous) => times.get(previous.id) === at)) {
      for (const head of heads) {
        if (cited.some((previous) => previous.id === head.id || previous.previousIds.includes(head.id))) continue;
        if (!(yield* ownsAncestor(key, head))) return false;
      }
    }
    return true;
  }
  const trust = (revision: ProblemRevision, at: number) => {
    trusted.set(revision.id, revision);
    times.set(revision.id, at);
  };
  const differs = (claimed: string | undefined, known: string | undefined) => claimed && known && claimed !== known;
  /** Whether a revision by another key than the owner's leaves alone what never changes. */
  const keepsIdentity = (revision: ProblemRevision): boolean => {
    if (
      differs(revision.root, group.root) || differs(revision.genesisId, genesisId) ||
      differs(revision.rootGenesisId, rootGenesisId)
    ) {
      warnings.add("identity-altered");
      return false;
    }
    const listed = revision.maintainers;
    if (listed.length !== maintainers.size || listed.some((key) => !maintainers.has(key))) {
      warnings.add("maintainer-list-altered");
    }
    return true;
  };

  // One second at a time, first the owner, then maintainers, then everybody else, who is judged by what the former
  // decided. Within a second IDs give the only order, and that must not decide who has a say.
  for (let next = 0; next < timeline.length;) {
    const { at } = timeline[next]!;
    const bound: ProblemRevision[] = [];
    const others: ProblemRevision[] = [];
    for (; timeline[next]?.at === at; next++) {
      const { revision } = timeline[next]!;
      if (revision.author === owner) {
        const listed = revision.maintainers;
        const previous = maintainers;
        maintainers = new Set(at === ownerAt ? listed.filter((key) => previous.has(key)) : listed);
        ownerAt = at;
      } else if (!maintainers.has(revision.author)) {
        others.push(revision);
        continue;
      } else if (!keepsIdentity(revision)) continue;
      trust(revision, at);
      bound.push(revision);
    }
    if (bound.length) {
      binding = assign(binding, at, bound, context.deletions);
      latest = assign(latest, at, bound, context.deletions);
    }
    const accepted: ProblemRevision[] = [];
    for (const revision of others) {
      if (!(yield* mayActAsAncestor(revision)) || !keepsIdentity(revision)) continue;
      trust(revision, at);
      accepted.push(revision);
    }
    if (accepted.length) latest = assign(latest, at, [...bound, ...accepted], context.deletions);
  }
  return { trusted: [...trusted.values()], ...(genesisId ? { genesisId } : {}), warnings: [...warnings] };
}

function trustEditors(group: Group, editors: ReadonlySet<string>): Trust {
  const { owned } = group;
  const warnings = new Set<ProblemWarning>();
  let signed = group.usable.filter((revision) => {
    if (!editors.has(revision.author)) return false;
    if (revision.author === group.owner || !revision.root || revision.root === group.root) return true;
    warnings.add("identity-altered");
    return false;
  }).sort(oldestFirst);
  const first = owned.find(isGenesis);
  if (!signed.length) {
    // Relays that keep only the owner's newest event leave no first event. Showing nothing would lose the problem.
    const genesisId = ownerGenesis(owned);
    if (owned.length && !isGenesis(owned[0]!)) warnings.add("stand-in-genesis");
    return { trusted: owned.slice(0, 1), ...(genesisId ? { genesisId } : {}), warnings: [...warnings] };
  }
  // The owner can replace their first event on relays with a new one that claims to be first. Editors' revisions record
  // which event it really was, so an owner's event they agree on settles it.
  const recorded = new Set(signed.flatMap((revision) => revision.genesisId ?? []));
  const agreed = owned.find((revision) => recorded.has(revision.id));
  const precedes = first && first.createdAt <= signed[0]!.createdAt ? first : undefined;
  const genesisId = agreed?.id ?? precedes?.id ?? [...recorded][0] ?? ownerGenesis(owned);
  const altered = signed.filter((revision) =>
    revision.author !== group.owner && revision.genesisId !== undefined && revision.genesisId !== genesisId
  );
  if (altered.length) {
    warnings.add("identity-altered");
    // Where nobody agrees with the owner, keep the editors' word: otherwise an owner the list suspends could regain
    // control by publishing a backdated first event.
    if (agreed) signed = signed.filter((revision) => !altered.includes(revision));
  }
  const fallback = agreed ?? (recorded.size ? undefined : first);
  const trusted = fallback && !signed.includes(fallback) ? [fallback, ...signed] : signed;
  return { trusted, ...(genesisId ? { genesisId } : {}), warnings: [...warnings] };
}

function* resolveProblem(group: Group, context: Context): Walk<Resolved> {
  const { authority, deletions } = context;
  const isRoot = group.root === group.coordinate;
  const editors = authority?.kind === "editors" && !isRoot ? authority.editors : undefined;
  const verified = group.proven;
  let trust: Trust;
  if (editors && (verified || group.usable.some((revision) => editors.has(revision.author)))) {
    trust = trustEditors(group, editors);
  } else if (verified) trust = yield* trustMaintainers(group, isRoot, context);
  else {
    const trusted = selfDeclared(group.usable).filter((revision) => !revision.root || revision.root === group.root);
    const genesisId = trusted.findLast((revision) => revision.genesisId)?.genesisId;
    trust = { trusted, ...(genesisId ? { genesisId } : {}), warnings: [] };
  }
  if (group.usable.length < group.revisions.length) trust.warnings.push("future-revision");

  // A deleted revision can no longer be the head or replace one. It still shows who had standing: otherwise an owner
  // that an editor list suspends could unsettle the editors' work by deleting the first event.
  const live = trust.trusted.filter((revision) => !revisionDeletion(deletions, revision.event));
  const selected = selectHead(live);
  const chosen = selected.filter((revision) => revision.id === context.choice);
  const heads = chosen.length ? chosen : selected;
  const maintainers = ownerMaintainers(group.owned);
  if (heads.length !== 1) {
    const deleted = !live.length && trust.trusted.length > 0;
    const reason = deleted ? "deleted" : heads.length ? "tied-heads" : "no-trusted-revision";
    const newest = deleted ? trust.trusted.reduce((a, b) => oldestFirst(a, b) < 0 ? b : a) : undefined;
    const deletion = newest && revisionDeletion(deletions, newest.event);
    return {
      ...trust,
      resolution: { state: "unresolved", reason },
      candidates: heads.length ? heads : deleted ? trust.trusted : group.revisions,
      maintainers,
      links: [],
      ...(deletion ? { deletion } : {}),
    };
  }
  const head = heads[0]!;
  // The owner's request to delete the whole problem counts only while the owner may still revise it.
  const deletion = !editors || editors.has(group.owner)
    ? coordinateDeletion(deletions, group.coordinate, head.event)
    : undefined;
  return {
    ...trust,
    resolution: { state: "resolved", verified },
    head,
    candidates: heads,
    maintainers: verified ? maintainers : head.maintainers,
    links: verified && !isRoot ? head.parents : [],
    ...(deletion ? { deletion } : {}),
  };
}

/** Run resolvers depth-first on an explicit stack, so a very deep chain of problems cannot overflow the real one. */
function resolveAll(order: Group[], place: (coordinate: string) => Place, start: (group: Group) => Walk<Resolved>) {
  const done = new Map<string, Resolved>();
  const active = new Set<Group>();
  const stack: { group: Group; resolver: Walk<Resolved> }[] = [];
  const push = (group: Group) => {
    active.add(group);
    stack.push({ group, resolver: start(group) });
  };
  for (const first of order) {
    if (done.has(first.coordinate)) continue;
    push(first);
    let input: readonly Place[] = [];
    while (stack.length) {
      const { group, resolver } = stack[stack.length - 1]!;
      const step = resolver.next(input);
      if (step.done) {
        done.set(group.coordinate, step.value);
        active.delete(group);
        stack.pop();
        input = group.above = step.value.links.map(place);
      } else if (step.value.above) input = step.value.above;
      else if (active.has(step.value as Group)) input = []; // A cycle.
      else push(step.value as Group); // Only held problems are ever unsettled.
    }
  }
  return done;
}

const NO_EDITORS: ReadonlySet<string> = new Set();

/**
 * Which rocket speaks for a tree. First any rocket the trusted root names, then rockets whose `problem` tag names the
 * root. Anyone can publish the latter, so it counts only when the rocket's author owns the root or, failing that, is one
 * of its maintainers. Otherwise an outsider's rocket could install an editor list, or cancel the real one by competing.
 */
function treeAuthority(
  root: string,
  resolved: Resolved | undefined,
  rockets: ReadonlyMap<string, Rocket>,
  /** Rovers and deleted rockets never govern, however they are pointed to. */
  eligible: (rocket: Rocket) => boolean,
  claims: readonly Rocket[],
  view: string | undefined,
): TreeAuthority {
  const { resolution } = resolved ?? {};
  // Roots are only settled here when an owner event is held, so tied heads still have a proven maintainer list.
  const trustedRoot = resolution?.state === "resolved" && !resolution.verified ? undefined : resolved;
  const names = trustedRoot?.head?.rockets.map((item) => item.coordinate) ?? [];
  const missing = names.filter((coordinate) => !rockets.has(coordinate));
  const byAuthor = (keys: readonly string[]) => claims.filter((rocket) => keys.includes(rocket.author));
  let standing = names.flatMap((coordinate) => rockets.get(coordinate) ?? []).filter(eligible);
  if (!standing.length) standing = byAuthor([coordinateOwner(root)]);
  if (!standing.length) standing = byAuthor(trustedRoot?.maintainers ?? []);
  const claimants = [...new Set([...standing, ...claims])];
  const chosen = view ? claimants.find((rocket) => rocket.coordinate === view) : undefined;
  const rocket = chosen ?? (standing.length === 1 ? standing[0] : undefined);
  return {
    kind: rocket?.editors.length ? "editors" : "maintainers",
    ...(rocket ? { rocket: rocket.coordinate } : {}),
    editors: rocket?.editors.length ? new Set(rocket.editors) : NO_EDITORS,
    competing: standing.length > 1 ? standing.map((item) => item.coordinate) : [],
    ignored: claims.filter((item) => !standing.includes(item)).map((item) => item.coordinate),
    missing,
  };
}

/** Coordinates left after repeatedly removing problems with no parent, then with no child: the cycles. */
function findCycles(nodes: ReadonlyMap<string, ProblemNode>): Set<string> {
  const left = new Set(nodes.keys());
  const peel = (inward: (node: ProblemNode) => string[], outward: (node: ProblemNode) => string[]) => {
    const counts = new Map<string, number>();
    for (const key of left) counts.set(key, inward(nodes.get(key)!).filter((other) => left.has(other)).length);
    const queue = [...left].filter((key) => counts.get(key) === 0);
    for (const key of queue) {
      left.delete(key);
      for (const other of outward(nodes.get(key)!)) {
        if (!left.has(other)) continue;
        const count = counts.get(other)! - 1;
        counts.set(other, count);
        if (count === 0) queue.push(other);
      }
    }
  };
  // Parents are derived from `children`, so both directions describe exactly the same edges.
  const parents = new Map<string, string[]>();
  for (const node of nodes.values()) {
    for (const child of node.children) {
      const list = parents.get(child);
      if (list) list.push(node.coordinate);
      else parents.set(child, [node.coordinate]);
    }
  }
  const above = (node: ProblemNode) => parents.get(node.coordinate) ?? [];
  const below = (node: ProblemNode) => node.children;
  peel(above, below);
  if (left.size) peel(below, above);
  return left;
}

/**
 * Resolve every problem and rocket in a mixed list of events. Pass kinds 31971, 31108 and 5 together; other kinds are
 * ignored and malformed events are skipped. Signatures must already be verified. A problem that cannot be settled is
 * reported on its own node and never affects the rest of its tree.
 *
 * Load the tree's rockets too: without them an editor list cannot be seen, and ordinary rules apply.
 *
 * `now` is the reader's clock in seconds. Problem revisions and deletions dated more than 15 minutes ahead of it have no
 * effect, so nobody can freeze a problem with a far-future timestamp.
 */
export function buildProblemState(
  events: Iterable<NostrEvent>,
  now: number,
  options: BuildStateOptions = {},
): ProblemState {
  const groups = new Map<string, Group>();
  const others: NostrEvent[] = [];
  for (const event of events) {
    if (event?.kind !== PROBLEM_KIND) {
      if (event) others.push(event);
      continue;
    }
    const revision = parseProblem(event);
    if (!revision) continue;
    const { coordinate, owner } = revision;
    let group = groups.get(coordinate);
    if (!group) {
      groups.set(
        coordinate,
        group = { coordinate, owner, proven: false, revisions: [], byId: new Map(), usable: [], owned: [] },
      );
    }
    if (group.byId.has(revision.id)) continue;
    group.byId.set(revision.id, revision);
    group.revisions.push(revision);
  }
  const rockets = selectRockets(others);
  const deletions: DeletionIndex = indexDeletions(others, now);
  const eligible = (rocket: Rocket) => !rocket.carrier && !deletionFor(deletions, rocket.coordinate, rocket.event);
  const claims = new Map<string, Rocket[]>();
  for (const rocket of rockets.values()) {
    if (!rocket.problem || !eligible(rocket)) continue;
    const list = claims.get(rocket.problem.coordinate);
    if (list) list.push(rocket);
    else claims.set(rocket.problem.coordinate, [rocket]);
  }

  // Which tree a problem belongs to never changes, so the owner's oldest held event decides.
  const unowned: Group[] = [];
  const roots: string[] = [];
  const parentOwners = new Set<string>();
  /** Trees each key has put its own problems in, by its own signature. */
  const ownTrees = new Map<string, Set<string>>();
  for (const group of groups.values()) {
    group.revisions.sort((a, b) => newestFirst(a.event, b.event));
    for (const { parents } of group.revisions) for (const parent of parents) parentOwners.add(coordinateOwner(parent));
    group.usable = group.revisions.filter((revision) => !isFuture(revision.createdAt, now));
    const owned = group.owned = group.usable.filter((revision) => revision.author === group.owner).reverse();
    if (!owned.length) {
      unowned.push(group);
      continue;
    }
    group.proven = true;
    group.root = owned.find((revision) => revision.root)?.root;
    if (!group.root && !owned.at(-1)!.parents.length) group.root = group.coordinate;
    if (group.root === group.coordinate) roots.push(group.coordinate);
    if (group.root) {
      const trees = ownTrees.get(group.owner);
      if (trees) trees.add(group.root);
      else ownTrees.set(group.owner, new Set([group.root]));
    }
  }
  roots.sort(compareText);

  // Roots answer to ordinary rules, never to an editor list, so they settle first and can then name their rocket.
  const absent = new Map<string, Place>();
  const place = (coordinate: string): Place => {
    let found = groups.get(coordinate) ?? absent.get(coordinate);
    if (!found) {
      absent.set(coordinate, found = { coordinate, owner: coordinateOwner(coordinate), proven: false, above: [] });
    }
    return found;
  };
  const choice = ({ coordinate }: Group) => {
    const id = options.choices?.get(coordinate);
    return id === undefined ? {} : { choice: id };
  };
  const settledRoots = resolveAll(
    roots.map((root) => groups.get(root)!),
    place,
    (group) => resolveProblem(group, { ...choice(group), deletions, place, parentOwners }),
  );
  const authorities = new Map<string, TreeAuthority>();
  const authorityOf = (root: string): TreeAuthority => {
    let authority = authorities.get(root);
    if (!authority) {
      authority = treeAuthority(
        root,
        settledRoots.get(root),
        rockets,
        eligible,
        claims.get(root) ?? [],
        options.views?.get(root),
      );
      authorities.set(root, authority);
    }
    return authority;
  };

  // With no owner event, a revision's own `A` tag is all there is, and it proves nothing. Prefer trees the reader follows,
  // then trees the owner is known to use, then the oldest claim. The result is unverified whichever is chosen.
  const followed = new Map(options.trees?.map((root, index) => [root, index]));
  for (const group of unowned) {
    const claiming = group.usable.filter((revision) => revision.root);
    const byEditors = claiming.filter((revision) => authorityOf(revision.root!).editors.has(revision.author));
    const declared = selfDeclared(claiming);
    const pool = byEditors.length ? byEditors : declared.length ? declared : claiming;
    const rank = (root: string) =>
      followed.get(root) ??
        (coordinateOwner(root) === group.owner || ownTrees.get(group.owner)?.has(root) ? followed.size : Infinity);
    let best: ProblemRevision | undefined;
    for (const revision of pool) {
      if (!best) best = revision;
      else {
        const [a, b] = [rank(revision.root!), rank(best.root!)];
        if (a < b || (a === b && oldestFirst(revision, best) < 0)) best = revision;
      }
    }
    group.root = best?.root;
  }

  const start = (group: Group): Walk<Resolved> =>
    resolveProblem(group, {
      ...choice(group),
      ...(group.root ? { authority: authorityOf(group.root) } : {}),
      deletions,
      place,
      parentOwners,
    });
  const order = [...groups.keys()].sort(compareText); // Same events in any order give the same answer.
  const settled = resolveAll(order.map((coordinate) => groups.get(coordinate)!), place, start);

  const untethered: TreeAuthority = {
    kind: "maintainers",
    editors: NO_EDITORS,
    competing: [],
    ignored: [],
    missing: [],
  };
  const problems = new Map<string, ProblemNode>();
  for (const coordinate of order) {
    const group = groups.get(coordinate)!;
    const { resolution, head, candidates, trusted, maintainers, genesisId, deletion, warnings } = settled.get(
      coordinate,
    )!;
    const isRoot = group.root === coordinate;
    if (isRoot && head?.parents.length) warnings.push("root-has-parents");
    let oldest: ProblemRevision | undefined;
    for (const item of trusted) if (!oldest || oldestFirst(item, oldest) < 0) oldest = item;
    if (trusted.length && !(genesisId && group.byId.has(genesisId))) warnings.push("genesis-not-held");
    const listed = group.root !== undefined && authorityOf(group.root).kind === "editors";
    if (!listed && searchAbove(group, () => false)) warnings.push("ancestry-limit");
    const withdrawals = new Map<string, DeletionMark>();
    for (const { claim } of trusted) {
      if (!claim || !deletions.has(claim.eventId)) continue;
      const mark = revisionDeletion(deletions, { id: claim.eventId, pubkey: claim.claimant });
      if (mark) withdrawals.set(claim.eventId, mark);
    }
    const rootGenesisId = isRoot ? genesisId : ownerRootGenesis(group) ?? head?.rootGenesisId;
    problems.set(coordinate, {
      coordinate,
      owner: group.owner,
      problemId: coordinate.slice(-64),
      ...(group.root ? { root: group.root } : {}),
      isRoot,
      proven: group.proven,
      resolution,
      ...(head ? { head } : {}),
      candidates,
      revisions: group.revisions,
      trusted: new Map(trusted.map((revision) => [revision.id, revision])),
      ...(withdrawals.size ? { withdrawals } : {}),
      authority: group.root ? authorityOf(group.root) : untethered,
      maintainers,
      parents: isRoot ? [] : head?.parents ?? [],
      children: [],
      ...(genesisId ? { genesisId } : {}),
      ...(rootGenesisId ? { rootGenesisId } : {}),
      ...(oldest ? { createdAt: oldest.createdAt } : {}),
      ...(deletion ? { deletion } : {}),
      warnings,
    });
  }

  for (const node of problems.values()) {
    if (node.isRoot) continue;
    // Tied heads still show where the problem hangs, and one without any revision left stays where it last was, so that
    // the problems below it can still be found. Revisions nobody with standing signed show nothing.
    const { resolution } = node;
    const tied = resolution.state === "unresolved" && resolution.reason === "tied-heads";
    const sources = node.head ? [node.head] : tied ? node.candidates : selectHead([...node.trusted.values()]);
    for (const parent of new Set(sources.flatMap((item) => item.parents))) {
      const above = problems.get(parent);
      if (above && above.root === node.root) above.children.push(node.coordinate);
    }
  }
  const title = (coordinate: string) => {
    const node = problems.get(coordinate)!;
    return (node.head ?? node.candidates[0])?.title ?? "";
  };
  for (const node of problems.values()) {
    if (node.children.length > 1) {
      node.children.sort((a, b) => compareText(title(a), title(b)) || compareText(a, b));
    }
  }
  for (const coordinate of findCycles(problems)) problems.get(coordinate)!.warnings.push("cycle");
  places.set(problems, groups);
  return { problems, rockets, roots, authorities };
}

/** The settled places behind each state, keyed by its problems so that a copied state object still finds them. */
const places = new WeakMap<ProblemState["problems"], ReadonlyMap<string, Place>>();

/**
 * Owners of the ancestors that verified links lead to, up to `ANCESTRY_LIMIT`, worked out when asked: storing them for
 * each problem would take quadratic space on a long chain. The problem's own owner is included only if they also own an
 * ancestor.
 */
export function ancestorOwners(state: ProblemState, coordinate: string): string[] {
  const owners = new Set<string>();
  const from = places.get(state.problems)?.get(coordinate);
  if (from) searchAbove(from, (place) => (owners.add(place.owner), false));
  return [...owners].sort(compareText);
}

/** Whether a key owns an ancestor of a problem, within the same limit. */
export function isAncestorOwner(state: ProblemState, coordinate: string, key: string): boolean {
  let found = false;
  const from = places.get(state.problems)?.get(coordinate);
  if (from) searchAbove(from, (place) => found = place.owner === key);
  return found;
}

/** Problems whose current revision differs between two states of the same problems, or that one of them cannot settle. */
export const reheaded = (before: ProblemState, after: ProblemState): { before: ProblemNode; after: ProblemNode }[] =>
  [...before.problems.values()].flatMap((node) => {
    const now = after.problems.get(node.coordinate);
    return now && now.head?.id !== node.head?.id ? [{ before: node, after: now }] : [];
  });

function reach(state: ProblemState, from: string, next: (node: ProblemNode) => string[]): ProblemNode[] {
  const seen = new Set([from]);
  const found: ProblemNode[] = [];
  const queue = [from];
  for (const coordinate of queue) {
    const node = state.problems.get(coordinate);
    if (!node) continue;
    for (const other of next(node)) {
      if (seen.has(other)) continue;
      seen.add(other);
      const reached = state.problems.get(other);
      if (reached) {
        found.push(reached);
        queue.push(other);
      }
    }
  }
  return found;
}

/** Held problems above this one, nearest first, each once. Safe on cycles. */
export const ancestors = (state: ProblemState, coordinate: string): ProblemNode[] =>
  reach(state, coordinate, (node) => {
    return node.parents.filter((parent) => state.problems.get(parent)?.root === node.root);
  });

/** Problems below this one, nearest first, each once. Safe on cycles. */
export const descendants = (state: ProblemState, coordinate: string): ProblemNode[] =>
  reach(state, coordinate, (node) => node.children);

/** Direct children of a problem. */
export const children = (state: ProblemState, coordinate: string): ProblemNode[] =>
  (state.problems.get(coordinate)?.children ?? []).map((child) => state.problems.get(child)!);

/** Problems that say they belong to a tree but cannot be reached from its root: a parent is missing or unsettled. */
export function detached(state: ProblemState, root: string): ProblemNode[] {
  const reached = new Set([root, ...descendants(state, root).map((node) => node.coordinate)]);
  return [...state.problems.values()].filter((node) => node.root === root && !reached.has(node.coordinate));
}

export interface TreeRow {
  node: ProblemNode;
  depth: number;
  parent?: string;
  /** Already listed under another parent, so its children are not repeated here. */
  repeated: boolean;
}

/** A tree in reading order. A problem with several parents appears under each but is expanded only once. */
export function* walkTree(state: ProblemState, from: string): Generator<TreeRow> {
  const expanded = new Set<string>();
  const stack: { coordinate: string; depth: number; parent?: string }[] = [{ coordinate: from, depth: 0 }];
  while (stack.length) {
    const { coordinate, depth, parent } = stack.pop()!;
    const node = state.problems.get(coordinate);
    if (!node) continue;
    const repeated = expanded.has(coordinate);
    yield { node, depth, ...(parent ? { parent } : {}), repeated };
    if (repeated) continue;
    expanded.add(coordinate);
    for (const child of node.children.toReversed()) {
      stack.push({ coordinate: child, depth: depth + 1, parent: coordinate });
    }
  }
}

/** How many problems at or below a coordinate have each status. Unresolved problems are counted apart. */
export function statusCounts(
  state: ProblemState,
  coordinate: string,
): Record<ProblemStatus | "unresolved", number> {
  const counts = Object.fromEntries([...PROBLEM_STATUSES, "unresolved"].map((status) => [status, 0])) as Record<
    ProblemStatus | "unresolved",
    number
  >;
  const start = state.problems.get(coordinate);
  for (const node of start ? [start, ...descendants(state, coordinate)] : []) {
    counts[node.head?.status ?? "unresolved"]++;
  }
  return counts;
}
