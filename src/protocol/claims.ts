/** Workflow events: comments, best-effort claims and proposed solutions. */
import type { ProblemRevision, ProblemStatus } from "./problem.ts";
import { mayRevise } from "./authority.ts";
import { descendants, type ProblemNode, type ProblemState } from "./state.ts";
import { compareText } from "./types.ts";
import type { ActionIndex, ProblemAction } from "./actions.ts";
export { type ActionIndex, indexActions, parseAction, type ProblemAction } from "./actions.ts";

/** A claim lasts 24 hours from its own `created_at`. */
export const CLAIM_SECONDS = 86_400;

/** Statuses open to claims when there is no current holder. */
export const claimableStatus = (status: ProblemStatus): boolean =>
  status === "open" || status === "patched" || status === "claimed";

/** Claims survive ordinary edits. Keep the time of a known status change even if the target was pruned. */
function claimLineage(node: ProblemNode, head: ProblemRevision) {
  const lineage = new Set<string>();
  const pending = [head];
  let since = 0;
  for (const revision of pending) {
    if (lineage.has(revision.id)) continue;
    lineage.add(revision.id);
    if (revision.status === "patched" || revision.status === "rfm") {
      since = revision.createdAt;
      break;
    }
    for (const previous of revision.previousIds) {
      const parent = node.trusted.get(previous);
      if (!parent) continue;
      if (parent.status !== head.status || parent.claim?.eventId !== head.claim?.eventId) {
        since = Math.max(since, revision.createdAt);
      } else pending.push(parent);
    }
  }
  return { lineage, since };
}

const byClaimOrder = (a: ProblemAction, b: ProblemAction) => a.createdAt - b.createdAt || compareText(a.id, b.id);

const hasRunOut = (claim: ProblemAction, now: number) => claim.createdAt + CLAIM_SECONDS <= now;

/** Claims on the head's lineage that `keep` lets through, in winning order. */
function claimsOnHead(
  node: ProblemNode,
  actions: ActionIndex,
  keep: (claim: ProblemAction) => boolean,
): ProblemAction[] {
  const { head } = node;
  if (!head || (!claimableStatus(head.status) && head.status !== "rfm")) return [];
  const claims = (actions.get(node.coordinate) ?? []).filter((action) => action.type === "claim" && keep(action));
  if (!claims.length) return [];
  const { lineage, since } = claimLineage(node, head);
  // An unavailable revision is different from one held but known to be untrusted.
  const held = new Set(node.revisions.map(({ id }) => id));
  return claims.filter((claim) => {
    if (node.withdrawals?.get(claim.id)?.author === claim.author || claim.createdAt < since) return false;
    const id = claim.references[0]!;
    const target = node.trusted.get(id);
    return target ? lineage.has(id) && claim.createdAt >= target.createdAt : !held.has(id);
  }).sort(byClaimOrder);
}

/** Unexpired claims on the head's lineage, in winning order. For an `rfm` problem these are requests. */
const liveClaims = (node: ProblemNode, actions: ActionIndex, now: number): ProblemAction[] =>
  claimsOnHead(node, actions, (claim) => !hasRunOut(claim, now) && claim.createdAt <= now);

/** Claims on the problem as it stands whose 24 hours are over, oldest first. */
export const expiredClaims = (node: ProblemNode, actions: ActionIndex, now: number): ProblemAction[] =>
  claimsOnHead(node, actions, (claim) => hasRunOut(claim, now));

export interface EffectiveClaim {
  /** `acknowledged` is recorded by the head revision; `best-effort` rests on the claim event alone. */
  type: "acknowledged" | "best-effort";
  eventId: string;
  claimant: string;
  /** Unknown when an acknowledged claim's event is not held. */
  claimedAt?: number;
  expiresAt?: number;
  /** An expired acknowledgement remains visible until replaced, but never blocks work. */
  expired: boolean;
}

const bestEffort = ({ id, author, createdAt }: ProblemAction): InterruptedClaim => ({
  type: "best-effort",
  eventId: id,
  claimant: author,
  claimedAt: createdAt,
  expiresAt: createdAt + CLAIM_SECONDS,
  expired: false,
});

/** Ratification gives a claim priority but never resets its clock. Missing is not withdrawn. */
function acknowledged(node: ProblemNode, actions: ActionIndex, now: number): EffectiveClaim | undefined {
  const { head } = node;
  if (head?.status !== "claimed" || !head.claim) return undefined;
  const { eventId, claimant } = head.claim;
  if (node.withdrawals?.get(eventId)?.author === claimant) return undefined;
  const event = actions.get(node.coordinate)?.find((action) => action.id === eventId);
  const recorded = { type: "acknowledged", eventId, claimant } as const;
  if (!event) return { ...recorded, expired: false };
  if (event.type !== "claim" || event.author !== claimant || event.createdAt > now) return undefined;
  const target = node.revisions.find(({ id }) => id === event.references[0]);
  if (target && (!node.trusted.has(target.id) || target.createdAt > event.createdAt)) return undefined;
  return {
    ...recorded,
    claimedAt: event.createdAt,
    expiresAt: event.createdAt + CLAIM_SECONDS,
    expired: hasRunOut(event, now),
  };
}

/** A new claim can take over after a recorded claim ends, even before a maintainer reopens the problem. */
export function effectiveClaim(node: ProblemNode, actions: ActionIndex, now: number): EffectiveClaim | undefined {
  const { head } = node;
  if (!head || !claimableStatus(head.status)) return undefined;
  const recorded = acknowledged(node, actions, now);
  if (recorded && !recorded.expired) return recorded;
  const release = recorded?.expiresAt ??
    (head.status === "claimed" && head.claim ? node.withdrawals?.get(head.claim.eventId)?.createdAt : undefined);
  const winner = liveClaims(node, actions, now).find((claim) => release === undefined || claim.createdAt >= release);
  return winner ? bestEffort(winner) : recorded;
}

/** A claim that a recorded solution interrupted. Its event is held. */
export type InterruptedClaim = EffectiveClaim & { claimedAt: number; expiresAt: number };

/**
 * The claims that may have run when a maintainer recorded the solution on a `patched` head and still would by their own
 * 24 hours: one of them gets the problem back when the solution is declined by returning it to `claimed`. A single one
 * if it was acknowledged. Otherwise every best-effort claim on that revision, in winning order: anybody can still
 * publish one with an earlier date, so which of them really ran is for a person to say. None when an event is not held,
 * since it may have been withdrawn, nor a mere request on an `rfm` problem.
 */
export function interruptedClaims(node: ProblemNode, actions: ActionIndex, now: number): InterruptedClaim[] {
  const seen = new Set<string>();
  let patched = node.head;
  let before = patched;
  while (before?.status === "patched" && !seen.has(before.id)) {
    seen.add(before.id);
    patched = before;
    before = node.trusted.get(before.previousIds[0] ?? "");
  }
  if (!seen.size || !patched || !before || before.status === "patched" || before.status === "rfm") return [];
  const earlier = { ...node, head: before };
  const first = effectiveClaim(earlier, actions, now);
  if (first?.type === "acknowledged") {
    const { claimedAt, expiresAt, expired } = first;
    if (claimedAt === undefined || expiresAt === undefined || expired) return [];
    return [{ ...first, claimedAt, expiresAt }];
  }
  // Made afterwards against the old revision, it interrupted nothing.
  const { createdAt } = patched;
  return liveClaims(earlier, actions, now).filter((claim) => claim.createdAt <= createdAt).map(bestEffort);
}

/** Unexpired claims waiting for a maintainer of an `rfm` problem to acknowledge one, in winning order. */
export const pendingClaims = (node: ProblemNode, actions: ActionIndex, now: number): ProblemAction[] =>
  node.head?.status === "rfm" ? liveClaims(node, actions, now) : [];

export type ClaimState =
  /** The winning unexpired claim. */
  | "active"
  /** Recorded by the current `claimed` revision. */
  | "acknowledged"
  /** A request on an `rfm` problem, waiting for a maintainer. */
  | "pending"
  /** An earlier claim wins. */
  | "outcompeted"
  /** More than 24 hours old. */
  | "expired"
  /** The problem has since changed status, or the claim was made against another branch. */
  | "superseded"
  /** The problem has no single current revision. */
  | "unresolved"
  /** Dated in the future. */
  | "not-yet-valid";

export interface ClaimReport {
  eventId: string;
  coordinate: string;
  state: ClaimState;
  claimedAt: number;
  expiresAt: number;
  /** Claim that currently wins, when there is one. */
  winner?: { eventId: string; claimant: string };
}

/** Every claim one key has made on held problems, newest first, judged against all competing claims. */
export function claimsBy(state: ProblemState, actions: ActionIndex, pubkey: string, now: number): ClaimReport[] {
  const reports: ClaimReport[] = [];
  for (const [coordinate, list] of actions) {
    const mine = list.filter((action) => action.type === "claim" && action.author === pubkey);
    const node = state.problems.get(coordinate);
    if (!mine.length || !node) continue;
    const { head } = node;
    const live = new Set(liveClaims(node, actions, now).map((claim) => claim.id));
    const winner = effectiveClaim(node, actions, now);
    for (const claim of mine) {
      const recorded = winner?.type === "acknowledged" && winner.eventId === claim.id;
      let result: ClaimState;
      if (!head) result = "unresolved";
      else if (claim.createdAt + CLAIM_SECONDS <= now) result = "expired";
      else if (claim.createdAt > now) result = "not-yet-valid";
      else if (recorded) result = "acknowledged";
      else if (!live.has(claim.id)) result = "superseded";
      else if (head.status === "rfm") result = "pending";
      else result = winner?.eventId === claim.id ? "active" : "outcompeted";
      reports.push({
        eventId: claim.id,
        coordinate,
        state: result,
        claimedAt: claim.createdAt,
        expiresAt: claim.createdAt + CLAIM_SECONDS,
        ...(winner && !winner.expired ? { winner: { eventId: winner.eventId, claimant: winner.claimant } } : {}),
      });
    }
  }
  return reports.sort((a, b) => b.claimedAt - a.claimedAt || compareText(a.eventId, b.eventId));
}

export interface Solution {
  eventId: string;
  author: string;
  createdAt: number;
  /** Proof as published. Untrusted text. */
  content: string;
  links: string[];
  /** Problem revision the solution was written against, when it is held and trusted. */
  revisionId?: string;
  /** Recorded in a `patch` tag on the head. On a closed problem this means the solution was accepted. */
  recorded: boolean;
  /** Recorded once, after which a maintainer returned the problem to an unfinished status. */
  declined: boolean;
}

const isFinished = ({ status }: ProblemRevision) => status === "patched" || status === "closed";
const patchKey = ({ eventId, author }: { eventId: string; author: string }) => `${eventId}:${author}`;

/**
 * Solutions that were declined, as `<event ID>:<author>`: a trusted revision recorded them with status patched or
 * closed, and a later one, up to the current head, returned the problem to an unfinished status without them. Follows
 * what each revision was built on, back from the head. Where that is not held or not trusted it ends, so what cannot
 * be told counts as not declined. Of tied heads all have to agree.
 */
export function declinedSolutions(node: ProblemNode): ReadonlySet<string> {
  if (node.head) return declinedBefore(node, node.head);
  const [first, ...others] = node.candidates;
  if (!first || !node.candidates.every(({ id }) => node.trusted.has(id))) return new Set();
  let declined = declinedBefore(node, first);
  for (const head of others) {
    if (!declined.size) break;
    const here = declinedBefore(node, head);
    declined = new Set([...declined].filter((key) => here.has(key)));
  }
  return declined;
}

function declinedBefore(node: ProblemNode, head: ProblemRevision): ReadonlySet<string> {
  const declined = new Set<string>();
  const judged = new Set<string>();
  const seen = new Set<string>();
  const unfinished: ReadonlySet<string>[] = [];
  let revision: ProblemRevision | undefined = head;
  while (revision && !seen.has(revision.id)) {
    seen.add(revision.id);
    const named = new Set(revision.patches.map(patchKey));
    if (!isFinished(revision)) unfinished.push(named);
    else {
      // The last time it was recorded decides.
      for (const key of named) {
        if (judged.has(key)) continue;
        judged.add(key);
        if (unfinished.some((later) => !later.has(key))) declined.add(key);
      }
    }
    // A revision that settles a tie names the one it was built on first.
    const [previous]: string[] = revision.previousIds;
    revision = previous === undefined ? undefined : node.trusted.get(previous);
  }
  return declined;
}

/** Proposed solutions that no maintainer has declined, newest first: those that wait for a decision. */
export const waitingSolutions = (node: ProblemNode, actions: ActionIndex): Solution[] =>
  solutions(node, actions).filter(({ declined }) => !declined);

/** Proposed solutions for a problem, newest first. */
export function solutions(node: ProblemNode, actions: ActionIndex): Solution[] {
  const proposed = (actions.get(node.coordinate) ?? []).filter((action) => action.type === "patched");
  if (!proposed.length) return [];
  const declined = declinedSolutions(node);
  return proposed.map((action) => {
    const revisionId = action.references.find((id) => node.trusted.has(id));
    return {
      eventId: action.id,
      author: action.author,
      createdAt: action.createdAt,
      content: action.event.content,
      links: action.links,
      ...(revisionId ? { revisionId } : {}),
      recorded: node.head?.patches.some((patch) => patch.eventId === action.id && patch.author === action.author) ??
        false,
      declined: declined.has(patchKey({ eventId: action.id, author: action.author })),
    };
  }).reverse();
}

/** Discussion on a problem, oldest first, without claims and solutions. */
export const comments = (node: ProblemNode, actions: ActionIndex): ProblemAction[] =>
  (actions.get(node.coordinate) ?? []).filter((action) => action.type === "comment");

export interface OpenChildren {
  /** Children that split the problem: work should happen there instead. */
  blocking: ProblemNode[];
  /** Added by keys with no say over the parent, or unproven. Worth showing, but they change nothing. */
  unvouched: ProblemNode[];
}

/**
 * Whether a child counts as a part of its parent: anyone can publish a problem under anyone else's, so its owner, or
 * the author of its current revision, has to be one who may revise the parent.
 */
export function isVouchedChild(state: ProblemState, parent: ProblemNode, child: ProblemNode): boolean {
  const { resolution, head, owner, candidates, coordinate } = child;
  const proven = resolution.state === "unresolved" || resolution.verified;
  const authors = [owner, ...(head ? [head] : candidates).map((revision) => revision.author)];
  return proven && authors.some((key) => mayRevise(state, parent, key, coordinate));
}

/** Children that are neither closed nor deleted. Only a vouched one takes its parent off the work list. */
export function openChildren(state: ProblemState, node: ProblemNode): OpenChildren {
  const result: OpenChildren = { blocking: [], unvouched: [] };
  for (const coordinate of node.children) {
    const child = state.problems.get(coordinate)!;
    if (child.head?.status === "closed" || child.deletion) continue;
    result[isVouchedChild(state, node, child) ? "blocking" : "unvouched"].push(child);
  }
  return result;
}

export interface ActionableProblem {
  node: ProblemNode;
  /** Links from the root, by the shortest path. */
  depth: number;
  /** Proposed solutions already waiting on it. Declined ones do not count. */
  solutions: number;
  /** Open children added by keys with no say over this problem. */
  unvouched: ProblemNode[];
}

/** What the work list is ordered by, what counts most first. Below zero, `a` goes before `b`. */
const RANKING = {
  /** Those without a proposed solution first. */
  solutions: (a: ActionableProblem, b: ActionableProblem) => Number(a.solutions > 0) - Number(b.solutions > 0),
  /** The deeper, the more specific. */
  depth: (a: ActionableProblem, b: ActionableProblem) => b.depth - a.depth,
  /** The oldest first. */
  age: (a: ActionableProblem, b: ActionableProblem) => (a.node.createdAt ?? 0) - (b.node.createdAt ?? 0),
  id: (a: ActionableProblem, b: ActionableProblem) => compareText(a.node.coordinate, b.node.coordinate),
};

export type RankCriterion = keyof typeof RANKING;

/** Which of two problems goes first on the work list, and the first criterion that tells them apart. */
export function compareWork(a: ActionableProblem, b: ActionableProblem): { order: number; by: RankCriterion } {
  for (const by of Object.keys(RANKING) as RankCriterion[]) {
    const order = RANKING[by](a, b);
    if (order) return { order, by };
  }
  return { order: 0, by: "id" };
}

/** Problems anyone could start now, best first: a verified, claimable leaf below the root with no live claim. */
export function actionable(
  state: ProblemState,
  actions: ActionIndex,
  now: number,
  root?: string,
): ActionableProblem[] {
  const found = new Map<string, ActionableProblem>();
  for (const from of root ? [root] : state.roots) {
    const depths = new Map([[from, 0]]);
    // Nearest first, so a parent's depth is always known before its children's.
    for (const node of descendants(state, from)) {
      const depth = node.parents.reduce((least, parent) => Math.min(least, depths.get(parent) ?? least), Infinity) + 1;
      depths.set(node.coordinate, depth);
      const { head, resolution } = node;
      if (!head || resolution.state !== "resolved" || !resolution.verified || !claimableStatus(head.status)) continue;
      if (node.deletion || node.warnings.includes("cycle")) continue;
      const holder = effectiveClaim(node, actions, now);
      if (holder && !holder.expired) continue;
      const { blocking, unvouched } = openChildren(state, node);
      if (blocking.length) continue;
      found.set(node.coordinate, { node, depth, solutions: waitingSolutions(node, actions).length, unvouched });
    }
  }
  return [...found.values()].sort((a, b) => compareWork(a, b).order);
}
