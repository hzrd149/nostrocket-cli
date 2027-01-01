import { commentRoot } from "./comments.ts";
import {
  CLAIM_KIND,
  COMMENT_KIND,
  coordinateOwner,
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

/** Resolve replies to the actual action, never an address supplied by a reply author. */
export function parseAction(event: NostrEvent, roots?: ReadonlyMap<string, ProblemAction>): ProblemAction | undefined {
  if (!event) return undefined;
  let coordinate: string;
  let type: ProblemAction["type"];
  if (event.kind === COMMENT_KIND) {
    const root = commentRoot(event);
    if (!root) return undefined;
    if (typeof root === "string") coordinate = root;
    else {
      const target = roots?.get(root.id);
      if (!target || root.kind !== target.event.kind || (root.pubkey && root.pubkey !== target.author)) {
        return undefined;
      }
      coordinate = target.coordinate;
    }
    type = "comment";
  } else {
    if ((event.kind !== CLAIM_KIND && event.kind !== SOLUTION_KIND) || !isWellFormed(event)) return undefined;
    const addresses = event.tags.filter(([name]) => name === "a");
    const address = addresses[0]?.[1];
    if (addresses.length !== 1 || !isProblemCoordinate(address)) return undefined;
    coordinate = address;
    const owner = coordinateOwner(address);
    if (!event.tags.some(([name, key]) => name === "p" && key === owner)) return undefined;
    type = event.kind === CLAIM_KIND ? "claim" : "patched";
  }
  const revisions = event.tags.filter(([name]) => name === "e");
  const references = revisions.map((tag) => tag[1]).filter(isHex64);
  if (type !== "comment" && (revisions.length !== 1 || references.length !== 1)) return undefined;
  return {
    type,
    event,
    id: event.id,
    author: event.pubkey,
    createdAt: event.created_at,
    coordinate,
    references,
    links: type === "patched" ? event.tags.flatMap(([name, uri]) => name === "r" && uri ? [uri] : []) : [],
  };
}

/** Index workflow events by problem, without duplicates, oldest first. Resolve comments after their roots. */
export function indexActions(events: Iterable<NostrEvent>): ActionIndex {
  const index = new Map<string, ProblemAction[]>();
  const roots = new Map<string, ProblemAction>();
  const comments = new Map<string, NostrEvent>();
  for (const event of events) {
    if (event?.kind === COMMENT_KIND) comments.set(event.id, event);
    else {
      const action = parseAction(event);
      if (action) roots.set(action.id, action);
    }
  }
  function add(action: ProblemAction) {
    const list = index.get(action.coordinate);
    if (list) list.push(action);
    else index.set(action.coordinate, [action]);
  }
  for (const action of roots.values()) add(action);
  for (const event of comments.values()) {
    const action = parseAction(event, roots);
    if (action) add(action);
  }
  for (const list of index.values()) list.sort((a, b) => newestFirst(b.event, a.event));
  return index;
}
