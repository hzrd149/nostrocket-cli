/**
 * Shared shapes, constants and tag helpers for the protocol library.
 *
 * Everything under `src/protocol/` is pure: events in, data or unsigned templates out. Callers verify signatures
 * before passing events in, and supply the clock and randomness.
 */

export const PROBLEM_KIND = 31971;
export const ROCKET_KIND = 31108;
export const CLAIM_KIND = 1418;
export const SOLUTION_KIND = 1419;
export const COMMENT_KIND = 1111;
export const MERIT_REQUEST_KIND = 1409;
export const MERIT_VOTE_KIND = 1410;
export const MERIT_PROOF_KIND = 1411;
export const AUCTION_KIND = 1412;
export const ADDRESS_KIND = 1413;
export const PRODUCT_KIND = 1908;
export const DELETION_KIND = 5;
export const PROFILE_KIND = 0;
/** NIP-34 repository announcement. */
export const REPOSITORY_KIND = 30617;

/** A signed NIP-01 event. Structurally identical to Applesauce's `NostrEvent`. */
export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

/** An event ready for a signer. */
export interface UnsignedTemplate {
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
}

/** Codes match the CLI's error contract, so a daemon can pass them straight through. */
export type ProtocolErrorCode =
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "PERMISSION"
  | "CONFLICT"
  | "INVALID_TRANSITION"
  | "REFUSED";

/** Thrown by builders and assertions for bad caller input. Never thrown while reading relay events. */
export class ProtocolError extends Error {
  override name = "ProtocolError";
  constructor(readonly code: ProtocolErrorCode, message: string, readonly hint?: string) {
    super(message);
  }
}

/** A coordinate plus the relay hint its publisher attached. */
export interface Reference {
  coordinate: string;
  relay?: string;
}

/** A Bitcoin block: `["bitcoin", "height:hash"]`, or `["bitcoin", height, hash]` on problems. */
export interface BitcoinBlock {
  height: number;
  hash: string;
}

export const HEX_64 = /^[0-9a-f]{64}$/;
export const PROBLEM_COORDINATE = /^31971:([0-9a-f]{64}):([0-9a-f]{64})$/;
/** The `d` part of a rocket or repository is free-form and case-sensitive. */
export const ROCKET_COORDINATE = /^31108:([0-9a-f]{64}):(.+)$/s;
export const REPOSITORY_COORDINATE = /^30617:([0-9a-f]{64}):(.+)$/s;

// Lengths are compared first because these run for nearly every tag of every event.
export const isHex64 = (value: unknown): value is string =>
  typeof value === "string" && value.length === 64 && HEX_64.test(value);
export const isProblemCoordinate = (value: unknown): value is string =>
  typeof value === "string" && value.length === 135 && PROBLEM_COORDINATE.test(value);
export const isRocketCoordinate = (value: unknown): value is string =>
  typeof value === "string" && ROCKET_COORDINATE.test(value);

/** The pubkey inside any `kind:pubkey:d` coordinate. */
export const coordinateOwner = (coordinate: string): string => coordinate.split(":", 2)[1] ?? "";

/** Order two strings by code unit. Unlike `localeCompare` this never depends on the machine's locale. */
export const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** True for a structurally sound NIP-01 event. Relay data is untrusted, so every parser starts here. */
export function isWellFormed(event: unknown): event is NostrEvent {
  if (typeof event !== "object" || event === null) return false;
  const { id, pubkey, created_at, kind, tags, content } = event as Partial<NostrEvent>;
  if (!isHex64(id) || !isHex64(pubkey) || typeof content !== "string" || typeof kind !== "number") return false;
  if (!Number.isSafeInteger(created_at) || created_at! < 0 || !Array.isArray(tags)) return false;
  return tags.every((tag) => Array.isArray(tag) && tag.every((item) => typeof item === "string"));
}

/**
 * Longest event that is read. The largest live one is about 22 kB; a rocket's grows with every merit it issues. Builders
 * refuse to make a longer rocket state: readers would go on with the old one, and the next state would lose merits.
 */
export const MAX_EVENT_LENGTH = 512_000;

/** Characters in an event's content and tags. */
export const eventLength = ({ content, tags }: Pick<NostrEvent, "content" | "tags">): number =>
  tags.reduce((sum, tag) => tag.reduce((sum, item) => sum + String(item).length, sum), content?.length ?? 0);

/** Newest first; equal timestamps by ascending ID, which is also NIP-01's replaceable-event rule. */
export const newestFirst = (a: NostrEvent, b: NostrEvent): number =>
  b.created_at - a.created_at || compareText(a.id, b.id);

export const firstTag = (tags: readonly string[][], name: string): string[] | undefined =>
  tags.find((tag) => tag[0] === name);

/** First non-blank value of a tag, trimmed. */
export function tagText(tags: readonly string[][], name: string): string | undefined {
  for (const tag of tags) {
    if (tag[0] !== name) continue;
    const value = tag[1]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** A usable relay hint, or `undefined`. Live events carry junk such as `cache:indexeddb` in this position. */
export function relayHint(value: string | undefined): string | undefined {
  const hint = value?.trim();
  return hint && /^wss?:\/\/[^\s/]+/i.test(hint) ? hint : undefined;
}

export function reference(coordinate: string, relay: string | undefined): Reference {
  const hint = relayHint(relay);
  return hint ? { coordinate, relay: hint } : { coordinate };
}

/** Read either `bitcoin` tag spelling. Live problems mostly use the joined form despite NIP-1971. */
export function parseBitcoin(tags: readonly string[][]): BitcoinBlock | undefined {
  const tag = firstTag(tags, "bitcoin");
  if (!tag) return undefined;
  const [height = "", hash = ""] = tag.length >= 3 ? [tag[1], tag[2]] : (tag[1] ?? "").split(":");
  const value = parseInteger(height);
  return value !== undefined && isHex64(hash) ? { height: value, hash } : undefined;
}

export function assertBitcoin(block: BitcoinBlock): void {
  if (!Number.isSafeInteger(block.height) || block.height < 0 || !isHex64(block.hash)) {
    throw new ProtocolError("BAD_REQUEST", "Bitcoin block must be a height and a 64-character lowercase hash.");
  }
}

/** The `height:hash` tag used by every kind except problems. */
export function bitcoinTag(block: BitcoinBlock): string[] {
  assertBitcoin(block);
  return ["bitcoin", `${block.height}:${block.hash}`];
}

/** A canonical, non-negative, safe integer. Anything else, including `01` and `1e3`, is `undefined`. */
export function parseInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^(?:0|[1-9][0-9]*)$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

export function assertPubkey(pubkey: string, label = "Public key"): void {
  if (!isHex64(pubkey)) throw new ProtocolError("BAD_REQUEST", `${label} must be 64 lowercase hex characters.`);
}

export function assertTimestamp(createdAt: number): void {
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0) {
    throw new ProtocolError("BAD_REQUEST", "created_at must be a positive whole number of seconds.");
  }
}

export function assertRocketCoordinate(coordinate: string): void {
  if (!isRocketCoordinate(coordinate)) {
    throw new ProtocolError("BAD_REQUEST", "Rocket must be 31108:<64-character pubkey>:<name>.");
  }
}

/** How far ahead of the reader's clock an event may be dated and still have an effect. */
export const CLOCK_SKEW_SECONDS = 900;

export const isFuture = (createdAt: number, now: number): boolean => createdAt > now + CLOCK_SKEW_SECONDS;

/** The timestamp a replacement should use: now, or one second after the head it replaces. */
export const nextCreatedAt = (now: number, head?: { created_at: number }): number =>
  head ? Math.max(now, head.created_at + 1) : now;

/**
 * Replace every tag matching `match` with `next`, in the position of the first match. Every other tag keeps its place
 * and contents, which is how builders preserve tags they do not understand.
 */
export function replaceTags(tags: string[][], match: (tag: string[]) => boolean, next: string[][]): string[][] {
  const at = tags.findIndex(match);
  if (at < 0) return [...tags, ...next];
  // Nothing before `at` matches, so the index means the same place in both lists.
  return [...tags.slice(0, at), ...next, ...tags.slice(at).filter((tag) => !match(tag))];
}

/** Only the signed NIP-01 fields, in canonical order, for embedding an event as JSON. */
export function stringifyEvent(event: NostrEvent): string {
  const { id, pubkey, created_at, kind, tags, content, sig } = event;
  return JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig });
}
