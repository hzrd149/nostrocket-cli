import { Table } from "@cliffy/table";
import { globals } from "./context.ts";
import { type DateForm, formatDate, localDates } from "./dates.ts";
import { learnNames, person, withNames } from "./people.ts";
import { cleanLine, redact } from "./redact.ts";
import type { RpcClient } from "./rpc/client.ts";
import { CliError } from "./rpc/errors.ts";
import type { ReadOptions } from "./rpc/types.ts";

/** Process exit codes. */
export const EXIT = {
  OK: 0,
  /** The command failed; stderr has the error. */
  ERROR: 1,
  /** The command line itself was wrong. */
  USAGE: 2,
  /** `watch --timeout` ended with nothing delivered. */
  WATCH_TIMEOUT: 3,
} as const;

/** Compact JSON whose C1 control characters are escaped too (`JSON.stringify` leaves them raw). */
export function toJson(data: unknown): string {
  return JSON.stringify(data).replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Print `data` as one line of JSON with `--json`, otherwise call `human` to render it. Streams call it per event. */
export function output<T>(options: unknown, data: T, human: (data: T) => void): void {
  if (globals(options).json) console.log(toJson(data));
  else human(data);
}

/** {@link output} for an answer that names people: learns who they are first, unless it is for `--json`. */
export async function show<T>(
  rpc: Pick<RpcClient, "call">,
  options: unknown,
  data: T,
  human: (data: T) => void,
): Promise<void> {
  if (!globals(options).json) await learnNames(rpc, data, options as ReadOptions);
  output(options, data, human);
}

/** Render rows as a borderless table with a header. Cells are untrusted: control characters are stripped. */
export function table(header: string[], rows: (string | number | undefined)[][]): void {
  if (rows.length === 0) {
    console.log("(none)");
    return;
  }
  new Table().header(header).body(rows.map((row) => row.map((cell) => cell === undefined ? "" : cleanLine(`${cell}`))))
    .padding(2).render();
}

/** Render `key: value` lines, skipping undefined values and stripping control characters. */
export function fields(entries: [string, unknown][]): void {
  const shown = entries.filter(([, value]) => value !== undefined);
  const width = Math.max(0, ...shown.map(([key]) => key.length));
  for (const [key, value] of shown) {
    console.log(
      `${(key + ":").padEnd(width + 2)}${cleanLine(Array.isArray(value) ? value.join(", ") : String(value))}`,
    );
  }
}

/** Shorten a hex id for tables. */
export function short(id: string | undefined, length = 12): string {
  return id ? id.slice(0, length) : "";
}

/** Format a unix-seconds timestamp for humans; `day` in `commands/shared.ts` is the short form for tables. */
export function time(seconds: number | undefined): string {
  return formatDate(seconds);
}

/** Text that the daemon wrote, with local dates and with names. Dates go first, so that a name cannot pass for one. */
export const sentence = (text: string, form?: DateForm): string => withNames(localDates(text, form));

/** For `JSON.stringify` in text for people. */
const named = (_key: string, value: unknown) => typeof value === "string" ? person(value) : value;

/** Print an error (as JSON on stderr with `--json`) and return the exit code. `advice` is for one without a hint. */
export function reportError(error: unknown, json: boolean, exit: number = EXIT.ERROR, advice?: string): number {
  const e = error instanceof CliError ? error : undefined;
  const hint = e?.hint ?? advice;
  const code = e?.code ?? (exit === EXIT.USAGE ? "BAD_REQUEST" : "INTERNAL");
  // Cliffy colours the option and command names in its messages.
  // deno-lint-ignore no-control-regex
  const message = redact(error instanceof Error ? error.message : String(error)).replace(/\x1b\[[0-9;]*m/g, "");
  if (json) {
    console.error(toJson({ error: { code, message, hint, details: e?.data } }));
  } else {
    console.error(`error: ${cleanLine(sentence(message))}`);
    if (hint) console.error(`hint: ${cleanLine(sentence(hint))}`);
    // Candidates of an ambiguous reference, rockets with a similar name, or the relays of a failed publish.
    const { similar, relays } = (e?.data ?? {}) as { similar?: unknown; relays?: unknown };
    for (const details of Array.isArray(e?.data) ? [e.data] : [similar, relays]) {
      for (const item of Array.isArray(details) ? details : []) {
        console.error(`  ${cleanLine(typeof item === "string" ? item : JSON.stringify(item, named))}`);
      }
    }
  }
  return exit;
}
