/**
 * NIP-09 deletion requests for problems and rockets.
 *
 * Relays may keep serving a deleted event, so "a relay returned it" does not mean it still stands. A request naming an
 * event reaches only that event, and only its author may make it. A request naming a coordinate reaches the whole
 * address, only from the coordinate's owner, and only if it is not older than the head: re-publishing undeletes.
 */
import { compareText, coordinateOwner, DELETION_KIND, isFuture, isWellFormed, type NostrEvent } from "./types.ts";

export interface DeletionMark {
  deletionId: string;
  author: string;
  createdAt: number;
  /** `event` reached one revision; `coordinate` reached the whole address. */
  scope: "event" | "coordinate";
  reason?: string;
}

/** Deletion requests by what they name: an event ID or a coordinate. */
export type DeletionIndex = ReadonlyMap<string, readonly DeletionMark[]>;

/** Index deletion requests, ignoring any dated in the future: those would outlast every later revision. */
export function indexDeletions(events: Iterable<NostrEvent>, now: number): DeletionIndex {
  const index = new Map<string, DeletionMark[]>();
  const seen = new Set<string>();
  for (const event of events) {
    if (event?.kind !== DELETION_KIND || !isWellFormed(event) || seen.has(event.id)) continue;
    if (isFuture(event.created_at, now)) continue;
    seen.add(event.id);
    const reason = event.content.trim();
    const targets = new Map<string, DeletionMark["scope"]>();
    for (const [name, raw] of event.tags) {
      const value = raw?.trim();
      if (!value) continue;
      if (name === "e") targets.set(value.toLowerCase(), "event");
      else if (name === "a") targets.set(value, "coordinate"); // Case-sensitive: a rocket's `d` is free-form.
    }
    for (const [target, scope] of targets) {
      const mark = {
        deletionId: event.id,
        author: event.pubkey,
        createdAt: event.created_at,
        scope,
        ...(reason ? { reason } : {}),
      };
      const list = index.get(target);
      if (list) list.push(mark);
      else index.set(target, [mark]);
    }
  }
  return index;
}

const earliest = (marks: DeletionMark[]): DeletionMark | undefined =>
  marks.sort((a, b) => a.createdAt - b.createdAt || compareText(a.deletionId, b.deletionId))[0];

/** The author's request to delete this one event. */
export const revisionDeletion = (
  index: DeletionIndex,
  event: Pick<NostrEvent, "id" | "pubkey">,
): DeletionMark | undefined =>
  earliest((index.get(event.id) ?? []).filter((mark) => mark.scope === "event" && mark.author === event.pubkey));

/** The coordinate owner's request to delete the whole address, unless the head is newer. */
export const coordinateDeletion = (
  index: DeletionIndex,
  coordinate: string,
  head: NostrEvent,
): DeletionMark | undefined =>
  earliest(
    (index.get(coordinate) ?? []).filter((mark) =>
      mark.scope === "coordinate" && mark.author === coordinateOwner(coordinate) && mark.createdAt >= head.created_at
    ),
  );

/** The deletion in force for a rocket, of either kind. Problems are judged by `buildProblemState`. */
export const deletionFor = (index: DeletionIndex, coordinate: string, head: NostrEvent): DeletionMark | undefined =>
  coordinateDeletion(index, coordinate, head) ?? revisionDeletion(index, head);
