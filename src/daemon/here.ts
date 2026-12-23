/**
 * Which rocket or problem a checkout belongs to. Everything is matched against what is held anyway: no relay is asked
 * anything because of a checkout, since the question alone would tell it where somebody works.
 */
import { coordinateOwner, descendants, type ProblemNode, REPOSITORY_COORDINATE, type Rocket } from "../protocol/mod.ts";
import { repositoryLocation } from "../repository.ts";
import { word } from "../rpc/effects.ts";
import { CliError } from "../rpc/errors.ts";
import type {
  Checkout,
  CreatorLink,
  Discovery,
  ProjectMatch,
  ReadOptions,
  RepositoryMatch,
  WorkFilters,
} from "../rpc/types.ts";
import { isoTime, npub, page, problemId, problemRef } from "./dto.ts";
import type { Feed } from "./feed.ts";
import { Reader, type Scope, type ScopeOptions } from "./resolve.ts";
import type { HandlerContext } from "./server.ts";
import type { Snapshot } from "./view.ts";

const MAX_CANDIDATES = 20;
const MAX_PROBLEMS = 5;

type Context = Pick<HandlerContext, "warn" | "report" | "progress" | "signal">;

/** A match, and what {@link Reader.scope} takes to get to it. */
interface Candidate {
  match: ProjectMatch;
  scope: ScopeOptions;
  /** The problem to go to when it has none below it, since `next` lists only those. */
  lone?: string;
}

interface Found {
  /** Reads what is held and asks no relay. */
  reader: Reader;
  candidates: Candidate[];
  /** Why there are none. */
  reason: string;
}

/** What each repository matched by, by coordinate. */
type Hits = ReadonlyMap<string, RepositoryMatch[]>;

/** The repositories that these remotes are of, among those announced or named by coordinate. */
export function matchRemotes(snapshot: Pick<Snapshot, "repositories">, remotes: readonly string[]): Hits {
  const hits = new Map<string, RepositoryMatch[]>();
  const add = (coordinate: string, remote: string, matched: RepositoryMatch["matched"]) => {
    const announcedBy = npub(coordinateOwner(coordinate));
    hits.set(coordinate, [...hits.get(coordinate) ?? [], { coordinate, announcedBy, remote, matched }]);
  };
  const locations = new Set(remotes.filter((remote) => !REPOSITORY_COORDINATE.test(remote)));
  for (const remote of remotes) if (!locations.has(remote)) add(remote, remote, "coordinate");
  for (const { coordinate, clone, web } of locations.size ? snapshot.repositories.values() : []) {
    const found = new Set<string>();
    for (const [matched, addresses] of [["clone", clone], ["web", web]] as const) {
      for (const address of addresses) {
        const location = repositoryLocation(address);
        if (!location || !locations.has(location) || found.has(location)) continue;
        found.add(location);
        add(coordinate, location, matched);
      }
    }
  }
  return hits;
}

const MATCHED: Record<RepositoryMatch["matched"], string> = {
  coordinate: "names",
  clone: "is a clone address of",
  web: "is a web address of",
};

/** The weakest first. */
const LINKS: readonly CreatorLink[] = ["unproven", "maintainer", "announcer"];

/** What ties a rocket's creator to whoever announced a repository; see {@link CreatorLink} for what that proves. */
function creatorLink({ repositories }: Snapshot, rocket: Rocket | undefined, coordinate: string): CreatorLink {
  if (!rocket) return "unproven";
  if (coordinateOwner(coordinate) === rocket.author) return "announcer";
  return repositories.get(coordinate)?.maintainers.includes(rocket.author) ? "maintainer" : "unproven";
}

const LINKED: Record<CreatorLink, string> = {
  announcer: "; the rocket's creator announced it.",
  maintainer: "; another key than the rocket's creator announced it, and names the creator as a maintainer.",
  unproven: "; another key than the rocket's creator announced it, and nothing proven ties the two.",
};

/** Who stands behind a match, in words. Names and titles are left out: they are a stranger's, and beside it. */
function explain(
  { rocket, root, governs, governedBy, repositories = [], problems }: Omit<ProjectMatch, "reason">,
  { start, competing, part, lone, link }: {
    start?: string;
    competing?: boolean;
    part?: boolean;
    lone?: string;
    link: (coordinate: string) => CreatorLink;
  },
): string {
  const by = problems?.items.length === 1 ? `the problem ${problems.items[0].id.slice(0, 8)}` : "problems in the tree";
  const found = repositories.map(({ coordinate, remote, matched }) =>
    `The remote ${remote} ${MATCHED[matched]} a repository that ${problems ? by : "the rocket"} ` +
    `name${problems && problems.items.length > 1 ? "" : "s"}` +
    (rocket ? LINKED[link(coordinate)] : ".")
  );
  const authority = !rocket
    ? "No rocket speaks for it."
    : !root
    ? "The rocket names no problem, so it has no problem tree."
    : root.status === "missing"
    ? "No relay has the problem that the rocket is about."
    : governs
    ? "The rocket governs the problem tree."
    : governedBy && part
    ? "Another rocket of the same creator, which this one is a part of, governs the problem tree."
    : governedBy
    ? "Another rocket governs the problem tree."
    : competing
    ? "Several rockets claim the problem tree equally, so none governs it."
    : "The rocket has no authority over the problem tree.";
  const go = lone ? ["The problem has none below it, so there is nothing for `next` to list."] : [];
  return [...start ? [start] : [], ...found, authority, ...go].join(" ");
}

/** The project of a rocket, or of a problem and the rocket that speaks for its tree. */
function project(
  snapshot: Snapshot,
  { rocket, root, ...matched }:
    & { rocket?: Rocket; root?: string }
    & Pick<ProjectMatch, "repositories" | "problems">,
  { setBy, start }: { setBy: string; start?: string },
): Candidate {
  const top = root ?? rocket?.problem?.coordinate;
  const node = top === undefined ? undefined : snapshot.state.problems.get(top);
  const authority = node?.authority;
  const governs = rocket !== undefined && authority?.rocket === rocket.coordinate;
  const link = (coordinate: string) => creatorLink(snapshot, rocket, coordinate);
  const links = matched.repositories?.map(({ coordinate }) => link(coordinate));
  const match = {
    ...(rocket ? { rocket: { coordinate: rocket.coordinate, name: rocket.name, creator: npub(rocket.author) } } : {}),
    ...(top === undefined ? {} : { root: problemRef(snapshot, top) }),
    governs,
    ...(rocket && !governs && authority?.rocket ? { governedBy: authority.rocket } : {}),
    ...matched,
    ...(links ? { creatorLink: LINKS.find((it) => links.includes(it)) ?? "unproven" } : {}),
  };
  const competing = rocket && authority?.competing.includes(rocket.coordinate);
  // Anybody can say that their rocket is a part of another.
  const part = rocket?.carrier !== undefined && rocket.carrier.coordinate === authority?.rocket &&
    coordinateOwner(rocket.carrier.coordinate) === rocket.author;
  const lone = node && !node.children.length ? node.problemId : undefined;
  return {
    ...(lone ? { lone } : {}),
    match: { ...match, reason: explain(match, { start, competing, part, lone, link }) },
    scope: { rocket: rocket?.coordinate, root: root === rocket?.problem?.coordinate ? undefined : root, setBy },
  };
}

/** Rockets that name a repository, then trees in which an unfinished problem does and that none of those covers. */
export function matchProjects(snapshot: Snapshot, hits: Hits): Candidate[] {
  const { state, deletedRockets } = snapshot;
  const matches = (named: readonly { coordinate: string }[]) =>
    named.flatMap(({ coordinate }) => hits.get(coordinate) ?? []);
  const rockets = [...state.rockets.values()].flatMap((rocket) => {
    const repositories = matches(rocket.repositories);
    return repositories.length && !deletedRockets.has(rocket.coordinate) ? [{ rocket, repositories }] : [];
  });
  // By the rocket that governs the tree, or another of the same key. A stranger's must not hide what the tree says.
  const covered = new Set(
    rockets.flatMap(({ rocket: { problem, author } }) => {
      const top = problem && state.problems.get(problem.coordinate);
      if (!top?.authority.rocket || coordinateOwner(top.authority.rocket) !== author) return [];
      return [top.coordinate, ...descendants(state, top.coordinate).map((node) => node.coordinate)];
    }),
  );
  const trees = new Map<string, ProblemNode[]>();
  for (const node of state.problems.values()) {
    const { head, resolution, deletion } = node;
    if (!head || deletion || head.status === "closed" || covered.has(node.coordinate)) continue;
    // Whoever says that somebody else's problem names a repository proves nothing.
    if (resolution.state !== "resolved" || !resolution.verified || !matches(head.repositories).length) continue;
    const tree = node.root ?? node.coordinate;
    trees.set(tree, [...trees.get(tree) ?? [], node]);
  }
  const problems = [...trees].map(([tree, nodes]) => {
    const below = new Set(nodes.flatMap((node) => descendants(state, node.coordinate).map((it) => it.coordinate)));
    const highest = nodes.filter((node) => !below.has(node.coordinate));
    const { items, ...counts } = page(highest.length ? highest : nodes, MAX_PROBLEMS);
    const governing = nodes[0].authority.rocket;
    const repositories = new Map(
      nodes.flatMap((node) => matches(node.head!.repositories)).map((hit) => [`${hit.remote} ${hit.coordinate}`, hit]),
    );
    return {
      rocket: governing === undefined ? undefined : state.rockets.get(governing),
      // Several of them have only the tree in common.
      root: counts.total === 1 || !state.problems.has(tree) ? items[0].coordinate : tree,
      repositories: [...repositories.values()],
      problems: {
        ...counts,
        items: items.map((node) => ({
          ...problemRef(snapshot, node.coordinate),
          by: npub(node.head!.author),
        })),
      },
    };
  });
  const order = (candidate: Candidate) => Number(!candidate.match.rocket);
  return [...rockets, ...problems].map((item) => project(snapshot, item, { setBy: "git remotes" })).sort((a, b) =>
    order(a) - order(b)
  );
}

/** What a project file names, among what is held. */
async function fromFile(
  reader: Reader,
  { file, rocket, root }: NonNullable<Checkout["project"]>,
): Promise<Omit<Found, "reader">> {
  /** The coordinates a reference may mean. */
  const resolve = async (find: () => Promise<{ coordinate: string }>): Promise<string[]> => {
    try {
      return [(await find()).coordinate];
    } catch (error) {
      if (!(error instanceof CliError) || error.code === "INTERNAL") throw error;
      if (error.code !== "AMBIGUOUS" || !Array.isArray(error.data)) return [];
      return error.data.flatMap((item) => typeof item?.coordinate === "string" ? item.coordinate : []);
    }
  };
  const rockets = rocket === undefined ? [undefined] : await resolve(() => reader.rocket(rocket));
  const roots = root === undefined ? [undefined] : await resolve(() => reader.problem(root));
  const { snapshot } = reader;
  const start = rockets.length * roots.length > 1 ? `${file} may mean this one or another.` : `${file} names it.`;
  const candidates = rockets.flatMap((coordinate) =>
    roots.map((top) => {
      const speaks = coordinate ?? (top && snapshot.state.problems.get(top)?.authority.rocket);
      const named = speaks ? snapshot.state.rockets.get(speaks) : undefined;
      return project(snapshot, { rocket: named, root: top }, { setBy: file, start });
    })
  );
  const unknown = rockets.length ? "root problem" : "rocket";
  return { candidates, reason: `${file} names a ${unknown} that is not known.` };
}

function fromRemotes(snapshot: Snapshot, { git, remotes }: Checkout): Omit<Found, "reader"> {
  if (!git) {
    return {
      candidates: [],
      reason: "This directory is in no git repository, and no .nostrocket.json names a rocket.",
    };
  }
  if (!remotes.length) {
    return {
      candidates: [],
      reason: "The git repository has no remote with a public address, and no .nostrocket.json names a rocket.",
    };
  }
  const named = new Set(
    [...snapshot.state.rockets.values(), ...[...snapshot.state.problems.values()].flatMap((node) => node.head ?? [])]
      .flatMap((item) => item.repositories.map((repository) => repository.coordinate)),
  );
  const unseen = [...named].filter((coordinate) => !snapshot.repositories.has(coordinate)).length;
  return {
    candidates: matchProjects(snapshot, matchRemotes(snapshot, remotes)),
    reason: "No known rocket or unfinished problem names a repository that a remote of this one belongs to." +
      (unseen
        ? ` The addresses of ${unseen} of the ${named.size} they name are unknown: no announcement was found.`
        : ""),
  };
}

/**
 * Find the projects of a checkout. A project file that names one decides alone, as it does for other commands. The
 * caller has read the feed before.
 */
async function find(feed: Feed, options: ReadOptions, here: Checkout, ctx: Context): Promise<Found> {
  const look = async (): Promise<Found> => {
    // Offline, so that looking up what the project file names asks nobody. The caller's read said how fresh the cache is.
    const reader = await Reader.open(feed, { offline: true }, { ...ctx, warn: () => {}, report: undefined });
    const { project } = here;
    return {
      reader,
      ...(project?.rocket || project?.root ? await fromFile(reader, project) : fromRemotes(reader.snapshot, here)),
    };
  };
  const found = await look();
  if (found.candidates.length || options.offline) return found;
  // The relays may not have answered since the daemon started.
  const { any, missing } = await feed.heard(ctx);
  ctx.report?.(await feed.reading(options));
  const again = await look();
  if (again.candidates.length || !missing.length) return again;
  if (!any) {
    throw new CliError(
      "RELAYS_UNAVAILABLE",
      "Nothing in the cache matches this checkout, and no relay has answered in full",
      "Check the network and `nostrocket status`, then try again. Do not take it for missing.",
    );
  }
  return { ...again, reason: `${again.reason} Relays that did not answer may know more: ${missing.join(", ")}.` };
}

/** What was asked of `next`, which a command to run instead of it has to keep. `root` is a coordinate here. */
type Asked = ReadOptions & WorkFilters & { root?: string; explain?: boolean; withContext?: boolean; limit?: number };

/** The options that ask the same of `next` again. */
function sameOptions({ search, hasRepo, updatedSince, explain, withContext, limit, offline }: Asked): string {
  // Between words blanks make no difference, and one in front keeps the first word from reading as an option.
  const words = search?.trim().replace(/\s+/g, " ").replace(/^-/, " -");
  // A small number would not be read as a unix time.
  const since = (at: number) => /^\d{9,11}$/.test(`${at}`) ? at : isoTime(at);
  return [
    ...(words ? [`--search ${word(words)}`] : []),
    ...(hasRepo ? ["--has-repo"] : []),
    ...(updatedSince === undefined ? [] : [`--updated-since ${since(updatedSince)}`]),
    ...(explain ? ["--explain"] : []),
    ...(withContext ? ["--with-context"] : []),
    ...(limit === undefined ? [] : [`--limit ${limit}`]),
    ...(offline ? ["--offline"] : []),
  ].map((option) => ` ${option}`).join("");
}

/** The problem at the top of what a match is about, by coordinate. */
const topOf = ({ state }: Snapshot, { scope }: Candidate) =>
  scope.root ?? (scope.rocket && state.rockets.get(scope.rocket)?.problem?.coordinate);

const isWithin = ({ state }: Snapshot, top: string, coordinate: string) =>
  top === coordinate || descendants(state, top).some((node) => node.coordinate === coordinate);

/** The command that goes on with a match. It leaves out a root that is not in this project. */
function nextCommand(snapshot: Snapshot, candidate: Candidate, asked: Asked = {}): string {
  const { match: { rocket, root }, scope, lone } = candidate;
  if (lone) {
    // The top is not the rocket's when the scope names one.
    const selected = scope.rocket && !scope.root ? ` --rocket ${word(scope.rocket)}` : "";
    return `nostrocket context ${lone}${selected}${asked.offline ? " --offline" : ""} --json`;
  }
  if (rocket && !root) return `nostrocket rocket show ${word(rocket.coordinate)} --json`;
  const top = topOf(snapshot, candidate);
  const below = asked.root && top && isWithin(snapshot, top, asked.root)
    ? problemId(asked.root)
    : scope.root && root!.id;
  return `nostrocket next${scope.rocket ? ` --rocket ${word(scope.rocket)}` : ""}${below ? ` --root ${below}` : ""}${
    sameOptions(asked)
  } --json`;
}

const LIST = "nostrocket rocket list --active --stats --json";
const several = (count: number) => `${count} projects match this checkout`;

/** `rocket.discover`. */
export async function discover(feed: Feed, options: ReadOptions, here: Checkout, ctx: Context): Promise<Discovery> {
  await feed.read(options, ctx);
  const { reader: { snapshot }, candidates, reason } = await find(feed, options, here, ctx);
  const { items, ...counts } = page(candidates, MAX_CANDIDATES);
  return {
    ...counts,
    candidates: items.map((candidate) => ({ ...candidate.match, next: nextCommand(snapshot, candidate) })),
    reason: !items.length
      ? reason
      : items.length === 1
      ? "One project matches this checkout."
      : `${several(counts.total)}. See who vouches for each before you pick one.`,
    ...(items.length ? {} : { next: LIST }),
  };
}

/** The one project a checkout belongs to, or an error that says why there is no such thing. Read the feed before. */
async function onlyProject(feed: Feed, asked: Asked, here: Checkout, ctx: Context): Promise<Candidate & Found> {
  const found = await find(feed, asked, here, ctx);
  const { reader, candidates, reason } = found;
  const [first, second] = candidates;
  if (!first) {
    throw new CliError(
      "NOT_FOUND",
      reason,
      `Run \`${LIST}\`, then name a rocket with --rocket, or in a .nostrocket.json.`,
    );
  }
  if (!second) return { ...found, ...first };
  throw new CliError(
    "AMBIGUOUS",
    several(candidates.length),
    "See who vouches for each, then run the `next` command of the right one, or name its rocket in .nostrocket.json.",
    candidates.slice(0, MAX_CANDIDATES).map((candidate) => ({
      ...candidate.match,
      next: nextCommand(reader.snapshot, candidate, asked),
    })),
  );
}

/** The command that goes on with a problem and keeps the project that the checkout matched. */
export const contextHere = (id: string) => `nostrocket context ${id} --here --json`;

/**
 * What `next` lists for a checkout: its one project, or with `root` that part of it. `reader` has read the feed, and
 * looks up the root, which somebody typed. What the checkout itself says is looked up without asking a relay.
 */
export async function scopeHere(
  feed: Feed,
  reader: Reader,
  options: Asked,
  here: Checkout,
  ctx: Context,
): Promise<{ scope: Scope; match: ProjectMatch; setBy?: string; lone?: string }> {
  // First, so that the commands to choose from several projects can have it too.
  const root = options.root === undefined ? undefined : (await reader.problem(options.root)).coordinate;
  const { reader: held, match, scope: project, lone } = await onlyProject(feed, { ...options, root }, here, ctx);
  const scope = await held.scope(project);
  reader.snapshot = held.snapshot;
  const found = { match, setBy: project.setBy, lone };
  if (root === undefined) return { ...found, scope };
  if (!isWithin(reader.snapshot, scope.top!, root)) {
    const id = problemId(root);
    throw new CliError(
      "BAD_REQUEST",
      `The problem ${id} is not in the project that this checkout matches, as far as is known: it is not below ` +
        problemId(scope.top!),
      `\`nostrocket next --root ${id}\` lists what is below it, whatever the project. Without --root, --here lists ` +
        "the whole project.",
    );
  }
  return { ...found, scope: { ...scope, top: root } };
}

/**
 * The project of a checkout for `context`, which knows its problem already: that none or several match is only said.
 * `reader` has read the feed.
 */
export async function projectHere(
  feed: Feed,
  reader: Reader,
  options: ReadOptions,
  here: Checkout,
  ctx: Context,
): Promise<{ match?: ProjectMatch; scope?: ScopeOptions; unselected?: string }> {
  try {
    const { reader: held, candidates, reason } = await find(feed, options, here, ctx);
    reader.snapshot = held.snapshot;
    const [first, second] = candidates;
    if (!first) return { unselected: reason };
    if (second) {
      return {
        unselected: `${several(candidates.length)}, so none is selected. \`nostrocket discover --here --json\` ` +
          "lists them; name the right one with --rocket.",
      };
    }
    const { match, scope } = first;
    return scope.rocket ? { match, scope } : { match, unselected: "No rocket speaks for what this checkout matches." };
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== "RELAYS_UNAVAILABLE") throw error;
    return { unselected: `${error.message}.` };
  }
}
