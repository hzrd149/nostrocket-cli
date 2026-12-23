/** Turn what a person or agent typed into one problem, rocket, event or key. Never guesses: several matches fail. */
import { decodePointer } from "applesauce-core/helpers/pointers";
import {
  COMMENT_KIND,
  coordinateOwner,
  isHex64,
  isRocketCoordinate,
  type MeritRequest,
  PROBLEM_KIND,
  type ProblemNode,
  type Rocket,
  ROCKET_KIND,
} from "../protocol/mod.ts";
import { unixNow } from "../reactive.ts";
import { CliError } from "../rpc/errors.ts";
import type { ReadOptions } from "../rpc/types.ts";
import { toNpub } from "../signer.ts";
import type { Feed } from "./feed.ts";
import type { HandlerContext } from "./server.ts";
import { chooseRocket, type Snapshot } from "./view.ts";

/** Shortest ID prefix accepted. */
const MIN_PREFIX = 4;
const MAX_CANDIDATES = 20;

/** A reference taken apart. Several fields are set when the text could mean several things. */
interface Reference {
  text: string;
  /** `kind:pubkey:d`. */
  coordinate?: string;
  pubkey?: string;
  /** Rocket name given together with a key: `npub1…/Routstr`. */
  name?: string;
  /** An event ID. */
  id?: string;
  /** Hex prefix of an ID. */
  prefix?: string;
  relays: string[];
}

function parse(input: string): Reference {
  const text = input.trim();
  if (!text) throw new CliError("BAD_REQUEST", "Empty reference");
  const bare = text.replace(/^nostr:/i, "");
  if (/^(npub|nprofile|note|nevent|naddr|nsec)1/i.test(bare)) {
    const [code, ...rest] = bare.split("/");
    if (/^nsec1/i.test(code)) throw new CliError("BAD_REQUEST", "That is a secret key, not a reference");
    let pointer: ReturnType<typeof decodePointer> | undefined;
    try {
      pointer = decodePointer(code.toLowerCase());
    } catch {
      // reported below
    }
    const relays = (pointer?.data as { relays?: string[] } | undefined)?.relays ?? [];
    const name = rest.join("/") || undefined;
    if (pointer?.type === "npub") return { text, pubkey: pointer.data, name, relays };
    if (pointer?.type === "nprofile") return { text, pubkey: pointer.data.pubkey, name, relays };
    if (pointer?.type === "note") return { text, id: pointer.data, relays };
    if (pointer?.type === "nevent") return { text, id: pointer.data.id, relays };
    if (pointer?.type === "naddr") {
      const { kind, pubkey, identifier } = pointer.data;
      return { text, coordinate: `${kind}:${pubkey}:${identifier}`, relays };
    }
    throw new CliError("BAD_REQUEST", `Not a valid ${code.slice(0, code.indexOf("1"))}: ${text}`);
  }
  if (/^\d+:[0-9a-f]{64}:/i.test(text)) return { text, coordinate: text, relays: [] };
  const keyed = /^([0-9a-f]{64})[:/](.+)$/is.exec(text);
  if (keyed) return { text, pubkey: keyed[1].toLowerCase(), name: keyed[2], relays: [] };
  const hex = text.toLowerCase();
  const whole: boolean = isHex64(hex);
  if (whole) return { text, pubkey: hex, id: hex, prefix: hex, relays: [] };
  if (hex.length >= MIN_PREFIX && /^[0-9a-f]+$/.test(hex)) return { text, prefix: hex, relays: [] };
  return { text, relays: [] };
}

function one<T>(noun: string, text: string, found: readonly T[], show: (item: T) => unknown): T | undefined {
  if (found.length <= 1) return found[0];
  throw new CliError(
    "AMBIGUOUS",
    `"${text}" matches ${found.length} ${noun}s`,
    `Use one of the coordinates below${found.length > MAX_CANDIDATES ? ` (first ${MAX_CANDIDATES} shown)` : ""}.`,
    found.slice(0, MAX_CANDIDATES).map(show),
  );
}

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const titleOf = (node: ProblemNode) => (node.head ?? node.candidates[0] ?? node.revisions[0])?.title ?? "";

const problemCandidate = (node: ProblemNode) => ({
  coordinate: node.coordinate,
  title: titleOf(node).slice(0, 120),
  status: node.head?.status ?? "unresolved",
});

function matchProblem(snapshot: Snapshot, ref: Reference): ProblemNode | undefined {
  const { problems } = snapshot.state;
  const pick = (found: ProblemNode[]) => one("problem", ref.text, found, problemCandidate);
  const nodes = [...problems.values()];
  if (ref.coordinate) {
    const coordinate = ref.coordinate.replace(/^(\d+:[0-9a-fA-F]{64}:)(.*)$/s, (_, head, d) => head.toLowerCase() + d);
    // A maintainer's revision has the maintainer's key in its own address. The problem is the one with that ID.
    return problems.get(coordinate) ??
      pick(nodes.filter((node) =>
        coordinate.endsWith(node.problemId) &&
        node.revisions.some((revision) => revision.author === coordinateOwner(coordinate))
      ));
  }
  for (const start of [ref.id, ref.prefix]) {
    if (!start) continue;
    const byProblem = nodes.filter((node) => node.problemId.startsWith(start));
    if (byProblem.length) return pick(byProblem);
    const byRevision = nodes.filter((node) => node.revisions.some((revision) => revision.id.startsWith(start)));
    if (byRevision.length) return pick(byRevision);
    const byAction = [...snapshot.actions].flatMap(([coordinate, list]) =>
      list.some((action) => action.id.startsWith(start)) ? problems.get(coordinate) ?? [] : []
    );
    if (byAction.length) return pick(byAction);
  }
  return pick(nodes.filter((node) => sameText(titleOf(node), ref.text)));
}

const rocketCandidate = (snapshot: Snapshot) => (rocket: Rocket) => ({
  coordinate: rocket.coordinate,
  name: rocket.name,
  creator: toNpub(rocket.author),
  ...(snapshot.deletedRockets.has(rocket.coordinate) ? { deleted: true } : {}),
});

function matchRocket(snapshot: Snapshot, ref: Reference): Rocket | undefined {
  const all = [...snapshot.state.rockets.values()];
  const alive = (rockets: Rocket[]) => {
    const left = rockets.filter((rocket) => !snapshot.deletedRockets.has(rocket.coordinate));
    return one("rocket", ref.text, left.length ? left : rockets, rocketCandidate(snapshot));
  };
  if (ref.coordinate) return snapshot.state.rockets.get(ref.coordinate);
  const named = (rockets: Rocket[], name: string) => {
    const exact = rockets.filter((rocket) => rocket.name === name);
    return alive(exact.length ? exact : rockets.filter((rocket) => sameText(rocket.name, name)));
  };
  if (ref.pubkey) {
    const own = all.filter((rocket) => rocket.author === ref.pubkey);
    if (ref.name) return named(own, ref.name);
    if (own.length) return alive(own);
  }
  const byName = named(all, ref.text);
  if (byName) return byName;
  for (const start of [ref.id, ref.prefix]) {
    if (!start) continue;
    const found = new Set(
      snapshot.rocketEvents.filter((event) => event.id.startsWith(start)).map((event) =>
        `${ROCKET_KIND}:${event.pubkey}:${event.tags.find((tag) => tag[0] === "d")?.[1]}`
      ),
    );
    const matching = all.filter((rocket) => found.has(rocket.coordinate) || rocket.author.startsWith(start));
    if (matching.length) return alive(matching);
  }
  return undefined;
}

/** What part of the problems a command is about. */
export interface Scope {
  /** The problem at the top: the graph root, or the problem a rover is about. */
  top?: string;
  /** The rocket asked for. */
  rocket?: Rocket;
}

/** Options that narrow a command to one tree. */
export interface ScopeOptions {
  rocket?: string;
  root?: string;
}

/** Reads one snapshot and resolves references against it, fetching what is addressed exactly but not cached. */
export class Reader {
  /** Root and the rocket picked to speak for it, when several could. */
  #choice?: [root: string, rocket: string];
  /** Who answered when something was not found at first. */
  #heard?: Awaited<ReturnType<Feed["heard"]>>;

  private constructor(
    private readonly feed: Feed,
    private readonly offline: boolean,
    public snapshot: Snapshot,
    readonly now: number,
    private readonly ctx: Pick<HandlerContext, "progress" | "signal">,
  ) {}

  static async open(
    feed: Feed,
    options: ReadOptions,
    ctx: Pick<HandlerContext, "warn" | "progress" | "signal">,
    live = true,
  ): Promise<Reader> {
    const snapshot = await feed.read(options, ctx, live);
    return new Reader(feed, options.offline === true, snapshot, Math.floor(Date.now() / 1000), ctx);
  }

  /** A later snapshot, with the rocket picked for this one speaking for the same tree. */
  choose(snapshot: Snapshot, now: number = unixNow()): Snapshot {
    return this.#choice ? chooseRocket(snapshot, ...this.#choice, now) : snapshot;
  }

  async problem(input: string): Promise<ProblemNode> {
    const ref = parse(input);
    if (ref.coordinate && !ref.coordinate.startsWith(`${PROBLEM_KIND}:`)) {
      throw new CliError("BAD_REQUEST", `${input} is not a problem; problems have kind ${PROBLEM_KIND}`);
    }
    const id = ref.coordinate ? ref.coordinate.split(":")[2] : ref.id;
    const found = await this.#lookup(() => matchProblem(this.snapshot, ref), ref, async () => {
      if (!id || !isHex64(id)) return;
      await this.feed.find({ kinds: [PROBLEM_KIND], "#d": [id] }, ref.relays);
      if (ref.id) await this.feed.find({ ids: [ref.id], kinds: [PROBLEM_KIND, COMMENT_KIND] }, ref.relays);
    });
    if (found) return found;
    throw await this.#missing(
      `No problem matches "${input}"`,
      "Give a coordinate, naddr, ID prefix (4+ characters) or exact title. `nostrocket problem search` finds text.",
    );
  }

  async rocket(input: string): Promise<Rocket> {
    const ref = parse(input);
    if (ref.coordinate && !isRocketCoordinate(ref.coordinate)) {
      throw new CliError("BAD_REQUEST", `${input} is not a rocket; rockets have kind ${ROCKET_KIND}`);
    }
    const [, owner, ...name] = ref.coordinate?.split(":") ?? [];
    const found = await this.#lookup(() => matchRocket(this.snapshot, ref), ref, async () => {
      if (owner) await this.feed.find({ kinds: [ROCKET_KIND], authors: [owner], "#d": [name.join(":")] }, ref.relays);
    });
    if (found) return found;
    throw await this.#missing(
      `No rocket matches "${input}"`,
      "Give a name, coordinate, naddr, or the creator's key with a name (npub1…/Name). See `nostrocket rocket list`.",
    );
  }

  async meritRequest(input: string): Promise<MeritRequest> {
    const ref = parse(input);
    const start = ref.id ?? ref.prefix;
    if (!start) throw new CliError("BAD_REQUEST", `"${input}" is not a merit request ID or a prefix of one`);
    const match = () =>
      one("merit request", input, this.snapshot.requests.filter((request) => request.id.startsWith(start)), (item) => ({
        id: item.id,
        rocket: item.rocket,
        merits: String(item.merits),
        by: toNpub(item.author),
      }));
    const found = await this.#lookup(match, ref, async () => {
      if (ref.id) await this.feed.find({ ids: [ref.id] }, ref.relays);
    });
    if (found) return found;
    throw await this.#missing(`No merit request matches "${input}"`, "See `nostrocket merit list`.");
  }

  /** The tree a command is limited to; without options, everything. */
  async scope({ rocket, root }: ScopeOptions): Promise<Scope> {
    let scope: Scope = {};
    if (rocket) {
      const found = await this.rocket(rocket);
      if (!found.problem) {
        if (!root) throw new CliError("NOT_FOUND", `${found.name} names no problem, so it has no problem tree`);
        scope = { rocket: found };
      } else {
        scope = { rocket: found, top: found.problem.coordinate };
        if (!this.snapshot.state.problems.has(scope.top!)) {
          await this.#lookup(() => undefined, { text: "", relays: [] }, () =>
            this.feed.find(
              { kinds: [PROBLEM_KIND], "#d": [scope.top!.split(":")[2]] },
              found.problem!.relay ? [found.problem!.relay] : [],
            ));
        }
        const authority = this.snapshot.state.authorities.get(scope.top!);
        if (authority?.competing.includes(found.coordinate)) {
          this.#choice = [scope.top!, found.coordinate];
          this.snapshot = this.choose(this.snapshot, this.now);
        }
      }
    }
    if (root) scope.top = (await this.problem(root)).coordinate;
    if (scope.top) {
      if (!this.snapshot.state.problems.has(scope.top)) {
        throw await this.#missing(
          `No relay has the problem ${scope.top}${scope.rocket ? ` that ${scope.rocket.name} is about` : ""}`,
        );
      }
      this.feed.follow(this.snapshot, this.snapshot.state.problems.get(scope.top)!.root ?? scope.top);
    }
    return scope;
  }

  /** Match; when that fails, let `fetch` ask the relays for exactly this and match again. */
  async #lookup<T>(match: () => T | undefined, ref: Reference, fetch: () => Promise<void>): Promise<T | undefined> {
    const look = async () => {
      this.snapshot = this.choose(await this.feed.current(), this.now);
      return match();
    };
    const held = match();
    if (held || this.offline) return held;
    // The relays may not have answered since the daemon started.
    this.#heard = await this.feed.heard(this.ctx);
    const found = this.#heard.any ? await look() : undefined;
    // A bare title or short prefix cannot be asked for: relays match whole values only.
    if (found || (!ref.coordinate && !ref.id && ref.text)) return found;
    await fetch();
    return await look();
  }

  /** The error for something that was not found: whoever is told that it does not exist may create it again. */
  async #missing(message: string, hint?: string): Promise<CliError> {
    if (this.offline) return new CliError("NOT_FOUND", `${message} in the cache; no relay was asked`, hint);
    const { any, missing } = this.#heard ?? await this.feed.heard(this.ctx);
    if (any && missing.length) {
      const who = missing.length === 1 ? "1 relay" : `${missing.length} relays`;
      return new CliError(
        "NOT_FOUND",
        `${message}. ${who} did not answer and may have it: ${missing.join(", ")}`,
        hint,
        {
          relays: missing,
        },
      );
    }
    if (any) return new CliError("NOT_FOUND", message, hint);
    return new CliError(
      "RELAYS_UNAVAILABLE",
      `${message} in the cache, and no relay has answered in full: it may exist all the same`,
      "Check the network and `nostrocket status`, then try again. Do not take it for missing.",
    );
  }
}

/** A key as typed: npub, nprofile or 64 hex characters. */
export function parseKey(input: string): string {
  const { pubkey, name } = parse(input);
  if (!pubkey || name) {
    throw new CliError("BAD_REQUEST", `"${input}" is not a public key`, "Use an npub or 64-character hex.");
  }
  return pubkey;
}

/** The identity `--mine` and `--for-me` are about. */
export function requireIdentity(pubkey: string | undefined, what: string): string {
  if (pubkey) return pubkey;
  throw new CliError(
    "NO_SIGNER",
    `${what} needs to know who you are, and no signer is configured`,
    "Run `nostrocket signer login`, `signer connect` or `signer set-key`.",
  );
}
