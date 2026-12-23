import { withDaemon } from "../context.ts";
import { fields, output, short, table, time } from "../output.ts";
import type { Discovery, MyClaim, NextList, ProblemContext, ProjectMatch, RepositorySource } from "../rpc/types.ts";
import { renderDetail } from "./problem.ts";
import {
  ALL_HELP,
  checkoutHere,
  comment,
  footer,
  LIMIT_HELP,
  line,
  marks,
  readCommand,
  readParams,
  refLine,
  relatedRockets,
  relationText,
  ROCKET_HELP,
  rocketName,
  ROOT_HELP,
  scopeParams,
  UNVOUCHED,
  whole,
} from "./shared.ts";

function renderClaims(claims: MyClaim[]): void {
  table(
    ["problem", "state", "expires", "title"],
    claims.map((claim) => [
      short(claim.problem.id, 8),
      claim.winner ? `${claim.state} (held by ${claim.winner.by.slice(0, 12)}…)` : claim.state,
      time(claim.expiresAt),
      claim.problem.title,
    ]),
  );
}

function renderMatch({ rocket, root, reason }: ProjectMatch): void {
  line(rocket ? `${rocket.name}  ${rocket.coordinate}` : "(no rocket)");
  if (root) line(`  ${refLine(root)}`);
  line(`  ${reason}`);
}

function renderDiscovery({ candidates, reason, next, ...counts }: Discovery): void {
  line(reason);
  for (const candidate of candidates) {
    console.log("");
    renderMatch(candidate);
    line(`  next: ${candidate.next}`);
  }
  if (next) line(`next: ${next}`);
  if (counts.truncated) line(`${candidates.length} of ${counts.total} shown`);
}

/** `nostrocket discover`. */
export const discoverCommand = readCommand(
  "Find the rockets and problems that belong to the repository you are in.\n\n" +
    "It goes by .nostrocket.json, else by the git remotes, which it compares with the repositories that rockets and " +
    "problems name. That happens on this computer: no relay is told about the repository. Anybody can publish a " +
    "rocket that names any repository, so look at who vouches for a match.",
)
  .option("--here", "The repository of the current directory.", { required: true })
  .example("Which project is this", "nostrocket discover --here --json")
  .action((options) =>
    withDaemon(options, async (rpc) => {
      const params = { ...readParams(options), here: await checkoutHere(options) };
      output(options, await rpc.call("rocket.discover", params), renderDiscovery);
    })
  );

function renderNext(list: NextList): void {
  if (list.here) {
    renderMatch(list.here);
    console.log("");
  }
  if (list.yours) {
    console.log("You hold these; finish them first:");
    renderClaims(list.yours);
    console.log("");
  }
  table(
    ["id", "rocket", "depth", "solutions", "comments", "title"],
    list.problems.map((row) => [
      short(row.id, 8),
      rocketName(row.rocket ?? list.rocket),
      row.depth,
      row.solutions,
      row.comments,
      row.title + marks(row),
    ]),
  );
  footer(list.problems.length, list);
  if (list.rfm) {
    line(
      `${list.rfm.total} rfm problems are left out, because a maintainer approves who does them; see them with: ` +
        list.rfm.list,
    );
  }
}

/** `nostrocket next`. */
export const nextCommand = readCommand(
  "Rank the problems that can be started now: open, not split into children, and claimed by nobody.\n\n" +
    "Those without a proposed solution come first, then the deepest in the tree, then the oldest.",
)
  .option("--rocket <rocket:string>", ROCKET_HELP)
  .option("--root <problem:string>", ROOT_HELP)
  .option("--all-trees", ALL_HELP, { conflicts: ["rocket", "root"] })
  .option("--here", "Only the project of the repository you are in; see `discover`.", {
    conflicts: ["rocket", "root", "all-trees"],
  })
  .option("--limit <count:integer>", LIMIT_HELP(10), whole)
  .example("In a repository", "nostrocket next --here --json")
  .example("The best one to start", "nostrocket next --rocket Routstr --limit 1 --json")
  .action((options) =>
    withDaemon(options, async (rpc) => {
      const scope = options.here ? { here: await checkoutHere(options) } : scopeParams(options);
      const params = { ...readParams(options), ...scope, limit: options.limit };
      output(options, await rpc.call("problem.next", params), renderNext);
    })
  );

/** Who names a repository. */
function sourceText(from: RepositorySource): string {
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

function renderContext(context: ProblemContext): void {
  const { problem, rocket, selected, you, ancestors: above } = context;
  renderDetail(problem);
  console.log("");
  fields([
    ["can start", context.startable ? "yes" : "no"],
    ["governed by", rocket && `${rocket.name}${rocket.mission ? `: ${rocket.mission}` : ""} (${rocket.why})`],
    [
      "you asked for",
      selected && selected.relation !== "governs"
        ? `${selected.name}${selected.unvouched ? ` ${UNVOUCHED}` : ""}${
          selected.mission ? `: ${selected.mission}` : ""
        } (${relationText(selected)})`
        : undefined,
    ],
    ["careful", selected?.note],
    ...context.repositories.map(({ coordinate, from }): [string, string] => [
      "code",
      `${coordinate} (from ${from.map(sourceText).join(", ")})`,
    ]),
    ["you", you.key ? `${you.key}${you.roles.length ? ` (${you.roles.join(", ")})` : ""}` : "no signer; read only"],
    ["you may", you.allowed.map((action) => you.notes?.[action] ? `${action} (${you.notes[action]})` : action)],
    ["may set status", you.statuses],
  ]);
  for (const { actions, reason } of you.denied) line(`you may not ${actions.join(", ")}: ${reason}`);
  relatedRockets(context.related);
  const sections = [
    [`Above it, nearest first${above.truncated ? ` (${above.items.length} of ${above.total})` : ""}`, above.items],
    ["Open children", context.children.open],
    ["Children added by outsiders", context.children.unvouched ?? []],
  ] as const;
  for (const [title, refs] of sections) {
    if (!refs.length) continue;
    console.log(`\n${title}:`);
    for (const ref of refs) line(`  ${refLine(ref)}`);
  }
  const { pendingClaims } = context;
  for (const claim of pendingClaims?.items ?? []) {
    line(`claim waiting for a maintainer: ${claim.id} by ${claim.by}`);
  }
  if (pendingClaims?.truncated) line(`(${pendingClaims.total} claims wait in all)`);
  const talks = [
    ["Proposed solutions", context.solutions, "show", " --full"],
    ["Comments", context.comments, "comments", ""],
  ] as const;
  for (const [title, talk, more, full] of talks) {
    if (!talk.total) continue;
    console.log(`\n${title} (${talk.truncated ? `${talk.items.length} of ` : ""}${talk.total}, newest first):`);
    for (const item of talk.items) comment(item);
    if (talk.truncated) line(`  (the rest: nostrocket problem ${more} ${short(problem.id, 8)}${full})`);
  }
}

/** `nostrocket context`. */
export const contextCommand = readCommand(
  "Everything needed to start on a problem, in one answer: its text, what is above and below it, the rocket, code, " +
    "claim, the latest solutions and comments, and what you may do. `problem show --full` has every solution, " +
    "`problem comments` every comment.",
)
  .arguments("<problem:string>")
  .option("--full", "Do not cut long text.")
  .option(
    "--rocket <rocket:string>",
    "The rocket you work for: adds its code, and picks it when several claim the tree.",
  )
  .example("Before starting work", "nostrocket context 3f2a91c0 --json")
  .action((options, ref) =>
    withDaemon(options, async (rpc) => {
      const { full, rocket } = options;
      output(options, await rpc.call("problem.context", { ...readParams(options), ref, full, rocket }), renderContext);
    })
  );

/** `nostrocket claims`. */
export const claimsCommand = readCommand("List your claims that still run, and whether each holds its problem.")
  .option("--all", "Include claims that expired, lost or no longer matter.")
  .option("--key <npub:string>", "Someone else's claims.")
  .option("--limit <count:integer>", LIMIT_HELP(50), whole)
  .example("What am I working on", "nostrocket claims --json")
  .example("Someone else's record", "nostrocket claims --key npub1… --all")
  .action((options) =>
    withDaemon(options, async (rpc) => {
      const { all, key, limit } = options;
      output(options, await rpc.call("problem.claims", { ...readParams(options), all, key, limit }), (result) => {
        renderClaims(result.claims);
        footer(result.claims.length, result);
      });
    })
  );
