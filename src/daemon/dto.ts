/** Protocol state as the JSON-safe shapes clients get. Keys become npubs, bigints decimal strings, long text is cut. */
import { naddrEncode } from "applesauce-core/helpers/pointers";
import {
  ancestorOwners,
  ancestors,
  comments,
  type EffectiveClaim,
  effectiveClaim,
  type InterruptedClaim,
  interruptedClaims,
  isTied,
  type MeritRequest,
  openChildren,
  pendingClaims,
  type Permission,
  permissions,
  PROBLEM_KIND,
  type ProblemAction,
  type ProblemNode,
  type ProblemRevision,
  type ProblemStatus,
  type ProblemWarning,
  type Reference,
  reheaded,
  type Rocket,
  type Solution,
  solutions,
  tallyVotes,
  votepower,
  waitingSolutions,
} from "../protocol/mod.ts";
import type {
  Affected,
  CandidateDto,
  ClaimDto,
  CommentDto,
  MeritRow,
  ProblemDetail,
  ProblemRef,
  ProblemRow,
  ReferenceDto,
  Review,
  RevisionDto,
  RocketRow,
  SolutionDto,
  Standing,
  WhoMay,
} from "../rpc/types.ts";
import { affectedChange } from "../rpc/affected.ts";
import { toNpub } from "../signer.ts";
import type { Snapshot } from "./view.ts";

const TITLE = 200;
const SUMMARY = 160;
/**
 * Longest description shown without `--full`. Acceptance criteria tend to come last, so this only stops abuse: the
 * longest of the 120 in use when it was chosen had 14,600 characters.
 */
const BODY = 20_000;
/** Longest comment or solution shown without `--full`. There may be many of them. */
const ENTRY = 1_000;
/** Longest text shown of a tied revision, from shortly before where it differs. */
const EXCERPT = 300;

export const npub = (pubkey: string): string => toNpub(pubkey) ?? pubkey;
export const isoTime = (seconds: number): string => new Date(seconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");

/** Cut text at `length`, without leaving half a character. */
export function cut(text: string, length: number): string {
  if (text.length <= length) return text;
  return `${text.slice(0, length - 1).replace(/[\ud800-\udbff]$/, "").trimEnd()}…`;
}

export const oneLine = (text: string, length: number): string =>
  cut(text.slice(0, length * 4).replace(/\s+/g, " ").trim(), length);

/** A body and, when it was cut, a mark saying so. */
function body(text: string, full: boolean | undefined, length = BODY): { content: string; truncated?: true } {
  return full || text.length <= length ? { content: text } : { content: cut(text, length), truncated: true };
}

/** Rows up to `limit` (0 for all), and how many there were. */
export function page<T>(items: readonly T[], limit: number): { items: T[]; total: number; truncated?: true } {
  const shown = limit > 0 ? items.slice(0, limit) : [...items];
  return { items: shown, total: items.length, ...(shown.length < items.length ? { truncated: true } : {}) };
}

const shown = (node: ProblemNode): ProblemRevision | undefined => node.head ?? node.candidates[0] ?? node.revisions[0];
export const statusOf = (node: ProblemNode): string => node.head?.status ?? "unresolved";

/** The ID in a problem's coordinate. Every command takes it. */
export const problemId = (coordinate: string): string => coordinate.slice(coordinate.lastIndexOf(":") + 1);

export function problemRef(snapshot: Snapshot, coordinate: string): ProblemRef {
  const node = snapshot.state.problems.get(coordinate);
  return {
    id: problemId(coordinate),
    title: node ? oneLine(shown(node)?.title ?? "", TITLE) : "",
    status: node ? statusOf(node) : "missing",
  };
}

export const claimDto = (claim: EffectiveClaim): ClaimDto => ({
  id: claim.eventId,
  by: npub(claim.claimant),
  ...(claim.claimedAt === undefined ? {} : { at: claim.claimedAt, expiresAt: claim.expiresAt! }),
  ...(claim.type === "acknowledged" ? { acknowledged: true } : {}),
  ...(claim.expired ? { expired: true } : {}),
});

export const UNRESOLVED = {
  "tied-heads": "competing revisions share the newest timestamp",
  "no-trusted-revision": "no revision found is signed by anyone with authority over it",
  "deleted": "every revision was deleted by its author",
};

/** Whether a key has the problem and may work on it: its claim won, or a maintainer recorded it, and it still runs. */
const holds = (snapshot: Snapshot, node: ProblemNode, now: number, key: string | undefined): boolean => {
  const claim = effectiveClaim(node, snapshot.actions, now);
  return claim !== undefined && claim.claimant === key && !claim.expired;
};

/** Whether `me` can work on a problem now: anybody can when nothing is in the way, and so can who holds it. */
export const startable = (snapshot: Snapshot, node: ProblemNode, now: number, me: string | undefined): boolean =>
  (node.head?.status === "open" || holds(snapshot, node, now, me)) && !blockers(snapshot, node, now, me).length;

/** Why nobody, or not `me`, can start on a problem, beyond a status that says so itself. */
export function blockers(snapshot: Snapshot, node: ProblemNode, now: number, me?: string): string[] {
  const { state, actions } = snapshot;
  const { resolution, head } = node;
  if (resolution.state === "unresolved") return [`unresolved: ${UNRESOLVED[resolution.reason]}`];
  const reasons: string[] = [];
  if (!resolution.verified) reasons.push("unverified: no event signed by its owner was found");
  if (node.deletion) reasons.push("deleted by its owner");
  if (head?.status !== "open" && head?.status !== "rfm") return reasons;
  if (node.isRoot) reasons.push("it is the top of its tree; work happens below it");
  else if (!ancestors(state, node.coordinate).some((above) => above.coordinate === node.root)) {
    reasons.push("no known chain of parents connects it to its tree");
  }
  if (node.warnings.includes("cycle")) reasons.push("its parent links form a loop");
  const claim = effectiveClaim(node, actions, now);
  if (claim && !holds(snapshot, node, now, me)) {
    const until = claim.expired
      ? "the claim ran out, but a maintainer must reopen it"
      : claim.expiresAt
      ? `until ${isoTime(claim.expiresAt)}`
      : "recorded by a maintainer";
    reasons.push(`claimed by ${npub(claim.claimant)} (${until})`);
  }
  const { blocking } = openChildren(state, node);
  if (blocking.length) {
    reasons.push(`split into ${blocking.length} open ${blocking.length === 1 ? "child" : "children"}`);
  }
  if (head.status === "rfm") reasons.push("rfm: a claim is only a request until a maintainer acknowledges it");
  return reasons;
}

/** What a maintainer has to decide about a problem: claims on an `rfm` one, and solutions, which leave its status. */
export function reviews(snapshot: Snapshot, node: ProblemNode, now: number): Review[] {
  if (node.deletion || statusOf(node) === "closed") return [];
  return [
    ...(pendingClaims(node, snapshot.actions, now).length ? ["claim" as const] : []),
    ...(waitingSolutions(node, snapshot.actions).length ? ["solution" as const] : []),
  ];
}

/** Claims that wait for a maintainer, in the order they win. */
export function pendingDto(snapshot: Snapshot, node: ProblemNode, now: number, limit: number) {
  const { items, ...counts } = page(pendingClaims(node, snapshot.actions, now), limit);
  if (!counts.total) return {};
  return {
    pendingClaims: {
      ...counts,
      items: items.map((claim): ClaimDto => ({ id: claim.id, by: npub(claim.author), at: claim.createdAt })),
    },
  };
}

export function problemRow(snapshot: Snapshot, node: ProblemNode, now: number, me?: string): ProblemRow {
  const head = shown(node);
  const ref = problemRef(snapshot, node.coordinate);
  const summary = oneLine(head?.summary ?? head?.description ?? "", SUMMARY);
  const claim = effectiveClaim(node, snapshot.actions, now);
  const proposed = waitingSolutions(node, snapshot.actions).length;
  const said = comments(node, snapshot.actions).length;
  const blocked = blockers(snapshot, node, now, me);
  return {
    ...ref,
    ...(summary && summary !== ref.title ? { summary } : {}),
    ...(node.authority.rocket ? { rocket: node.authority.rocket } : {}),
    ...(node.root && !node.isRoot ? { root: problemId(node.root) } : {}),
    ...(node.head ? { updatedAt: node.head.createdAt } : {}),
    ...(claim ? { claim: claimDto(claim) } : {}),
    ...pendingDto(snapshot, node, now, 1),
    ...some("review", reviews(snapshot, node, now)),
    ...(proposed ? { solutions: proposed } : {}),
    ...(said ? { comments: said } : {}),
    ...(blocked.length ? { blocked } : {}),
    ...(node.resolution.state === "resolved" && !node.resolution.verified ? { unverified: true } : {}),
    ...(node.deletion ? { deleted: true } : {}),
  };
}

const WARNINGS: Record<string, string> = {
  "cycle": "Its parent links form a loop.",
  "root-has-parents": "It is the top of a tree but names parents; they are ignored.",
  "genesis-not-held": "Its first event was not found, so its creation date and author may be wrong.",
  "stand-in-genesis": "Its first event was not found; a later one by its owner stands in for it.",
  "maintainer-list-altered": "Someone other than the owner changed the maintainer list. That has no effect.",
  "identity-altered": "A revision names another tree or first event than the owner's. That has no effect.",
  "future-revision": "A revision is dated in the future and has no effect yet.",
};
export const warningText = (warning: ProblemWarning): string => WARNINGS[warning] ?? warning.replaceAll("-", " ");

export const references = (items: readonly Reference[]): ReferenceDto[] =>
  items.map(({ coordinate, relay }) => ({ coordinate, ...(relay ? { relay } : {}) }));

const some = <K extends string, T>(key: K, items: readonly T[]): { [P in K]?: T[] } =>
  (items.length ? { [key]: [...items] } : {}) as { [P in K]?: T[] };

export function problemDetail(
  snapshot: Snapshot,
  node: ProblemNode,
  now: number,
  { full, me }: { full?: boolean; me?: string },
): ProblemDetail {
  const head = shown(node);
  const { resolution, authority } = node;
  const text = body(head?.description ?? "", full);
  const { id, summary, solutions: _solutions, comments: _comments, ...row } = problemRow(snapshot, node, now, me);
  // Without a summary of its own the row shows the start of the description, which is here in full.
  const [opening] = (head?.description ?? "").split(/\n\s*\n/);
  const own = head?.summary && summary && opening.trim() !== head.summary ? { summary: head.summary } : {};
  return {
    id,
    coordinate: node.coordinate,
    ...row,
    ...own,
    ...(node.head ? { revision: node.head.id, revisedBy: npub(node.head.author) } : {}),
    ...(text.content ? { description: text.content } : {}),
    ...(text.truncated
      ? { descriptionTruncated: true, descriptionRest: `nostrocket problem show ${id} --full --json` }
      : {}),
    owner: npub(node.owner),
    ...some("maintainers", node.maintainers.map(npub)),
    ...(authority.kind === "editors" && !node.isRoot ? { editors: [...authority.editors].map(npub) } : {}),
    ...(node.createdAt ? { createdAt: node.createdAt } : {}),
    revisions: node.revisions.length,
    ...some("parents", node.parents.map((parent) => problemRef(snapshot, parent))),
    ...some("repositories", references(head?.repositories ?? [])),
    ...(resolution.state === "unresolved"
      ? {
        unresolved: UNRESOLVED[resolution.reason],
        candidates: candidates(node, full),
      }
      : {}),
    ...some("warnings", node.warnings.map(warningText)),
    ...some("competingRockets", authority.competing),
  };
}

/** A comment, cut to size. */
export function commentDto(
  action: ProblemAction,
  known: ReadonlySet<string>,
  full?: boolean,
  length = ENTRY,
): CommentDto {
  const replyTo = action.references.find((id) => id !== action.id && known.has(id));
  return {
    id: action.id,
    by: npub(action.author),
    at: action.createdAt,
    ...body(action.event.content, full, length),
    ...(replyTo ? { replyTo } : {}),
  };
}

export const solutionDto = (solution: Solution, full?: boolean): SolutionDto => ({
  id: solution.eventId,
  by: npub(solution.author),
  at: solution.createdAt,
  ...body(solution.content, full, ENTRY),
  ...(solution.links.length ? { links: solution.links } : {}),
  ...(solution.recorded ? { recorded: true } : {}),
  ...(solution.declined ? { declined: true } : {}),
});

const FIELDS: [string, (revision: ProblemRevision) => unknown][] = [
  ["title", (it) => it.title],
  ["summary", (it) => it.summary],
  ["description", (it) => it.description],
  ["status", (it) => it.status],
  ["child-status", (it) => it.childStatus],
  ["parents", (it) => it.parents],
  ["maintainers", (it) => [...it.maintainers].sort().map(npub)],
  ["rockets", (it) => it.rockets.map((rocket) => rocket.coordinate).sort()],
  ["repositories", (it) => it.repositories.map((repository) => repository.coordinate).sort()],
  ["claim", (it) => it.claim && `${it.claim.eventId} by ${npub(it.claim.claimant)}`],
  ["solutions", (it) => it.patches.map((patch) => patch.eventId).sort()],
];

/** Names of the fields that differ between two revisions. */
export const changedFields = (before: ProblemRevision, after: ProblemRevision): string[] =>
  FIELDS.filter(([, read]) => JSON.stringify(read(before)) !== JSON.stringify(read(after))).map(([name]) => name);

/** The command that settles tied revisions by building on this one. Other changes can go with it. */
const settleCommand = (node: ProblemNode, id: string) => `nostrocket problem edit ${node.problemId} --expect ${id}`;

/** One such command for each tied revision, to choose from. */
export const settleCommands = (node: ProblemNode): string =>
  node.candidates.slice(0, 3).map(({ id, author, status }) =>
    `\`${settleCommand(node, id)}\` (${status}, by ${npub(author)})`
  ).join(" or ") +
  (node.candidates.length > 3 ? ` (${node.candidates.length} revisions in all)` : "") +
  `. They differ in ${
    differences(node).map((show) => show(node.candidates[0])[0]).join(", ") || "nothing shown here"
  }; ` +
  `\`nostrocket problem show ${node.problemId} --full\` compares them`;

/** How many characters all of these start with. */
function sharedStart([first = "", ...others]: readonly string[]): number {
  const differs = [...first.slice(0, 60_000)].findIndex((_, at) => others.some((other) => other[at] !== first[at]));
  return differs < 0 ? Math.min(first.length, ...others.map((other) => other.length)) : differs;
}

/** The fields in which tied revisions differ, each as a function that gives one revision's value to compare. */
function differences(node: ProblemNode) {
  return FIELDS.flatMap(([name, read]) => {
    const values = node.candidates.map((item) => read(item) ?? "");
    if (new Set(values.map((value) => JSON.stringify(value))).size < 2) return [];
    const start = Math.max(0, sharedStart(values.map((value) => typeof value === "string" ? value : "")) - 40);
    return (item: ProblemRevision, full?: boolean): [string, string | string[]] => {
      const value = read(item) ?? "";
      if (typeof value !== "string") return [name, page(value as string[], full ? 0 : 20).items.map(shortName)];
      return [name, full || value.length <= EXCERPT ? value : `${start ? "…" : ""}${cut(value.slice(start), EXCERPT)}`];
    };
  });
}

/** Problems by ID, everything else as it is. */
const shortName = (value: string): string => value.startsWith(`${PROBLEM_KIND}:`) ? problemId(value) : value;

/** The revisions to choose from when no current one can be told. */
export const candidates = (node: ProblemNode, full?: boolean): CandidateDto[] => {
  const apart = differences(node);
  return node.candidates.slice(0, 10).map((item) => {
    const before = item.previousIds.map((id) => node.trusted.get(id)).find(Boolean) ??
      node.revisions.find((other) => node.trusted.has(other.id) && other.createdAt < item.createdAt);
    return {
      revision: item.id,
      by: npub(item.author),
      at: item.createdAt,
      status: item.status,
      title: oneLine(item.title, TITLE),
      ...some("changed", before ? changedFields(before, item) : []),
      ...(apart.length ? { values: Object.fromEntries(apart.map((show) => show(item, full))) } : {}),
      ...(isTied(node) ? { settle: settleCommand(node, item.id) } : {}),
    };
  });
};

/** Who may revise a problem: with a rocket's editor list only they, otherwise its owner and those with them. */
export const whoMay = ({ state }: Snapshot, node: ProblemNode): WhoMay =>
  node.authority.kind === "editors" && !node.isRoot ? { editors: [...node.authority.editors].map(npub) } : {
    owner: npub(node.owner),
    ...some("maintainers", node.maintainers.filter((key) => key !== node.owner).map(npub)),
    ...some("ancestorOwners", ancestorOwners(state, node.coordinate).filter((key) => key !== node.owner).map(npub)),
  };

/** Those of the statuses that `problem status` would set now: a claim is recorded by acknowledging it, unless it is given back. */
export const settable = (
  snapshot: Snapshot,
  node: ProblemNode,
  statuses: readonly ProblemStatus[],
  now: number,
): ProblemStatus[] => {
  const proposed = solutions(node, snapshot.actions).length > 0;
  const [claim] = interruptedClaims(node, snapshot.actions, now);
  const interrupted = claim?.type === "acknowledged";
  return statuses.filter((status) => status === "claimed" ? interrupted : status !== "patched" || proposed);
};

/**
 * The revisions that took effect one after another, newest first: the head, what it says it replaced, and so on. Where
 * that is not held, the newest older trusted revision stands in.
 */
export function lineage(node: ProblemNode): ProblemRevision[] {
  const chain: ProblemRevision[] = [];
  const trusted = node.revisions.filter((revision) => node.trusted.has(revision.id));
  const seen = new Set<string>();
  let current = node.head;
  while (current) {
    const revision: ProblemRevision = current;
    chain.push(revision);
    seen.add(revision.id);
    current = trusted.find((item) => !seen.has(item.id) && revision.previousIds.includes(item.id)) ??
      trusted.find((item) => !seen.has(item.id) && item.createdAt < revision.createdAt);
  }
  return chain;
}

export function revisionDto(
  node: ProblemNode,
  revision: ProblemRevision,
  before: ProblemRevision | undefined,
  full?: boolean,
): RevisionDto {
  const changed = before ? changedFields(before, revision) : [];
  return {
    id: revision.id,
    by: npub(revision.author),
    at: revision.createdAt,
    status: revision.status,
    title: oneLine(revision.title, TITLE),
    ...(revision.id === node.head?.id ? { current: true } : {}),
    ...(node.trusted.has(revision.id) ? {} : { ignored: true }),
    ...some("previous", revision.previousIds),
    ...some("changed", changed),
    ...(full ? { description: revision.description } : {}),
  };
}

/** Who asked earlier for a problem that waits for a maintainer. */
export const aheadText = (earlier: readonly ProblemAction[]): string =>
  earlier.length
    ? `${earlier.length} earlier ${earlier.length === 1 ? "claim is" : "claims are"} ahead of yours, the first by ${
      npub(earlier[0].author)
    }. `
    : "";

/** The commands that give a problem back to whoever had it before a solution was recorded, for the first few claims. */
export const givesBack = (id: string, claims: readonly InterruptedClaim[]): string =>
  claims.slice(0, 3).map(({ eventId, claimant, claimedAt, expiresAt }) =>
    `\`nostrocket problem ack-claim ${id} --claim ${eventId}\` keeps the claim of ${npub(claimant)}, dated ${
      isoTime(claimedAt)
    }, which runs until ${isoTime(expiresAt)}`
  ).join("; ") + (claims.length > 3 ? `; ${claims.length - 3} more claims were made` : "") +
  (claims[0]?.type === "best-effort"
    ? ". Claimants date their claims themselves, so check that it is whom you mean."
    : ".");

export function standing(snapshot: Snapshot, node: ProblemNode, pubkey: string | undefined, now: number): Standing {
  const holder = effectiveClaim(node, snapshot.actions, now);
  const { actions, ...result } = permissions(snapshot.state, node, pubkey, holder);
  if (node.head?.status === "patched" && actions["acknowledge-claim"].allowed) {
    const claims = interruptedClaims(node, snapshot.actions, now);
    if (claims.length) {
      const note = `Declines the recorded solution. ${givesBack(node.problemId, claims)}`;
      actions["acknowledge-claim"] = { allowed: true, note };
    } else if (!holder) {
      actions["acknowledge-claim"] = {
        allowed: false,
        code: "CONFLICT",
        reason: "No claim is left to return to: none ran when the solution was recorded, or it has ended since.",
      };
    }
  }
  const queue = pendingClaims(node, snapshot.actions, now);
  const place = queue.findIndex((claim) => claim.author === pubkey);
  const waiting: Permission = {
    allowed: false,
    code: "CONFLICT",
    reason: `You have asked for it already. ${
      aheadText(queue.slice(0, place))
    }A maintainer has to acknowledge a claim.`,
  };
  const allowed: string[] = [];
  const notes: Record<string, string> = {};
  const denied = new Map<string, Standing["denied"][number]>();
  for (const [action, permission] of Object.entries(place < 0 ? actions : { ...actions, claim: waiting })) {
    if (permission.allowed) {
      allowed.push(action);
      if (permission.note) notes[action] = permission.note;
      continue;
    }
    const { code, reason } = permission;
    const entry = denied.get(reason);
    if (entry) entry.actions.push(action);
    else denied.set(reason, { actions: [action], code: pubkey ? code : "NO_SIGNER", reason });
  }
  return {
    ...(pubkey ? { key: npub(pubkey) } : {}),
    roles: result.roles.filter((role) => role !== "none"),
    statuses: settable(snapshot, node, result.nextStatuses, now),
    allowed,
    ...(Object.keys(notes).length ? { notes } : {}),
    denied: [...denied.values()],
  };
}

export const rocketRow = (rocket: Rocket): RocketRow => ({
  coordinate: rocket.coordinate,
  name: rocket.name,
  creator: npub(rocket.author),
  ...(rocket.mission ? { mission: oneLine(rocket.mission, SUMMARY) } : {}),
  ...(rocket.problem ? { problem: problemId(rocket.problem.coordinate) } : {}),
  ...(rocket.carrier ? { carrier: rocket.carrier.coordinate } : {}),
  updatedAt: rocket.createdAt,
  merits: String(rocket.issuedMerits),
});

export const totalVotepower = (rocket: Rocket): bigint => [...votepower(rocket).values()].reduce((a, b) => a + b, 0n);

export function tallyOf(snapshot: Snapshot, request: MeritRequest) {
  const rocket = snapshot.state.rockets.get(request.rocket);
  return rocket && tallyVotes(rocket, request.id, snapshot.votes.get(request.id) ?? []);
}

export function meritRow(snapshot: Snapshot, request: MeritRequest): MeritRow {
  const rocket = snapshot.state.rockets.get(request.rocket);
  const issued = rocket?.merits.some((lot) => lot.requestId === request.id);
  const about = request.problemText ?? (request.problem && problemRef(snapshot, request.problem.coordinate).title);
  return {
    id: request.id,
    rocket: request.rocket,
    by: npub(request.author),
    at: request.createdAt,
    merits: String(request.merits),
    ...(request.sats !== undefined && request.sats !== request.merits ? { sats: String(request.sats) } : {}),
    ...(request.problem ? { problem: problemId(request.problem.coordinate) } : {}),
    ...(about ? { about: oneLine(about, SUMMARY) } : {}),
    state: issued ? "in-ledger" : tallyOf(snapshot, request)?.outcome ?? "unknown-rocket",
  };
}

/** Which problems another editor list gives another current revision, in the order of what changes most visibly. */
export function affected(before: Snapshot, after: Snapshot): Affected | undefined {
  const rows = reheaded(before.state, after.state).map((change) => {
    const [title, newTitle] = [change.before, change.after].map((node) => oneLine(shown(node)?.title ?? "", TITLE));
    return {
      id: change.before.problemId,
      title,
      status: statusOf(change.before),
      newStatus: statusOf(change.after),
      ...(newTitle === title ? {} : { newTitle }),
      ...(change.before.head && change.after.head
        ? some("changed", changedFields(change.before.head, change.after.head))
        : {}),
    };
  });
  const weight = (row: typeof rows[number]) =>
    Number(row.status !== row.newStatus) * 4 + Number("newTitle" in row) * 2 + Number("changed" in row);
  rows.sort((a, b) => weight(b) - weight(a));
  return rows.length
    ? { total: rows.length, problems: rows.slice(0, 10), ...(rows.length > 10 ? { truncated: true } : {}) }
    : undefined;
}

/** The same in a sentence, for whoever has to confirm it. */
export function affectedText({ total, problems }: Affected): string {
  const list = problems.slice(0, 5).map((row) =>
    `${row.id.slice(0, 8)} "${row.title.replaceAll('"', "'")}" ${affectedChange(row)}`
  );
  return `This changes which past revisions count, so ${total} ${
    total === 1 ? "problem gets" : "problems get"
  } another ` +
    `current revision without anybody revising ${total === 1 ? "it" : "them"}: ${list.join("; ")}` +
    (total > list.length ? `; and ${total - list.length} more` : "");
}

/** Whether a key owns a problem or may revise it. */
export function isMine(snapshot: Snapshot, node: ProblemNode, pubkey: string): boolean {
  if (node.owner === pubkey) return true;
  if (node.authority.kind === "editors" && !node.isRoot) return node.authority.editors.has(pubkey);
  return node.maintainers.includes(pubkey) || ancestorOwners(snapshot.state, node.coordinate).includes(pubkey);
}

/**
 * A rocket's coordinate as one word of a command to suggest. Its name can be anything, so one that is more than letters,
 * digits and spaces goes into an naddr: nothing in it can end a quotation or the code span around the command.
 */
export function quoted(coordinate: string): string {
  if (/^[\w:./-]+$/.test(coordinate)) return coordinate;
  if (/^[\p{L}\p{N} _:./-]+$/u.test(coordinate)) return `'${coordinate}'`;
  const [kind, pubkey, ...name] = coordinate.split(":");
  return naddrEncode({ kind: Number(kind), pubkey, identifier: name.join(":") });
}
