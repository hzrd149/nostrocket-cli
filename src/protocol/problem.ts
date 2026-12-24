/** Kind 31971 problem revisions (NIP-1971): parsing, statuses and the lifecycle table. */
import {
  type BitcoinBlock,
  compareText,
  coordinateOwner,
  isHex64,
  isProblemCoordinate,
  isRocketCoordinate,
  isWellFormed,
  type NostrEvent,
  parseBitcoin,
  PROBLEM_KIND,
  type Reference,
  reference,
  REPOSITORY_COORDINATE,
} from "./types.ts";

export const PROBLEM_STATUSES = ["draft", "rfm", "big", "children", "open", "claimed", "patched", "closed"] as const;
export type ProblemStatus = (typeof PROBLEM_STATUSES)[number];
/** Statuses a new problem may start in: `claimed` and `patched` need an event that refers to it. */
export const GENESIS_STATUSES = ["draft", "rfm", "big", "children", "open", "closed"] as const;
export type GenesisStatus = (typeof GENESIS_STATUSES)[number];
export type ChildStatus = "rfm" | "open";

/** NIP-1971's lifecycle table. */
export const STATUS_TRANSITIONS: Readonly<Record<ProblemStatus, readonly ProblemStatus[]>> = {
  draft: ["rfm", "big", "open", "closed"],
  rfm: ["draft", "big", "open", "claimed", "closed"],
  big: ["children", "open", "closed"],
  children: ["open", "patched", "closed"],
  open: ["big", "children", "claimed", "patched", "closed"],
  claimed: ["open", "patched", "closed"],
  patched: ["open", "claimed", "closed"],
  closed: ["open"],
};

export const isProblemStatus = (value: unknown): value is ProblemStatus =>
  (PROBLEM_STATUSES as readonly unknown[]).includes(value);

/** Whether a revision may move a problem between two statuses. Keeping the same status is always allowed. */
export const canTransition = (from: ProblemStatus, to: ProblemStatus): boolean =>
  from === to || STATUS_TRANSITIONS[from].includes(to);

/** One parsed revision. A claim by its author, not yet a trusted statement: see `buildProblemState`. */
export interface ProblemRevision {
  event: NostrEvent;
  id: string;
  coordinate: string;
  owner: string;
  problemId: string;
  author: string;
  createdAt: number;
  title: string;
  /** Short summary from the `tldr` or `para` tag, when there is one. */
  summary?: string;
  /** The content. Without any, the `para` tags stand in, except a single one that already is the summary. */
  description: string;
  status: ProblemStatus;
  /** False when the status tag is absent or unknown and `status` is the `open` default. */
  statusDeclared: boolean;
  childStatus?: ChildStatus;
  /** Graph-root coordinate from the `A` tag. */
  root?: string;
  /** The graph root's first event, from the `E` tag. */
  rootGenesisId?: string;
  /** Direct parents, deduplicated, never including the problem itself. */
  parents: string[];
  previousIds: string[];
  genesisId?: string;
  /** Keys carrying the `maintainer` marker. */
  maintainers: string[];
  rockets: Reference[];
  repositories: Reference[];
  bitcoin?: BitcoinBlock;
  /** Claim this revision acknowledges. Only a well-formed `["claim", id, claimant]` counts. */
  claim?: { eventId: string; claimant: string };
  patches: { eventId: string; author: string }[];
}

/** Markers that mean "this `a` tag is a direct parent". Older events write `parent` where the relay hint belongs. */
export const isParentTag = (tag: readonly string[]): boolean =>
  tag[0] === "a" && isProblemCoordinate(tag[1]) && (!tag[3] || tag[3] === "parent");

/** An `a` tag that gives the problem's rocket. */
export const isRocketTag = (tag: readonly string[]): boolean =>
  tag[0] === "a" && isRocketCoordinate(tag[1]) && (!tag[3] || tag[3] === "rocket");

/** An `a` tag that gives a repository for the work. Other markers mean something else and are left alone. */
export const isRepositoryTag = (tag: readonly string[]): boolean =>
  tag[0] === "a" && REPOSITORY_COORDINATE.test(tag[1] ?? "") && (!tag[3] || tag[3] === "repository");

function firstLine(text: string): string | undefined {
  // Most titles are one plain line already.
  if (!/[\r\n#]/.test(text)) return text.trim() || undefined;
  return text.split(/\r?\n/).map((line) => line.replace(/^\s*#+\s+/, "").trim()).find(Boolean);
}

/**
 * Parse a kind 31971 event, or return `undefined` when it is not a problem.
 *
 * Other software reuses this kind number, so an event needs a 64-hex `d` and either a title or an `origin` tag. An
 * event without an origin belongs to its own author.
 */
export function parseProblem(event: NostrEvent): ProblemRevision | undefined {
  if (!isWellFormed(event) || event.kind !== PROBLEM_KIND) return undefined;
  const { tags } = event;
  // One pass over the tags: this is the hot path when a daemon rebuilds its state.
  const text: Record<string, string | undefined> = {};
  const links: string[][] = [];
  const paragraphs: string[] = [];
  const previousIds = new Set<string>();
  const maintainers = new Set<string>();
  const patches = new Map<string, { eventId: string; author: string }>();
  const claims: { eventId: string; claimant: string }[] = [];
  let problemId: string | undefined;
  let origin: string | undefined;
  let root: string | undefined;
  let rootGenesisId: string | undefined;
  let genesisId: string | undefined;
  for (const tag of tags) {
    const value = tag[1] ?? "";
    const detail = tag[2];
    const marker = tag[3];
    switch (tag[0]) {
      case "d":
        problemId ??= value;
        break;
      case "a":
        if (marker !== "origin") links.push(tag);
        // Two different origins name no single problem.
        else if (origin !== undefined && origin !== value) return undefined;
        else origin = value;
        break;
      case "A":
        if (root === undefined && isProblemCoordinate(value)) root = value;
        break;
      case "E":
        if (rootGenesisId === undefined && isHex64(value)) rootGenesisId = value;
        break;
      case "e":
        if (marker === "previous") {
          if (isHex64(value)) previousIds.add(value);
        } else if (marker === "genesis" && isHex64(value)) genesisId ??= value;
        break;
      case "p":
        if (marker === "maintainer" && isHex64(value)) maintainers.add(value);
        break;
      case "claim":
        if (isHex64(value) && isHex64(detail)) claims.push({ eventId: value, claimant: detail });
        break;
      case "patch":
        if (isHex64(value) && isHex64(detail)) patches.set(value, { eventId: value, author: detail });
        break;
      case "para":
        if (value.trim()) paragraphs.push(value.trim());
        break;
      case "title":
      case "tldr":
      case "status":
      case "child_status":
        text[tag[0]] ||= value.trim();
    }
  }
  if (!isHex64(problemId) || (origin === undefined && !text.title)) return undefined;
  const coordinate = origin ?? `${PROBLEM_KIND}:${event.pubkey}:${problemId}`;
  if (!isProblemCoordinate(coordinate) || !coordinate.endsWith(problemId)) return undefined;

  const parents = new Set<string>();
  const rockets = new Map<string, Reference>();
  const repositories = new Map<string, Reference>();
  for (const tag of links) {
    const [, value = "", relay] = tag;
    if (isParentTag(tag)) {
      if (value !== coordinate) parents.add(value);
    } else if (isRocketTag(tag)) {
      if (!rockets.has(value)) rockets.set(value, reference(value, relay));
    } else if (isRepositoryTag(tag) && !repositories.has(value)) {
      repositories.set(value, reference(value, relay));
    }
  }

  const { status, child_status: childStatus } = text;
  const summary = text.tldr || paragraphs[0];
  const bitcoin = parseBitcoin(tags);
  return {
    event,
    id: event.id,
    coordinate,
    owner: coordinateOwner(coordinate),
    problemId,
    author: event.pubkey,
    createdAt: event.created_at,
    title: firstLine(text.title || summary || event.content) ?? "Untitled problem",
    ...(summary ? { summary } : {}),
    description: event.content.trim()
      ? event.content
      : (text.tldr || paragraphs.length > 1 ? paragraphs.join("\n\n") : ""),
    status: isProblemStatus(status) ? status : "open",
    statusDeclared: isProblemStatus(status),
    ...(childStatus === "rfm" || childStatus === "open" ? { childStatus } : {}),
    ...(root ? { root } : {}),
    ...(rootGenesisId ? { rootGenesisId } : {}),
    parents: [...parents].sort(compareText),
    previousIds: [...previousIds],
    ...(genesisId ? { genesisId } : {}),
    maintainers: [...maintainers],
    rockets: [...rockets.values()],
    repositories: [...repositories.values()],
    ...(bitcoin ? { bitcoin } : {}),
    ...(claims.length === 1 ? { claim: claims[0]! } : {}),
    patches: [...patches.values()],
  };
}
