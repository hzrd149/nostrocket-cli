/** Products (1908), merit auctions (1412) and payment addresses (1413). */
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32, bech32m, createBase58check } from "@scure/base";
import type { Rocket } from "./rocket.ts";
import {
  ADDRESS_KIND,
  assertRocketCoordinate,
  assertTimestamp,
  AUCTION_KIND,
  type BitcoinBlock,
  bitcoinTag,
  isHex64,
  isRocketCoordinate,
  isWellFormed,
  type NostrEvent,
  parseBitcoin,
  parseInteger,
  PRODUCT_KIND,
  ProtocolError,
  tagText,
  type UnsignedTemplate,
} from "./types.ts";

interface Published {
  event: NostrEvent;
  id: string;
  author: string;
  createdAt: number;
}

const published = (event: NostrEvent): Published => ({
  event,
  id: event.id,
  author: event.pubkey,
  createdAt: event.created_at,
});
const rocketOf = (event: NostrEvent) => event.tags.find((tag) => tag[0] === "a" && isRocketCoordinate(tag[1]))?.[1];
const bad = (message: string) => new ProtocolError("BAD_REQUEST", message);

const base58check = createBase58check(sha256);

/** Decode a segwit address (BIP-173 and BIP-350) into its witness version and program. */
function witness(value: string): { version: number; length: number } | undefined {
  for (const encoding of [bech32, bech32m]) {
    const decoded = encoding.decodeUnsafe(value);
    if (!decoded || decoded.prefix !== "bc") continue;
    const [version, ...words] = decoded.words;
    const program = encoding.fromWordsUnsafe(words);
    // Version 0 has the old checksum and every later version the new one.
    if (version === undefined || !program || (version === 0) !== (encoding === bech32)) return undefined;
    return { version, length: program.length };
  }
  return undefined;
}

/**
 * Whether money can safely be sent here: a mainnet P2PKH, P2SH, P2WPKH, P2WSH or P2TR address with a valid checksum.
 * Other witness versions and lengths are well-formed, but anyone can spend what they receive, so they are refused.
 */
export function isBitcoinAddress(value: string): boolean {
  if (/^bc1/i.test(value)) {
    const found = witness(value);
    return found?.version === 0
      ? found.length === 20 || found.length === 32
      : found?.version === 1 && found.length === 32;
  }
  try {
    const bytes = base58check.decode(value);
    return bytes.length === 21 && (bytes[0] === 0x00 || bytes[0] === 0x05);
  } catch {
    return false;
  }
}

export interface Product extends Published {
  name: string;
  /** Text inside leading square brackets, shared by variants of one product: `[Shirt] SIZE: S`. */
  group?: string;
  description?: string;
  cover?: string;
  rocket?: string;
}

export function parseProduct(event: NostrEvent): Product | undefined {
  if (event?.kind !== PRODUCT_KIND || !isWellFormed(event)) return undefined;
  const name = tagText(event.tags, "name");
  if (!name) return undefined;
  const group = /^\[([^\]]+)\]/.exec(name)?.[1]?.trim();
  const description = tagText(event.tags, "description");
  const cover = tagText(event.tags, "cover");
  const rocket = rocketOf(event);
  return {
    ...published(event),
    name,
    ...(group ? { group } : {}),
    ...(description ? { description } : {}),
    ...(cover ? { cover } : {}),
    ...(rocket ? { rocket } : {}),
  };
}

export interface ProductInput {
  name: string;
  description?: string;
  cover?: string;
  rocket: string;
  createdAt: number;
}

export function buildProduct(input: ProductInput): UnsignedTemplate {
  assertRocketCoordinate(input.rocket);
  assertTimestamp(input.createdAt);
  const name = input.name.trim();
  if (!name) throw bad("A product needs a name.");
  const description = input.description?.trim();
  const cover = input.cover?.trim();
  if (cover && URL.parse(cover)?.protocol !== "https:") throw bad("Cover must be an https URL.");
  return {
    kind: PRODUCT_KIND,
    created_at: input.createdAt,
    content: "",
    tags: [
      ["name", name],
      ...(description ? [["description", description]] : []),
      ...(cover ? [["cover", cover]] : []),
      ["a", input.rocket],
    ],
  };
}

export interface Auction extends Published {
  requestIds: string[];
  rocket?: string;
  startPrice: number;
  endPrice: number;
  address: string;
  merits?: number;
  /** Required by the spec, but absent from every live auction seen so far. */
  bitcoin?: BitcoinBlock;
}

export function parseAuction(event: NostrEvent): Auction | undefined {
  if (event?.kind !== AUCTION_KIND || !isWellFormed(event)) return undefined;
  const { tags } = event;
  const requestIds = [...new Set(tags.filter((tag) => tag[0] === "request").map((tag) => tag[1]).filter(isHex64))];
  const prices = (tagText(tags, "price") ?? "").split(":").map(parseInteger);
  const address = tagText(tags, "onchain");
  const [startPrice, endPrice] = prices;
  if (!requestIds.length || !address || prices.length !== 2) return undefined;
  if (startPrice === undefined || endPrice === undefined) return undefined;
  const rocket = rocketOf(event);
  const merits = parseInteger(tagText(tags, "merits"));
  const bitcoin = parseBitcoin(tags);
  return {
    ...published(event),
    requestIds,
    ...(rocket ? { rocket } : {}),
    startPrice,
    endPrice,
    address,
    ...(merits !== undefined ? { merits } : {}),
    ...(bitcoin ? { bitcoin } : {}),
  };
}

export interface AuctionInput {
  /** The rocket whose ledger holds the merits, used to check that the seller may sell them. */
  rocket: Rocket;
  pubkey: string;
  requestIds: string[];
  startPrice: number;
  endPrice: number;
  address: string;
  bitcoin: BitcoinBlock;
  createdAt: number;
}

export function buildAuction(input: AuctionInput): UnsignedTemplate {
  const { rocket, pubkey, startPrice, endPrice, address } = input;
  assertTimestamp(input.createdAt);
  if (!input.bitcoin) throw bad("An auction needs the current Bitcoin block.");
  const requestIds = [...new Set(input.requestIds)];
  if (!requestIds.length) throw bad("Name at least one approved merit request to sell.");
  let merits = 0n;
  for (const requestId of requestIds) {
    const lots = rocket.merits.filter((lot) => lot.requestId === requestId);
    if (!lots.length) throw new ProtocolError("NOT_FOUND", `${requestId} is not in ${rocket.name}'s ledger.`);
    const own = lots.filter((lot) => lot.owner === pubkey);
    if (own.length !== lots.length) throw new ProtocolError("PERMISSION", `You do not own all of ${requestId}.`);
    if (own.some((lot) => lot.leadtime > 0)) {
      throw new ProtocolError("REFUSED", `${requestId} has leadtime. Merits can be sold only at leadtime 0.`);
    }
    for (const lot of own) merits += BigInt(lot.merits);
  }
  for (const price of [startPrice, endPrice]) {
    if (!Number.isSafeInteger(price) || price <= 0) throw bad("Prices must be positive whole numbers of sats.");
  }
  if (endPrice > startPrice) throw bad("The price falls over time, so the end price cannot exceed the start price.");
  if (!isBitcoinAddress(address)) {
    throw bad("That is not a valid mainnet Bitcoin address. Check it for typing mistakes.");
  }
  return {
    kind: AUCTION_KIND,
    created_at: input.createdAt,
    content: "",
    tags: [
      ...requestIds.map((id) => ["request", id]),
      ["a", rocket.coordinate],
      ["price", `${startPrice}:${endPrice}`],
      ["merits", String(merits)],
      ["onchain", address],
      bitcoinTag(input.bitcoin),
    ],
  };
}

export interface PaymentAddress extends Published {
  address: string;
  /** Absent means the address is valid for every rocket. */
  rocket?: string;
}

export function parsePaymentAddress(event: NostrEvent): PaymentAddress | undefined {
  if (event?.kind !== ADDRESS_KIND || !isWellFormed(event)) return undefined;
  const address = tagText(event.tags, "onchain");
  if (!address) return undefined;
  const rocket = rocketOf(event);
  return { ...published(event), address, ...(rocket ? { rocket } : {}) };
}

export function buildPaymentAddress(address: string, rocket: string | undefined, createdAt: number): UnsignedTemplate {
  assertTimestamp(createdAt);
  if (!isBitcoinAddress(address)) {
    throw bad("That is not a valid mainnet Bitcoin address. Check it for typing mistakes.");
  }
  if (rocket !== undefined) assertRocketCoordinate(rocket);
  return {
    kind: ADDRESS_KIND,
    created_at: createdAt,
    content: "",
    tags: [["onchain", address], ...(rocket === undefined ? [] : [["a", rocket]])],
  };
}
