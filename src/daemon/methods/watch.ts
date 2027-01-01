import {
  audit,
  concat,
  concatMap,
  defer,
  filter,
  firstValueFrom,
  lastValueFrom,
  map,
  mergeScan,
  of,
  retry,
  takeUntil,
  tap,
  timer,
} from "rxjs";
import {
  ancestorOwners,
  CLAIM_SECONDS,
  descendants,
  effectiveClaim,
  type NostrEvent,
  parseMeritVote,
  pendingClaims,
  PROBLEM_KIND,
  type ProblemAction,
  type ProblemNode,
  type Rocket,
  ROCKET_KIND,
  rocketHistory,
  votepower,
} from "../../protocol/mod.ts";
import { CliError } from "../../rpc/errors.ts";
import { aborted$, unixNow } from "../../reactive.ts";
import { WATCH_TYPES, type WatchEvent, type WatchParams, type WatchReason, type WatchType } from "../../rpc/types.ts";
import { changedFields, cut, lineage, meritRow, npub, problemRef, rocketRow } from "../dto.ts";
import type { Handlers } from "../main.ts";
import { Reader, requireIdentity } from "../resolve.ts";
import type { SessionAccess } from "../session.ts";
import type { Snapshot } from "../view.ts";

/** Events dated up to this many seconds before the watch began still count as news when they arrive during it. */
const LATE = 600;
/** How soon (ms) relays are tried again when none answered. */
const RETRY = 2_000;
const CONTENT = 1_000;
/** How long (ms) other news waits for revisions to compare with. */
const LOOKUP = 1_500;
/** Most events that `latest` gives. */
const MAX_LATEST = 1_000;

type Happening = Exclude<WatchEvent, { type: "ready" }>;

/** What a watch looks at, resolved once. */
interface Target {
  /** Top of the watched tree. */
  top?: string;
  /** Exactly one problem. */
  problem?: string;
  /** Coordinate of the only rocket whose merits and state are watched. */
  rocket?: string;
}

/** What a watch has told so far, and what the latest state adds. */
interface Telling {
  readonly told: ReadonlySet<string>;
  readonly news: readonly WatchEvent[];
}

/**
 * Finds what happened by comparing the protocol state with what was already told. Working from the state rather than
 * from arriving events is what keeps revisions without authority out, and lets one that gains it later be told then.
 */
class Happenings {
  constructor(
    private readonly params: WatchParams,
    private readonly target: Target,
    private readonly me: string | undefined,
  ) {}

  /** The backlog, and what counts as told after it: also anything late that arrived before the watch began. */
  first(snapshot: Snapshot, since: number, now: number): Telling {
    const skipped = new Set(this.params.skip);
    const { latest } = this.params;
    const found = this.find(snapshot, skipped, since, now);
    const news = latest === undefined ? found : found.slice(-latest);
    const late = new Happenings({ self: true }, {}, undefined).find(snapshot, skipped, since - LATE, now)
      .filter((event) => event.at < since);
    return {
      told: new Set([...skipped, ...[...found, ...late].map((event) => event.id)]),
      news: [...news, { type: "ready" }],
    };
  }

  /** What `snapshot` adds. */
  next({ told }: Telling, snapshot: Snapshot, since: number, now: number): Telling {
    const news = this.find(snapshot, told, since - LATE, now);
    return { told: news.length ? new Set([...told, ...news.map((event) => event.id)]) : told, news };
  }

  /**
   * Everything dated from `floor` on that is not in `told`, oldest first. What has the same date is in the order it is
   * found in below: problems before what is said about them, a revision after the one it replaces, a vote after its
   * request. Where nothing says so, IDs decide, so everybody gets the same order.
   */
  find(snapshot: Snapshot, told: ReadonlySet<string>, floor: number, now: number): Happening[] {
    const found: Happening[] = [];
    /** Take a new event if the filters let it pass. What does not pass is judged again next time, at no cost. */
    const offer = (type: WatchType, id: string, at: number, author: string, make: () => Happening | undefined) => {
      if (at < floor || told.has(id)) return;
      if (this.params.types?.length && !this.params.types.includes(type)) return;
      if (author === this.me && !this.params.self) return;
      const event = make();
      if (event) found.push(event);
    };
    for (const node of this.#problems(snapshot).sort((a, b) => a.coordinate < b.coordinate ? -1 : 1)) {
      // Most problems have not changed for months.
      const latest = Math.max(
        node.revisions[0]?.createdAt ?? 0,
        snapshot.actions.get(node.coordinate)?.at(-1)?.createdAt ?? 0,
        node.deletion?.createdAt ?? 0,
      );
      if (latest >= floor) this.#problem(snapshot, node, now, offer);
    }
    this.#merits(snapshot, offer);
    this.#rockets(snapshot, told, floor, offer);
    return found.sort((a, b) => a.at - b.at);
  }

  #problems(snapshot: Snapshot): ProblemNode[] {
    const { problems } = snapshot.state;
    const { problem, top } = this.target;
    if (problem) return [problems.get(problem) ?? []].flat();
    if (!top) return [...problems.values()];
    return [problems.get(top) ?? [], ...descendants(snapshot.state, top)].flat();
  }

  #problem(snapshot: Snapshot, node: ProblemNode, now: number, offer: Offer): void {
    const { actions } = snapshot;
    const problem = () => problemRef(snapshot, node.coordinate);
    const list = actions.get(node.coordinate) ?? [];
    const about = (event: NostrEvent) => this.#why(this.#problemReasons(snapshot, node, list, event));

    const chain = lineage(node).reverse();
    for (const [index, revision] of chain.entries()) {
      const before = chain[index - 1];
      const { previousIds } = revision;
      // Otherwise all that is certain is that something changed.
      const known = before && (!previousIds.length || previousIds.includes(before.id));
      const { id, createdAt: at, author } = revision;
      const base = { id, at, by: npub(author), problem: problem() };
      if (!before) {
        const began = node.genesisId === id;
        offer(began ? "problem" : "revision", id, at, author, () => {
          const why = about(revision.event);
          return why &&
            (began
              ? { type: "problem", ...base, ...why }
              : { type: "revision", ...base, changedUnknown: true, ...why });
        });
        continue;
      }
      const changed = changedFields(before, revision);
      const moved = before.status !== revision.status;
      offer(moved ? "status" : "revision", id, at, author, () => {
        const why = about(revision.event);
        if (!why) return undefined;
        const rest = changed.filter((field) => field !== "status");
        return moved
          ? {
            type: "status",
            ...base,
            from: before.status,
            to: revision.status,
            ...(!known ? { changedUnknown: true } : rest.length ? { changed: rest } : {}),
            ...why,
          }
          : { type: "revision", ...base, ...(known ? { changed } : { changedUnknown: true }), ...why };
      });
    }
    // Two current revisions at once: the status is open to doubt, and nobody can write until that ends.
    if (node.resolution.state === "unresolved" && node.resolution.reason === "tied-heads") {
      const [tied] = node.candidates;
      const last = [...node.trusted.values()].filter((it) => it.createdAt < tied.createdAt)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      offer("status", tied.id, tied.createdAt, tied.author, () => {
        const why = about(tied.event);
        return why && {
          type: "status",
          id: tied.id,
          at: tied.createdAt,
          by: npub(tied.author),
          problem: problem(),
          from: last?.status ?? "missing",
          to: "unresolved",
          ...why,
        };
      });
    }
    const { deletion } = node;
    if (deletion) {
      offer("deleted", deletion.deletionId, deletion.createdAt, deletion.author, () => {
        const why = this.#why(this.#problemReasons(snapshot, node, list));
        return why && {
          type: "deleted",
          id: deletion.deletionId,
          at: deletion.createdAt,
          by: npub(deletion.author),
          problem: problem(),
          ...why,
        };
      });
    }
    for (const action of byDate(list)) {
      const type = action.type === "patched" ? "solution" : action.type;
      offer(type, action.id, action.createdAt, action.author, () => {
        const why = about(action.event);
        if (!why) return undefined;
        const base = { id: action.id, at: action.createdAt, by: npub(action.author), problem: problem() };
        if (type === "claim") {
          const holder = effectiveClaim(node, actions, now);
          const holds = holder?.eventId === action.id && !holder.expired;
          const waits = pendingClaims(node, actions, now).some((claim) => claim.id === action.id);
          return {
            type,
            ...base,
            state: holds ? "active" : waits ? "pending" : "ineffective",
            expiresAt: action.createdAt + CLAIM_SECONDS,
            ...why,
          };
        }
        const { content } = action.event;
        const short = cut(content, CONTENT);
        return {
          type,
          ...base,
          ...(action.links.length ? { links: action.links } : {}),
          content: short,
          ...(short === content ? {} : { truncated: true }),
          ...why,
        };
      });
    }
  }

  #merits(snapshot: Snapshot, offer: Offer): void {
    const { problem, top, rocket: only } = this.target;
    // Merits belong to a rocket, not to a problem or a tree someone picked by its root.
    if (problem || (top && !only)) return;
    const { rockets } = snapshot.state;
    for (const request of byDate(snapshot.requests)) {
      if (only && request.rocket !== only) continue;
      const rocket = rockets.get(request.rocket);
      const votes = (snapshot.votes.get(request.id) ?? []).flatMap((event) => parseMeritVote(event) ?? []);
      const reasons = (): WatchReason[] => {
        const mine: WatchReason[] = [];
        if (rocket?.author === this.me) mine.push("rocket-creator");
        if (request.author === this.me) mine.push("requester");
        if (rocket && this.me && votepower(rocket).get(this.me)) mine.push("voter");
        return mine;
      };
      offer("merit-request", request.id, request.createdAt, request.author, () => {
        const why = this.#why(reasons());
        return why && {
          type: "merit-request",
          id: request.id,
          at: request.createdAt,
          by: npub(request.author),
          request: meritRow(snapshot, request),
          ...why,
        };
      });
      for (const vote of byDate(votes)) {
        if (vote.rocket !== request.rocket) continue;
        offer("merit-vote", vote.id, vote.createdAt, vote.author, () => {
          const why = this.#why(reasons().filter((reason) => reason !== "voter"));
          return why && {
            type: "merit-vote",
            id: vote.id,
            at: vote.createdAt,
            by: npub(vote.author),
            request: meritRow(snapshot, request),
            vote: vote.direction,
            votepower: String((rocket && votepower(rocket).get(vote.author)) ?? 0n),
            ...why,
          };
        });
      }
    }
  }

  #rockets(snapshot: Snapshot, told: ReadonlySet<string>, floor: number, offer: Offer): void {
    const { problem, top, rocket: only } = this.target;
    if (problem || (top && !only)) return;
    for (const rocket of [...snapshot.state.rockets.values()].sort((a, b) => a.coordinate < b.coordinate ? -1 : 1)) {
      if (only && rocket.coordinate !== only) continue;
      // Building every history on every change would be wasted: most rockets have not changed since the watch began.
      if (rocket.createdAt < floor || told.has(rocket.id)) continue;
      const states = rocketHistory(snapshot.rocketEvents, rocket.coordinate).reverse();
      for (const [index, state] of states.entries()) {
        const before = states[index - 1];
        const known = before ? !state.parentId || state.parentId === before.id : !state.parentId;
        offer("rocket", state.id, state.createdAt, state.author, () => {
          const why = this.#why([
            ...(rocket.author === this.me ? ["rocket-creator"] as const : []),
            ...(this.me && rocket.editors.includes(this.me) ? ["editor"] as const : []),
            ...(rocket.merits.some((lot) => lot.owner === this.me) ? ["voter"] as const : []),
          ]);
          const issued = before ? state.issuedMerits - before.issuedMerits : 0n;
          return why && {
            type: "rocket",
            id: state.id,
            at: state.createdAt,
            by: npub(state.author),
            rocket: rocketRow(state),
            ...(known && issued ? { issued: String(issued) } : {}),
            ...(known ? { changed: before ? changedTags(before, state) : [] } : { changedUnknown: true }),
            ...why,
          };
        });
      }
    }
  }

  /** With `--for-me`, nothing passes without a reason. */
  #why(reasons: WatchReason[]): { reasons?: WatchReason[] } | undefined {
    if (!this.params.forMe) return {};
    return reasons.length ? { reasons } : undefined;
  }

  #problemReasons(
    snapshot: Snapshot,
    node: ProblemNode,
    list: readonly ProblemAction[],
    event?: NostrEvent,
  ): WatchReason[] {
    const { me } = this;
    if (!me || !this.params.forMe) return [];
    const reasons: WatchReason[] = [];
    if (node.owner === me) reasons.push("owner");
    if (node.maintainers.includes(me)) reasons.push("maintainer");
    if (node.authority.editors.has(me)) reasons.push("editor");
    if (ancestorOwners(snapshot.state, node.coordinate).includes(me)) reasons.push("ancestor-owner");
    if (list.some((action) => action.author === me && action.type === "claim")) reasons.push("claimant");
    if (list.some((action) => action.author === me && action.type !== "claim")) reasons.push("participant");
    if (event?.tags.some((tag) => tag[0] === "p" && tag[1] === me && tag[3] !== "maintainer")) {
      reasons.push("mentioned");
    }
    return reasons;
  }
}

/** Oldest first, and by ID within a second. */
const byDate = <T extends { createdAt: number; id: string }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

/** The events that `news` cannot be compared with because they are not held. */
function predecessors({ held }: Snapshot, news: readonly WatchEvent[]): string[] {
  const ids = news.flatMap((event) => {
    if (!("changedUnknown" in event) || !event.changedUnknown) return [];
    const { tags } = held.problems.get(event.id) ?? { tags: [] };
    return tags.flatMap(([name, id, , marker]) => name === "parent" || marker === "previous" ? id : []);
  });
  return [...new Set(ids)].filter((id) => /^[0-9a-f]{64}$/.test(id) && !held.problems.has(id));
}

type Offer = (type: WatchType, id: string, at: number, author: string, make: () => Happening | undefined) => void;

/** Names of the tags that differ between two rocket states, without those that change every time. */
function changedTags(before: Rocket, after: Rocket): string[] {
  const group = (rocket: Rocket) => {
    const tags = new Map<string, string[]>();
    for (const tag of rocket.event.tags) {
      const name = tag[0] === "p" && tag[3] === "editor" ? "editors" : tag[0];
      tags.set(name, [...(tags.get(name) ?? []), JSON.stringify(tag)]);
    }
    return tags;
  };
  const [old, now] = [group(before), group(after)];
  return [...new Set([...old.keys(), ...now.keys()])]
    .filter((name) => !["parent", "ignition", "bitcoin", "d", "proof_full"].includes(name))
    .filter((name) => (old.get(name) ?? []).sort().join() !== (now.get(name) ?? []).sort().join());
}

export function watchHandlers(session: SessionAccess): Handlers {
  return {
    "watch": async (params, ctx) => {
      const unknown = params.types?.find((type) => !WATCH_TYPES.includes(type));
      if (unknown !== undefined) {
        throw new CliError("BAD_REQUEST", `Unknown event type "${unknown}"`, `Types: ${WATCH_TYPES.join(", ")}`);
      }
      const { feed } = session;
      const gone$ = aborted$(ctx.signal);
      // A remote signer may take a while to say who it signs as.
      const me = params.forMe
        ? requireIdentity(
          await firstValueFrom(session.pubkey$.pipe(takeUntil(gone$)), { defaultValue: undefined }),
          "--for-me",
        )
        : session.signerStatus().pubkey;
      const { latest } = params;
      if (latest !== undefined && !(Number.isInteger(latest) && latest >= 1 && latest <= MAX_LATEST)) {
        throw new CliError("BAD_REQUEST", `latest must be a whole number from 1 to ${MAX_LATEST}`);
      }
      const start = unixNow() - 2;
      const since = params.since ?? (latest === undefined ? start : 0);
      // Of what came before the newest ones nothing is told, however late it arrives.
      const liveSince = latest === undefined ? since : Math.max(since, start);
      const warnings = {
        signal: ctx.signal,
        progress: ctx.progress,
        // A stream has no result to attach a warning to until it ends.
        warn: ctx.progress,
      };
      /** Predecessors that were asked for by ID. */
      const asked = new Set<string>();
      const opened$ = defer(async () => {
        // The first look must include what relays hold now, or the backlog would end too early.
        const refresh = !params.offline && !await feed.loaded();
        const reader = await Reader.open(feed, refresh ? { ...params, refresh } : params, warnings);
        const scope = await reader.scope(params);
        const target: Target = {
          top: scope.top,
          rocket: scope.rocket?.coordinate,
          problem: params.problem === undefined ? undefined : (await reader.problem(params.problem)).coordinate,
        };
        const happenings = new Happenings(params, target, me);
        /** The same snapshot, or a later one that has what `news` was missing for comparison, if some relay has it. */
        const complete = async (snapshot: Snapshot, news: readonly WatchEvent[]): Promise<Snapshot> => {
          const ids = params.offline ? [] : predecessors(snapshot, news).filter((id) => !asked.has(id)).slice(0, 500);
          if (!ids.length) return snapshot;
          for (const id of ids) asked.add(id);
          await feed.find({ ids, kinds: [PROBLEM_KIND, ROCKET_KIND] }, [], LOOKUP);
          return reader.choose(await feed.current());
        };
        const first = await complete(
          reader.snapshot,
          happenings.first(reader.snapshot, since, unixNow()).news,
        );
        return { reader, first, happenings, complete };
      }).pipe(
        retry({
          delay: (error) => {
            if (!(error instanceof CliError) || error.code !== "RELAYS_UNAVAILABLE" || params.offline) throw error;
            // Somebody waits for what is there, not for what may come.
            if (latest !== undefined) throw error;
            ctx.progress(`${error.message}; still trying`);
            return timer(RETRY);
          },
        }),
      );
      const news$ = opened$.pipe(
        concatMap(({ reader, first, happenings, complete }) => {
          // Events of one second come one by one, so it is told when it is over, in order.
          const settled$ = feed.snapshots$.pipe(audit(() => timer(1_050 - Date.now() % 1_000)));
          return concat(of(first), settled$.pipe(map((snapshot) => reader.choose(snapshot)))).pipe(
            mergeScan(
              async (telling: Telling | undefined, snapshot): Promise<Telling> => {
                const now = unixNow();
                if (!telling) return happenings.first(snapshot, since, now);
                const next = happenings.next(telling, snapshot, liveSince, now);
                const later = await complete(snapshot, next.news);
                return later === snapshot ? next : happenings.next(telling, later, liveSince, now);
              },
              undefined,
              1,
            ),
          );
        }),
        concatMap((telling) => telling!.news),
        // Whose events are left out, and what concerns them, depends on the signer: the client starts over with the
        // new one.
        takeUntil(session.pubkey$.pipe(filter((pubkey) => pubkey !== me))),
        takeUntil(gone$),
      );
      return await lastValueFrom(news$.pipe(tap(ctx.emit), map(() => null)), { defaultValue: null });
    },
  };
}
