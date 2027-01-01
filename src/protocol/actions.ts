import {
  CLAIM_KIND,
  COMMENT_KIND,
  isHex64,
  isProblemCoordinate,
  isWellFormed,
  newestFirst,
  type NostrEvent,
  SOLUTION_KIND,
} from "./types.ts";

export interface ProblemAction {
  type: "comment" | "claim" | "patched";
  event: NostrEvent;
  id: string;
  author: string;
  createdAt: number;
  /** Problem this belongs to. */
  coordinate: string;
  /** Events referred to by `e` tags; the first is normally the problem revision. */
  references: string[];
  /** Work URIs from a solution. */
  links: string[];
}

/** Actions grouped by problem coordinate. */
export type ActionIndex = ReadonlyMap<string, readonly ProblemAction[]>;

/** NIP-22 comments use the root address. Actions use their own kind and origin address. */
export function parseAction(event: NostrEvent): ProblemAction | undefined {
  if (!event || !isWellFormed(event)) return undefined;
  const type = event.kind === COMMENT_KIND
    ? "comment"
    : event.kind === CLAIM_KIND
    ? "claim"
    : event.kind === SOLUTION_KIND
    ? "patched"
    : undefined;
  if (!type) return undefined;
  const values = (name: string) => event.tags.filter((tag) => tag[0] === name);
  const scopes = values(type === "comment" ? "A" : "a");
  const coordinate = scopes[0]?.[1];
  if (scopes.length !== 1 || !coordinate || !isProblemCoordinate(coordinate)) return undefined;
  const revisions = values("e");
  const references = revisions.map((tag) => tag[1]).filter(isHex64);
  if (
    type !== "comment" && (revisions.length !== 1 || references.length !== 1 ||
      !values("p").some((tag) => tag[1] === coordinate.split(":")[1]))
  ) return undefined;
  return {
    type,
    event,
    id: event.id,
    author: event.pubkey,
    createdAt: event.created_at,
    coordinate,
    references,
    links: type === "patched" ? values("r").flatMap(([, uri]) => uri ? [uri] : []) : [],
  };
}

/** Index workflow events by problem, without duplicates, oldest first. Other events are skipped. */
export function indexActions(events: Iterable<NostrEvent>): ActionIndex {
  const index = new Map<string, ProblemAction[]>();
  const seen = new Set<string>();
  for (const event of events) {
    const action = parseAction(event);
    if (!action || seen.has(action.id)) continue;
    seen.add(action.id);
    const list = index.get(action.coordinate);
    if (list) list.push(action);
    else index.set(action.coordinate, [action]);
  }
  for (const list of index.values()) list.sort((a, b) => newestFirst(b.event, a.event));
  return index;
}
