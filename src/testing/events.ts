/** Throwaway identities and signed events for tests. */
import { type EventTemplate, finalizeEvent, type NostrEvent } from "applesauce-core/helpers/event";
import { generateSecretKey, getPublicKey } from "applesauce-core/helpers/keys";

/** A generated key that can sign synchronously. */
export interface TestKey {
  readonly secret: Uint8Array;
  readonly pubkey: string;
  /** Sign an event; everything but the kind has a default. */
  sign(template: Partial<EventTemplate> & { kind: number }): NostrEvent;
}

/** Create a throwaway identity. */
export function testKey(): TestKey {
  const secret = generateSecretKey();
  return {
    secret,
    pubkey: getPublicKey(secret),
    sign: (template) =>
      finalizeEvent({ created_at: Math.floor(Date.now() / 1000), tags: [], content: "", ...template }, secret),
  };
}

const now = () => Math.floor(Date.now() / 1000);

/** What {@link problemEvent} puts in a revision. */
export interface ProblemFields {
  /** 64 hex characters; the same for every revision of a problem. */
  id: string;
  title?: string;
  status?: string;
  /** Coordinate of the graph root, when it is not this problem. */
  root?: string;
  parents?: string[];
  maintainers?: string[];
  /** Key that owns the problem, when someone else signs. */
  owner?: string;
  previous?: string;
  genesis?: string;
  at?: number;
  content?: string;
  tags?: string[][];
}

/** The coordinate of a problem. */
export const problemAt = (owner: string, id: string): string => `31971:${owner}:${id}`;

/** A signed problem revision (kind 31971). */
export function problemEvent(key: TestKey, fields: ProblemFields): NostrEvent {
  const { id, title = "A problem", status = "open", parents = [], maintainers = [], previous, genesis } = fields;
  const own = problemAt(fields.owner ?? key.pubkey, id);
  return key.sign({
    kind: 31971,
    created_at: fields.at ?? now(),
    content: fields.content ?? "",
    tags: [
      ["d", id],
      ["title", title],
      ["status", status],
      ["a", own, "", "origin"],
      ["A", fields.root ?? own, "", "root"],
      ...parents.map((parent) => ["a", parent, "", "parent"]),
      ...maintainers.map((maintainer) => ["p", maintainer, "", "maintainer"]),
      ...(previous ? [["e", previous, "", "previous"]] : []),
      ...(genesis ? [["e", genesis, "", "genesis"]] : []),
      ...(fields.tags ?? []),
    ],
  });
}

/** A signed rocket state (kind 31108). */
export function rocketEvent(
  key: TestKey,
  { name, problem, at, tags = [] }: { name: string; problem?: string; at?: number; tags?: string[][] },
): NostrEvent {
  return key.sign({
    kind: 31108,
    created_at: at ?? now(),
    tags: [
      ["d", name],
      ["ruleset", "334000"],
      ["ignition", "this"],
      ...(problem ? [["problem", problem]] : []),
      ...tags,
    ],
  });
}

/** A signed comment, claim or solution on a problem revision. */
export function actionEvent(
  key: TestKey,
  coordinate: string,
  revision: string,
  { marker, at, content = "" }: { marker?: "claim" | "patched"; at?: number; content?: string } = {},
): NostrEvent {
  return key.sign({
    kind: marker === "claim" ? 1418 : marker ? 1419 : 1111,
    created_at: at ?? now(),
    content,
    tags: [
      ...(marker ? [] : [["A", coordinate], ["K", "31971"], ["k", "31971"]]),
      ["a", coordinate],
      ["e", revision],
      ...(marker ? [["p", coordinate.split(":")[1]!]] : []),
    ],
  });
}

/** A signed profile (kind 0). Text is published as it is, to test content that is no profile. */
export const profileEvent = (key: TestKey, content: Record<string, unknown> | string, at?: number): NostrEvent =>
  key.sign({
    kind: 0,
    created_at: at ?? now(),
    content: typeof content === "string" ? content : JSON.stringify(content),
  });
