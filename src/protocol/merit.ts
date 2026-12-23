/** Merit requests (1409), votes (1410), and adding approved requests to a rocket's ledger. */
import { advanceRocket, assertLedgerPreserved, assertReadable, meritLotTag, type Rocket } from "./rocket.ts";
import {
  assertRocketCoordinate,
  assertTimestamp,
  type BitcoinBlock,
  bitcoinTag,
  compareText,
  isHex64,
  isProblemCoordinate,
  isRocketCoordinate,
  isWellFormed,
  MERIT_PROOF_KIND,
  MERIT_REQUEST_KIND,
  MERIT_VOTE_KIND,
  newestFirst,
  type NostrEvent,
  parseBitcoin,
  parseInteger,
  ProtocolError,
  type Reference,
  reference,
  replaceTags,
  stringifyEvent,
  tagText,
  type UnsignedTemplate,
} from "./types.ts";

export interface MeritRequest {
  event: NostrEvent;
  id: string;
  author: string;
  createdAt: number;
  rocket: string;
  /** Tracked problem the work solved. */
  problem?: Reference;
  /** Plain-text description of the problem, used when it is not tracked. */
  problemText?: string;
  solutions: { type: string; value: string }[];
  merits: number;
  sats?: number;
  bitcoin?: BitcoinBlock;
}

/** Parse a kind 1409 event, or return `undefined` when a required part is missing or malformed. */
export function parseMeritRequest(event: NostrEvent): MeritRequest | undefined {
  if (event?.kind !== MERIT_REQUEST_KIND || !isWellFormed(event)) return undefined;
  const { tags } = event;
  const rocket = tags.find((tag) => tag[0] === "a" && isRocketCoordinate(tag[1]))?.[1];
  const amounts = tags.filter((tag) => tag[0] === "merits");
  const merits = amounts.length === 1 ? parseInteger(amounts[0]![1]) : undefined;
  if (!rocket || !merits) return undefined;
  const problems = tags.filter((tag) => tag[0] === "problem");
  // The published spec says `31971` here; live events say `1971`. Both mean a tracked problem.
  const tracked = problems.find((tag) => (tag[1] === "1971" || tag[1] === "31971") && isProblemCoordinate(tag[2]));
  const problemText = problems.find((tag) => tag[1] === "text")?.[2]?.trim();
  if (!tracked && !problemText) return undefined;
  const sats = parseInteger(tagText(tags, "sats"));
  const bitcoin = parseBitcoin(tags);
  return {
    event,
    id: event.id,
    author: event.pubkey,
    createdAt: event.created_at,
    rocket,
    ...(tracked ? { problem: reference(tracked[2]!, tracked[3]) } : {}),
    ...(problemText ? { problemText } : {}),
    solutions: tags.filter((tag) => tag[0] === "solution" && tag[1] && tag[2]).map((tag) => ({
      type: tag[1]!,
      value: tag[2]!,
    })),
    merits,
    ...(sats !== undefined ? { sats } : {}),
    ...(bitcoin ? { bitcoin } : {}),
  };
}

export interface MeritRequestInput {
  rocket: string;
  problem?: Reference;
  problemText?: string;
  /** Web address of the work. */
  solutionUrl?: string;
  solutionText?: string;
  merits: number;
  /** Defaults to one sat per merit, as every live request does. */
  sats?: number;
  bitcoin?: BitcoinBlock;
  createdAt: number;
}

export function buildMeritRequest(input: MeritRequestInput): UnsignedTemplate {
  const bad = (message: string) => new ProtocolError("BAD_REQUEST", message);
  assertRocketCoordinate(input.rocket);
  assertTimestamp(input.createdAt);
  if (!Number.isSafeInteger(input.merits) || input.merits <= 0) throw bad("Merits must be a positive whole number.");
  const sats = input.sats ?? input.merits;
  if (!Number.isSafeInteger(sats) || sats < 0) throw bad("Sats must be a whole number.");
  const text = input.problemText?.trim();
  if (!input.problem && !text) throw bad("Name the problem that was solved, or describe it.");
  if (input.problem && !isProblemCoordinate(input.problem.coordinate)) throw bad("Problem must be a 31971 coordinate.");
  const tags: string[][] = [];
  if (input.problem) tags.push(["problem", "1971", input.problem.coordinate, input.problem.relay ?? ""]);
  if (text) tags.push(["problem", "text", text]);
  const url = input.solutionUrl?.trim();
  if (url) {
    const { protocol } = URL.parse(url) ?? {};
    if (protocol !== "https:" && protocol !== "http:") throw bad("Solution must be a web URL.");
    tags.push(["solution", "url", url]);
  }
  const solutionText = input.solutionText?.trim();
  if (solutionText) tags.push(["solution", "text", solutionText]);
  tags.push(["a", input.rocket], ["merits", String(input.merits)], ["sats", String(sats)]);
  if (input.bitcoin) tags.push(bitcoinTag(input.bitcoin));
  return { kind: MERIT_REQUEST_KIND, created_at: input.createdAt, content: "", tags };
}

export type VoteDirection = "ratify" | "blackball";

export interface MeritVote {
  event: NostrEvent;
  id: string;
  author: string;
  createdAt: number;
  rocket: string;
  requestId: string;
  direction: VoteDirection;
}

/** Parse a kind 1410 event, or return `undefined`. Repeated or conflicting values make it unreadable. */
export function parseMeritVote(event: NostrEvent): MeritVote | undefined {
  if (event?.kind !== MERIT_VOTE_KIND || !isWellFormed(event)) return undefined;
  const only = (name: string) => {
    const values = new Set(event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1]));
    return values.size === 1 ? [...values][0] : undefined;
  };
  const rocket = only("a");
  const requestId = only("request");
  const direction = only("vote");
  if (!isRocketCoordinate(rocket) || !isHex64(requestId)) return undefined;
  if (direction !== "ratify" && direction !== "blackball") return undefined;
  return { event, id: event.id, author: event.pubkey, createdAt: event.created_at, rocket, requestId, direction };
}

export function buildMeritVote(
  request: MeritRequest,
  direction: VoteDirection,
  createdAt: number,
  bitcoin?: BitcoinBlock,
): UnsignedTemplate {
  assertTimestamp(createdAt);
  if (direction !== "ratify" && direction !== "blackball") {
    throw new ProtocolError("BAD_REQUEST", "A vote must be ratify or blackball.");
  }
  return {
    kind: MERIT_VOTE_KIND,
    created_at: createdAt,
    content: "",
    tags: [
      ["a", request.rocket],
      ["request", request.id],
      ["e", request.id],
      ["p", request.author],
      ["vote", direction],
      ...(bitcoin ? [bitcoinTag(bitcoin)] : []),
    ],
  };
}

/** Votepower per key: the sum of merits times leadtime over the lots it owns. */
export function votepower(rocket: Rocket): Map<string, bigint> {
  const power = new Map<string, bigint>();
  for (const { owner, merits, leadtime } of rocket.merits) {
    power.set(owner, (power.get(owner) ?? 0n) + BigInt(merits) * BigInt(leadtime));
  }
  return power;
}

export interface CountedVote extends MeritVote {
  votepower: bigint;
}

export interface MeritTally {
  requestId: string;
  total: bigint;
  ratify: bigint;
  blackball: bigint;
  /** Latest vote of each key, strongest first, including keys without votepower. */
  votes: CountedVote[];
  /** Ratified by more than half of all votepower and blackballed by less than 2% of it. */
  approved: boolean;
  outcome:
    | "approved"
    /** Not enough votepower has ratified it yet. */
    | "pending"
    /** Blackballed by 2% or more. */
    | "blocked"
    /** Nobody holds votepower, so no vote can ever approve or block it. */
    | "no-votepower"
    /** The ledger has unreadable entries, so votepower cannot be trusted. */
    | "unreadable-ledger";
}

/** Count votes on a request against a rocket's current ledger. */
export function tallyVotes(rocket: Rocket, requestId: string, votes: Iterable<NostrEvent>): MeritTally {
  const latest = new Map<string, MeritVote>();
  for (const event of votes) {
    const vote = parseMeritVote(event);
    if (!vote || vote.requestId !== requestId || vote.rocket !== rocket.coordinate) continue;
    const current = latest.get(vote.author);
    if (!current || newestFirst(vote.event, current.event) < 0) latest.set(vote.author, vote);
  }
  const power = votepower(rocket);
  let total = 0n;
  for (const value of power.values()) total += value;
  const counted = [...latest.values()].map((vote) => ({ ...vote, votepower: power.get(vote.author) ?? 0n }));
  counted.sort((a, b) => a.votepower === b.votepower ? compareText(a.id, b.id) : a.votepower > b.votepower ? -1 : 1);
  const sum = (direction: VoteDirection) =>
    counted.reduce((value, vote) => vote.direction === direction ? value + vote.votepower : value, 0n);
  const ratify = sum("ratify");
  const blackball = sum("blackball");
  let outcome: MeritTally["outcome"];
  if (rocket.malformedMerits) outcome = "unreadable-ledger";
  else if (total === 0n) outcome = "no-votepower";
  else if (blackball * 50n >= total) outcome = "blocked";
  else outcome = ratify * 2n > total ? "approved" : "pending";
  return { requestId, total, ratify, blackball, votes: counted, approved: outcome === "approved", outcome };
}

export interface LedgerAddInput {
  /** The rocket's newest state, fetched just before signing. */
  rocket: Rocket;
  request: MeritRequest;
  /** Votes to count and embed. Signatures must already be verified. */
  votes: Iterable<NostrEvent>;
  pubkey: string;
  createdAt: number;
  bitcoin?: BitcoinBlock;
  /** Add the request although the vote does not approve it. The reason is published in the proof. */
  override?: { reason: string };
  /** Most bytes the new state may add to the current one. Relays reject oversized events. Defaults to 64 KiB. */
  maxGrowthBytes?: number;
}

const byteLength = ({ kind, created_at, content, tags }: UnsignedTemplate): number =>
  new TextEncoder().encode(JSON.stringify({ kind, created_at, content, tags })).length;

/**
 * The next rocket state with one approved merit request added, and a kind 1411 proof of the request and its votes
 * embedded as `proof_full`. The proof is unsigned and never published on its own. It leaves out votes by keys without
 * votepower, which count for nothing and which anyone could publish to bloat the ledger.
 */
export function buildLedgerAdd(input: LedgerAddInput): { template: UnsignedTemplate; tally: MeritTally } {
  const { rocket, request, pubkey, createdAt, bitcoin } = input;
  const next = advanceRocket(rocket, pubkey, createdAt);
  const refuse = (message: string, hint?: string) => new ProtocolError("REFUSED", message, hint);
  if (request.rocket !== rocket.coordinate) {
    throw new ProtocolError("BAD_REQUEST", `The request is for ${request.rocket}, not ${rocket.coordinate}.`);
  }
  if (rocket.hasBloom) {
    throw refuse(
      "This rocket keeps a bloom filter of used proofs, whose format is not known, so it cannot be updated.",
    );
  }
  if (rocket.malformedMerits) throw refuse("The ledger has merit entries that cannot be read.");
  if (rocket.merits.some((lot) => lot.requestId === request.id)) {
    throw new ProtocolError("CONFLICT", `Merit request ${request.id} is already in the ledger.`);
  }
  const tally = tallyVotes(rocket, request.id, input.votes);
  const reason = input.override?.reason.trim();
  if (input.override && !reason) throw new ProtocolError("BAD_REQUEST", "An override needs a reason.");
  if (!tally.approved && !reason) {
    const why = {
      "no-votepower": "nobody in this rocket holds votepower",
      blocked: "it is blackballed by 2% or more of votepower",
      pending: "it has not been ratified by more than half of votepower",
      "unreadable-ledger": "the ledger cannot be read",
      approved: "",
    }[tally.outcome];
    throw refuse(`The request is not approved: ${why}.`, "The rocket's creator can override the vote with a reason.");
  }
  const proof = {
    kind: MERIT_PROOF_KIND,
    pubkey,
    created_at: createdAt,
    content: tally.approved ? "" : `Vote overridden by the rocket's creator: ${reason}`,
    tags: [
      ["request", stringifyEvent(request.event)],
      ...tally.votes.filter((vote) => vote.votepower > 0n).map((vote) => ["vote", stringifyEvent(vote.event)]),
      ...(bitcoin ? [bitcoinTag(bitcoin)] : []),
    ],
  };
  const added = [
    meritLotTag({
      owner: request.author,
      requestId: request.id,
      leadtime: 0,
      lastLeadtimeUpdate: 0,
      merits: request.merits,
    }),
    ["proof_full", JSON.stringify(proof)],
  ];
  if (bitcoin) next.tags = replaceTags(next.tags, (tag) => tag[0] === "bitcoin", [bitcoinTag(bitcoin)]);
  next.tags.push(...added);
  assertLedgerPreserved(rocket.event, next, added);
  const limit = input.maxGrowthBytes ?? 65_536;
  const growth = byteLength(next) - byteLength(rocket.event);
  if (growth > limit) {
    throw refuse(`The proof would grow the rocket's state by ${growth} bytes; the limit is ${limit}.`);
  }
  assertReadable(next);
  return { template: next, tally };
}
