import { withDaemon } from "../context.ts";
import { fields, sentence, short, show, table } from "../output.ts";
import { isNamed, person, shortPerson } from "../people.ts";
import type { Discovery, MyClaim, NextList, ProblemContext, ProjectMatch, WorkContext, WorkRow } from "../rpc/types.ts";
import { parseSince } from "../watch-cursor.ts";
import { renderDetail } from "./problem.ts";
import {
  ALL_HELP,
  checkoutHere,
  comment,
  COORDINATES_HELP,
  day,
  footer,
  LIMIT_HELP,
  line,
  marks,
  nameOf,
  readable,
  readCommand,
  readParams,
  refLine,
  relatedRockets,
  relationText,
  ROCKET_HELP,
  rocketName,
  ROOT_HELP,
  scopeParams,
  selectedParams,
  sourceText,
  UNVOUCHED,
  whole,
} from "./shared.ts";

function renderClaims(claims: MyClaim[]): void {
  table(
    ["problem", "state", "expires", "title"],
    claims.map((claim) => [
      nameOf(claim.problem),
      claim.winner ? `${claim.state} (held by ${shortPerson(claim.winner.by)})` : claim.state,
      day(claim.expiresAt),
      claim.problem.title,
    ]),
  );
}

function renderMatch({ rocket, root, reason }: ProjectMatch): void {
  const by = rocket && isNamed(rocket.creator) ? `  by ${shortPerson(rocket.creator)}` : "";
  line(rocket ? `${rocket.name}  ${rocket.coordinate}${by}` : "(no rocket)");
  if (root) line(`  ${refLine(root)}`);
  line(`  ${sentence(reason)}`);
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
      await show(rpc, options, await rpc.call("rocket.discover", params), renderDiscovery);
    })
  );

/** One problem of `next --explain` or `--with-context`. */
function renderWork(row: WorkRow, context: WorkContext | undefined): void {
  line(`${nameOf(row)}  ${row.title}${marks(row)}`);
  const say = (label: string, text: string | number | undefined) => text && line(`  ${label}: ${text}`);
  if (row.rank) say(`rank ${row.rank.place}`, row.rank.note);
  if (context) {
    say("about", row.summary);
    const titles = new Map(context.ancestors.map(({ id, title }) => [id, title]));
    for (const id of row.above ?? []) say("below", `${id}  ${titles.get(id)}`);
    for (const at of row.repositories ?? []) {
      const { coordinate, from } = context.repositories[at];
      say("code", `${coordinate} (from ${from.map(sourceText).join(", ")})`);
    }
    say("solutions", row.solutions);
    say("comments", row.comments);
    say("you are", row.you?.roles?.join(", "));
    say("you may also", row.you?.allowed?.join(", "));
  }
  for (const { note } of row.notes ?? []) say("note", sentence(note));
}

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
  const { context } = list;
  if (context) {
    for (const { name, mission, why } of context.governing ?? []) {
      line(`governed by: ${name}${mission ? `: ${mission}` : ""} (${why})`);
    }
    const { selected, you } = context;
    if (selected?.note) line(`careful: ${selected.note}`);
    line(`you may: ${you.allowed.join(", ") || "only read"}${you.roles ? ` (${you.roles.join(", ")})` : ""}`);
  }
  for (const { note } of list.notes ?? []) line(`all: ${sentence(note)}`);
  if (context || list.problems.some(({ rank }) => rank)) {
    for (const row of list.problems) {
      console.log("");
      renderWork(row, context);
    }
    console.log("");
  } else {table(
      ["id", "rocket", "depth", "solutions", "comments", "title"],
      list.problems.map((row) => [
        nameOf(row),
        rocketName(row.rocket ?? list.rocket),
        row.depth,
        row.solutions,
        row.comments,
        row.title + marks(row),
      ]),
    );}
  footer(list.problems.length, list);
  if (list.filteredOut) {
    line(`Left out by the filters, though they can be started: ${list.filteredOut}`);
  }
  if (list.rfm) {
    line(
      `${list.rfm.total} rfm problems are left out, because a maintainer approves who does them; see them with: ` +
        list.rfm.list,
    );
  }
  if (list.next) line(`next: ${list.next}`);
}

/** `nostrocket next`. */
export const nextCommand = readCommand(
  "Rank the problems that can be started now: open, not split into children, and claimed by nobody.\n\n" +
    "Those without a proposed solution come first, then the deepest in the tree, then the oldest.",
)
  .option("--rocket <rocket:string>", ROCKET_HELP)
  .option("--root <problem:string>", ROOT_HELP)
  .option("--all-trees", ALL_HELP, { conflicts: ["rocket", "root"] })
  .option("--here", "Only the project of the repository you are in, or with --root a part of it; see `discover`.", {
    conflicts: ["rocket", "all-trees"],
  })
  .option("--search <words:string>", "Only problems whose title, summary or description has every word.")
  .option("--has-repo", "Only problems for which `context` lists a repository.")
  .option(
    "--updated-since <when:string>",
    "Only problems revised since 30d, 2w ago, a unix time or an ISO date. Comments and claims do not count.",
    readable(parseSince),
  )
  .option("--explain", "Say why each ranks where it does, and what to know before you choose it.")
  .option("--with-context", "Add what is above each, its code, what you may do, and what to know.")
  .option("--coordinates", COORDINATES_HELP)
  .option("--limit <count:integer>", LIMIT_HELP(10), whole)
  .example("In a repository", "nostrocket next --here --with-context --json")
  .example("With code, on a subject", 'nostrocket next --has-repo --search "relay timeout"')
  .example("The best one to start", "nostrocket next --rocket Routstr --limit 1 --json")
  .action((options) =>
    withDaemon(options, async (rpc) => {
      const scope = options.here ? { here: await checkoutHere(options), root: options.root } : scopeParams(options);
      const { limit, search, hasRepo, updatedSince, explain, withContext, coordinates } = options;
      const filters = {
        search,
        hasRepo,
        updatedSince: updatedSince === undefined ? undefined : parseSince(updatedSince),
      };
      const params = { ...readParams(options), ...scope, ...filters, explain, withContext, coordinates, limit };
      await show(rpc, options, await rpc.call("problem.next", params), renderNext);
    })
  );

function renderContext(context: ProblemContext): void {
  const { problem, rocket, selected, you, ancestors: above } = context;
  renderDetail(problem);
  console.log("");
  if (context.here) {
    renderMatch(context.here);
    console.log("");
  }
  for (const { note } of context.notes ?? []) line(`note: ${sentence(note)}`);
  fields([
    ["can start", context.startable ? "yes" : "no"],
    ["governed by", rocket && `${rocket.name}${rocket.mission ? `: ${rocket.mission}` : ""} (${rocket.why})`],
    [
      selected?.setBy ? `set by ${selected.setBy}` : "you asked for",
      selected && selected.relation !== "governs"
        ? `${selected.name}${selected.unvouched ? ` ${UNVOUCHED}` : ""}${
          selected.mission ? `: ${selected.mission}` : ""
        } (${relationText(selected)})`
        : undefined,
    ],
    ["careful", selected?.note],
    ["no project", context.unselected],
    ...context.repositories.flatMap(({ coordinate, from, web, clone, relays }): [string, unknown][] => [
      ["code", `${coordinate} (from ${from.map(sourceText).join(", ")})`],
      ["browse", web],
      ["clone", clone],
      ["patch/PR relays", relays],
    ]),
    [
      "you",
      you.key ? `${person(you.key)}${you.roles.length ? ` (${you.roles.join(", ")})` : ""}` : "no signer; read only",
    ],
    [
      "you may",
      you.allowed.map((action) => you.notes?.[action] ? sentence(`${action} (${you.notes[action]})`) : action),
    ],
    ["may set status", you.statuses],
  ]);
  for (const { actions, reason } of you.denied) line(`you may not ${actions.join(", ")}: ${sentence(reason)}`);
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
    line(`claim waiting for a maintainer: ${claim.id} by ${person(claim.by)}`);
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
    "`problem comments --full` every comment.",
)
  .arguments("<problem:string>")
  .option("--full", "Do not cut long text.")
  .option(
    "--rocket <rocket:string>",
    "The rocket you work for (default: the project file's): adds its code. Named here, it is also picked when several " +
      "claim the tree.",
  )
  .option("--here", "Work for the project of the repository you are in, as `next --here` finds it.", {
    conflicts: ["rocket"],
  })
  .example("Before starting work", "nostrocket context 3f2a91c0 --json")
  .example("After `next --here`", "nostrocket context 3f2a91c0 --here --json")
  .action((options, ref) =>
    withDaemon(options, async (rpc) => {
      const selected = options.here ? { here: await checkoutHere(options) } : selectedParams(options);
      const params = { ...readParams(options), ref, full: options.full, ...selected };
      await show(rpc, options, await rpc.call("problem.context", params), renderContext);
    })
  );

/** `nostrocket claims`. */
export const claimsCommand = readCommand("List your claims that still run, and whether each holds its problem.")
  .option("--all", "Include claims that expired, lost or no longer matter.")
  .option("--key <npub:string>", "Someone else's claims.")
  .option("--coordinates", COORDINATES_HELP)
  .option("--limit <count:integer>", LIMIT_HELP(50), whole)
  .example("What am I working on", "nostrocket claims --json")
  .example("Someone else's record", "nostrocket claims --key npub1… --all")
  .action((options) =>
    withDaemon(options, async (rpc) => {
      const { all, key, coordinates, limit } = options;
      await show(
        rpc,
        options,
        await rpc.call("problem.claims", { ...readParams(options), all, key, coordinates, limit }),
        (result) => {
          renderClaims(result.claims);
          footer(result.claims.length, result);
        },
      );
    })
  );
