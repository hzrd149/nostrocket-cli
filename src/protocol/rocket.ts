/** Kind 31108 rocket state: parsing, head selection, edits, and the check that no edit damages the ledger. */
import {
  assertPubkey,
  assertRocketCoordinate,
  assertTimestamp,
  type BitcoinBlock,
  bitcoinTag,
  compareText,
  eventLength,
  firstTag,
  isHex64,
  isProblemCoordinate,
  isRocketCoordinate,
  isWellFormed,
  MAX_EVENT_LENGTH,
  newestFirst,
  type NostrEvent,
  parseBitcoin,
  parseInteger,
  ProtocolError,
  type Reference,
  reference,
  replaceTags,
  REPOSITORY_COORDINATE,
  ROCKET_KIND,
  tagText,
  type UnsignedTemplate,
} from "./types.ts";

/** Ruleset `334000`: Sovereign Economic Communities. */
export const ROCKET_RULESET = "334000";

/** One `merit` tag: an approved merit request held by one key. */
export interface MeritLot {
  owner: string;
  requestId: string;
  leadtime: number;
  lastLeadtimeUpdate: number;
  merits: number;
}

export interface RocketProduct {
  productId: string;
  priceMillisats: number;
  startTime: number;
  /** Zero is published for "no limit". */
  maxPurchases: number;
  relay?: string;
}

export interface RocketLink {
  url: string;
  label: string;
}

export interface RocketImage {
  url: string;
  sha256?: string;
}

export interface Rocket {
  event: NostrEvent;
  id: string;
  coordinate: string;
  /** The `d` tag, exactly as published. */
  name: string;
  author: string;
  createdAt: number;
  mission?: string;
  problem?: Reference;
  /** The rocket this rover belongs to. Rovers never govern a problem tree. */
  carrier?: Reference;
  image?: RocketImage;
  /** Keys that may revise problems in this rocket's tree. Empty means ordinary NIP-1971 rules. */
  editors: string[];
  repositories: Reference[];
  links: RocketLink[];
  products: RocketProduct[];
  addresses: { pubkey: string; address: string }[];
  merits: MeritLot[];
  /** `merit` tags that could not be read. When not zero, totals are incomplete and ledger writes are refused. */
  malformedMerits: number;
  /** Sum of all readable lots. */
  issuedMerits: bigint;
  hasBloom: boolean;
  rulesets: string[];
  /** The first event of this chain: this event's own ID when it says `this`. */
  ignitionId?: string;
  /** The state this event replaced; absent on an ignition event. */
  parentId?: string;
  progress?: number;
  priority?: number;
  attributedMerits?: number;
  bitcoin?: BitcoinBlock;
}

/** Read `<owner>:<request>:<leadtime>:<last update>:<merits>`. */
export function parseMeritLot(value: string | undefined): MeritLot | undefined {
  const fields = value?.split(":") ?? [];
  if (fields.length !== 5) return undefined;
  const [owner, requestId] = fields;
  const [leadtime, lastLeadtimeUpdate, merits] = fields.slice(2).map(parseInteger);
  if (!isHex64(owner) || !isHex64(requestId)) return undefined;
  if (leadtime === undefined || lastLeadtimeUpdate === undefined || merits === undefined) return undefined;
  return { owner, requestId, leadtime, lastLeadtimeUpdate, merits };
}

export const meritLotTag = (lot: MeritLot): string[] => [
  "merit",
  [lot.owner, lot.requestId, lot.leadtime, lot.lastLeadtimeUpdate, lot.merits].join(":"),
];

function safeUrl(url: string, protocols: string[]): boolean {
  // deno-lint-ignore no-control-regex
  if (/[\s\u0000-\u001f\u007f\\]/u.test(url)) return false;
  try {
    const target = new URL(url);
    return protocols.includes(target.protocol) && target.hostname !== "" && !target.username && !target.password;
  } catch {
    return false;
  }
}

const isLink = (url: string): boolean =>
  /^nostr:(?:npub|nprofile|note|nevent|naddr)1[023456789acdefghjklmnpqrstuvwxyz]+$/i.test(url) ||
  safeUrl(url, ["https:", "http:"]);

/** A single-valued, whole-number tag. Absent, repeated or malformed reads as unknown, which is not zero. */
function declaredNumber(tags: string[][], name: string, min: number, max: number): number | undefined {
  const found = tags.filter((tag) => tag[0] === name);
  const value = found.length === 1 && found[0]!.length === 2 ? parseInteger(found[0]![1]) : undefined;
  return value !== undefined && value >= min && value <= max ? value : undefined;
}

/** Parse a kind 31108 event, or return `undefined` when it does not name a rocket. */
export function parseRocket(event: NostrEvent): Rocket | undefined {
  if (!isWellFormed(event) || event.kind !== ROCKET_KIND) return undefined;
  const { tags } = event;
  const name = tags.find((tag) => tag[0] === "d")?.[1];
  if (!name?.trim()) return undefined;

  const editors = new Set<string>();
  const repositories = new Map<string, Reference>();
  const links = new Map<string, RocketLink>();
  const products: RocketProduct[] = [];
  const addresses: { pubkey: string; address: string }[] = [];
  const merits: MeritLot[] = [];
  let malformedMerits = 0;
  let issuedMerits = 0n;
  let carrier: Reference | undefined;
  for (const [tagName, raw = "", relay, marker] of tags) {
    const value = raw.trim();
    if (tagName === "p" && marker?.trim().toLowerCase() === "editor") {
      if (isHex64(value)) editors.add(value);
    } else if (tagName === "repo") {
      if (REPOSITORY_COORDINATE.test(value) && !repositories.has(value)) {
        repositories.set(value, reference(value, relay));
      }
    } else if (tagName === "link") {
      if (isLink(value) && !links.has(value)) links.set(value, { url: value, label: relay?.trim() || value });
    } else if (tagName === "a" && marker?.trim().toLowerCase() === "carrier") {
      if (isRocketCoordinate(value)) carrier ??= reference(value, relay);
    } else if (tagName === "address") {
      const [pubkey, address, extra] = value.split(":");
      if (isHex64(pubkey) && address && extra === undefined) addresses.push({ pubkey, address });
    } else if (tagName === "product") {
      const fields = value.split(":");
      const [price, start, max] = fields.slice(1).map(parseInteger);
      if (
        fields.length === 4 && isHex64(fields[0]) && price !== undefined && start !== undefined && max !== undefined
      ) {
        const { relay: hint } = reference("", relay);
        products.push({
          productId: fields[0],
          priceMillisats: price,
          startTime: start,
          maxPurchases: max,
          ...(hint ? { relay: hint } : {}),
        });
      }
    } else if (tagName === "merit") {
      const lot = parseMeritLot(raw);
      if (lot) {
        merits.push(lot);
        issuedMerits += BigInt(lot.merits);
      } else malformedMerits++;
    }
  }
  // Legacy `r` references come second, so a labelled link to the same URL keeps its label.
  for (const [tagName, raw = ""] of tags) {
    const url = raw.trim();
    if (tagName === "r" && !links.has(url) && safeUrl(url, ["https:"])) links.set(url, { url, label: url });
  }

  const parentTag = firstTag(tags, "parent");
  const parent = parentTag?.[1]?.trim();
  // Some rovers name their carrier in `parent` instead of in a marked `a` tag.
  if (!carrier && isRocketCoordinate(parent)) carrier = reference(parent, parentTag?.[2]);
  const ignition = tagText(tags, "ignition");
  const ignitionId = ignition === "this" ? event.id : ignition;
  const problemTag = firstTag(tags, "problem");
  const problem = problemTag?.[1]?.trim().toLowerCase();
  const imageTag = firstTag(tags, "image");
  const imageUrl = imageTag?.[1]?.trim();
  const sha256 = imageTag?.[2]?.trim();
  const mission = tagText(tags, "mission");
  const progress = declaredNumber(tags, "progress", 0, 100);
  const priority = declaredNumber(tags, "priority", 1, 10);
  const attributedMerits = declaredNumber(tags, "attributed", 0, Number.MAX_SAFE_INTEGER);
  const bitcoin = parseBitcoin(tags);
  return {
    event,
    id: event.id,
    coordinate: `${ROCKET_KIND}:${event.pubkey}:${name}`,
    name,
    author: event.pubkey,
    createdAt: event.created_at,
    ...(mission ? { mission } : {}),
    ...(isProblemCoordinate(problem) ? { problem: reference(problem, problemTag?.[2]) } : {}),
    ...(carrier ? { carrier } : {}),
    ...(imageUrl && safeUrl(imageUrl, ["https:"]) && (!sha256 || isHex64(sha256))
      ? { image: { url: imageUrl, ...(sha256 ? { sha256 } : {}) } }
      : {}),
    editors: [...editors],
    repositories: [...repositories.values()],
    links: [...links.values()],
    products,
    addresses,
    merits,
    malformedMerits,
    issuedMerits,
    hasBloom: tags.some((tag) => tag[0] === "bloom"),
    rulesets: tags.filter((tag) => tag[0] === "ruleset" && tag[1]).map((tag) => tag[1]!),
    ...(isHex64(ignitionId) ? { ignitionId } : {}),
    ...(isHex64(parent) ? { parentId: parent } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(attributedMerits !== undefined ? { attributedMerits } : {}),
    ...(bitcoin ? { bitcoin } : {}),
  };
}

/** The newest state per `(pubkey, d)`. Equal timestamps keep the lowest ID, as NIP-01 requires. */
export function selectRockets(events: Iterable<NostrEvent>): Map<string, Rocket> {
  const heads = new Map<string, Rocket>();
  for (const event of events) {
    if (event?.kind !== ROCKET_KIND) continue;
    const rocket = parseRocket(event);
    if (!rocket) continue;
    const current = heads.get(rocket.coordinate);
    if (!current || newestFirst(event, current.event) < 0) heads.set(rocket.coordinate, rocket);
  }
  return new Map([...heads].sort(([a, x], [b, y]) => compareText(x.name, y.name) || compareText(a, b)));
}

/** Every held state of one rocket, newest first. */
export function rocketHistory(events: Iterable<NostrEvent>, coordinate: string): Rocket[] {
  const states = new Map<string, Rocket>();
  for (const event of events) {
    if (event?.kind !== ROCKET_KIND) continue;
    const rocket = parseRocket(event);
    if (rocket?.coordinate === coordinate) states.set(rocket.id, rocket);
  }
  return [...states.values()].sort((a, b) => newestFirst(a.event, b.event));
}

/** Rocket details an owner may change. The ledger is deliberately not among them. */
export interface RocketDetails {
  mission?: string;
  problem?: Reference | null;
  image?: RocketImage | null;
  repositories?: Reference[];
  links?: RocketLink[];
  editors?: string[];
  bitcoin?: BitcoinBlock;
}

const isEditorTag = (tag: string[]): boolean => tag[0] === "p" && tag[3]?.trim().toLowerCase() === "editor";
const named = (name: string) => (tag: string[]): boolean => tag[0] === name;
const EDITABLE_TAGS = new Set(["mission", "problem", "image", "repo", "link", "bitcoin", "parent", "ignition"]);
const isEditable = (tag: string[]): boolean => EDITABLE_TAGS.has(tag[0] ?? "") || isEditorTag(tag);

function applyDetails(tags: string[][], details: RocketDetails): string[][] {
  const bad = (message: string) => new ProtocolError("BAD_REQUEST", message);
  const { mission, problem, image, repositories, links, editors, bitcoin } = details;
  if (mission !== undefined) {
    const text = mission.trim();
    if (!text || [...text].length >= 140) throw bad("Mission must be 1 to 139 characters.");
    tags = replaceTags(tags, named("mission"), [["mission", text]]);
  }
  if (problem !== undefined) {
    if (problem && !isProblemCoordinate(problem.coordinate)) throw bad("Problem must be a 31971 coordinate.");
    tags = replaceTags(tags, named("problem"), problem ? [["problem", problem.coordinate, problem.relay ?? ""]] : []);
  }
  if (image !== undefined) {
    if (image && !safeUrl(image.url, ["https:"])) throw bad("Image must be an https URL.");
    if (image?.sha256 && !isHex64(image.sha256)) throw bad("Image digest must be a lowercase sha256.");
    const tag = image ? [["image", image.url, ...(image.sha256 ? [image.sha256] : [])]] : [];
    tags = replaceTags(tags, named("image"), tag);
  }
  if (repositories !== undefined) {
    const unique = new Map(repositories.map((item) => [item.coordinate, item]));
    for (const coordinate of unique.keys()) {
      if (!REPOSITORY_COORDINATE.test(coordinate)) throw bad(`Not a 30617 repository coordinate: ${coordinate}`);
    }
    tags = replaceTags(
      tags,
      named("repo"),
      [...unique.values()].map((item) => ["repo", item.coordinate, item.relay ?? ""]),
    );
  }
  if (links !== undefined) {
    for (const link of links) if (!isLink(link.url)) throw bad(`Not a web or nostr: link: ${link.url}`);
    const unique = new Map(links.map((link) => [link.url, link]));
    tags = replaceTags(tags, named("link"), [...unique.values()].map((link) => ["link", link.url, link.label]));
  }
  if (editors !== undefined) {
    for (const editor of editors) assertPubkey(editor, "Editor");
    // Keep an existing editor's tag as published, relay hint included.
    const existing = new Map(tags.filter(isEditorTag).map((tag) => [tag[1], tag]));
    tags = replaceTags(
      tags,
      isEditorTag,
      [...new Set(editors)].map((editor) => existing.get(editor) ?? ["p", editor, "", "editor"]),
    );
  }
  if (bitcoin) tags = replaceTags(tags, named("bitcoin"), [bitcoinTag(bitcoin)]);
  return tags;
}

export interface CreateRocketInput extends RocketDetails {
  pubkey: string;
  name: string;
  mission: string;
  /** Makes this a rover of another rocket. */
  carrier?: Reference;
  createdAt: number;
  /** The rocket already held at this coordinate, if any. Creating over it would erase its ledger. */
  existing?: Rocket;
}

/** An ignition event for a new rocket. */
export function buildRocketCreate(input: CreateRocketInput): UnsignedTemplate {
  assertPubkey(input.pubkey);
  assertTimestamp(input.createdAt);
  const name = input.name.trim();
  if (!name) throw new ProtocolError("BAD_REQUEST", "A rocket needs a name.");
  if (input.existing) {
    throw new ProtocolError("CONFLICT", `Rocket ${input.existing.coordinate} already exists.`, "Edit it instead.");
  }
  let tags: string[][] = [["d", name], ["ruleset", ROCKET_RULESET], ["ignition", "this"], ["parent", "this"]];
  if (input.carrier) {
    assertRocketCoordinate(input.carrier.coordinate);
    tags.push(["a", input.carrier.coordinate, input.carrier.relay ?? "", "carrier"]);
  }
  tags = applyDetails(tags, input);
  return { kind: ROCKET_KIND, created_at: input.createdAt, content: "", tags };
}

/**
 * The next state of a rocket: every tag of the current head, with `parent` and `ignition` advanced. Shared by edits and
 * ledger additions, so both enforce that only the creator publishes and only on top of the head they read.
 */
export function advanceRocket(head: Rocket, pubkey: string, createdAt: number): UnsignedTemplate {
  assertTimestamp(createdAt);
  if (pubkey !== head.author) {
    throw new ProtocolError("PERMISSION", "Only the rocket's creator can publish its state.");
  }
  if (createdAt <= head.createdAt) {
    throw new ProtocolError("CONFLICT", "created_at must be later than the rocket state it replaces.");
  }
  let tags = head.event.tags.map((tag) => [...tag]);
  tags = replaceTags(tags, named("ignition"), [["ignition", head.ignitionId ?? head.id]]);
  // A rover may name its carrier in `parent`; that link is not a revision pointer and must survive.
  const carrierParent = isRocketCoordinate(tagText(tags, "parent"));
  if (!carrierParent) tags = replaceTags(tags, named("parent"), [["parent", head.id]]);
  return { kind: ROCKET_KIND, created_at: createdAt, content: head.event.content, tags };
}

/** Throw when a rocket's new state is longer than readers accept. */
export function assertReadable(next: UnsignedTemplate): void {
  const length = eventLength(next);
  if (length <= MAX_EVENT_LENGTH) return;
  throw new ProtocolError(
    "REFUSED",
    `The rocket's state would have ${length} characters; readers accept ${MAX_EVENT_LENGTH}.`,
  );
}

/** Change a rocket's details, carrying over every merit, ledger and unknown tag untouched. */
export function buildRocketEdit(
  head: Rocket,
  pubkey: string,
  changes: RocketDetails,
  createdAt: number,
): UnsignedTemplate {
  const next = advanceRocket(head, pubkey, createdAt);
  next.tags = applyDetails(next.tags, changes);
  assertLedgerPreserved(head.event, next);
  assertReadable(next);
  return next;
}

type TaggedEvent = Pick<NostrEvent, "kind" | "tags" | "content">;

/**
 * Throw unless `after` carries every protected tag of `before`, unchanged and in order, and adds nothing except
 * `added`. Protected means every tag that `RocketDetails` cannot change: merits, sats, swaps, auctions, products,
 * addresses, bloom filters, proofs, the name, and anything unknown.
 */
export function assertLedgerPreserved(before: TaggedEvent, after: TaggedEvent, added: string[][] = []): void {
  const refuse = (message: string) => new ProtocolError("REFUSED", message);
  if (after.kind !== before.kind || after.content !== before.content) {
    throw refuse("The new rocket state changes the event's kind or content.");
  }
  const encode = (tags: string[][]) => tags.filter((tag) => !isEditable(tag)).map((tag) => JSON.stringify(tag));
  const kept = encode(before.tags);
  const next = encode(after.tags);
  for (const tag of encode(added)) {
    const at = next.lastIndexOf(tag);
    if (at < 0) throw refuse("The new rocket state is missing a tag it was meant to add.");
    next.splice(at, 1);
  }
  const held = new Set(before.tags.filter(named("merit")).map((tag) => parseMeritLot(tag[1])?.requestId));
  for (const tag of added) {
    const lot = tag[0] === "merit" ? parseMeritLot(tag[1]) : undefined;
    if (tag[0] === "merit" && !lot) throw refuse("An added merit entry is malformed.");
    if (lot && held.has(lot.requestId)) throw refuse(`Merit request ${lot.requestId} is already in the ledger.`);
    if (lot) held.add(lot.requestId);
  }
  if (kept.length !== next.length || kept.some((tag, index) => tag !== next[index])) {
    const missing = kept.filter((tag) => !next.includes(tag)).length;
    throw refuse(
      `The new rocket state would drop, change, add or reorder protected tags (${missing} missing or altered).`,
    );
  }
}
