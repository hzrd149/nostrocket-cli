import { decodePointer } from "applesauce-core/helpers/pointers";
import { CliError } from "../../rpc/errors.ts";
import type { Handlers } from "../main.ts";
import type { SessionAccess } from "../session.ts";

/** Most keys taken at once. The rest go without a name. */
const MAX_KEYS = 500;

/** The key in an npub; nothing for anything else. */
function keyOf(npub: unknown): [string, string][] {
  try {
    const pointer = decodePointer(npub as string);
    return pointer.type === "npub" ? [[pointer.data, npub as string]] : [];
  } catch {
    return [];
  }
}

export function profileHandlers(session: SessionAccess): Handlers {
  return {
    "profile.names": async ({ keys, ask }, { signal }) => {
      if (!Array.isArray(keys)) throw new CliError("BAD_REQUEST", "`keys` must be a list of npubs");
      const npubs = new Map(keys.slice(0, MAX_KEYS).flatMap(keyOf));
      const names = await session.profiles.names([...npubs.keys()], { ask, signal });
      return { names: Object.fromEntries([...names].map(([key, name]) => [npubs.get(key)!, name])) };
    },
  };
}
