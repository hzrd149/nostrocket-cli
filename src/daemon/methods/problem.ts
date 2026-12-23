import { repositoryDestinations } from "../../repository.ts";
import {
  actionable,
  ancestors,
  children,
  type ClaimReport,
  claimsBy,
  comments,
  descendants,
  detached,
  effectiveClaim,
  openChildren,
  PROBLEM_KIND,
  PROBLEM_STATUSES,
  type ProblemAction,
  type ProblemNode,
  type Rocket,
  solutions,
  statusCounts,
  walkTree,
} from "../../protocol/mod.ts";
import { CliError } from "../../rpc/errors.ts";
import type { CommentDto, MyClaim, ProblemList, ProblemRow, ScopeParams } from "../../rpc/types.ts";
import {
  commentDto,
  isMine,
  lineage,
  npub,
  page,
  pendingDto,
  problemDetail,
  problemId,
  problemRef,
  problemRow,
  reviews,
  revisionDto,
  solutionDto,
  standing,
  startable,
  statusOf,
} from "../dto.ts";
import type { ReadHandlers } from "../main.ts";
import { contextHere, projectHere, scopeHere } from "../here.ts";
import { indexRockets, problemRockets, surroundings } from "../ownership.ts";
import { parseKey, Reader, requireIdentity, type Scope } from "../resolve.ts";
import type { SessionAccess } from "../session.ts";
import type { Snapshot } from "../view.ts";
import { contextNotes, describeWork, nearest, searcher, workFilter } from "../work.ts";

const LIST_LIMIT = 50;
const NEXT_LIMIT = 10;
const COMMENT_LIMIT = 20;
const SHOW_CHILDREN = 50;
/** `context` is read whole before every piece of work, so it has the latest and says how much more there is. */
const CONTEXT_SOLUTIONS = 2;
const CONTEXT_COMMENTS = 3;
const CONTEXT_COMMENT_LENGTH = 600;
const CONTEXT_CHILDREN = 15;
const CONTEXT_CLAIMS = 5;
const DETACHED = 50;

const STATUSES: readonly string[] = [...PROBLEM_STATUSES, "unresolved"];

function checkStatuses(status: string[] | undefined): ReadonlySet<string> | undefined {
  const unknown = status?.find((item) => !STATUSES.includes(item));
  if (unknown !== undefined) {
    throw new CliError("BAD_REQUEST", `Unknown status "${unknown}"`, `Statuses: ${STATUSES.join(", ")}`);
  }
  return status?.length ? new Set(status) : undefined;
}

export function checkLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new CliError("BAD_REQUEST", "limit must be a whole number, 0 for all");
  }
  return limit;
}

const updated = (node: ProblemNode) => (node.head ?? node.revisions[0])?.createdAt ?? 0;
const newestFirst = (a: ProblemNode, b: ProblemNode) =>
  updated(b) - updated(a) || (a.coordinate < b.coordinate ? -1 : 1);

/** Problems in scope: the top and everything below it, or every problem known. */
function inScope(snapshot: Snapshot, top: string | undefined): ProblemNode[] {
  if (!top) return [...snapshot.state.problems.values()];
  return [snapshot.state.problems.get(top)!, ...descendants(snapshot.state, top)];
}

/** The rocket and top that were asked for, once above the rows. The rows are all of the one tree these are in. */
function shared<R extends ProblemRow>(snapshot: Snapshot, { rocket, top }: Scope, problems: R[]) {
  const tree = top === undefined ? undefined : snapshot.state.problems.get(top);
  // Outside a scope a row names its rocket, or without one its root.
  if (!tree) {
    return { problems: problems.map(({ root, ...row }) => row.rocket || !root ? row : { ...row, root }) as R[] };
  }
  const speaks = rocket?.coordinate ?? tree.authority.rocket;
  return {
    ...(speaks ? { rocket: speaks } : {}),
    root: problemId(tree.coordinate),
    problems: problems.map(({ rocket: _rocket, root: _root, ...row }) => row) as unknown as R[],
  };
}

/** The rocket `context` is asked about. One that only a project file names never keeps a problem from being read. */
async function selectedRocket(
  reader: Reader,
  { rocket, setBy }: ScopeParams,
): Promise<{ rocket?: Rocket; unselected?: string }> {
  if (!rocket) return {};
  if (setBy === undefined) return { rocket: (await reader.scope({ rocket })).rocket };
  try {
    return { rocket: await reader.rocket(rocket, { ask: false }) };
  } catch (error) {
    if (!(error instanceof CliError) || error.code === "INTERNAL") throw error;
    const why = error.code === "AMBIGUOUS"
      ? "names a rocket in a way that fits several"
      : error.code === "BAD_REQUEST"
      ? "names a rocket in a way that cannot be read"
      : "names a rocket that is not known here";
    return { unselected: `${setBy} ${why}.` };
  }
}

/** A problem's coordinate, for a read that asks for it. Most only need the ID, which is a third as long. */
const located = ({ coordinates }: { coordinates?: boolean }, coordinate: string) => coordinates ? { coordinate } : {};

/** Comments and solutions a reply can point at. */
const threadIds = (list: readonly ProblemAction[] | undefined) => new Set((list ?? []).map((action) => action.id));

export function problemHandlers(session: SessionAccess): ReadHandlers {
  const me = () => session.signerStatus().pubkey;

  async function list(
    reader: Reader,
    params: ScopeParams & {
      status?: string[];
      mine?: boolean;
      review?: boolean;
      limit?: number;
      coordinates?: boolean;
    },
    from: (top: string | undefined) => ProblemNode[] | Promise<ProblemNode[]>,
    order: (a: ProblemNode, b: ProblemNode) => number = newestFirst,
  ): Promise<ProblemList> {
    const status = checkStatuses(params.status);
    const limit = checkLimit(params.limit, LIST_LIMIT);
    const key = params.mine ? requireIdentity(me(), "--mine") : undefined;
    const scope = await reader.scope(params);
    const nodes = await from(scope.top);
    const { snapshot, now } = reader;
    const found = nodes.filter((node) => {
      if (status && !status.has(statusOf(node))) return false;
      if (params.review && !reviews(snapshot, node, now).length) return false;
      return !key || isMine(snapshot, node, key) || effectiveClaim(node, snapshot.actions, now)?.claimant === key;
    }).sort(order);
    const { items, ...counts } = page(found, limit);
    const rows = items.map((node) => ({ ...problemRow(snapshot, node, now), ...located(params, node.coordinate) }));
    return { ...counts, ...shared(snapshot, scope, rows) };
  }

  const myClaim = (snapshot: Snapshot, params: { coordinates?: boolean }) => (claim: ClaimReport): MyClaim => ({
    id: claim.eventId,
    problem: { ...problemRef(snapshot, claim.coordinate), ...located(params, claim.coordinate) },
    state: claim.state,
    at: claim.claimedAt,
    expiresAt: claim.expiresAt,
    ...(claim.winner && claim.winner.eventId !== claim.eventId
      ? { winner: { id: claim.winner.eventId, by: npub(claim.winner.claimant) } }
      : {}),
  });
  /** States in which there is still something to do about a claim. */
  const running = (claim: ClaimReport) => ["active", "acknowledged", "pending"].includes(claim.state);

  return {
    "problem.list": async (params, ctx) => {
      const reader = await Reader.open(session.feed, params, ctx);
      return await list(reader, params, async (top) => {
        if (params.parent === undefined) return inScope(reader.snapshot, top);
        const parent = await reader.problem(params.parent);
        return children(reader.snapshot.state, parent.coordinate);
      });
    },

    "problem.search": async (params, ctx) => {
      const search = searcher(params.query);
      const reader = await Reader.open(session.feed, params, ctx);
      const ranks = new Map<string, number>();
      return await list(reader, params, (top) =>
        inScope(reader.snapshot, top).filter((node) => {
          const rank = search(node);
          if (rank !== undefined) ranks.set(node.coordinate, rank);
          return rank !== undefined;
        }), (a, b) => ranks.get(b.coordinate)! - ranks.get(a.coordinate)! || newestFirst(a, b));
    },

    "problem.tree": async (params, ctx) => {
      const status = checkStatuses(params.status);
      const limit = checkLimit(params.limit, 0);
      const reader = await Reader.open(session.feed, params, ctx);
      const { rocket, top } = await reader.scope({ ...params, root: params.ref ?? params.root });
      if (!top) {
        throw new CliError(
          "BAD_REQUEST",
          "Say which tree: name a problem, --rocket or --root",
          "`nostrocket rocket list` shows the rockets. A .nostrocket.json can set a default.",
        );
      }
      const { snapshot, now } = reader;
      const rows = [...walkTree(snapshot.state, top)].filter(({ node, depth }) =>
        (params.depth === undefined || depth <= params.depth) && (!status || status.has(statusOf(node)))
      );
      const { items, ...counts } = page(rows, limit);
      const node = snapshot.state.problems.get(top)!;
      const loose = node.isRoot ? detached(snapshot.state, top) : [];
      const { governing, related } = problemRockets(snapshot, node, indexRockets(snapshot), rocket);
      const speaks = rocket?.coordinate ?? governing?.coordinate;
      return {
        root: { ...problemRef(snapshot, top), ...located(params, top) },
        ...(speaks ? { rocket: speaks } : {}),
        ...(governing && governing.coordinate !== speaks ? { governing: governing.coordinate } : {}),
        ...(related ? { related } : {}),
        ...counts,
        counts: Object.fromEntries(
          Object.entries(statusCounts(snapshot.state, top)).filter(([, count]) => count > 0),
        ),
        problems: items.map(({ node, depth, repeated }) => {
          // Every row would repeat them.
          const { rocket: _rocket, root: _root, summary, ...row } = problemRow(snapshot, node, now);
          return {
            ...row,
            ...located(params, node.coordinate),
            ...(params.summaries && summary ? { summary } : {}),
            depth,
            ...(repeated ? { repeated: true as const } : {}),
          };
        }),
        ...(loose.length
          ? {
            detached: loose.slice(0, DETACHED).map(({ coordinate }) => ({
              ...problemRef(snapshot, coordinate),
              ...located(params, coordinate),
            })),
          }
          : {}),
      };
    },

    "problem.show": async (params, ctx) => {
      const reader = await Reader.open(session.feed, params, ctx);
      if (params.rocket) await reader.scope({ rocket: params.rocket });
      const node = await reader.problem(params.ref);
      const { snapshot, now } = reader;
      const all = (limit: number) => params.full ? 0 : limit;
      const below = page(children(snapshot.state, node.coordinate), all(SHOW_CHILDREN));
      const proposed = page(solutions(node, snapshot.actions), all(CONTEXT_SOLUTIONS));
      return {
        ...problemDetail(snapshot, node, now, { full: params.full, me: me() }),
        ...pendingDto(snapshot, node, now, all(CONTEXT_CLAIMS)),
        children: { ...rest(below), items: below.items.map((child) => problemRef(snapshot, child.coordinate)) },
        solutions: { ...rest(proposed), items: proposed.items.map((solution) => solutionDto(solution, params.full)) },
        comments: comments(node, snapshot.actions).length,
      };
    },

    "problem.history": async (params, ctx) => {
      const reader = await Reader.open(session.feed, params, ctx);
      let node = await reader.problem(params.ref);
      const absent = () => {
        const held = new Set(node.revisions.map((revision) => revision.id));
        const named = [...node.trusted.values()].flatMap((revision) => [...revision.previousIds, revision.genesisId]);
        return [...new Set(named)].filter((id): id is string => id !== undefined && !held.has(id));
      };
      // Follow the links back for as long as relays still have something older.
      for (let missing = absent(), round = 0; missing.length && !params.offline && round < 5; round++) {
        await session.feed.find({ kinds: [PROBLEM_KIND], ids: missing.slice(0, 100) });
        reader.snapshot = await session.feed.current();
        node = reader.snapshot.state.problems.get(node.coordinate)!;
        const left = absent();
        if (left.every((id) => missing.includes(id))) break;
        missing = left;
      }
      const before = new Map(lineage(node).map((revision, at, chain) => [revision.id, chain[at + 1]]));
      const missing = absent();
      return {
        problem: problemRef(reader.snapshot, node.coordinate),
        revisions: node.revisions.map((revision) =>
          revisionDto(
            node,
            revision,
            before.get(revision.id) ?? node.revisions.find((item) => revision.previousIds.includes(item.id)),
            params.full,
          )
        ),
        ...(missing.length ? { missing } : {}),
      };
    },

    "problem.comments": async (params, ctx) => {
      const limit = checkLimit(params.limit, COMMENT_LIMIT);
      const reader = await Reader.open(session.feed, params, ctx);
      const node = await reader.problem(params.ref);
      const { snapshot } = reader;
      const known = threadIds(snapshot.actions.get(node.coordinate));
      const { items, ...counts } = page(comments(node, snapshot.actions).reverse(), limit);
      return {
        problem: problemRef(snapshot, node.coordinate),
        ...counts,
        comments: items.map((comment) => commentDto(comment, known, params.full)),
      };
    },

    "problem.next": async (params, ctx) => {
      const limit = checkLimit(params.limit, NEXT_LIMIT);
      const passes = workFilter(params);
      const reader = await Reader.open(session.feed, params, ctx);
      const found = params.here && await scopeHere(session.feed, reader, params, params.here, ctx);
      const scope = found?.scope ?? await reader.scope(params);
      const { top } = scope;
      const { snapshot, now } = reader;
      const { state, actions } = snapshot;
      const key = me();
      const work = actionable(state, actions, now, top);
      const around = surroundings(snapshot, scope.rocket, (found ?? params).setBy);
      const matching = work.filter(({ node }) => passes(node, around));
      const { items, ...counts } = page(matching, limit);
      const { rows, ...described } = describeWork(snapshot, items, around, { ...params, now, me: key });
      const { governing = [], selected } = described.context ?? {};
      for (const coordinate of new Set([...governing, selected].map((rocket) => rocket?.coordinate))) {
        const rocket = coordinate && state.rockets.get(coordinate);
        if (rocket) session.feed.warnUnread(rocket, ctx);
      }
      const within = inScope(snapshot, top);
      const inside = top ? new Set(within.map((node) => node.coordinate)) : undefined;
      const rfm = within.filter((node) => statusOf(node) === "rfm" && !node.deletion).length;
      const yours = key
        ? claimsBy(state, actions, key, now).filter((claim) =>
          running(claim) && (!inside || inside.has(claim.coordinate))
        )
        : [];
      return {
        ...(found ? { here: found.match } : {}),
        ...(found && (rows.length || found.lone) ? { next: contextHere(rows.length ? "ID" : found.lone!) } : {}),
        ...counts,
        ...(work.length > matching.length ? { filteredOut: work.length - matching.length } : {}),
        ...described,
        ...shared(snapshot, scope, rows.map((row, at) => ({ ...row, ...located(params, items[at].node.coordinate) }))),
        ...(rfm
          ? {
            rfm: {
              total: rfm,
              list: `nostrocket problem list --status rfm ${top ? `--root ${problemId(top)}` : "--all-trees"}`,
            },
          }
          : {}),
        ...(yours.length ? { yours: yours.map(myClaim(snapshot, params)) } : {}),
      };
    },

    "problem.context": async (params, ctx) => {
      const reader = await Reader.open(session.feed, params, ctx);
      const here = params.here && await projectHere(session.feed, reader, params, params.here, ctx);
      const { rocket: asked, ...unselected } = here?.unselected === undefined
        ? await selectedRocket(reader, here?.scope ?? params)
        : { unselected: here.unselected };
      const node = await reader.problem(params.ref);
      const { snapshot, now } = reader;
      const { state, actions } = snapshot;
      const above = ancestors(state, node.coordinate);
      const { blocking, unvouched } = openChildren(state, node);
      const rows = (nodes: ProblemNode[]): ProblemRow[] =>
        nodes.slice(0, CONTEXT_CHILDREN).map((child) => {
          const { rocket: _rocket, root: _root, summary: _summary, ...row } = problemRow(snapshot, child, now);
          return row;
        });
      const around = surroundings(snapshot, asked, here?.scope?.setBy ?? params.setBy)(node);
      const { governing, selected, related, repositories } = around;
      for (const coordinate of new Set([governing?.coordinate, selected?.coordinate])) {
        const rocket = coordinate && state.rockets.get(coordinate);
        if (rocket) session.feed.warnUnread(rocket, ctx);
      }
      const known = threadIds(actions.get(node.coordinate));
      const talk = page(comments(node, actions).reverse(), CONTEXT_COMMENTS);
      const proposed = page(solutions(node, actions), CONTEXT_SOLUTIONS);
      // What is said below is left out here: the parents are ancestors, the rocket and the code have fields of their own.
      const {
        rocket: _rocket,
        repositories: _repositories,
        pendingClaims: _pendingClaims,
        parents,
        ...problem
      } = problemDetail(snapshot, node, now, { full: params.full, me: me() });
      const near = nearest(above);
      const shownAbove = new Set(above.map((item) => item.problemId));
      const lost = parents?.filter(({ id }) => !shownAbove.has(id)) ?? [];
      const uncut = blocking.length <= CONTEXT_CHILDREN && unvouched.length <= CONTEXT_CHILDREN;
      return {
        ...(here?.match ? { here: here.match } : {}),
        problem: { ...problem, ...(lost.length ? { parents: lost } : {}) },
        startable: startable(snapshot, node, now, me()),
        ...contextNotes(snapshot, node, around, { me: me(), now }),
        ancestors: {
          ...rest(near),
          items: near.items.map((item) => ({
            ...problemRef(snapshot, item.coordinate),
            ...(node.parents.includes(item.coordinate) ? { parent: true as const } : {}),
          })),
        },
        children: {
          total: node.children.length,
          ...(uncut ? {} : { truncated: true as const }),
          open: rows(blocking),
          ...(unvouched.length ? { unvouched: rows(unvouched) } : {}),
          closed: node.children.length - blocking.length - unvouched.length,
        },
        ...(governing ? { rocket: governing } : {}),
        ...(selected ? { selected } : {}),
        ...unselected,
        ...(related ? { related } : {}),
        repositories: repositories.map((repository) => {
          const announcement = snapshot.repositories.get(repository.coordinate);
          return announcement ? { ...repository, ...repositoryDestinations(announcement) } : repository;
        }),
        ...pendingDto(snapshot, node, now, CONTEXT_CLAIMS),
        solutions: { ...rest(proposed), items: proposed.items.map((solution) => solutionDto(solution, params.full)) },
        comments: {
          ...rest(talk),
          items: talk.items.map((comment): CommentDto =>
            commentDto(comment, known, params.full, CONTEXT_COMMENT_LENGTH)
          ),
        },
        you: standing(snapshot, node, me(), now),
      };
    },

    "problem.claims": async (params, ctx) => {
      const limit = checkLimit(params.limit, LIST_LIMIT);
      const key = params.key === undefined ? requireIdentity(me(), "`claims`") : parseKey(params.key);
      const { snapshot, now } = await Reader.open(session.feed, params, ctx);
      const found = claimsBy(snapshot.state, snapshot.actions, key, now).filter((claim) =>
        params.all || running(claim)
      );
      const { items, ...counts } = page(found, limit);
      return { key: npub(key), ...counts, claims: items.map(myClaim(snapshot, params)) };
    },
  };
}

function rest<T>({ items: _items, ...counts }: { items: T[]; total: number; truncated?: true }) {
  return counts;
}
