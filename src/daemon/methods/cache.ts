import type { CacheStatus } from "../../rpc/types.ts";
import { MAX_EVENTS } from "../feed.ts";
import { reading } from "../freshness.ts";
import type { Handlers } from "../main.ts";
import type { SessionAccess } from "../session.ts";

export function cacheHandlers(session: SessionAccess): Handlers {
  const status = (): CacheStatus => ({
    path: session.paths.database,
    events: session.store.count(),
    capacity: MAX_EVENTS,
    unread: session.store.unreadCount(),
    unsaved: session.store.unsaved,
    syncedAt: Object.fromEntries(session.store.syncedAt()),
  });
  return {
    "cache.status": status,
    ...reading({
      "cache.refresh": async (_, ctx) => {
        await session.feed.read({ refresh: true }, ctx);
        return status();
      },
    }),
    "cache.checkpoint": async () => {
      await session.store.maintain("checkpoint", session.paths.database);
      return status();
    },
    "cache.backup": async () => {
      await session.store.maintain("backup", session.paths.database);
      return { backup: `${session.paths.database}.backup` };
    },
  };
}
