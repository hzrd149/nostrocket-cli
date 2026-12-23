import { expect } from "@std/expect";
import type { Command } from "@cliffy/command";
import { nostrocket } from "../../../main.ts";
import { PROBLEM_STATUSES, STATUS_TRANSITIONS } from "../../protocol/problem.ts";
import type { ErrorCode } from "../../rpc/errors.ts";
import type { WriteFailure } from "../../rpc/types.ts";
import { Cli } from "../../testing/cli.ts";
import { installSkill, readSkill } from "../skill.ts";

// deno-lint-ignore no-explicit-any
type AnyCommand = Command<any>;

/** Every code, or this does not compile. */
const CODES: Record<ErrorCode, true> = {
  BAD_REQUEST: true,
  UNKNOWN_METHOD: true,
  NO_SIGNER: true,
  NOT_READY: true,
  NOT_FOUND: true,
  AMBIGUOUS: true,
  PERMISSION: true,
  SIGNER_EXISTS: true,
  CONFLICT: true,
  INVALID_TRANSITION: true,
  CONFIRM_REQUIRED: true,
  TIMEOUT: true,
  REFUSED: true,
  RELAYS_UNAVAILABLE: true,
  UNCERTAIN: true,
  DAEMON_UNAVAILABLE: true,
  INTERNAL: true,
};

const OUTCOMES: Record<WriteFailure["outcome"], true> = {
  "not-published": true,
  uncertain: true,
  elsewhere: true,
  superseded: true,
  unresolved: true,
};

const words = (line: string) => [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(([, a, b, c]) => a ?? b ?? c);

/** Commands in fenced blocks and in code spans. */
function commandsIn(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/^ *```sh\n([\s\S]*?)^ *```/gm)].flatMap(([, block]) => block.split("\n"));
  const spans = [...markdown.replace(/^ *```[\s\S]*?^ *```/gm, "").matchAll(/`([^`\n]+)`/g)].map(([, span]) => span);
  return [...blocks, ...spans].map((line) => line.trim()).filter((line) => /^nostrocket\s/.test(line));
}

/** What is wrong with a command line, by the real command tree. */
function mistakes(line: string): string[] {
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

function allFlags(command: AnyCommand): string[] {
  return [
    ...command.getOptions(true).flatMap((option) => option.flags),
    ...command.getCommands(true).flatMap(allFlags),
  ];
}

Deno.test("the checker of the skill's commands notices mistakes", () => {
  expect(mistakes("nostrocket next --json")).toEqual([]);
  expect(mistakes("nostrocket nxt")).not.toEqual([]);
  expect(mistakes("nostrocket problem list --nope")).toEqual(["nostrocket problem list has no --nope"]);
  expect(mistakes("nostrocket problem list --limit")).toEqual(["--limit needs a value"]);
  expect(mistakes("nostrocket problem show")).toEqual(["missing arguments"]);
  expect(mistakes("nostrocket problem show a b")).toEqual(["too many arguments: a b"]);
  expect(mistakes("nostrocket problem solve a")).toEqual(["missing --proof"]);
  expect(mistakes("nostrocket problem")).toEqual(["nostrocket problem is a group"]);
});

Deno.test("every command in the user documentation exists", async () => {
  const commands = commandsIn(await Deno.readTextFile(new URL("../../../docs/cli.md", import.meta.url)))
    .map((line) => line.replace(/\s+#.*$/, ""));
  expect(commands.length).toBeGreaterThan(40);
  expect(commands.flatMap((line) => mistakes(line).map((mistake) => `${line}: ${mistake}`))).toEqual([]);
});

Deno.test("every command, flag, status and error code in the skill exists", async () => {
  const skill = await readSkill();
  const commands = commandsIn(skill);
  expect(commands.length).toBeGreaterThan(25);
  expect(commands.flatMap((line) => mistakes(line).map((mistake) => `${line}: ${mistake}`))).toEqual([]);
  const flags = new Set(allFlags(nostrocket));
  const named = [...skill.matchAll(/`(--[a-z-]+)[^`]*`/g)].map(([, flag]) => flag);
  expect(named.length).toBeGreaterThan(5);
  expect(named.filter((flag) => !flags.has(flag) && flag !== "--help")).toEqual([]);

  const codes = [...skill.matchAll(/`([A-Z]+(?:_[A-Z]+)*)`/g)].map(([, code]) => code)
    .filter((code) => code !== "NOSTROCKET_KEY");
  expect(codes.filter((code) => !(code in CODES))).toEqual([]);
  // Whoever adds a code decides here whether agents need to know about it.
  expect(Object.keys(CODES).filter((code) => !codes.includes(code))).toEqual([
    "UNKNOWN_METHOD",
    "SIGNER_EXISTS",
    "INTERNAL",
  ]);

  const outcomes = [...skill.matchAll(/^- `([a-z-]+)`:/gm)].map(([, outcome]) => outcome);
  expect(outcomes).toEqual(Object.keys(OUTCOMES));

  const rows = [...skill.matchAll(/^\| `([a-z]+)` \|[^|]*\| ([a-z, ]+) \|$/gm)];
  expect(rows.map(([, status, next]) => [status, next.split(", ")])).toEqual(
    PROBLEM_STATUSES.map((status) => [status, [...STATUS_TRANSITIONS[status]]]),
  );
});

Deno.test("the skill has the frontmatter agents look for, and comes as one file", async () => {
  const skill = await readSkill();
  const [, name, description] = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(skill)!;
  expect(name).toBe("nostrocket");
  expect(description.length).toBeLessThanOrEqual(1024);
  // A plain YAML scalar must not contain this.
  expect(description).not.toMatch(/: | #/);
  const files = [...Deno.readDirSync(new URL("../../../skills/nostrocket", import.meta.url))].map((it) => it.name);
  expect(files).toEqual(["SKILL.md"]);
});

Deno.test("installing the skill keeps what somebody edited", async () => {
  const directory = await Deno.makeTempDir();
  try {
    const path = `${directory}/nostrocket/SKILL.md`;
    expect(await installSkill(directory, { dryRun: true })).toEqual({ path, state: "installed", dryRun: true });
    expect([...Deno.readDirSync(directory)]).toEqual([]);
    expect((await installSkill(directory)).state).toBe("installed");
    expect(await Deno.readTextFile(path)).toBe(await readSkill());
    expect((await installSkill(directory)).state).toBe("unchanged");

    // An untouched copy from an older version.
    const old = "an older skill";
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(old))).toHex();
    await Deno.writeTextFile(path, old);
    await Deno.writeTextFile(`${directory}/nostrocket/.nostrocket-skill.json`, JSON.stringify({ sha256: digest }));
    expect((await installSkill(directory)).state).toBe("updated");

    await Deno.writeTextFile(path, "edited");
    await expect(installSkill(directory)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(installSkill(directory, { dryRun: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await Deno.readTextFile(path)).toBe("edited");
    expect((await installSkill(directory, { force: true })).state).toBe("updated");
    expect(await Deno.readTextFile(path)).toBe(await readSkill());
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("the skill is fetched when the code runs from a registry", async () => {
  await using server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (request) => request.url.endsWith("/SKILL.md") ? new Response("remote skill") : new Response("no", { status: 404 }),
  );
  const base = `http://127.0.0.1:${server.addr.port}`;
  expect(await readSkill(new URL(`${base}/SKILL.md`))).toBe("remote skill");
  await expect(readSkill(new URL(`${base}/other`))).rejects.toMatchObject({ code: "INTERNAL" });
});

Deno.test("skill commands work from the command line, without a daemon", async () => {
  await using cli = await Cli.create();
  const { code, out } = await cli.run(["skill", "print"]);
  expect([code, out]).toEqual([0, await readSkill()]);
  const install = ["skill", "install", "--dir", `${cli.home}/skills`];
  const path = `${cli.home}/skills/nostrocket/SKILL.md`;
  expect(await cli.json(install)).toEqual({ path, state: "installed" });
  await Deno.writeTextFile(path, "edited");
  const refused = await cli.run([...install, "--json"]);
  expect([refused.code, JSON.parse(refused.err).error.code]).toEqual([1, "CONFLICT"]);
  expect(await cli.json(["daemon", "status"])).toEqual({ running: false });
});
