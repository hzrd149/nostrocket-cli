/** Options and rendering the read commands have in common. */
import { Command, ValidationError } from "@cliffy/command";
import { basename } from "@std/path";
import { loadProject, project } from "../context.ts";
import { formatDate } from "../dates.ts";
import { short, time } from "../output.ts";
import { person, shortPerson } from "../people.ts";
import { cleanLine, cleanText } from "../redact.ts";
import { CliError, toCliError } from "../rpc/errors.ts";
import type {
  Checkout,
  CommentDto,
  Listing,
  ProblemRef,
  ProblemRow,
  ReadOptions,
  RelatedRocket,
  RepositorySource,
  SolutionDto,
} from "../rpc/types.ts";

/** A command that reads: every one can force a refresh or stay off the network. */
export function readCommand(description: string) {
  return new Command()
    .description(description)
    .option("--refresh", "Ask the relays again and wait, however fresh the cache is.")
    .option("--offline", "Answer from the cache; contact no relay.", { conflicts: ["refresh"] });
}

export const readParams = (options: ReadOptions): ReadOptions => ({
  ...(options.refresh ? { refresh: true } : {}),
  ...(options.offline ? { offline: true } : {}),
});

/** `--rocket` and `--root`, else the project file's, unless `--all-trees`. A given option replaces both defaults. */
export function scopeParams(options: { rocket?: string; root?: string; allTrees?: boolean }) {
  if (options.rocket !== undefined || options.root !== undefined || options.allTrees) {
    return { rocket: options.rocket, root: options.root };
  }
  const { rocket, root } = loadProject(options);
  const file = (rocket ?? root)?.file;
  return { rocket: rocket?.value, root: root?.value, ...(file === undefined ? {} : { setBy: basename(file) }) };
}

/** For `context`: `--rocket`, else the project file's, and that it is. */
export function selectedParams(options: { rocket?: string }) {
  const { rocket, setBy } = scopeParams({ ...options, root: undefined, allTrees: undefined });
  return rocket === undefined ? {} : { rocket, setBy };
}

/** What the working directory says about its project. Loaded on demand, as few commands need it. */
export const checkoutHere = async (options: unknown): Promise<Checkout> =>
  (await import("../checkout.ts")).readCheckout(Deno.cwd(), loadProject(options));

/** `--rocket`, else the project file's. */
export const rocketParam = (options: { rocket?: string }) => options.rocket ?? project(options).rocket;

/** Only use the checkout's root for a write when the caller explicitly selects it. */
export function createParents(options: unknown, useProjectRoot?: boolean, parents?: string[], newTree?: boolean) {
  if (!useProjectRoot) return parents;
  if (parents !== undefined || newTree) {
    throw new CliError("BAD_REQUEST", "Choose only one: the project root, explicit parents, or a new tree");
  }
  const root = project(options).root;
  if (!root) throw new CliError("BAD_REQUEST", "No root is configured for this checkout");
  return [root];
}

/** For options that count something: a negative number is a mistake in the command line. */
export const whole = {
  value: (count: number): number => {
    if (count >= 0) return count;
    throw new ValidationError(`Expected a whole number from 0, but got "${count}".`);
  },
};

/** For options in a notation of their own: what `parse` refuses is a mistake in the command line. */
export const readable = (parse: (input: string) => unknown) => ({
  value: (input: string): string => {
    try {
      parse(input);
      return input;
    } catch (error) {
      const { message, hint } = toCliError(error);
      throw new ValidationError(hint ? `${message}. ${hint}` : message);
    }
  },
});

/** For options that take a list of known words. */
export const among = (known: readonly string[]) => ({
  value: (words: string[]): string[] => words.map((word) => knownWord(word, known)),
});

/** A word that must be one of a few. */
export function knownWord(word: string, known: readonly string[]): string {
  if (known.includes(word)) return word;
  throw new ValidationError(`Unknown value "${cleanLine(word)}". Known: ${known.join(", ")}.`);
}

export const LIMIT_HELP = (count: number) => `Most rows to show; 0 for all (default ${count}).`;
export const ROCKET_HELP = "Only this rocket's tree: name, coordinate, naddr, or npub…/Name.";
export const ROOT_HELP = "Only the tree below this problem.";
export const ALL_HELP = "Every tree, whatever .nostrocket.json says.";

/** Say how much of a list is shown. */
export function footer(shown: number, { total, truncated }: Listing, noun = "shown"): void {
  if (truncated) console.log(`${shown} of ${total} ${noun}; use --limit 0 for all`);
}

/** A date for tables. */
export const day = (seconds: number | undefined): string => formatDate(seconds, "short");
export const line = (text: string): void => console.log(cleanLine(text));

/** Marks that must not be missed next to a title. */
export const marks = (row: ProblemRow): string =>
  `${row.unverified ? " [UNVERIFIED]" : ""}${row.deleted ? " [DELETED]" : ""}`;

export const COORDINATES_HELP = "Give each problem's full coordinate, 31971:owner:id, as other apps want it.";

/** What names a problem in a list: its coordinate when that was asked for, else a short ID. */
export const nameOf = (ref: ProblemRef): string => ref.coordinate ?? short(ref.id, 8);

export const refLine = (ref: ProblemRef): string => `${nameOf(ref)}  ${ref.status.padEnd(10)}  ${ref.title}`;

export const rocketName = (coordinate: string | undefined): string => coordinate?.split(":").slice(2).join(":") ?? "";

const RELATIONS: Record<RelatedRocket["relation"], string> = {
  governs: "speaks for the tree",
  competes: "has an equal right to the tree",
  same: "about this same problem",
  encloses: "about a problem above it",
  nested: "about a problem below it",
  none: "not about this tree",
};
/** How a rocket relates to a problem, in words. */
export const relationText = ({ relation, problem }: Pick<RelatedRocket, "relation" | "problem">): string =>
  RELATIONS[relation] +
  (problem && (relation === "encloses" || relation === "nested") ? ` (${short(problem, 8)})` : "");

export const UNVOUCHED = "[UNVOUCHED]";

/** Who names a repository. */
export function sourceText(from: RepositorySource): string {
  const doubt = "unverified" in from ? " [UNVERIFIED]" : "unvouched" in from ? ` ${UNVOUCHED}` : "";
  switch (from.source) {
    case "problem":
      return `this problem${doubt}`;
    case "ancestor":
      return `${short(from.id, 8)} above it${doubt}`;
    default:
      return `rocket ${rocketName(from.rocket)}${doubt}`;
  }
}

/** The other rockets around a problem. Strangers' ones are marked, because anybody can publish one. */
export function relatedRockets(related: (Listing & { items: RelatedRocket[] }) | undefined): void {
  if (!related) return;
  console.log(`\nOther rockets around it${related.truncated ? ` (${related.items.length} of ${related.total})` : ""}:`);
  for (const rocket of related.items) {
    line(
      `  ${rocket.name}${rocket.unvouched ? ` ${UNVOUCHED}` : ""}  by ${shortPerson(rocket.creator)}  ${
        relationText(rocket)
      }${rocket.hasRepository ? "; has code" : ""}`,
    );
  }
}

/** An indented block of someone else's text. */
export function block(text: string, indent = "  "): void {
  for (const row of cleanText(text).split("\n")) console.log(`${indent}${row}`);
}

export function comment(item: CommentDto & Pick<SolutionDto, "declined" | "links">): void {
  console.log(`${short(item.id, 8)}  ${time(item.at)}  ${person(item.by)}${item.declined ? "  (declined)" : ""}`);
  if (item.replyTo) console.log(`  in reply to ${short(item.replyTo, 8)}`);
  for (const link of item.links ?? []) block(link);
  if (item.content) block(item.content);
  if (item.truncated) console.log("  (cut; --full shows all)");
}
