/** Options and rendering the write commands have in common. */
import { Command, ValidationError } from "@cliffy/command";
import { globals, withDaemon } from "../context.ts";
import { fields, short, show, time } from "../output.ts";
import { person, withNames } from "../people.ts";
import { affectedChange } from "../rpc/affected.ts";
import type { RpcClient } from "../rpc/client.ts";
import { CliError } from "../rpc/errors.ts";
import type { DryRunResult, WriteOutcome, WriteResult, WriteSubject } from "../rpc/types.ts";
import { block, line } from "./shared.ts";

const DASHES = "\n\nText that starts with a dash goes last, after `--`, or in `--option=<text>`.";

/** A command that publishes an event. */
export function writeCommand(description: string) {
  return new Command()
    .description(description + DASHES)
    .option("--dry-run", "Show the unsigned event, its relays and the checks made; sign and publish nothing.")
    .option("--pubkey <key:string>", "With --dry-run: act as this key. Needs no signer.", { depends: ["dry-run"] });
}

export const EXPECT_HELP =
  "ID of the revision you read; fails with CONFLICT when it is no longer the current one. When revisions are tied: the one to build on, which settles it.";
export const YES_HELP = "Confirm. Without it the command only says what it would do, and fails with CONFIRM_REQUIRED.";
export const BITCOIN_HELP = "Current Bitcoin block, as height:hash.";
export const REPO_HELP = "Repository (30617:<pubkey>:<name> or naddr; repeatable). Replaces the whole list.";

export const writeParams = (options: { dryRun?: boolean; pubkey?: string }) => ({
  ...(options.dryRun ? { dryRun: true } : {}),
  ...(options.pubkey === undefined ? {} : { pubkey: options.pubkey }),
});

/** A mistake in how the command was typed: exits with the usage code. */
export const usage = (message: string): Error => new ValidationError(message);

async function readText(path: string): Promise<string> {
  try {
    const bytes = path === "-"
      ? new Uint8Array(await new Response(Deno.stdin.readable).arrayBuffer())
      : await Deno.readFile(path);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) {
      throw new CliError("BAD_REQUEST", `${path === "-" ? "stdin" : path} is not UTF-8 text`);
    }
    throw new CliError("BAD_REQUEST", `Cannot read ${path}: ${(error as Error).message}`);
  }
}

/** Long text from one of: the command line (`-` for stdin), `--file` or `--stdin`. */
export async function longText(
  { given, file, stdin }: {
    given?: string;
    file?: string;
    stdin?: boolean;
  },
): Promise<string | undefined> {
  const sources = [given !== undefined, file !== undefined, stdin === true];
  if (sources.filter(Boolean).length > 1) {
    throw usage("Give the text once: as an argument, with --file or with --stdin");
  }
  if (stdin || given === "-") return await readText("-");
  return file === undefined ? given : await readText(file);
}

const failedLine = ({ relay, reason, message }: WriteResult["relays"]["failed"][number]) =>
  `${relay} (${message ?? reason})`;

const affectedLines = ({ affected }: WriteSubject) =>
  affected && [
    `${affected.total} problems get another current revision`,
    ...affected.problems.map((row) => `${short(row.id, 8)} "${row.title}" ${affectedChange(row)}`),
    ...affected.truncated ? [`and ${affected.total - affected.problems.length} more`] : [],
  ];

function renderDryRun(result: DryRunResult): void {
  console.log("DRY RUN: nothing was signed or published");
  if (result.withoutSigner) console.log("The daemon has no signer for this key, so a real run would not work as is.");
  fields([
    ["would", withNames(result.summary)],
    ["problem", result.problem],
    ["rocket", result.rocket],
    ["status", result.status],
    ["problem status", result.problemStatus],
    ["given to", result.recordsClaim && `${person(result.recordsClaim.by)} by claim ${result.recordsClaim.id}`],
    ["ends claim of", result.endsClaim && person(result.endsClaim.by)],
    ["note", result.note && withNames(result.note)],
    ["affected", affectedLines(result)],
    ["already done", result.existing && `event ${result.existing}; a real run publishes nothing`],
    ["needs", result.needsConfirm && "--yes"],
    ["relays", result.relays],
    ["not allowed", result.refused],
  ]);
  for (const check of result.checks) line(`checked: ${withNames(check)}`);
  console.log("");
  block(JSON.stringify(result.event, null, 2), "");
}

export function renderWrite(result: WriteOutcome): void {
  if ("dryRun" in result) return renderDryRun(result);
  fields([
    [result.unchanged ? "unchanged" : "published", result.id],
    ["problem", result.problem],
    ["rocket", result.rocket],
    ["status", result.status],
    ["problem status", result.problemStatus],
    ["changed", result.changed],
    ["given to", result.recordsClaim && `${person(result.recordsClaim.by)} by claim ${result.recordsClaim.id}`],
    ["ends claim of", result.endsClaim && person(result.endsClaim.by)],
    ["affected", affectedLines(result)],
    ["claim", result.claimState],
    ["held by", result.holder && person(result.holder)],
    ["ahead of you", result.ahead?.map(person)],
    ["expires", result.expiresAt && time(result.expiresAt)],
    ["note", result.note && withNames(result.note)],
    ["accepted by", result.unchanged ? undefined : result.relays.accepted],
    ["failed", result.relays.failed.length ? result.relays.failed.map(failedLine) : undefined],
    ["next", result.next],
  ]);
}

/** Call the daemon and show what came of it. */
export const runWrite = (options: unknown, call: (rpc: RpcClient) => Promise<WriteOutcome>): Promise<void> =>
  withDaemon(options, async (rpc) => show(rpc, globals(options), await call(rpc), renderWrite));
