/** The `nostrocket rocket` commands that publish. All of them replace the rocket's whole state, so all need --yes. */
import {
  BITCOIN_HELP,
  EXPECT_HELP,
  REPO_HELP,
  runWrite,
  usage,
  writeCommand,
  writeParams,
  YES_HELP,
} from "./write-shared.ts";

const LINK_HELP = "Link, as <url> or <label>=<url> (repeatable). Replaces the whole list.";
const MISSING_HELP =
  "Go on although a configured relay did not answer. If it has a newer state, that is overwritten, merits included.";

/** `<url>` or `<label>=<url>`. */
function link(value: string): { url: string; label?: string } {
  const match = /^([^=]*?)=((?:https?:\/\/|nostr:).+)$/s.exec(value);
  // A URL may have `=` in its query; then what is before it is an address, not a label.
  return match && !/^(https?:|nostr:)/.test(match[1]) ? { label: match[1], url: match[2] } : { url: value };
}

export const create = writeCommand(
  "Create a rocket: a project with a mission, a problem tree and a merit ledger. Its name cannot be changed later.",
)
  .arguments("<name:string>")
  .option("--mission <text:string>", "What it is for, in 1 to 139 characters.", { required: true })
  .option("--problem <problem:string>", "The problem it solves: the top of its tree.")
  .option("--carrier <rocket:string>", "Rocket this one is a part of.")
  .option("--editor <key:string>", "Key that may revise its problems (repeatable). Suspends owners and maintainers.", {
    collect: true,
  })
  .option("--image <url:string>", "https address of its picture.")
  .option("--image-sha256 <digest:string>", "Digest of the picture.", { depends: ["image"] })
  .option("--repo <repository:string>", REPO_HELP.replace(" Replaces the whole list.", ""), { collect: true })
  .option("--link <link:string>", LINK_HELP.replace(" Replaces the whole list.", ""), { collect: true })
  .option("--bitcoin <block:string>", BITCOIN_HELP)
  .option("--yes", YES_HELP)
  .example(
    "Look first",
    'nostrocket rocket create Relays --mission "Relays anyone can find" --problem 3f2a91c0 --dry-run',
  )
  .example("Then do it", 'nostrocket rocket create Relays --mission "Relays anyone can find" --problem 3f2a91c0 --yes')
  .action(async (options, name) => {
    const { mission, problem, carrier, image, imageSha256, bitcoin } = options;
    const params = {
      ...writeParams(options),
      confirm: options.yes,
      name,
      mission,
      problem,
      carrier,
      image,
      imageSha256,
      bitcoin,
      editors: options.editor,
      repositories: options.repo,
      links: options.link?.map(link),
    };
    await runWrite(options, (rpc) => rpc.call("rocket.create", params));
  });

export const edit = writeCommand(
  "Change a rocket's details. Only its creator can. Merits and everything not named here are carried over.\n\n" +
    "Every configured relay has to answer first, because a newer state on a silent one would be lost.",
)
  .arguments("<rocket:string>")
  .option("--mission <text:string>", "New mission, in 1 to 139 characters.")
  .option("--problem <problem:string>", "The problem it solves, or none.")
  .option("--image <url:string>", "https address of its picture, or none.")
  .option("--image-sha256 <digest:string>", "Digest of the picture.", { depends: ["image"] })
  .option("--repo <repository:string>", REPO_HELP, { collect: true })
  .option("--link <link:string>", LINK_HELP, { collect: true })
  .option("--bitcoin <block:string>", BITCOIN_HELP)
  .option("--allow-missing-relays", MISSING_HELP)
  .option("--expect <revision:string>", EXPECT_HELP.replace("revision", "state"))
  .option("--yes", YES_HELP)
  .example("A new mission", 'nostrocket rocket edit Relays --mission "Relays that stay up" --yes --json')
  .example("Links", "nostrocket rocket edit Relays --link Site=https://example.com --link https://example.org --yes")
  .action(async (options, ref) => {
    const { mission, problem, image, imageSha256, bitcoin, allowMissingRelays, expect } = options;
    const params = {
      ...writeParams(options),
      confirm: options.yes,
      ref,
      mission,
      problem,
      image,
      imageSha256,
      bitcoin,
      allowMissingRelays,
      expect,
      repositories: options.repo,
      links: options.link?.map(link),
    };
    await runWrite(options, (rpc) => rpc.call("rocket.edit", params));
  });

const changeEditors = (change: "add" | "remove", description: string) =>
  writeCommand(description)
    .arguments("<rocket:string> <key...:string>")
    .option("--allow-missing-relays", MISSING_HELP)
    .option("--expect <revision:string>", EXPECT_HELP.replace("revision", "state"))
    .option("--yes", YES_HELP)
    .example("One key", `nostrocket rocket editors ${change} Relays npub1… --yes --json`)
    .action(async (options, ref, ...keys) => {
      const { allowMissingRelays, expect, yes } = options;
      const params = { ...writeParams(options), confirm: yes, ref, [change]: keys, allowMissingRelays, expect };
      await runWrite(options, (rpc) => rpc.call("rocket.editors", params));
    });

export const editors = {
  add: changeEditors(
    "add",
    "Let keys revise the problems of a rocket. With the first editor, problem owners and maintainers lose that right " +
      "everywhere below the top.",
  ),
  remove: changeEditors(
    "remove",
    "Take the right to revise a rocket's problems from keys. Without any editor, owners and maintainers have it again.",
  ),
};

export const applyMerit = writeCommand(
  "Issue an approved merit request: add it to its rocket's ledger, with the votes as proof. Only the rocket's creator " +
    "can, and it cannot be undone.\n\nThe request needs more than half of all votepower for it and less than 2% against. " +
    "Votepower is merits times leadtime, and merits are issued with leadtime 0, so a new rocket has none and needs " +
    "--override-votes. " +
    "Every configured relay has to answer; there is no way around that.\n\nChange a rocket from one session at a time: " +
    "when two sessions of its creator publish at the same moment, one state replaces the other, merits included. That " +
    "is looked for and reported, but relays do not always show it.",
)
  .arguments("<request:string>")
  .option("--override-votes", "Issue it although the vote does not approve it. Needs --reason.")
  .option("--reason <text:string>", "Why the vote is overridden. It is published.")
  .option("--bitcoin <block:string>", BITCOIN_HELP)
  .option("--expect <revision:string>", EXPECT_HELP.replace("revision", "rocket state"))
  .option("--yes", YES_HELP)
  .example("Look first", "nostrocket rocket apply-merit 9c41d2ab --dry-run --json")
  .example("Issue it", "nostrocket rocket apply-merit 9c41d2ab --yes --json")
  .example(
    "Before anyone has votepower",
    'nostrocket rocket apply-merit 9c41d2ab --override-votes --reason "No votepower yet" --yes --json',
  )
  .action(async (options, ref) => {
    const { overrideVotes, reason, bitcoin, expect } = options;
    if (overrideVotes && reason === undefined) throw usage('Option "--override-votes" needs "--reason".');
    const params = { ...writeParams(options), confirm: options.yes, ref, overrideVotes, reason, bitcoin, expect };
    await runWrite(options, (rpc) => rpc.call("rocket.applyMerit", params));
  });
