import { Command } from "@cliffy/command";
import { withDaemon } from "../context.ts";
import { fields, sentence, short, show as print, table, time } from "../output.ts";
import { person, shortPerson, withNames } from "../people.ts";
import type { ProblemDetail, ProblemList, ProblemRow, ProblemShow, ProblemTree } from "../rpc/types.ts";
import { PROBLEM_STATUSES } from "../protocol/problem.ts";
import { unclaim, withdraw } from "./withdraw.ts";
import * as write from "./problem-write.ts";
import {
  ALL_HELP,
  among,
  block,
  comment,
  COORDINATES_HELP,
  day,
  footer,
  LIMIT_HELP,
  line,
  marks,
  nameOf,
  readCommand,
  readParams,
  refLine,
  relatedRockets,
  ROCKET_HELP,
  rocketName,
  ROOT_HELP,
  scopeParams,
  whole,
} from "./shared.ts";

const STATUSES = among([...PROBLEM_STATUSES, "unresolved"]);
const REF = "Problem: coordinate, naddr, unique ID prefix (4+ characters) or exact title.";

const waiting = ({ total, items: [first] }: NonNullable<ProblemRow["pendingClaims"]>, date = time): string =>
  `${shortPerson(first.by)} since ${date(first.at)}${total > 1 ? ` and ${total - 1} more` : ""}`;

const note = (row: ProblemRow): string =>
  [
    ...(row.blocked ?? []).map((reason) => sentence(reason, "short")),
    ...(row.pendingClaims ? [`claim to acknowledge: ${waiting(row.pendingClaims, day)}`] : []),
    ...(row.solutions ? [`${row.solutions} ${row.solutions === 1 ? "solution" : "solutions"}`] : []),
  ].join("; ");

export function renderProblems(list: ProblemList): void {
  table(
    ["id", "status", "updated", "rocket", "title", "note"],
    list.problems.map((row) => [
      nameOf(row),
      row.status,
      day(row.updatedAt),
      rocketName(row.rocket ?? list.rocket),
      short(row.title, 70) + marks(row),
      note(row),
    ]),
  );
  footer(list.problems.length, list);
}

function renderTree(tree: ProblemTree): void {
  for (const row of tree.problems) {
    const more = row.repeated
      ? " (shown above)"
      : row.claim && !row.claim.expired
      ? ` (${shortPerson(row.claim.by)})`
      : "";
    line(`${nameOf(row)}  ${"  ".repeat(row.depth)}[${row.status}] ${row.title}${marks(row)}${more}`);
    if (row.summary) line(`          ${"  ".repeat(row.depth)}${row.summary}`);
  }
  footer(tree.problems.length, tree);
  console.log(Object.entries(tree.counts).map(([status, count]) => `${count} ${status}`).join(", "));
  if (tree.governing) line(`the tree is governed by ${rocketName(tree.governing)} (${tree.governing})`);
  relatedRockets(tree.related);
  if (tree.detached) {
    console.log("\nIn this tree, but under no known parent:");
    for (const ref of tree.detached) line(refLine(ref));
  }
}

/** The fields every detailed view of a problem starts with. */
export function renderDetail(problem: Omit<ProblemDetail, "rocket" | "repositories"> & Partial<ProblemDetail>): void {
  line(`${problem.title}${marks(problem)}`);
  fields([
    ["status", problem.unresolved ? `UNRESOLVED: ${problem.unresolved}` : problem.status],
    ["blocked", problem.blocked && sentence(problem.blocked.join("; "))],
    ["coordinate", problem.coordinate],
    ["rocket", problem.rocket],
    ["owner", person(problem.owner)],
    ["maintainers", problem.maintainers?.map(person)],
    ["editors", problem.editors?.map(person)],
    ["created", problem.createdAt && time(problem.createdAt)],
    ["updated", problem.updatedAt && `${time(problem.updatedAt)}, ${problem.revisions} revisions`],
    ["repositories", problem.repositories?.map((repository) => repository.coordinate)],
    [
      "claimed by",
      problem.claim &&
      `${person(problem.claim.by)}${
        problem.claim.expired ? " (expired)" : problem.claim.expiresAt ? ` until ${time(problem.claim.expiresAt)}` : ""
      }`,
    ],
    ["waiting", problem.pendingClaims && `claim to acknowledge: ${waiting(problem.pendingClaims)}`],
    ["competing", problem.competingRockets],
  ]);
  for (const warning of problem.warnings ?? []) line(`warning: ${warning}`);
  for (const item of problem.candidates ?? []) {
    line(`  candidate ${short(item.revision, 8)}  ${item.status}  ${time(item.at)}  ${person(item.by)}  ${item.title}`);
    if (item.changed) line(`    changed: ${item.changed.join(", ")}`);
    for (const [field, value] of Object.entries(item.values ?? {})) {
      const said = typeof value === "string" ? value : value.join(", ");
      const text = field === "maintainers" || field === "claim" ? withNames(said) : said;
      line(`    ${field}: ${text.includes("\n") ? "" : text || "(none)"}`);
      if (text.includes("\n")) block(text, "      ");
    }
    if (item.settle) line(`    settle on it: ${item.settle}`);
  }
  if (problem.summary) {
    console.log("");
    line(problem.summary);
  }
  if (problem.description) {
    console.log("");
    block(problem.description);
    if (problem.descriptionTruncated) console.log("  (cut; --full shows all)");
  }
}

function renderShow(problem: ProblemShow): void {
  renderDetail(problem);
  const { children, solutions } = problem;
  for (const [title, refs] of [["Parents", problem.parents], ["Children", children.items]] as const) {
    if (!refs?.length) continue;
    console.log(`\n${title}:`);
    for (const ref of refs) line(`  ${refLine(ref)}`);
  }
  if (children.truncated) console.log(`  (${children.items.length} of ${children.total}; --full shows all)`);
  if (solutions.total) console.log("\nProposed solutions, newest first:");
  for (const solution of solutions.items) comment(solution);
  if (solutions.truncated) console.log(`  (${solutions.items.length} of ${solutions.total}; --full shows all)`);
  if (problem.comments) console.log(`\n${problem.comments} comments; see \`nostrocket problem comments\``);
}

const list = readCommand("List problems, most recently updated first.")
  .option(
    "--status <status:string[]>",
    "Only these statuses, comma-separated (open, rfm, claimed, …, unresolved).",
    STATUSES,
  )
  .option("--rocket <rocket:string>", ROCKET_HELP)
  .option("--root <problem:string>", ROOT_HELP)
  .option("--all-trees", ALL_HELP, { conflicts: ["rocket", "root"] })
  .option("--parent <problem:string>", "Only direct children of this problem.")
  .option("--mine", "Only problems you own, may revise or have claimed.")
  .option(
    "--review",
    "Only what waits for a maintainer: claims on rfm problems, and proposed solutions whatever the status.",
  )
  .option("--coordinates", COORDINATES_HELP)
  .option("--limit <count:integer>", LIMIT_HELP(50), whole)
  .example("Open problems of one rocket", "nostrocket problem list --rocket Routstr --status open,rfm --json")
  .example("What sits under a problem", "nostrocket problem list --parent 3f2a91c0")
  .example("What you have to decide", "nostrocket problem list --mine --review --json")
  .action((options) =>
    withDaemon(options, async (rpc) => {
      const { status, parent, mine, review, coordinates, limit } = options;
      const params = {
        ...readParams(options),
        ...scopeParams(options),
        status,
        parent,
        mine,
        review,
        coordinates,
        limit,
      };
      await print(rpc, options, await rpc.call("problem.list", params), renderProblems);
    })
  );

const show = readCommand("Show one problem: text, authority, claim, parents, children and the latest solutions.")
  .arguments("<problem:string>")
  .option("--full", "All children and solutions, and no long text cut.")
  .option("--rocket <rocket:string>", "Which rocket speaks for the tree, when several claim it.")
  .example("By ID prefix", "nostrocket problem show 3f2a91c0 --json")
  .example("By title", 'nostrocket problem show "Relay list is hardcoded"')
  .action((options, ref) =>
    withDaemon(options, async (rpc) => {
      const { full, rocket } = options;
      await print(
        rpc,
        options,
        await rpc.call("problem.show", { ...readParams(options), ref, full, rocket }),
        renderShow,
      );
    })
  );

const tree = readCommand("Show a problem tree in reading order, with its counts by status.")
  .arguments("[problem:string]")
  .option("--rocket <rocket:string>", "The rocket whose tree to show.")
  .option("--root <problem:string>", "The problem to start from; same as the argument.")
  .option("--status <status:string[]>", "Only these statuses, comma-separated.", STATUSES)
  .option("--depth <levels:integer>", "How many levels below the top to show.", whole)
  .option("--summaries", "Add each problem's summary.")
  .option("--coordinates", COORDINATES_HELP)
  .option("--limit <count:integer>", LIMIT_HELP(0).replace("default 0", "default all"), whole)
  .example("A rocket's whole tree", "nostrocket problem tree --rocket Routstr")
  .example("Two levels below a problem", "nostrocket problem tree 3f2a91c0 --depth 2 --json")
  .action((options, ref) =>
    withDaemon(options, async (rpc) => {
      const { status, depth, summaries, coordinates, limit } = options;
      const scope = ref === undefined ? scopeParams(options) : { rocket: options.rocket };
      const params = { ...readParams(options), ...scope, ref, status, depth, summaries, coordinates, limit };
      await print(rpc, options, await rpc.call("problem.tree", params), renderTree);
    })
  );

const search = readCommand("Find problems whose title, summary or description has every given word.")
  .arguments("<words...:string>")
  .option("--status <status:string[]>", "Only these statuses, comma-separated.", STATUSES)
  .option("--rocket <rocket:string>", ROCKET_HELP)
  .option("--root <problem:string>", ROOT_HELP)
  .option("--all-trees", ALL_HELP, { conflicts: ["rocket", "root"] })
  .option("--coordinates", COORDINATES_HELP)
  .option("--limit <count:integer>", LIMIT_HELP(50), whole)
  .example("Before reporting a new problem", "nostrocket problem search relay timeout --json")
  .action((options, ...words) =>
    withDaemon(options, async (rpc) => {
      const { status, coordinates, limit } = options;
      const params = {
        ...readParams(options),
        ...scopeParams(options),
        query: words.join(" "),
        status,
        coordinates,
        limit,
      };
      await print(rpc, options, await rpc.call("problem.search", params), renderProblems);
    })
  );

const history = readCommand("List every revision of a problem, newest first, and what each changed.")
  .arguments("<problem:string>")
  .option("--full", "Include each revision's description.")
  .example("Who changed what", "nostrocket problem history 3f2a91c0 --json")
  .action((options, ref) =>
    withDaemon(options, async (rpc) =>
      print(
        rpc,
        options,
        await rpc.call("problem.history", { ...readParams(options), ref, full: options.full }),
        (result) => {
          line(refLine(result.problem));
          table(
            ["revision", "at", "by", "status", "changed", ""],
            result.revisions.map((revision) => [
              short(revision.id, 8),
              day(revision.at),
              shortPerson(revision.by),
              revision.status,
              revision.changed?.join(", "),
              revision.current ? "current" : revision.ignored ? "no authority: ignored" : "",
            ]),
          );
          if (result.missing) line(`not found on any relay: ${result.missing.map((id) => short(id, 8)).join(", ")}`);
        },
      ))
  );

const comments = readCommand("Show the discussion on a problem, newest first. Claims and solutions are not in it.")
  .arguments("<problem:string>")
  .option("--limit <count:integer>", LIMIT_HELP(20), whole)
  .option("--full", "Do not cut long comments.")
  .example("The last five comments", "nostrocket problem comments 3f2a91c0 --limit 5 --json")
  .action((options, ref) =>
    withDaemon(options, async (rpc) => {
      const { limit, full } = options;
      await print(
        rpc,
        options,
        await rpc.call("problem.comments", { ...readParams(options), ref, limit, full }),
        (result) => {
          line(refLine(result.problem));
          for (const item of result.comments) comment(item);
          if (!result.comments.length) console.log("(no comments)");
          footer(result.comments.length, result);
        },
      );
    })
  );

/** `nostrocket problem …`. */
export const problemCommand = new Command()
  .description(`Read and write the problem tracker.\n\n${REF}`)
  .action(function () {
    this.showHelp();
  })
  .command("list", list)
  .command("show", show)
  .command("tree", tree)
  .command("search", search)
  .command("history", history)
  .command("comments", comments)
  .command("create", write.create)
  .command("edit", write.edit)
  .command("status", write.status)
  .command("move", write.move)
  .command(
    "maintainers",
    new Command()
      .description("Change who may revise a problem.")
      .action(function () {
        this.showHelp();
      })
      .command("add", write.maintainers.add)
      .command("remove", write.maintainers.remove),
  )
  .command("claim", write.claim)
  .command("unclaim", unclaim)
  .command("withdraw", withdraw)
  .command("solve", write.solve)
  .command("comment", write.comment)
  .command("ack-claim", write.ackClaim)
  .command("accept", write.accept);
