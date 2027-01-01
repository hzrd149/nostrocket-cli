/** NIP-22 discussion on problem coordinates and on individual claims and solutions. */
import {
  type CommentEventPointer,
  createCommentTagsForEvent,
  createCommentTagsFromCommentPointer,
  getCommentEventPointer,
} from "applesauce-common/helpers/comment";
import { createReplaceableAddress } from "applesauce-core/helpers/event";
import type { ProblemAction } from "./actions.ts";
import {
  CLAIM_KIND,
  COMMENT_KIND,
  firstTag,
  isHex64,
  isProblemCoordinate,
  isWellFormed,
  type NostrEvent,
  PROBLEM_KIND,
  ProtocolError,
  SOLUTION_KIND,
  type UnsignedTemplate,
} from "./types.ts";

/** An event root can arrive before its problem is known. Resolve its coordinate only from the held root. */
export function commentRoot(event: NostrEvent): string | CommentEventPointer | undefined {
  if (event.kind !== COMMENT_KIND || !isWellFormed(event)) return undefined;
  const kinds = event.tags.filter(([name]) => name === "K");
  if (kinds.length !== 1) return undefined;
  const kind = kinds[0]![1];
  const addresses = event.tags.filter(([name]) => name === "A");
  if (addresses.length) {
    const coordinate = addresses[0]![1];
    return kind === String(PROBLEM_KIND) && addresses.length === 1 && isProblemCoordinate(coordinate)
      ? coordinate
      : undefined;
  }
  if (kind !== String(CLAIM_KIND) && kind !== String(SOLUTION_KIND)) return undefined;
  if (event.tags.filter(([name]) => name === "E").length !== 1) return undefined;
  const root = getCommentEventPointer(event.tags, true);
  return root && isHex64(root.id) ? root : undefined;
}

/** Replies to two different actions can have the same text without being retries. */
export function sameCommentParent(previous: UnsignedTemplate, next: UnsignedTemplate): boolean {
  const target = (event: UnsignedTemplate) => firstTag(event.tags, "a")?.[1] ?? firstTag(event.tags, "e")?.[1];
  return target(previous) === target(next);
}

export function replyTags(
  coordinate: string,
  reply: string,
  parent: ProblemAction | undefined,
  relay: string,
): string[][] {
  if (!parent || parent.coordinate !== coordinate || !parent.id.startsWith(reply.trim().toLowerCase())) {
    throw new ProtocolError("NOT_FOUND", "The reply target is not held on this problem.");
  }
  // Use a copy because Applesauce caches decoded pointers on comment events.
  return createCommentTagsForEvent({ ...parent.event }, relay);
}

/** A maintainer can author a revision without owning the root coordinate. */
export function problemCommentTags(owner: string, identifier: string, head: NostrEvent, relay: string): string[][] {
  const root = { type: "address", pubkey: owner, identifier, kind: PROBLEM_KIND, relay } as const;
  return [
    ...createCommentTagsFromCommentPointer(root, true),
    ["a", createReplaceableAddress(PROBLEM_KIND, owner, identifier), relay],
    ...createCommentTagsFromCommentPointer({
      type: "event",
      id: head.id,
      pubkey: head.pubkey,
      kind: PROBLEM_KIND,
      relay,
    }),
  ];
}
