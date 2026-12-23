/** Who an npub is, in text for people. JSON never has these names. */
import type { RpcClient } from "./rpc/client.ts";
import type { ReadOptions } from "./rpc/types.ts";

/** Most people asked about for one answer; the daemon takes no more either. */
const MAX_PEOPLE = 500;
/** How long (ms) the daemon has. It answers sooner by itself, unless it is stuck. */
const PATIENCE = 2_500;

const NPUB = "npub1[02-9ac-hj-np-z]{58}(?![02-9a-z])";
/** Other people's text. Its keys are not about who did what, and one comment may have very many. */
const THEIRS = new Set(["content", "description", "title", "mission", "event"]);

/** What {@link learnNames} was told in this process, by npub. */
const names = new Map<string, string>();

/** The npubs in an answer, each once, in order. */
export function npubsIn(data: unknown): string[] {
  const strings = (value: unknown): string[] => {
    if (typeof value === "string") return [value];
    if (typeof value !== "object" || value === null) return [];
    return Object.entries(value).flatMap(([key, item]) => THEIRS.has(key) ? [] : strings(item));
  };
  return [...new Set(strings(data).flatMap((text) => text.match(new RegExp(NPUB, "g")) ?? []))];
}

/**
 * Ask the daemon for the names of everybody in `data`, before it is shown to people. Without an answer, from an older
 * daemon say, the npubs stand alone. Never fails.
 */
export async function learnNames(
  rpc: Pick<RpcClient, "call">,
  data: unknown,
  { offline, refresh }: ReadOptions = {},
): Promise<void> {
  const keys = npubsIn(data).slice(0, MAX_PEOPLE);
  if (!keys.length) return;
  const { promise: late, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(resolve, PATIENCE);
  try {
    const ask = offline ? "never" : refresh ? "again" : undefined;
    const answer = await Promise.race([rpc.call("profile.names", { keys, ask }), late]);
    for (const key of answer ? keys : []) names.delete(key);
    for (const [npub, name] of Object.entries(answer?.names ?? {})) names.set(npub, name);
  } catch {
    // Names are a courtesy.
  } finally {
    clearTimeout(timer);
  }
}

/** `Name (npub1…)`. The key always stays, because anybody can take any name; the daemon keeps parentheses out of names. */
const withName = (npub: string, shown: string): string => names.has(npub) ? `${names.get(npub)} (${shown})` : shown;

/** A person, with the whole npub. */
export const person = (npub: string): string => withName(npub, npub);

/** A person in a table or a line with much else. DTOs carry the npub, so commands never need to encode one. */
export const shortPerson = (npub: string | undefined): string =>
  npub && npub.length > 20 ? withName(npub, `${npub.slice(0, 12)}…${npub.slice(-6)}`) : npub ?? "";

/** Whether this person's name is known, for places that otherwise do not show who it is. */
export const isNamed = (npub: string): boolean => names.has(npub);

/**
 * Text that the daemon wrote, with names beside the npubs. Quoted titles, commands in backticks and `npub1…/Name` stay as
 * they are.
 */
export const withNames = (text: string): string =>
  text.replace(
    new RegExp(`"[^"]*"|\`[^\`]*\`|\\b${NPUB}(?!/)`, "g"),
    (found) => /^["`]/.test(found) ? found : person(found),
  );
