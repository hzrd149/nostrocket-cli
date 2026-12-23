import { Command } from "@cliffy/command";
import { project, withDaemon } from "../context.ts";
import { fields, short, show, table, time } from "../output.ts";
import { person, shortPerson } from "../people.ts";
import { CliError } from "../rpc/errors.ts";
import type { RocketList, RocketShow } from "../rpc/types.ts";
import * as write from "./rocket-write.ts";
import {
  day,
  footer,
  LIMIT_HELP,
  line,
  readCommand,
  readParams,
  relatedRockets,
  rocketName,
  UNVOUCHED,
  whole,
} from "./shared.ts";

/** The rocket named on the command line, else the project file's. */
function rocketRef(options: unknown, ref: string | undefined): string {
  const rocket = ref ?? project(options).rocket;
  if (rocket) return rocket;
  throw new CliError("BAD_REQUEST", "Name a rocket", "`nostrocket rocket list` shows them.");
}

function renderShow(rocket: RocketShow): void {
  fields([
    ["name", `${rocket.name}${rocket.deleted ? " [DELETED]" : ""}`],
    ["coordinate", rocket.coordinate],
    ["creator", person(rocket.creator)],
    ["mission", rocket.mission],
    ["part of", rocket.carrier],
    ["updated", time(rocket.updatedAt)],
    [
      "problem",
      rocket.problem ? `${rocket.problem} ${rocket.problemTitle ?? ""}` : "none, so it has no problem tree",
    ],
    ["problems", rocket.problems && Object.entries(rocket.problems).map(([status, count]) => `${count} ${status}`)],
    ["within", rocket.within && `${rocket.within.id} ${rocket.within.title}`],
    [
      "governed by",
      rocket.governing && `${rocket.governing.name}, ${rocket.governing.coordinate}: ${rocket.governing.why}`,
    ],
    ["unvouched", rocket.unvouched && "nobody with a say over its problem stands behind it"],
    ["authority", rocket.notGoverning && `NOT GOVERNING ITS TREE: ${rocket.notGoverning}`],
    ["editors", rocket.editors?.map(person)],
    ["repositories", rocket.repositories?.map((repository) => repository.coordinate)],
    ["links", rocket.links?.map((link) => link.label === link.url ? link.url : `${link.label}: ${link.url}`)],
    ["merits", `${rocket.merits} issued to ${rocket.holders} holders; votepower ${rocket.votepower}`],
    ["unreadable", rocket.unreadableMerits && `${rocket.unreadableMerits} merit entries; totals are too low`],
    ["merit requests", rocket.meritRequests],
    ["products", rocket.products],
  ]);
  relatedRockets(rocket.related);
}

function renderStats(list: RocketList): void {
  table(
    ["name", "creator", "can start", "with code", "names code", "tree", "part of", "shares its tree with"],
    list.rockets.map((it) => [
      `${it.name}${it.unvouched ? ` ${UNVOUCHED}` : ""}`,
      shortPerson(it.creator),
      it.startable ?? "?",
      it.startableWithRepository ?? "?",
      it.hasRepository ? "yes" : "no",
      `${it.tree}${it.competes ? ", contested" : ""}`,
      rocketName(it.carrier),
      (it.sharedTreeWith ?? []).map(({ name, unvouched }) => `${name}${unvouched ? ` ${UNVOUCHED}` : ""}`).join(", ") +
      (it.sharedTreeTotal ? ` and ${it.sharedTreeTotal - it.sharedTreeWith!.length} more` : ""),
    ]),
  );
}

/** `nostrocket rocket …`. */
export const rocketCommand = new Command()
  .description(
    "Read and write rockets: projects with a mission, a problem tree and a merit ledger.\n\nRocket: name, coordinate, naddr, " +
      "ID prefix, or its creator's key with a name (npub1…/Name). Reads default to the one in .nostrocket.json.",
  )
  .action(function () {
    this.showHelp();
  })
  .command(
    "list",
    readCommand("List every rocket, most recently updated first.")
      .option("--limit <count:integer>", LIMIT_HELP(50), whole)
      .option("--stats", "Add what each has to work on: problems to start, code, and who shares its tree.")
      .option("--active", "Only rockets with a problem that can be started now.")
      .example("As JSON", "nostrocket rocket list --json")
      .example("Which projects have work", "nostrocket rocket list --active --stats --json")
      .action((options) =>
        withDaemon(options, async (rpc) =>
          await show(
            rpc,
            options,
            await rpc.call("rocket.list", {
              ...readParams(options),
              limit: options.limit,
              stats: options.stats,
              active: options.active,
            }),
            (list) => {
              if (options.stats) renderStats(list);
              else {
                table(
                  ["name", "creator", "updated", "merits", "mission"],
                  list.rockets.map((
                    it,
                  ) => [it.name, shortPerson(it.creator), day(it.updatedAt), it.merits, short(it.mission, 70)]),
                );
              }
              footer(list.rockets.length, list);
            },
          ))
      ),
  )
  .command(
    "show",
    readCommand("Show one rocket: mission, authority, links, and totals of its problems and merits.")
      .arguments("[rocket:string]")
      .option("--full", "Do not cut the mission.")
      .example("By name", "nostrocket rocket show Routstr --json")
      .example("One of a key's rockets", "nostrocket rocket show npub1…/Routstr")
      .action((options, ref) =>
        withDaemon(options, async (rpc) => {
          const params = { ...readParams(options), ref: rocketRef(options, ref), full: options.full };
          await show(rpc, options, await rpc.call("rocket.show", params), renderShow);
        })
      ),
  )
  .command(
    "history",
    readCommand("List the states of a rocket that relays still have, newest first.")
      .arguments("[rocket:string]")
      .option("--full", "Do not cut the missions.")
      .example("How a rocket changed", "nostrocket rocket history Routstr --json")
      .action((options, ref) =>
        withDaemon(options, async (rpc) => {
          const params = { ...readParams(options), ref: rocketRef(options, ref), full: options.full };
          await show(rpc, options, await rpc.call("rocket.history", params), (result) => {
            table(
              ["state", "at", "merits", "lots", "mission"],
              result.states.map((it) => [short(it.id, 8), time(it.at), it.merits, it.lots, short(it.mission, 60)]),
            );
            if (result.missing) line(`older states are unknown: no relay has ${result.missing}`);
          });
        })
      ),
  )
  .command(
    "merits",
    readCommand("Show who holds a rocket's merits and votepower, largest first.")
      .arguments("[rocket:string]")
      .option("--limit <count:integer>", LIMIT_HELP(50), whole)
      .example("The ledger", "nostrocket rocket merits Routstr --json")
      .action((options, ref) =>
        withDaemon(options, async (rpc) => {
          const params = { ...readParams(options), ref: rocketRef(options, ref), limit: options.limit };
          await show(rpc, options, await rpc.call("rocket.merits", params), (result) => {
            table(
              ["key", "merits", "votepower", "lots"],
              result.holders.map((holder) => [person(holder.key), holder.merits, holder.votepower, holder.lots]),
            );
            footer(result.holders.length, result, "holders shown");
            line(`${result.issued} merits issued, votepower ${result.votepower}`);
            if (result.unreadable) line(`${result.unreadable} entries cannot be read; totals are too low`);
          });
        })
      ),
  )
  .command("create", write.create)
  .command("edit", write.edit)
  .command(
    "editors",
    new Command()
      .description("Change who may revise the problems of a rocket.")
      .action(function () {
        this.showHelp();
      })
      .command("add", write.editors.add)
      .command("remove", write.editors.remove),
  )
  .command("apply-merit", write.applyMerit);
