/** The commands that publish merit requests, votes, products, auctions and addresses. */
import { CliError } from "../rpc/errors.ts";
import { rocketParam } from "./shared.ts";
import { BITCOIN_HELP, longText, runWrite, writeCommand, writeParams, YES_HELP } from "./write-shared.ts";

const ROCKET_HELP = "The rocket: name, coordinate, naddr, or npub…/Name (default: the one in .nostrocket.json).";

function rocketOf(options: { rocket?: string }): string {
  const rocket = rocketParam(options);
  if (rocket) return rocket;
  throw new CliError("BAD_REQUEST", "Name a rocket with --rocket", "`nostrocket rocket list` shows them.");
}

export const request = writeCommand("Ask a rocket for merits for work you did. Its members then vote on it.")
  .option("--rocket <rocket:string>", ROCKET_HELP)
  .option("--merits <amount:integer>", "How many merits.", { required: true })
  .option("--sats <amount:integer>", "What the work is worth in sats (default: one per merit).")
  .option("--problem <problem:string>", "The problem you solved.")
  .option("--problem-text <text:string>", "What you solved, when it is not a tracked problem.", {
    conflicts: ["problem"],
  })
  .option("--solution-url <url:string>", "Address of the work.")
  .option("--solution-text <text:string>", "What you did; - for stdin.")
  .option("--file <path:string>", "What you did, read from a file; - for stdin.")
  .option("--stdin", "What you did, read from stdin.")
  .option("--bitcoin <block:string>", BITCOIN_HELP)
  .example(
    "For a tracked problem",
    "nostrocket merit request --rocket Routstr --problem 3f2a91c0 --merits 50000 " +
      "--solution-url https://github.com/o/r/pull/7 --json",
  )
  .action(async (options) => {
    const { problem, problemText, solutionUrl, merits, sats, bitcoin, file, stdin } = options;
    const solutionText = await longText({ given: options.solutionText, file, stdin });
    const params = {
      ...writeParams(options),
      rocket: rocketOf(options),
      problem,
      problemText,
      solutionUrl,
      solutionText,
      merits,
      sats,
      bitcoin,
    };
    await runWrite(options, (rpc) => rpc.call("merit.request", params));
  });

const voteCommand = (direction: "ratify" | "blackball", description: string) =>
  writeCommand(
    `${description} Your last vote counts, by your votepower: merits times leadtime.\n\n` +
      "Merits are issued with leadtime 0, so in a new rocket nobody has votepower and no vote can approve anything; " +
      "its creator has to override (`rocket apply-merit --override-votes`). Leadtimes cannot be changed with this command.",
  )
    .arguments("<request:string>")
    .option("--bitcoin <block:string>", BITCOIN_HELP)
    .option("--yes", YES_HELP)
    .example("Read it first", "nostrocket merit show 9c41d2ab --json")
    .example("Vote", `nostrocket merit vote ${direction} 9c41d2ab --yes --json`)
    .action((options, ref) => {
      const { bitcoin, yes } = options;
      return runWrite(
        options,
        (rpc) => rpc.call("merit.vote", { ...writeParams(options), ref, direction, bitcoin, confirm: yes }),
      );
    });

export const vote = {
  ratify: voteCommand("ratify", "Vote for a merit request. It passes with more than half of all votepower."),
  blackball: voteCommand("blackball", "Vote against a merit request. 2% of all votepower blocks it."),
};

export const createProduct = writeCommand(
  "Publish a product. It is for sale only once the rocket's own state lists it with a price.",
)
  .arguments("<name:string>")
  .option("--rocket <rocket:string>", ROCKET_HELP)
  .option("--description <text:string>", "What it is; - for stdin.")
  .option("--file <path:string>", "The description, read from a file; - for stdin.")
  .option("--stdin", "The description, read from stdin.")
  .option("--cover <url:string>", "https address of its picture.")
  .example(
    "A shirt in one size",
    'nostrocket product create "[Shirt] SIZE: S" --rocket NOSTROCKET --file shirt.md --json',
  )
  .action(async (options, name) => {
    const { cover, file, stdin } = options;
    const params = {
      ...writeParams(options),
      rocket: rocketOf(options),
      name,
      description: await longText({ given: options.description, file, stdin }),
      cover,
    };
    await runWrite(options, (rpc) => rpc.call("product.create", params));
  });

export const createAuction = writeCommand(
  "Offer merits you hold for sale at a falling price. They must have leadtime 0.\n\nWhoever holds the key of the " +
    "address is paid, so check it.",
)
  .option("--rocket <rocket:string>", ROCKET_HELP)
  .option("--request <request:string>", "Merit request whose merits are for sale (repeatable).", {
    collect: true,
    required: true,
  })
  .option("--start-price <sats:integer>", "Price at the start, in sats.", { required: true })
  .option("--end-price <sats:integer>", "Price it falls to, in sats.", { required: true })
  .option("--address <address:string>", "Bitcoin address to be paid at.", { required: true })
  .option("--bitcoin <block:string>", BITCOIN_HELP, { required: true })
  .option("--yes", YES_HELP)
  .example(
    "Look first",
    "nostrocket auction create --rocket NOSTROCKET --request 9c41d2ab --start-price 50000 --end-price 10000 " +
      "--address bc1q… --bitcoin 929000:0000… --dry-run",
  )
  .action(async (options) => {
    const { startPrice, endPrice, address, bitcoin } = options;
    const params = {
      ...writeParams(options),
      confirm: options.yes,
      rocket: rocketOf(options),
      requests: options.request,
      startPrice,
      endPrice,
      address,
      bitcoin,
    };
    await runWrite(options, (rpc) => rpc.call("auction.create", params));
  });

export const createAddress = writeCommand(
  "Publish the Bitcoin address you want merit payments at. The newest one counts.",
)
  .arguments("<address:string>")
  .option("--rocket <rocket:string>", "Only for payments from this rocket.")
  .option("--all-trees", "For payments from every rocket.", { conflicts: ["rocket"] })
  .example("For one rocket", "nostrocket address create bc1q… --rocket NOSTROCKET --json")
  .example("For all of them", "nostrocket address create bc1q… --all-trees --json")
  .action(async (options, address) => {
    const rocket = options.allTrees ? undefined : rocketOf(options);
    await runWrite(options, (rpc) => rpc.call("address.create", { ...writeParams(options), address, rocket }));
  });
