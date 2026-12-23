/** A look at the command line before Cliffy's, which takes some mistyped options for text that is then published. */
import { type Command, ValidationError } from "@cliffy/command";

/** `-x` and `--word`. Not `-` for stdin, `-5`, or a list item. */
const DASHED = /^--?[a-z]/i;

/** Cliffy adds these only while it parses. */
const BUILT_IN = ["-h", "--help", "-V", "--version"];

/** Marks an argument that followed `--`. No real argument can contain it. */
const LITERAL = "\0";

/** The `string` type of every argument and option: takes the mark off again. */
export const plainText = ({ value }: { value: string }): string =>
  value.startsWith(LITERAL) ? value.slice(LITERAL.length) : value;

/** What Cliffy says about such an argument, without the mark. */
export const plainMessage = (message: string): string => message.replaceAll(LITERAL, "");

/** How many letters to change to get from one word to the other. */
function distance(a: string, b: string): number {
  const last = [...a].reduce((row, letter, at) =>
    [...b].reduce(
      (next, other, to) => [...next, Math.min(next[to] + 1, row[to + 1] + 1, row[to] + Number(letter !== other))],
      [at + 1],
    ), Array.from({ length: b.length + 1 }, (_, at) => at));
  return last[b.length];
}

/**
 * The arguments for Cliffy to parse. It keeps what follows `--` apart, where nearly no command looks, so each of these
 * words is handed over as an ordinary argument, marked so that none is read as an option. A command that takes no
 * arguments refuses them.
 *
 * Throws when something before `--` looks like an option but is none, or stands where an option's value belongs: it is
 * a slip, and what follows it would be read as something else.
 */
// deno-lint-ignore no-explicit-any
export function checkArguments(root: Command<any>, args: readonly string[]): string[] {
  const end = args.indexOf("--");
  let command = root;
  const mistake = (message: string) => Object.assign(new ValidationError(message), { cmd: command });
  let named = false;
  /** The option whose value comes next. */
  let open: string | undefined;
  for (const word of end < 0 ? args : args.slice(0, end)) {
    if (open !== undefined) {
      if (DASHED.test(word)) {
        throw mistake(
          `${open} needs a value, but "${word}" looks like an option. To give it as the value write ${open}=${word}`,
        );
      }
      open = undefined;
      continue;
    }
    if (!DASHED.test(word)) {
      const next = named ? undefined : command.getCommand(word, true);
      // After the first argument that names no command, the rest are arguments too.
      if (next) command = next;
      else named = true;
      continue;
    }
    const [flag] = word.split("=", 1);
    if (BUILT_IN.includes(flag)) continue;
    const option = command.getOption(flag.replace(/^-+/, ""), true);
    if (option) {
      if (flag === word && option.args.some((arg) => !arg.optional)) open = word;
      continue;
    }
    const names = command.getOptions(true).flatMap(({ flags }) => flags).concat("--help").filter((name) =>
      name.startsWith("--")
    );
    const nearest = names.map((name) => ({ name, far: distance(flag, name) })).sort((a, b) => a.far - b.far)[0];
    throw mistake(
      `Unknown option "${flag}".` +
        (nearest && nearest.far <= Math.max(2, flag.length / 3) ? ` Did you mean "${nearest.name}"?` : "") +
        " Text that starts with a dash goes last, after `--`",
    );
  }
  if (end < 0) return [...args];
  const literal = args.slice(end + 1);
  if (literal.length && !command.hasArguments()) {
    throw mistake(
      `"${command.getPath()}" takes no arguments, so nothing can follow \`--\`: ${literal.join(" ")}. Options go ` +
        "before it, or without it",
    );
  }
  return [...args.slice(0, end), ...literal.map((word) => LITERAL + word)];
}
