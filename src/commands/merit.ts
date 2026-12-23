import { Command } from "@cliffy/command";
import { withDaemon } from "../context.ts";
import { fields, sentence, short, show, table, time } from "../output.ts";
import { person, shortPerson } from "../people.ts";
import type { MeritShow } from "../rpc/types.ts";
import * as write from "./merit-write.ts";
import { MERIT_STATES } from "../rpc/types.ts";
import {
  ALL_HELP,
  among,
  day,
  footer,
  LIMIT_HELP,
  line,
  readCommand,
  readParams,
  rocketName,
  rocketParam,
  whole,
} from "./shared.ts";

const ONLY_ROCKET = "Only this rocket's: name, coordinate, naddr, or npub…/Name.";
const ALL_ROCKETS = ALL_HELP.replace("Every tree", "Every rocket");

const rocketOf = (options: { rocket?: string; allTrees?: boolean }) =>
  options.allTrees ? undefined : rocketParam(options);

function renderShow(request: MeritShow): void {
  const { tally } = request;
  fields([
    ["request", request.id],
    ["state", request.state],
    ["rocket", request.rocket],
    ["by", person(request.by)],
    ["at", time(request.at)],
    ["merits", request.merits],
    ["sats", request.sats],
    ["problem", request.problem],
    ["about", request.about],
    ["solution", request.solutions.map((solution) => solution.value)],
    ["caution", request.cautions?.map((text) => sentence(text))],
    ["for", tally && `${tally.ratify} of ${tally.total} votepower; needs more than half`],
    ["against", tally && `${tally.blackball} of ${tally.total} votepower; 2% blocks it`],
  ]);
  for (const vote of tally?.votes ?? []) {
    line(`  ${vote.vote.padEnd(9)}  ${person(vote.by)}  votepower ${vote.votepower}`);
  }
}

/** `nostrocket merit …`. */
export const meritCommand = new Command()
  .description("Read, make and vote on merit requests.")
  .action(function () {
    this.showHelp();
  })
  .command(
    "list",
    readCommand("List merit requests, newest first.")
      .option("--rocket <rocket:string>", ONLY_ROCKET)
      .option("--all-trees", ALL_ROCKETS, { conflicts: ["rocket"] })
      .option(
        "--state <state:string[]>",
        "Only these, comma-separated: in-ledger, approved, pending, blocked, no-votepower. `pending` includes " +
          "`no-votepower`: undecided because nobody in the rocket can vote.",
        among(MERIT_STATES),
      )
      .option("--mine", "Only your own requests.")
      .option("--limit <count:integer>", LIMIT_HELP(50), whole)
      .example("Waiting for votes", "nostrocket merit list --rocket Routstr --state pending --json")
      .action((options) =>
        withDaemon(options, async (rpc) => {
          const { state, mine, limit } = options;
          const params = { ...readParams(options), rocket: rocketOf(options), state, mine, limit };
          await show(rpc, options, await rpc.call("merit.list", params), (list) => {
            table(
              ["id", "rocket", "at", "by", "merits", "state", "about"],
              list.requests.map((it) => [
                short(it.id, 8),
                rocketName(it.rocket ?? list.rocket),
                day(it.at),
                shortPerson(it.by),
                it.merits,
                it.state,
                short(it.about, 60),
              ]),
            );
            footer(list.requests.length, list);
          });
        })
      ),
  )
  .command(
    "show",
    readCommand("Show one merit request with its votes counted against the rocket's current ledger.")
      .arguments("<request:string>")
      .option("--full", "Do not cut long text.")
      .example("Before voting", "nostrocket merit show 9c41d2ab --json")
      .action((options, ref) =>
        withDaemon(
          options,
          async (rpc) =>
            await show(
              rpc,
              options,
              await rpc.call("merit.show", { ...readParams(options), ref, full: options.full }),
              renderShow,
            ),
        )
      ),
  )
  .command("request", write.request)
  .command(
    "vote",
    new Command()
      .description("Vote on a merit request.")
      .action(function () {
        this.showHelp();
      })
      .command("ratify", write.vote.ratify)
      .command("blackball", write.vote.blackball),
  );

/** `nostrocket product …`. */
export const productCommand = new Command()
  .description("Read and publish the products rockets sell.")
  .action(function () {
    this.showHelp();
  })
  .command(
    "list",
    readCommand("List products, newest first. Only a listed one is offered by the rocket itself.")
      .option("--rocket <rocket:string>", ONLY_ROCKET)
      .option("--all-trees", ALL_ROCKETS, { conflicts: ["rocket"] })
      .option("--full", "Do not cut descriptions.")
      .option("--limit <count:integer>", LIMIT_HELP(50), whole)
      .example("One rocket's products", "nostrocket product list --rocket NOSTROCKET --json")
      .action((options) =>
        withDaemon(options, async (rpc) => {
          const { full, limit } = options;
          const params = { ...readParams(options), rocket: rocketOf(options), full, limit };
          await show(rpc, options, await rpc.call("product.list", params), (list) => {
            table(
              ["id", "rocket", "sats", "name", ""],
              list.products.map((it) => [
                short(it.id, 8),
                rocketName(it.rocket),
                it.priceSats,
                it.name,
                it.listed ? "" : "not listed by the rocket",
              ]),
            );
            footer(list.products.length, list);
          });
        })
      ),
  )
  .command("create", write.createProduct);

/** `nostrocket auction …`. */
export const auctionCommand = new Command()
  .description("Read and open merit auctions.")
  .action(function () {
    this.showHelp();
  })
  .command(
    "list",
    readCommand("List merit auctions, newest first, and whether the seller holds what is for sale.")
      .option("--rocket <rocket:string>", ONLY_ROCKET)
      .option("--all-trees", ALL_ROCKETS, { conflicts: ["rocket"] })
      .option("--limit <count:integer>", LIMIT_HELP(50), whole)
      .example("One rocket's auctions", "nostrocket auction list --rocket NOSTROCKET --json")
      .action((options) =>
        withDaemon(options, async (rpc) => {
          const params = { ...readParams(options), rocket: rocketOf(options), limit: options.limit };
          await show(rpc, options, await rpc.call("auction.list", params), (list) => {
            table(
              ["id", "rocket", "at", "seller", "merits", "sats from", "to", ""],
              list.auctions.map((it) => [
                short(it.id, 8),
                rocketName(it.rocket),
                day(it.at),
                shortPerson(it.by),
                it.merits,
                it.startPrice,
                it.endPrice,
                it.ownsLots ? "" : "SELLER DOES NOT HOLD THESE MERITS",
              ]),
            );
            footer(list.auctions.length, list);
          });
        })
      ),
  )
  .command("create", write.createAuction);

/** `nostrocket address …`. */
export const addressCommand = new Command()
  .description("Read and set the Bitcoin addresses people receive merit payments at.")
  .action(function () {
    this.showHelp();
  })
  .command(
    "list",
    readCommand("List payment addresses, newest first. One without a rocket is meant for all of them.")
      .option("--rocket <rocket:string>", ONLY_ROCKET)
      .option("--all-trees", ALL_ROCKETS, { conflicts: ["rocket"] })
      .option("--limit <count:integer>", LIMIT_HELP(50), whole)
      .example("Addresses for one rocket", "nostrocket address list --rocket NOSTROCKET --json")
      .action((options) =>
        withDaemon(options, async (rpc) => {
          const params = { ...readParams(options), rocket: rocketOf(options), limit: options.limit };
          await show(rpc, options, await rpc.call("address.list", params), (list) => {
            table(
              ["address", "by", "at", "rocket"],
              list.addresses.map((
                it,
              ) => [it.address, shortPerson(it.by), day(it.at), rocketName(it.rocket) || "(all)"]),
            );
            footer(list.addresses.length, list);
          });
        })
      ),
  )
  .command("create", write.createAddress);
