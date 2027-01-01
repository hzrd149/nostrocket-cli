/** The `nostrocket problem` commands that publish. */
import { PROBLEM_STATUSES } from "../protocol/problem.ts";
import { createParents, knownWord } from "./shared.ts";
import {
  BITCOIN_HELP,
  EXPECT_HELP,
  longText,
  REPO_HELP,
  runWrite,
  usage,
  writeCommand,
  writeParams,
} from "./write-shared.ts";

const TEXT_FILE = "Read it from a file; - for stdin.";
const TEXT_STDIN = "Read it from stdin.";
const LIMITS = "Titles and summaries have at most 140 characters, paragraphs of the description 560.";
const COMMENT_LIMIT = "At most 60000 characters in all; paragraphs may be of any length.";

export const create = writeCommand(
  `Create a problem under --parent or --project-root, or start a new tree with --as-root. Search first: ` +
    `\`nostrocket problem search\`.\n\n${LIMITS}`,
)
  .arguments("<title:string>")
  .option("--parent <problem:string>", "Problem it is part of (repeatable).", { collect: true })
  .option("--project-root", "Use this checkout's configured root problem as the parent.", {
    conflicts: ["parent", "as-root"],
  })
  .option("--as-root", "Start a new tree.", { conflicts: ["parent"] })
  .option("--summary <text:string>", "One line on what it is about.")
  .option("--description <text:string>", "The description; - for stdin.")
  .option("--file <path:string>", `The description. ${TEXT_FILE}`)
  .option("--stdin", `The description. ${TEXT_STDIN}`)
  .option(
    "--status <status:string>",
    "draft, rfm, big, children, open or closed (default: open, or what the parent asks).",
    { value: (word: string) => knownWord(word, PROBLEM_STATUSES) },
  )
  .option("--child-status <status:string>", "Status its children start with: open or rfm.", {
    value: (word: string) => knownWord(word, ["open", "rfm"]),
  })
  .option("--maintainer <key:string>", "Key that may revise it (repeatable). Owners above it always may.", {
    collect: true,
  })
  .option("--rocket <rocket:string>", "Rocket to name in it.")
  .option("--repo <repository:string>", REPO_HELP.replace(" Replaces the whole list.", ""), { collect: true })
  .option("--bitcoin <block:string>", BITCOIN_HELP)
  .example(
    "Below another",
    'nostrocket problem create "Relay list is hardcoded" --parent 3f2a91c0 --file problem.md --json',
  )
  .example("A new tree", 'nostrocket problem create "Nobody can find relays" --as-root --dry-run')
  .example("A title with a dash", "nostrocket problem create --parent 3f2a91c0 -- '--json prints nothing'")
  .action(async (options, title) => {
    const params = {
      ...writeParams(options),
      title,
      summary: options.summary,
      parents: createParents(options, options.projectRoot, options.parent, options.asRoot),
      description: await longText({ given: options.description, file: options.file, stdin: options.stdin }),
      root: options.asRoot,
      status: options.status,
      childStatus: options.childStatus,
      maintainers: options.maintainer,
      rocket: options.rocket,
      repositories: options.repo,
      bitcoin: options.bitcoin,
    };
    await runWrite(options, (rpc) => rpc.call("problem.create", params));
  });

export const edit = writeCommand(
  `Change a problem's text or links. Only what you give changes; an empty text removes it.\n\n${LIMITS}\n\n` +
    "When two revisions share the newest timestamp, neither counts, and nothing else can be written. Settle it with " +
    "--expect <revision>: the new revision builds on that one and replaces both. No other change is needed.",
)
  .arguments("<problem:string>")
  .option("--title <text:string>", "New title.")
  .option("--summary <text:string>", "New one-line summary.")
  .option("--description <text:string>", "New description; - for stdin.")
  .option("--file <path:string>", `The description. ${TEXT_FILE}`)
  .option("--stdin", `The description. ${TEXT_STDIN}`)
  .option("--child-status <status:string>", "Status its children start with: open, rfm or none.", {
    value: (word: string) => knownWord(word, ["open", "rfm", "none"]),
  })
  .option("--rocket <rocket:string>", "Rocket to name in it, or none.")
  .option("--repo <repository:string>", REPO_HELP, { collect: true })
  .option("--bitcoin <block:string>", BITCOIN_HELP)
  .option("--expect <revision:string>", EXPECT_HELP)
  .example("Settle tied revisions", "nostrocket problem edit 3f2a91c0 --expect 77ab01c93d5e --json")
  .example("A new title", 'nostrocket problem edit 3f2a91c0 --title "Relay list cannot be changed" --json')
  .example(
    "Only if nobody else changed it",
    "nostrocket problem edit 3f2a91c0 --file problem.md --expect 77ab01c93d5e --json",
  )
  .action(async (options, ref) => {
    const params = {
      ...writeParams(options),
      ref,
      title: options.title,
      summary: options.summary,
      description: await longText({ given: options.description, file: options.file, stdin: options.stdin }),
      childStatus: options.childStatus,
      rocket: options.rocket,
      repositories: options.repo,
      bitcoin: options.bitcoin,
      expect: options.expect,
    };
    await runWrite(options, (rpc) => rpc.call("problem.edit", params));
  });

export const status = writeCommand(
  "Set a problem's status. `nostrocket context` lists the statuses you may set.\n\nTo record a claim use ack-claim, " +
    "and to close a problem because it was solved use accept.",
)
  .arguments("<problem:string> <status:string>")
  .option("--solution <event:string>", "With patched: the solution to record (repeatable; default: the only one).", {
    collect: true,
  })
  .option("--expect <revision:string>", EXPECT_HELP)
  .example("Ready for work", "nostrocket problem status 3f2a91c0 open --json")
  .example("A solution is waiting for review", "nostrocket problem status 3f2a91c0 patched --json")
  .example(
    "Decline a solution: record it, then give the claim back; `status open` would end the claim",
    "nostrocket problem status 3f2a91c0 patched --solution 5be0077d --json && " +
      "nostrocket problem ack-claim 3f2a91c0 --claim 77ab01c9 --json",
  )
  .action(async (options, ref, status) => {
    knownWord(status, PROBLEM_STATUSES);
    const { solution, expect } = options;
    const params = { ...writeParams(options), ref, status, solutions: solution, expect };
    await runWrite(options, (rpc) => rpc.call("problem.status", params));
  });

export const move = writeCommand("Put a problem below other parents in the same tree. Replaces all its parents.")
  .arguments("<problem:string>")
  .option("--parent <problem:string>", "New parent (repeatable).", { collect: true, required: true })
  .option("--expect <revision:string>", EXPECT_HELP)
  .example("One new parent", "nostrocket problem move 3f2a91c0 --parent 9c41d2ab --json")
  .example("Two parents", "nostrocket problem move 3f2a91c0 --parent 9c41d2ab --parent 5be0077d --json")
  .action(async (options, ref) => {
    const params = { ...writeParams(options), ref, parents: options.parent, expect: options.expect };
    await runWrite(options, (rpc) => rpc.call("problem.move", params));
  });

const changeMaintainers = (change: "add" | "remove", description: string) =>
  writeCommand(description)
    .arguments("<problem:string> <key...:string>")
    .option("--expect <revision:string>", EXPECT_HELP)
    .example(
      change === "add" ? "Let a key revise it" : "Take that back",
      `nostrocket problem maintainers ${change} 3f2a91c0 npub1… --json`,
    )
    .action(async (options, ref, ...keys) => {
      const params = { ...writeParams(options), ref, [change]: keys, expect: options.expect };
      await runWrite(options, (rpc) => rpc.call("problem.maintainers", params));
    });

export const maintainers = {
  add: changeMaintainers(
    "add",
    "Let keys revise a problem. Only its owner can. It covers this problem only, not those below it: repeat the " +
      "command for each of them that you own.",
  ),
  remove: changeMaintainers(
    "remove",
    "Stop keys from revising a problem, but not those below it. Owners of it and of those above always may.",
  ),
};

export const claim = writeCommand(
  "Claim available work for 24 hours. On an rfm problem, comment and wait for open.",
)
  .arguments("<problem:string> [text:string]")
  .option("--file <path:string>", `What you plan to do. ${TEXT_FILE}`)
  .option("--stdin", `What you plan to do. ${TEXT_STDIN}`)
  .example("Take one from `nostrocket next`", "nostrocket problem claim 3f2a91c0 --json")
  .action(async (options, ref, given) => {
    const { file, stdin } = options;
    const text = await longText({ given, file, stdin });
    await runWrite(options, (rpc) => rpc.call("problem.claim", { ...writeParams(options), ref, text }));
  });

export const solve = writeCommand("Propose a solution. A maintainer decides whether it solves the problem.")
  .arguments("<problem:string> [text:string]")
  .option(
    "--proof <url:string>",
    "HTTPS link to the work (repeat for each link). Give a description if there is no link.",
    {
      collect: true,
    },
  )
  .option("--file <path:string>", `How it solves the problem. ${TEXT_FILE}`)
  .option("--stdin", `How it solves the problem. ${TEXT_STDIN}`)
  .example("With a pull request", "nostrocket problem solve 3f2a91c0 --proof https://github.com/o/r/pull/7 --json")
  .example(
    "Explained",
    "nostrocket problem solve 3f2a91c0 --proof https://github.com/o/r/pull/7 --file notes.md --json",
  )
  .action(async (options, ref, given) => {
    const { file, stdin, proof } = options;
    const text = await longText({ given, file, stdin });
    if (!proof?.length && !text?.trim()) throw usage("Describe the solution or give --proof URL");
    await runWrite(options, (rpc) => rpc.call("problem.solve", { ...writeParams(options), ref, proof, text }));
  });

export const comment = writeCommand(
  `Comment in plain text. Include image URLs directly and mention people with nostr:npub or nostr:nprofile links. ${COMMENT_LIMIT}`,
)
  .arguments("<problem:string> [text:string]")
  .option("--file <path:string>", TEXT_FILE)
  .option("--stdin", TEXT_STDIN)
  .option("--reply <event:string>", "Reply to a claim, solution or comment by event ID or unique prefix.")
  .example("Short", 'nostrocket problem comment 3f2a91c0 "This also happens over Tor." --json')
  .example("From stdin", "git log -1 --format=%B | nostrocket problem comment 3f2a91c0 - --json")
  .example("Text with a dash", 'nostrocket problem comment 3f2a91c0 -- "--json prints nothing here"')
  .action(async (options, ref, given) => {
    const { file, stdin } = options;
    const text = await longText({ given, file, stdin });
    if (text === undefined) throw usage("Give the comment as an argument, with --file or with --stdin");
    await runWrite(
      options,
      (rpc) => rpc.call("problem.comment", { ...writeParams(options), ref, reply: options.reply, text }),
    );
  });

export const ackClaim = writeCommand(
  "Acknowledge a claim: the problem becomes claimed, and the claimant may start.\n\nOn a patched problem it declines the " +
    "recorded solution and gives the problem back to whoever held it, for the rest of the claim's 24 hours. Name the claim " +
    "with --claim, unless a maintainer had acknowledged it.",
)
  .arguments("<problem:string>")
  .option("--claim <event:string>", "The claim (default: the earliest one still running).")
  .option("--expect <revision:string>", EXPECT_HELP)
  .example("The earliest claim", "nostrocket problem ack-claim 3f2a91c0 --json")
  .example("Another one", "nostrocket problem ack-claim 3f2a91c0 --claim 77ab01c9 --json")
  .action(async (options, ref) => {
    const params = { ...writeParams(options), ref, claim: options.claim, expect: options.expect };
    await runWrite(options, (rpc) => rpc.call("problem.ackClaim", params));
  });

export const accept = writeCommand("Accept a proposed solution: the problem becomes closed and records it.")
  .arguments("<problem:string>")
  .option("--solution <event:string>", "Solution that solved it (repeatable; default: the only one).", {
    collect: true,
  })
  .option("--expect <revision:string>", EXPECT_HELP)
  .example("The only solution", "nostrocket problem accept 3f2a91c0 --json")
  .example("One of several", "nostrocket problem accept 3f2a91c0 --solution 5be0077d --json")
  .action(async (options, ref) => {
    const params = { ...writeParams(options), ref, solutions: options.solution, expect: options.expect };
    await runWrite(options, (rpc) => rpc.call("problem.accept", params));
  });
