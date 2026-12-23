import { Command, ValidationError } from "@cliffy/command";
import { EXIT } from "../output.ts";
import { WATCH_TYPES, type WatchType } from "../rpc/types.ts";
import { parseDuration, parseSince } from "../watch-cursor.ts";
import { among, readable, scopeParams } from "./shared.ts";

/** `nostrocket watch`: a resumable live feed, one JSON object per line with `--json`. */
export const watchCommand = new Command()
  .description(
    "Stream what happens to problems, merits and rockets as it happens. Reconnects by itself, across daemon restarts, " +
      "without losing or repeating anything. Your own actions are left out unless --self.\n\n" +
      "A new cursor starts now, or at --since; once saved, a cursor goes on where it was and --since is ignored. It is " +
      "saved after each event is written. If the command is killed in between, the next run prints that event again: " +
      "tell repeats by id. An event a pipe took counts as delivered even if its reader quit, so use --count, not " +
      "`head`.\n\n" +
      `Event types: ${WATCH_TYPES.join(", ")}.`,
  )
  .option("--rocket <rocket:string>", "Only this rocket: its problem tree, merits and updates.")
  .option("--root <problem:string>", "Only problems at or below this one.")
  .option("--problem <problem:string>", "Only this problem.")
  .option("--all-trees", "Everything, whatever .nostrocket.json says.", { conflicts: ["rocket", "root", "problem"] })
  .option("--for-me", "Only what concerns you, with the reasons: your problems, claims, discussions, votes, rockets.")
  .option("--type <type:string[]>", "Only these event types, comma-separated.", among(WATCH_TYPES))
  .option("--self", "Include what you did yourself.")
  .option(
    "--since <when:string>",
    "Start from 30m, 2h, 1d ago, a unix time or an ISO date (default: now).",
    readable(parseSince),
  )
  .option("--latest <n:integer>", "Print the n newest events, oldest first, and exit.", {
    conflicts: ["cursor", "once", "count"],
  })
  .option(
    "--cursor <name:string>",
    "Resume from, and keep saving, a named cursor. A new one starts now, or at --since.",
  )
  .option("--once", "Exit after the backlog, or after the next batch when there is none.")
  .option("--count <n:integer>", "Exit after n events.")
  .option(
    "--timeout <duration:string>",
    `Exit with code ${EXIT.WATCH_TIMEOUT} if nothing happens in time (30s, 5m, 1h), or with 1 if no relay answers then.`,
    readable(parseDuration),
  )
  .option(
    "--heartbeat <duration:string>",
    "Print a heartbeat line after this long without output (30s, 5m).",
    readable(parseDuration),
  )
  .example(
    "Wait for the next thing that needs you",
    "nostrocket watch --for-me --cursor inbox --once --timeout 10m --json",
  )
  .example("What changed recently", "nostrocket watch --latest 20 --json")
  .example("Follow a tree", "nostrocket watch --rocket Routstr --since 1d")
  .action(async (options) => {
    for (const name of ["count", "latest"] as const) {
      if ((options[name] ?? 1) < 1) throw new ValidationError(`--${name} must be at least 1.`);
    }
    const { runWatch } = await import("./watch-run.ts");
    const code = await runWatch(options, {
      ...(options.problem === undefined ? scopeParams(options) : { rocket: options.rocket, root: options.root }),
      problem: options.problem,
      forMe: options.forMe,
      self: options.self,
      types: options.type as WatchType[] | undefined,
    }, {
      cursor: options.cursor,
      since: options.since === undefined ? undefined : parseSince(options.since),
      latest: options.latest,
      once: options.once,
      count: options.count,
      timeout: options.timeout === undefined ? undefined : parseDuration(options.timeout),
      heartbeat: options.heartbeat === undefined ? undefined : parseDuration(options.heartbeat),
    });
    if (code) Deno.exit(code);
  });
