/** Checks commands that a text suggests against the real command tree. */
import type { Command } from "@cliffy/command";
import { nostrocket } from "../../main.ts";

// deno-lint-ignore no-explicit-any
export type AnyCommand = Command<any>;

/** Render the same long help as `--help`; cli.test.ts exercises the piped command itself. */
export function commandHelp(path: string[]): string {
  // Cliffy installs the inherited help handler on the root on first use.
  nostrocket.getHelp();
  let command: AnyCommand = nostrocket;
  for (const word of path) {
    const next = command.getCommand(word);
    if (!next) throw new Error(`No such command: ${path.join(" ")}`);
    command = next;
  }
  return command.getHelp({ long: true, colors: false });
}

/** The words of a command line as a shell reads them, as far as quotes and backslashes go. */
const words = (line: string) =>
  [...line.matchAll(/(?:"[^"]*"|'[^']*'|\\.|[^\s"'\\])+/g)].map(([word]) =>
    word.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_, double, single, escaped) => double ?? single ?? escaped)
  );

/** Commands in fenced blocks and in code spans. */
export function commandsIn(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/^ *```sh\n([\s\S]*?)^ *```/gm)].flatMap(([, block]) => block.split("\n"));
  const spans = [...markdown.replace(/^ *```[\s\S]*?^ *```/gm, "").matchAll(/`([^`\n]+)`/g)].map(([, span]) => span);
  return [...blocks, ...spans].map((line) => line.trim()).filter((line) => /^nostrocket\s/.test(line));
}

/** What is wrong with a command line, by the real command tree. */
export function mistakes(line: string): string[] {
  const args = words(line).slice(1);
  const found: string[] = [];
  const given: string[] = [];
  const flags = new Set<string>();
  let command: AnyCommand = nostrocket;
  while (args.length) {
    const word = args.shift()!;
    if (word === "--") {
      given.push(...args.splice(0));
    } else if (word.startsWith("-")) {
      const [flag, value] = word.split(/=(.*)/s);
      const option = command.getOption(flag.replace(/^-+/, ""), true);
      if (!option) {
        found.push(`${command.getPath()} has no ${flag}`);
        continue;
      }
      flags.add(option.name);
      const needs = option.args.some((arg) => !arg.optional);
      if (needs && value === undefined && (!args.length || args.shift()!.startsWith("--"))) {
        found.push(`${flag} needs a value`);
      }
      if (!option.args.length && value !== undefined) found.push(`${flag} takes no value`);
    } else {
      const next: AnyCommand | undefined = given.length ? undefined : command.getCommand(word, true);
      if (next) command = next;
      else given.push(word);
    }
  }
  const takes = command.getArguments();
  if (command.hasCommands() && !given.length && command !== nostrocket) found.push(`${command.getPath()} is a group`);
  if (given.length > takes.length && !takes.at(-1)?.variadic) found.push(`too many arguments: ${given.join(" ")}`);
  if (given.length < takes.filter((arg) => !arg.optional).length) found.push("missing arguments");
  for (const option of command.getOptions(true)) {
    if (option.required && !flags.has(option.name)) found.push(`missing --${option.name}`);
  }
  return found;
}
