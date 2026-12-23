/** Kind 30617 repository announcements (NIP-34): where the code that rockets and problems name can be found. */
import { firstTag, isHex64, isWellFormed, type NostrEvent, REPOSITORY_KIND } from "./types.ts";

/** Most addresses, and most maintainers, read from one announcement. */
const MAX_ADDRESSES = 50;

export interface RepositoryAnnouncement {
  id: string;
  coordinate: string;
  author: string;
  createdAt: number;
  /** Addresses for `git clone`, as published. */
  clone: string[];
  /** Pages to browse it, as published. */
  web: string[];
  /** Relays for patches and pull requests, distinct from relay hints on references. */
  relays: string[];
  /** Keys it names as maintainers. Only its author says so. */
  maintainers: string[];
}

/** Read an announcement; undefined when it is none. */
export function parseRepository(event: NostrEvent): RepositoryAnnouncement | undefined {
  if (!isWellFormed(event) || event.kind !== REPOSITORY_KIND) return undefined;
  const identifier = firstTag(event.tags, "d")?.[1];
  if (!identifier) return undefined;
  const values = (name: string) =>
    event.tags.flatMap((tag) => tag[0] === name ? tag.slice(1, 1 + MAX_ADDRESSES) : []).slice(0, MAX_ADDRESSES);
  return {
    id: event.id,
    coordinate: `${REPOSITORY_KIND}:${event.pubkey}:${identifier}`,
    author: event.pubkey,
    createdAt: event.created_at,
    clone: values("clone"),
    web: values("web"),
    relays: values("relays"),
    maintainers: values("maintainers").filter(isHex64),
  };
}
