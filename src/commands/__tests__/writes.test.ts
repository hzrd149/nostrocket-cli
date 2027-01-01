import { expect } from "@std/expect";
import { nsecEncode } from "applesauce-core/helpers/pointers";
import { saveConfig } from "../../config.ts";
import { ensureDirs, resolvePaths } from "../../paths.ts";
import { Cli } from "../../testing/cli.ts";
import { commandHelp } from "../../testing/commands.ts";
import { problemEvent, testKey } from "../../testing/events.ts";
import { TestRelay } from "../../testing/relay.ts";

const ID = "aaaa1".padEnd(64, "0");

async function setUp() {
  const owner = testKey();
  const relay = TestRelay.start({ events: [problemEvent(owner, { id: ID, title: "Top", at: 1_700_000_000 })] });
  const cli = await Cli.create();
  const paths = resolvePaths(cli.home);
  await ensureDirs(paths);
  await saveConfig(paths, { relays: [relay.url] });
  return { relay, cli, owner, env: { NOSTROCKET_KEY: nsecEncode(owner.secret) } };
}

Deno.test("writes from the command line: text from everywhere, exit codes, JSON", async () => {
  const { relay, cli, env, owner } = await setUp();
  await using _relay = relay;
  await using _cli = cli;
  const said = () => relay.published.at(-1)!.content;

  await cli.json(["problem", "comment", "aaaa1", "plain"], { env });
  expect(said()).toBe("plain");
  await cli.json(["problem", "comment", "aaaa1", "-"], { env, stdin: "from a dash\n" });
  expect(said()).toBe("from a dash");
  await cli.json(["problem", "comment", "aaaa1", "--stdin"], { env, stdin: "from stdin\n\nmore" });
  expect(said()).toBe("from stdin\n\nmore");
  const file = `${cli.home}/text.md`;
  await Deno.writeTextFile(file, "from a file");
  await cli.json(["problem", "comment", "aaaa1", "--file", file], { env });
  expect(said()).toBe("from a file");
  // `--json` has to come before `--`: what follows is text.
  const dashed = await cli.run(["problem", "comment", "aaaa1", "--json", "--", "--dry-run is great"], { env });
  expect([dashed.code, said()]).toEqual([0, "--dry-run is great"]);

  for (const [command, about] of [["show", "--weird"], ["search", ""]]) {
    const { code, out, err } = await cli.run(["problem", command, "--json", "--", "--weird"], { env });
    expect([command, code]).toEqual([command, about ? 1 : 0]);
    expect(out + err).toContain(about);
    expect(out + err).not.toContain("u0000");
  }
  const ignored = await cli.run(["problem", "list", "--json", "--", "--status", "rfm"], { env });
  expect([ignored.code, ignored.err]).toEqual([2, expect.stringContaining("takes no arguments")]);
  const extra = await cli.run(["problem", "show", "aaaa1", "--json", "--", "--full"], { env });
  expect([extra.code, JSON.parse(extra.err).error.message]).toEqual([2, "Too many arguments: --full"]);

  const count = relay.published.length;
  for (const args of [["--", "text", "--dry-run"], ["--weird"]]) {
    expect((await cli.run(["problem", "comment", "aaaa1", "--json", ...args], { env })).code).toBe(2);
  }
  expect(relay.published.length).toBe(count);

  const twice = await cli.run(["problem", "comment", "aaaa1", "text", "--stdin", "--json"], { env, stdin: "x" });
  expect([twice.code, JSON.parse(twice.err).error.code]).toEqual([2, "BAD_REQUEST"]);
  expect((await cli.run(["problem", "comment", "aaaa1", "--json"], { env })).code).toBe(2);
  expect((await cli.run(["problem", "solve", "aaaa1", "--json"], { env })).code).toBe(2);
  expect((await cli.run(["problem", "claim", "aaaa1", "--pubkey", owner.pubkey, "--json"], { env })).code).toBe(2);

  const child = await cli.run(
    ["problem", "create", "--parent", "aaaa1", "--stdin", "--json", "--", "--json prints nothing"],
    { env, stdin: "Why" },
  );
  const { id, problem } = JSON.parse(child.out);
  expect([child.code, relay.published.at(-1)!.id, said()]).toEqual([0, id, "Why"]);
  const edited = await cli.json(["problem", "edit", problem, "--title=--flags", "--summary", ""], { env });
  expect(edited.changed).toEqual(["title"]);

  const solve = (...args: string[]) => cli.json(["problem", "solve", problem, "Fixed", ...args], { env });
  const multi = ["--proof", "https://example.com/1", "--proof", "https://example.com/2"];
  const proposal = await solve(...multi);
  expect(relay.published.at(-1)!.tags.filter(([tag]) => tag === "r")).toEqual([["r", multi[1]], ["r", multi[3]]]);
  expect(await solve(...multi)).toMatchObject({ id: proposal.id, unchanged: true });
  const single = await solve(...multi.slice(0, 2));
  expect(single.id).not.toEqual(proposal.id);
  const plain = await solve();
  expect(plain.id).not.toEqual(single.id);
  expect(relay.published.at(-1)!.tags.some(([tag]) => tag === "r")).toBe(false);
  expect(said()).toBe("Fixed");

  const rocket = [
    "rocket",
    "create",
    "R",
    "--mission",
    "Go",
    "--problem",
    "aaaa1",
    "--link",
    "Site=https://a.example/?q=1",
  ];
  const asked = await cli.run([...rocket, "--json"], { env });
  expect([asked.code, JSON.parse(asked.err).error.code]).toEqual([1, "CONFIRM_REQUIRED"]);
  const made = await cli.run([...rocket, "--yes"], { env });
  expect([made.code, made.out]).toEqual([0, expect.stringMatching(/^published: +[0-9a-f]{64}\nrocket:/)]);
  expect(relay.published.at(-1)!.tags).toContainEqual(["link", "https://a.example/?q=1", "Site"]);
  const editors = await cli.run(["rocket", "editors", "add", "R", owner.pubkey, "--dry-run"], { env });
  expect(editors.out).toContain("DRY RUN: nothing was signed or published");
  expect(relay.published.at(-1)!.tags.some((tag) => tag[3] === "editor")).toBe(false);
});

Deno.test("every write command has a description and an example in its help", () => {
  const commands = [
    ...["create", "edit", "status", "move", "claim", "unclaim", "solve", "withdraw", "comment", "ack-claim", "accept"]
      .map((it) => `problem ${it}`),
    "problem maintainers add",
    "problem maintainers remove",
    "rocket create",
    "rocket edit",
    "rocket editors add",
    "rocket editors remove",
    "rocket apply-merit",
    "merit request",
    "merit vote ratify",
    "merit vote blackball",
    "product create",
    "auction create",
    "address create",
  ];
  for (const command of commands) {
    const out = commandHelp(command.split(" "));
    expect(out).toContain("Examples:");
    expect(out).toContain(`nostrocket ${command}`);
    expect(out).toContain("--dry-run");
  }
});
