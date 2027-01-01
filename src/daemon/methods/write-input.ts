/** What writes have in common about reading params and deciding what to ask the relays. */
import type { Filter } from "applesauce-core/helpers/filter";
import { decodePointer } from "applesauce-core/helpers/pointers";
import { mayRevise } from "../../protocol/authority.ts";
import { headProblem } from "../../protocol/permissions.ts";
import {
  ancestorOwners,
  ancestors,
  type BitcoinBlock,
  CLAIM_KIND,
  COMMENT_KIND,
  coordinateOwner,
  DELETION_KIND,
  effectiveClaim,
  interruptedClaims,
  isRocketCoordinate,
  isTied,
  MERIT_REQUEST_KIND,
  pendingClaims,
  permissions,
  PROBLEM_KIND,
  type ProblemActionName,
  type ProblemNode,
  type ProblemState,
  type Reference,
  type Rocket,
  ROCKET_KIND,
  rocketHistory,
  SOLUTION_KIND,
} from "../../protocol/mod.ts";
import { unixNow } from "../../reactive.ts";
import { cleanLine } from "../../redact.ts";
import { CliError } from "../../rpc/errors.ts";
import { candidates, isoTime, npub, oneLine, settable, settleCommands, UNRESOLVED, whoMay } from "../dto.ts";
import type { Snapshot } from "../view.ts";

const TITLE_LIMIT = 140;
const PARAGRAPH_LIMIT = 560;
/** Longest text of any kind. Relays refuse large events. */
const TEXT_LIMIT = 60_000;

const bad = (message: string, hint?: string) => new CliError("BAD_REQUEST", message, hint);
/** Characters as people count them, not UTF-16 units. */
const count = (text: string) => [...text].length;

/** Text as given, trimmed; `undefined` stays that. */
export function text(value: string | undefined, what: string): string | undefined {
  const trimmed = value?.trim();
  if (trimmed && count(trimmed) > TEXT_LIMIT) {
    throw bad(`${what} has ${count(trimmed)} characters; the limit is ${TEXT_LIMIT} in all`);
  }
  return trimmed;
}

/** Preserve Markdown indentation and hard breaks, including at the edges. */
export function markdown(value: string | undefined, what: string): string | undefined {
  if (value === undefined) return undefined;
  if (count(value) > TEXT_LIMIT) throw bad(`${what} has ${count(value)} characters; the limit is ${TEXT_LIMIT} in all`);
  return value.trim() ? value : "";
}

export function requiredText(value: string | undefined, what: string): string {
  const result = text(value, what);
  if (!result) throw bad(`${what} is empty`);
  return result;
}

/** A title or other single line. */
export function titleText(value: string | undefined, what = "Title"): string {
  const title = requiredText(value, what);
  if (/[\r\n]/.test(title)) throw bad(`${what} must be one line`, "Put the rest in the description.");
  if (count(title) > TITLE_LIMIT) {
    throw bad(
      `${what} has ${count(title)} characters; the limit is ${TITLE_LIMIT}`,
      "Shorten it and put the rest in the description.",
    );
  }
  return title;
}

/** Text whose every paragraph is short enough to be read. Names each one that is not. */
export function paragraphs(value: string | undefined, what: string): string | undefined {
  const result = markdown(value, what);
  const long = (result ?? "").split(/\r?\n[ \t]*\r?\n/).map((part) => count(part.trim()))
    .flatMap((length, at) => length > PARAGRAPH_LIMIT ? [`paragraph ${at + 1} has ${length}`] : []);
  if (long.length) {
    throw bad(
      `${what} is too dense: ${long.join(", ")} characters; the limit is ${PARAGRAPH_LIMIT}`,
      "Split paragraphs with blank lines, or split the problem into children.",
    );
  }
  return result;
}

export function bitcoinBlock(value: string | undefined): BitcoinBlock | undefined {
  if (value === undefined) return undefined;
  const match = /^(0|[1-9]\d{0,8}):([0-9a-f]{64})$/.exec(value.trim());
  if (!match) {
    throw bad(`"${value}" is not a Bitcoin block`, "Write it as height:hash, with the hash in lowercase hex.");
  }
  return { height: Number(match[1]), hash: match[2] };
}

/** A NIP-34 repository as a coordinate or naddr. */
export function repository(value: string): Reference {
  const input = value.trim().replace(/^nostr:/i, "");
  if (/^30617:[0-9a-f]{64}:./.test(input)) return { coordinate: input };
  try {
    const pointer = decodePointer(input);
    if (pointer.type === "naddr" && pointer.data.kind === 30617) {
      const { pubkey, identifier, relays } = pointer.data;
      return { coordinate: `30617:${pubkey}:${identifier}`, ...(relays?.[0] ? { relay: relays[0] } : {}) };
    }
  } catch {
    // reported below
  }
  throw bad(`"${value}" is not a repository`, "Use 30617:<64-character pubkey>:<name> or an naddr of that kind.");
}

/** The one item an ID or prefix names. */
export function byId<T>(items: readonly T[], input: string, id: (item: T) => string, noun: string, see: string): T {
  const start = input.trim().toLowerCase();
  if (!/^[0-9a-f]{4,64}$/.test(start)) throw bad(`"${input}" is not a ${noun} ID or a prefix of one (4+ characters)`);
  const found = items.filter((item) => id(item).startsWith(start));
  if (found.length === 1) return found[0];
  if (found.length) throw new CliError("AMBIGUOUS", `"${input}" matches ${found.length} ${noun}s`, see, found.map(id));
  throw new CliError("NOT_FOUND", `No ${noun} matches "${input}"`, see);
}

/** Throw `CONFLICT` when what the caller read is no longer the current revision or state. */
export function assertExpectedHead(
  expect: string | undefined,
  head: { id: string; author: string; createdAt: number },
  see: string,
): void {
  if (expect === undefined) return;
  const wanted = expect.trim().toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(wanted)) throw bad("--expect takes a revision ID, or at least 8 characters of it");
  if (head.id.startsWith(wanted)) return;
  throw new CliError(
    "CONFLICT",
    `It changed since you read it: ${npub(head.author)} published ${head.id} at ${isoTime(head.createdAt)}`,
    `Nothing was published. Read it again with \`${see}\` and decide anew.`,
    { expected: wanted, current: head.id, by: npub(head.author), at: head.createdAt },
  );
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/** Relays limit the length of the lists in a filter. */
function chunks(values: Iterable<string>, size = 100): string[][] {
  const all = sorted(values);
  return Array.from({ length: Math.ceil(all.length / size) }, (_, at) => all.slice(at * size, (at + 1) * size));
}

/** Events of one kind by these keys about these things: one filter for every pair of chunks. */
export const crossed = (authors: Iterable<string>, tag: "#a" | "#d" | "#e", values: Iterable<string>, kind: number) =>
  chunks(authors).flatMap((authors) =>
    chunks(values).map((values): Filter => ({ kinds: [kind], authors, ...{ [tag]: values } }))
  );

/** Deletion requests by these keys for these events. */
export const deletionQuestions = (authors: Iterable<string>, ids: Iterable<string>): Filter[] =>
  crossed(authors, "#e", ids, DELETION_KIND);

/** Every key whose revisions can count for a problem, now or at some time, as far as proven events say. */
function authorities(state: ProblemState, node: ProblemNode): string[] {
  const owned = node.revisions.filter((revision) => revision.author === node.owner);
  const keys = [node.owner, ...node.authority.editors];
  if (!owned.length) return keys;
  const trusted = [...node.trusted.values()];
  return [
    ...keys,
    ...owned.flatMap((revision) => revision.maintainers),
    ...trusted.flatMap((revision) => [revision.author, ...revision.parents.map(coordinateOwner)]),
    ...ancestorOwners(state, node.coordinate),
  ];
}

/**
 * The keys whose revisions could decide something now, and those that lost their say. The latter must not be able to
 * hold up a write by publishing more than can be read, so they are asked about apart.
 */
function split(state: ProblemState, node: ProblemNode): { current: string[]; former: string[] } {
  const last = new Set([node.head, ...node.candidates].flatMap((revision) => revision?.author ?? []));
  const keys = [...new Set(authorities(state, node))];
  const counts = (key: string) => key === node.owner || last.has(key) || mayRevise(state, node, key);
  return { current: keys.filter(counts), former: keys.filter((key) => !counts(key)) };
}

const problemsAt = (state: ProblemState, coordinate: string): ProblemNode[] => {
  const node = state.problems.get(coordinate);
  return node ? [node] : [];
};

/**
 * What the relays are asked before a problem is written to: its own revisions, those of everything above it, whatever
 * could change who has a say there. Anyone can publish events about a problem, so everything is asked for by author:
 * junk must not crowd out the revisions that count. The answers may name further authors, which makes for further
 * questions.
 */
export function problemQuestions(snapshot: Snapshot, coordinates: readonly string[]): Filter[] {
  const { state } = snapshot;
  const nodes = coordinates.flatMap((coordinate) => state.problems.get(coordinate) ?? []);
  /** Tied revisions may each hang from somewhere else, and all of those places matter. */
  const parentsOf = (node: ProblemNode) => [
    ...node.parents,
    ...isTied(node) ? node.candidates.flatMap(({ parents }) => parents) : [],
  ];
  // Without an event by the owner, what a problem says about its place is anybody's word.
  const proven = nodes.filter((node) => node.resolution.state !== "resolved" || node.resolution.verified);
  const chain = [
    ...new Set([
      ...nodes,
      ...proven.flatMap((node) => ancestors(state, node.coordinate)),
      ...proven.filter(isTied).flatMap((node) =>
        parentsOf(node).flatMap((parent) => [...problemsAt(state, parent), ...ancestors(state, parent)])
      ),
    ]),
  ];
  const places = sorted([
    ...coordinates,
    ...chain.flatMap((node) => node.coordinate),
    ...proven.flatMap((node) => [...parentsOf(node), ...node.root ? [node.root] : []]),
  ]);
  const authors = [...places.map(coordinateOwner), ...chain.flatMap((node) => split(state, node).current)];
  const ids = (places: readonly string[]) => places.map((coordinate) => coordinate.slice(-64));
  const roots = proven.flatMap(({ root }) => root === undefined ? [] : state.problems.get(root) ?? []);
  const rockets = [
    ...proven.flatMap(({ authority }) => [
      ...authority.rocket ? [authority.rocket] : [],
      ...authority.competing,
      ...authority.missing,
    ]),
    ...roots.flatMap((root) => root.head?.rockets.map((rocket) => rocket.coordinate) ?? []),
  ].filter(isRocketCoordinate);
  return [
    // The owner's word decides who else has one, so nobody else's events may push it out of the answer.
    ...coordinates.flatMap((coordinate) =>
      crossed([coordinateOwner(coordinate)], "#d", ids([coordinate]), PROBLEM_KIND)
    ),
    ...crossed(authors, "#d", ids(places), PROBLEM_KIND),
    // Rockets that speak for the tree, or might.
    ...chunks([
      ...roots.flatMap((root) => [root.owner, ...root.maintainers]),
      ...proven.flatMap(({ root }) => root === undefined ? [] : coordinateOwner(root)),
      ...rockets.map(coordinateOwner),
    ]).map((authors): Filter => ({ kinds: [ROCKET_KIND], authors })),
    ...sorted(rockets).flatMap((coordinate) => rocketQuestions(snapshot, coordinate)),
    ...crossed(authors, "#a", places, DELETION_KIND),
    ...deletionQuestions(authors, chain.flatMap((node) => [...node.trusted.keys()])),
  ];
}

/**
 * What is good to know about a problem but decides nothing about who may write: its children, its discussion, and with
 * `claims` whether those that count were withdrawn. Strangers can make these answers as long as they like.
 */
export function problemContext(
  { state, actions }: Snapshot,
  coordinate: string,
  { claims = false, replies = false }: { claims?: boolean; replies?: boolean } = {},
): Filter[] {
  const node = state.problems.get(coordinate);
  const roots = (replies ? actions.get(coordinate) ?? [] : []).filter((action) => action.type !== "comment").slice(-200)
    .map(
      (action) => action.id,
    );
  const holders = claims && node
    ? [effectiveClaim(node, actions, unixNow()), ...interruptedClaims(node, actions, unixNow()).slice(0, 50)]
    : [];
  const live = [
    ...holders.flatMap((holder) => holder ? [{ id: holder.eventId, author: holder.claimant }] : []),
    ...claims && node ? pendingClaims(node, actions, unixNow()).slice(0, 50) : [],
  ];
  return [
    ...crossed(
      [coordinateOwner(coordinate), ...node ? authorities(state, node) : []],
      "#a",
      [coordinate],
      PROBLEM_KIND,
    ),
    ...node ? crossed(split(state, node).former, "#d", [coordinate.slice(-64)], PROBLEM_KIND) : [],
    { kinds: [CLAIM_KIND, SOLUTION_KIND], "#a": [coordinate] },
    { kinds: [COMMENT_KIND], "#A": [coordinate] },
    ...roots.length ? [{ kinds: [COMMENT_KIND], "#E": roots }] : [],
    ...deletionQuestions(live.map(({ author }) => author), live.map(({ id }) => id)),
  ];
}

export function rocketQuestions({ state }: Snapshot, coordinate: string): Filter[] {
  const author = coordinateOwner(coordinate);
  const tip = state.rockets.get(coordinate);
  return [
    { kinds: [ROCKET_KIND], authors: [author], "#d": [coordinate.split(":").slice(2).join(":")] },
    { kinds: [DELETION_KIND], authors: [author], "#a": [coordinate] },
    ...deletionQuestions([author], tip ? [tip.id] : []),
  ];
}

/** Text from an event as it may stand in a sentence that somebody has to agree to: short, in quotes, on one line. */
export const inQuotes = (text: string, length = 80): string =>
  `"${oneLine(cleanLine(text).replace(/\p{Cf}/gu, "").replaceAll('"', "'"), length)}"`;

/** A rocket's name with whose it is, because anybody can take the same name. */
export const named = ({ name, author }: Rocket): string => `${inQuotes(name)} by ${npub(author)}`;

/** A problem's title with its coordinate, because anybody can use the same title. */
export const titled = ({ head, candidates, coordinate }: ProblemNode): string =>
  `${inQuotes((head ?? candidates[0])?.title ?? "")} (${coordinate})`;

export const showCommand = (coordinate: string): string => `nostrocket problem show ${coordinate.slice(-64)}`;

/** The error for a problem whose tied revisions somebody has to choose from first. */
export const unsettled = (node: ProblemNode, message?: string): CliError =>
  new CliError(
    "CONFLICT",
    message ?? `${node.candidates.length} revisions of ${titled(node)} share the newest timestamp, so none is current`,
    "Nothing was published. Somebody who may revise the problem settles it by building on one of them: " +
      `${settleCommands(node)}. Every command that revises a problem takes --expect for that.`,
    { problem: node.coordinate, reason: UNRESOLVED["tied-heads"], candidates: candidates(node) },
  );

/** The problem with its head, or why nothing may be written about it. */
export function settled(
  snapshot: Snapshot,
  coordinate: string,
): ProblemNode & { head: NonNullable<ProblemNode["head"]> } {
  const node = snapshot.state.problems.get(coordinate);
  if (!node) throw new CliError("NOT_FOUND", `No relay has the problem ${coordinate}`);
  if (isTied(node)) throw unsettled(node);
  const blocked = headProblem(node);
  const hint = `Nothing was published. \`${showCommand(coordinate)}\` shows what is known.`;
  if (blocked) {
    throw new CliError(blocked.code, blocked.reason, hint, {
      problem: coordinate,
      ...(node.resolution.state === "unresolved" ? { reason: UNRESOLVED[node.resolution.reason] } : {}),
    });
  }
  if (node.deletion) throw new CliError("CONFLICT", "The problem was deleted.", hint, { problem: coordinate });
  return node as ReturnType<typeof settled>;
}

/** A rocket's current state, or why nothing may be written about it. */
export function rocketTip(snapshot: Snapshot, coordinate: string): Rocket {
  const tip = snapshot.state.rockets.get(coordinate);
  if (!tip) throw new CliError("NOT_FOUND", `No relay has the rocket ${coordinate}`, "See `nostrocket rocket list`.");
  if (snapshot.deletedRockets.has(coordinate)) {
    throw new CliError("CONFLICT", `Rocket ${named(tip)} was deleted by its creator`, "See `nostrocket rocket list`.");
  }
  return tip;
}

/**
 * Merits in a rocket's ledger whose request is not held. Those with a leadtime that no update gave them are left out:
 * the rocket was founded with them, and they never had a request.
 */
const unexplained = ({ state, requests }: Snapshot, rocket: string) => {
  const lots = state.rockets.get(rocket)?.merits ?? [];
  const founding = lots.filter((lot) => lot.leadtime > 0 && lot.lastLeadtimeUpdate === 0);
  const known = new Set([...requests.map(({ id }) => id), ...founding.map((lot) => lot.requestId)]);
  return lots.filter((lot) => !known.has(lot.requestId));
};

/** The requests in a rocket's first state, if that is older than the problem: they cannot have paid for it. */
function foundedWith({ state, rocketEvents }: Snapshot, rocket: string, problem: string | undefined): Set<string> {
  const first = rocketHistory(rocketEvents, rocket).find(({ id, ignitionId }) => id === ignitionId);
  const revisions = [...state.problems.get(problem ?? "")?.trusted.values() ?? []];
  const older = first && (problem === undefined ||
    revisions.length > 0 && revisions.every(({ createdAt }) => createdAt > first.createdAt));
  return new Set(older ? first.merits.map((lot) => lot.requestId) : []);
}

/** Asks for the requests behind a ledger that are not held. */
export function ledgerQuestions(snapshot: Snapshot, rocket: string): Filter[] {
  const ids = sorted(unexplained(snapshot, rocket).map((lot) => lot.requestId)).slice(0, 200);
  return ids.length ? [{ kinds: [MERIT_REQUEST_KIND], ids }] : [];
}

/** Asks for what `meritDoubts` looks at, as far as it is not held. */
export const meritContext = (snapshot: Snapshot, rocket: string, problem: string | undefined): Filter[] => [
  ...problem === undefined ? [] : problemQuestions(snapshot, [problem]),
  ...ledgerQuestions(snapshot, rocket),
];

/** Why merits asked for with this request may not be due to this key. Anybody can ask, so whoever votes or issues should know. */
export function meritDoubts(
  snapshot: Snapshot,
  { id, author, rocket, problem }: { id?: string; author: string; rocket: string; problem?: string },
): string[] {
  const { state, requests } = snapshot;
  const head = problem === undefined ? undefined : state.problems.get(problem)?.head;
  const solvers = head?.patches.map((patch) => patch.author) ?? [];
  const who = npub(author);
  const issued = new Set(state.rockets.get(rocket)?.merits.map((lot) => lot.requestId));
  const others = problem === undefined
    ? []
    : requests.filter((it) => it.id !== id && it.problem?.coordinate === problem && issued.has(it.id));
  // Whoever was paid can delete the request, but not what the ledger says.
  const founding = foundedWith(snapshot, rocket, problem);
  const lost = unexplained(snapshot, rocket).filter((lot) =>
    lot.requestId !== id && !founding.has(lot.requestId) && (problem !== undefined || lot.owner === author)
  );
  const vague = requests.filter((it) => it.id !== id && it.author === author && !it.problem && issued.has(it.id));
  const total = (items: readonly { merits: number }[]) => items.reduce((sum, { merits }) => sum + merits, 0);
  const some = (ids: readonly string[]) =>
    ids.slice(0, 3).join(", ") + (ids.length > 3 ? ` and ${ids.length - 3} more` : "");
  return [
    ...problem === undefined
      ? [`the request names no tracked problem, so nothing shows what ${who} solved or whether it was paid for before`]
      : !head
      ? [`the problem has no current revision that can be read, so nothing shows that ${who} solved it`]
      : head.status === "closed" && solvers.includes(author)
      ? []
      : solvers.length && !solvers.includes(author)
      ? [`${who} did not solve the problem: it records a solution by ${[...new Set(solvers)].map(npub).join(", ")}`]
      : head.status === "closed"
      ? [`the problem was closed without recording a solution by ${who}`]
      : [`the problem is ${head.status}: no solution by ${who} was accepted`],
    ...others.length
      ? [
        `merits for this problem were already issued: ${
          others.slice(0, 5).map((it) => `${it.merits} to ${npub(it.author)} for request ${it.id}`).join(", ")
        }${others.length > 5 ? ` and ${others.length - 5} more` : ""}`,
      ]
      : [],
    ...lost.length
      ? [
        `${total(lost)} merits were issued to ${
          some([...new Set(lost.map(({ owner }) => npub(owner)))])
        } for requests ` +
        `that cannot be found, perhaps for the same work: ${some(lost.map(({ requestId }) => requestId))}`,
      ]
      : [],
    ...vague.length
      ? [
        `${who} was already paid ${total(vague)} merits for requests that name no tracked problem: ${
          some(vague.map((it) => it.id))
        }`,
      ]
      : [],
  ];
}

/** Doubts as the end of a summary, for whoever has to confirm it. */
export const cautions = (doubts: readonly string[]): string => doubts.length ? `. Caution: ${doubts.join("; ")}` : "";

/** Throw unless `author` may do this, saying what else it could do. */
export function assertMay(
  snapshot: Snapshot,
  node: ReturnType<typeof settled>,
  author: string,
  action: ProblemActionName,
): string | undefined {
  const claim = effectiveClaim(node, snapshot.actions, unixNow());
  const { nextStatuses, roles, actions } = permissions(snapshot.state, node, author, claim);
  const permission = actions[action];
  if (permission.allowed) return permission.note;
  const { code, reason } = permission;
  const possible = settable(snapshot, node, nextStatuses, unixNow());
  const hint = code === "INVALID_TRANSITION" && possible.length
    ? `This key can set: ${possible.join(", ")}. See \`nostrocket context ${node.problemId}\`.`
    : `\`nostrocket context ${node.problemId}\` shows what this key may do.`;
  throw new CliError(code, reason, hint, {
    problem: node.coordinate,
    status: node.head.status,
    key: npub(author),
    roles: roles.filter((role) => role !== "none"),
    ...(code === "PERMISSION"
      ? { may: action === "maintainers" ? { owner: npub(node.owner) } : whoMay(snapshot, node) }
      : {}),
    ...(claim ? { claim: { id: claim.eventId, by: npub(claim.claimant), expiresAt: claim.expiresAt } } : {}),
  });
}
