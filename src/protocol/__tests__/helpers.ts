import { expect } from "@std/expect";
import {
  buildProblemState,
  type BuildStateOptions,
  type NostrEvent,
  ProtocolError,
  type ProtocolErrorCode,
  type UnsignedTemplate,
} from "../mod.ts";

export const hex = (char: string) => char.repeat(64);
export const OWNER = hex("a");
export const MAINTAINER = hex("b");
export const OUTSIDER = hex("c");
export const EDITOR = hex("d");
export const ROOT_OWNER = hex("e");
export const problem = (owner: string, id: string) => `31971:${owner}:${id.padStart(64, "0")}`;
export const ROOT = problem(ROOT_OWNER, "1");

/** The reader's clock in tests. */
export const CLOCK = 10_000;
export const build = (events: NostrEvent[], options?: BuildStateOptions) => buildProblemState(events, CLOCK, options);

let counter = 0;
/** A distinct 64-hex ID. Later calls sort after earlier ones. */
export const nextId = () => (++counter).toString(16).padStart(64, "0");

export const event = (kind: number, pubkey: string, at: number, tags: string[][], content = ""): NostrEvent => ({
  id: nextId(),
  pubkey,
  created_at: at,
  kind,
  tags,
  content,
  sig: "0".repeat(128),
});

/** Pretend to sign a template. */
export const sign = (template: UnsignedTemplate, pubkey: string): NostrEvent =>
  event(template.kind, pubkey, template.created_at, template.tags, template.content);

export interface RevisionInput {
  by?: string;
  at?: number;
  title?: string;
  status?: string;
  root?: string;
  parents?: string[];
  previous?: NostrEvent | string | (NostrEvent | string)[];
  genesis?: NostrEvent | string;
  maintainers?: string[];
  extra?: string[][];
}

export function revision(coordinate: string, input: RevisionInput = {}): NostrEvent {
  const owner = coordinate.split(":")[1]!;
  const previous = [input.previous ?? []].flat().map((item) => typeof item === "string" ? item : item.id);
  const genesis = typeof input.genesis === "string" ? input.genesis : input.genesis?.id;
  return event(31971, input.by ?? owner, input.at ?? 10, [
    ["d", coordinate.slice(-64)],
    ["title", input.title ?? "Untitled"],
    ["status", input.status ?? "open"],
    ["a", coordinate, "", "origin"],
    ["A", input.root ?? ROOT, ""],
    ...(input.parents ?? (coordinate === ROOT ? [] : [ROOT])).map((parent) => ["a", parent, ""]),
    ...(genesis ? [["e", genesis, "", "genesis", owner]] : []),
    ...previous.map((id) => ["e", id, "", "previous", owner]),
    ...(input.maintainers ?? []).map((key) => ["p", key, "", "maintainer"]),
    ...(input.extra ?? []),
  ]);
}

export const rocketEvent = (
  name: string,
  input: { by?: string; at?: number; editors?: string[]; problem?: string; extra?: string[][] } = {},
) =>
  event(31108, input.by ?? ROOT_OWNER, input.at ?? 5, [
    ["d", name],
    ["ruleset", "334000"],
    ["ignition", "this"],
    ["parent", "this"],
    ["mission", "Test"],
    ...(input.problem === "" ? [] : [["problem", input.problem ?? ROOT, ""]]),
    ...(input.editors ?? []).map((key) => ["p", key, "", "editor"]),
    ...(input.extra ?? []),
  ]);

export const action = (
  coordinate: string,
  target: NostrEvent,
  by: string,
  at: number,
  marker?: "claim" | "patched",
  content = "",
) =>
  event(marker === "claim" ? 1418 : marker ? 1419 : 1111, by, at, [
    ["A", coordinate, ""],
    ["K", "31971"],
    ["a", coordinate, ""],
    ["e", target.id, "", target.pubkey],
    ["k", "31971"],
    ["p", coordinate.split(":")[1]!],
  ], content);

export function expectCode(code: ProtocolErrorCode, run: () => unknown): ProtocolError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(code);
    return error as ProtocolError;
  }
  throw new Error(`Expected ${code}, but nothing was thrown.`);
}

export const fixture = (name: string): NostrEvent[] =>
  Deno.readTextFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url)).trim().split("\n")
    .map((line) => JSON.parse(line));
