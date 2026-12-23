#!/usr/bin/env -S deno run --allow-read --allow-write --allow-env --allow-net --allow-sys --allow-run
/**
 * `nostrocket`: a command-line client for the Nostrocket problem tracker, merits and rockets, backed by a per-identity
 * background daemon that keeps the signer, relay connections and event cache alive between commands.
 *
 * @example
 * ```sh
 * deno run -A jsr:@hzrd149/nostrocket-cli status --json
 * ```
 *
 * @module
 */
import { Command, ValidationError } from "@cliffy/command";
import { setColorEnabled } from "@std/fmt/colors";
import { checkArguments, plainMessage, plainText } from "./src/commands/arguments.ts";
import { configCommand } from "./src/commands/config.ts";
import { cacheCommand } from "./src/commands/cache.ts";
import { cursorCommand } from "./src/commands/cursor.ts";
import { daemonCommand } from "./src/commands/daemon.ts";
import { addressCommand, auctionCommand, meritCommand, productCommand } from "./src/commands/merit.ts";
import { mcpCommand } from "./src/commands/mcp.ts";
import { problemCommand } from "./src/commands/problem.ts";
import { rocketCommand } from "./src/commands/rocket.ts";
import { signerCommand } from "./src/commands/signer.ts";
import { skillCommand } from "./src/commands/skill.ts";
import { statusCommand } from "./src/commands/status.ts";
import { watchCommand } from "./src/commands/watch.ts";
import { claimsCommand, contextCommand, discoverCommand, nextCommand } from "./src/commands/work.ts";
import { updateCommand } from "./src/commands/update.ts";
import { EXIT, reportError } from "./src/output.ts";
import { VERSION } from "./src/version.ts";

/** The root `nostrocket` command. */
// deno-lint-ignore no-explicit-any
export const nostrocket: Command<any> = new Command()
  .name("nostrocket")
  .version(VERSION)
  // Otherwise Cliffy answers a usage error with help on stdout and exits by itself. Set here, not after the commands
  // are added, because the chain then points at the last one.
  .throwErrors()
  .globalType("string", plainText)
  .description("Work with the Nostrocket problem tracker, merits and rockets from the command line.")
  .globalOption(
    "-d, --data-dir <dir:string>",
    "Identity data directory (default: $NOSTROCKET_HOME or ~/.local/share/nostrocket).",
  )
  .globalOption(
    "--profile <name:string>",
    "Use the identity data directory nostrocket-<name> beside the default one.",
    {
      conflicts: ["data-dir"],
    },
  )
  .globalOption("--json", "Machine-readable output, one JSON value per line.")
  .globalOption("--no-autostart", "Fail instead of starting the daemon when it is not running.")
  .action(function () {
    this.showHelp();
  })
  .command("discover", discoverCommand)
  .command("next", nextCommand)
  .command("context", contextCommand)
  .command("claims", claimsCommand)
  .command("problem", problemCommand)
  .command("rocket", rocketCommand)
  .command("merit", meritCommand)
  .command("product", productCommand)
  .command("auction", auctionCommand)
  .command("address", addressCommand)
  .command("watch", watchCommand)
  .command("status", statusCommand)
  .command("cursor", cursorCommand)
  .command("signer", signerCommand)
  .command("config", configCommand)
  .command("cache", cacheCommand)
  .command("daemon", daemonCommand)
  .command("mcp", mcpCommand)
  .command("skill", skillCommand)
  .command("update", updateCommand);

if (import.meta.main) {
  // Cliffy colours help and the version whatever stdout is. `NO_COLOR` it knows about itself.
  if (Deno.args.includes("--json") || !Deno.stdout.isTerminal()) setColorEnabled(false);
  try {
    await nostrocket.parse(checkArguments(nostrocket, Deno.args));
  } catch (error) {
    const usage = error instanceof ValidationError;
    if (!usage) Deno.exit(reportError(error, Deno.args.includes("--json")));
    error.message = plainMessage(error.message);
    const help = `\`${(error.cmd ?? nostrocket).getPath()} --help\` shows how it is used, with examples.`;
    Deno.exit(reportError(error, Deno.args.includes("--json"), EXIT.USAGE, help));
  }
}
