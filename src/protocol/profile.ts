/** Kind 0 profiles (NIP-01, NIP-24): the names people gave themselves. Anybody can take any name. */
import { getProfileContent } from "applesauce-core/helpers/profile";
import { eventLength, isWellFormed, type NostrEvent, PROFILE_KIND } from "./types.ts";

/** Longest name shown. */
const MAX_NAME = 24;
/** Longest profile read. The longest of those in use when it was chosen had 1,055 characters. */
const MAX_PROFILE = 32_000;

/** The start of a Nostr key, or enough hex digits to look like a shortened key or event ID. */
const IDENTIFIER = /n(?:pub|sec|profile)1/i;
const HEX = /[0-9a-f]{8,}/i;

/**
 * A name as one short line that can stand before a key in parentheses; undefined when nothing is left of it. It cannot
 * pose as a key, close or open the parentheses, start another entry of a list, or hide or reorder what is around it.
 */
export function safeName(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const plain = text.slice(0, 1_000).normalize("NFKC")
    .replace(/\s+/gu, " ")
    // Controls, unassigned characters, and all that is invisible: bidi marks, zero-width characters, fillers.
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu, "")
    .replace(/[\p{Ps}\p{Pe}<>,;"`]/gu, " ")
    // Stacked accents run into the lines above and below.
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .replace(/\s+/gu, " ").trim();
  if (!/[\p{L}\p{N}\p{S}\p{P}]/u.test(plain)) return undefined;
  if (IDENTIFIER.test(plain.replace(/[^\p{L}\p{N}]/gu, "")) || HEX.test(plain)) return undefined;
  const characters = [...plain];
  return characters.length > MAX_NAME ? `${characters.slice(0, MAX_NAME - 1).join("").trimEnd()}…` : plain;
}

/**
 * Read a profile; undefined when it is none, so that an older one counts instead. `name` comes first: `display_name` is
 * meant to be the longer, more decorated one.
 */
export function parseProfile(event: NostrEvent): { name?: string } | undefined {
  if (!isWellFormed(event) || event.kind !== PROFILE_KIND || eventLength(event) > MAX_PROFILE) return undefined;
  try {
    const content: unknown = getProfileContent(event);
    if (typeof content !== "object" || content === null || Array.isArray(content)) return undefined;
    const { name, display_name, displayName } = content as Record<string, unknown>;
    const shown = safeName(name) ?? safeName(display_name) ?? safeName(displayName);
    return shown === undefined ? {} : { name: shown };
  } catch {
    // The helper expects some fields to be text.
    return undefined;
  }
}
