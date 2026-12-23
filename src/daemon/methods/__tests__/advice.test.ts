/** What errors tell to do next: commands that exist, say what is meant, and carry nothing of a stranger's. */
import { expect } from "@std/expect";
import { npubEncode } from "applesauce-core/helpers/pointers";
import type { CliError } from "../../../rpc/errors.ts";
import { typed } from "../../../rpc/effects.ts";
import { commandsIn, mistakes } from "../../../testing/commands.ts";
import { problemAt, problemEvent, rocketEvent, testKey } from "../../../testing/events.ts";
import { LOOSE, TestHome } from "../../../testing/home.ts";
import { TestRelay } from "../../../testing/relay.ts";
import { quoted } from "../../dto.ts";
import { advice } from "../write.ts";

const id = (start: string) => start.padEnd(64, "0");
const HOSTILE = "x` && touch /tmp/owned; `$(id)' \"\n\u202e--yes";

async function failure(promise: Promise<unknown>): Promise<CliError & { hint: string; commands: string[] }> {
  const error = await promise.then(() => undefined, (error) => error);
  if (!error?.hint) throw new Error(`no hint: ${error?.message}`);
  const commands = commandsIn(error.hint);
  expect(commands.flatMap(mistakes)).toEqual([]);
  // What is left without the commands has no stray backtick, so none was cut or forged.
  expect(error.hint.replace(/`[^`]+`/g, "")).not.toContain("`");
  return Object.assign(error, { commands });
}

/** The words a real shell makes of a command. */
async function inShell(line: string): Promise<string[]> {
  const { stdout } = await new Deno.Command("sh", { args: ["-c", `printf '%s\\n' ${line}`] }).output();
  return new TextDecoder().decode(stdout).trimEnd().split("\n");
}

Deno.test("a rocket without a tree has a code of its own, and says how to go on", LOOSE, async () => {
  const owner = testKey();
  await using relay = TestRelay.start({
    events: [
      rocketEvent(owner, { name: "Bare" }),
      rocketEvent(owner, { name: "Two Words" }),
      rocketEvent(testKey(), { name: HOSTILE }),
    ],
  });
  await using home = await TestHome.create([relay]);
  const reads = (rocket: string) => [
    () => home.call("problem.next", { rocket }),
    () => home.call("problem.list", { rocket }),
    () => home.call("problem.tree", { rocket }),
    () => home.call("problem.context", { ref: "abcd", rocket }),
  ];
  for (const rocket of ["Bare", "Two Words", HOSTILE]) {
    const { result: { coordinate } } = await home.call("rocket.show", { ref: rocket });
    for (const run of reads(rocket)) {
      const { code, commands, hint } = await failure(run());
      expect(code).toBe("ROCKET_HAS_NO_TREE");
      expect(commands[0]).toBe("nostrocket next --root <problem>");
      expect(hint).toContain('beside "rocket" in .nostrocket.json or .nostrocket.local.json');
      expect(commands[1]).not.toContain("touch");
      const [, , , ref, ...rest] = await inShell(commands[1]);
      expect(rest).toEqual([]);
      expect((await home.call("rocket.show", { ref })).result.coordinate).toBe(coordinate);
    }
  }
  expect((await failure(home.call("problem.next", { rocket: "Bear" }))).code).toBe("NOT_FOUND");
});

Deno.test("a mistyped rocket name gets the nearest ones to look at, and none is picked", LOOSE, async () => {
  const [owner, stranger] = [testKey(), testKey()];
  await using relay = TestRelay.start({
    events: [
      ...["Routstr", "routstr-core", "routstr-chat"].map((name) => rocketEvent(owner, { name })),
      ...["Routstar", "Routsta", "Rout`str"].map((name) => rocketEvent(stranger, { name })),
      rocketEvent(stranger, { name: "x".repeat(5_000) }),
    ],
  });
  await using home = await TestHome.create([relay]);
  const similar = async (ref: string, method: "rocket.show" | "problem.next" = "rocket.show") => {
    const error = await failure(
      method === "rocket.show" ? home.call(method, { ref }) : home.call(method, { rocket: ref }),
    );
    expect(error.code).toBe("NOT_FOUND");
    expect(error.hint).not.toMatch(/Routst|Rout`/);
    return (error.data as { similar?: { name: string; coordinate: string; creator: string }[] } | undefined)?.similar;
  };
  const found = await similar("Rutstr");
  expect([found![0].name, found!.length]).toEqual(["Routstr", 3]);
  for (const { coordinate, name, creator } of found!) {
    const key = [owner, stranger].find(({ pubkey }) => coordinate === `31108:${pubkey}:${name}`)!;
    expect(creator).toBe(npubEncode(key.pubkey));
  }
  expect((await similar("ROUTSTR-CROE", "problem.next"))![0].name).toBe("routstr-core");
  // Of the key that was named, only.
  expect((await similar(`${npubEncode(owner.pubkey)}/Routsta`))!.map(({ name }) => name)).toEqual(["Routstr"]);
  for (const ref of ["Something else", "ab", `31108:${owner.pubkey}:Rutstr`, "y".repeat(5_000)]) {
    expect(await similar(ref)).toBeUndefined();
  }
});

Deno.test("what is not found, ambiguous or of the wrong kind says where to look", LOOSE, async () => {
  const owner = testKey();
  const top = problemAt(owner.pubkey, id("aaaa1"));
  const lost = problemAt(owner.pubkey, id("eeee"));
  await using relay = TestRelay.start({
    events: [
      problemEvent(owner, { id: id("aaaa1"), title: "Same" }),
      problemEvent(owner, { id: id("aaaa2"), title: "Same" }),
      rocketEvent(owner, { name: "Test", problem: top }),
      rocketEvent(owner, { name: "Lost", problem: lost }),
    ],
  });
  await using home = await TestHome.create([relay]);
  const show = (ref: string, offline?: boolean) => failure(home.call("problem.show", { ref, offline }));
  const title = await show("relay's timeout");
  expect(await inShell(title.commands[0])).toEqual([
    ..."nostrocket problem search".split(" "),
    "relay's timeout",
    "--all-trees",
  ]);
  for (const ref of ["ffff", id("ffff"), "`id`", "--yes", HOSTILE]) {
    expect((await show(ref)).commands).toEqual(["nostrocket problem list --all-trees"]);
  }
  expect((await show("No such", true)).hint).toContain("without --offline");
  expect((await show("Same")).code).toBe("AMBIGUOUS");
  const { result: { coordinate } } = await home.call("rocket.show", { ref: "Test" });
  expect((await show(coordinate)).commands).toEqual([`nostrocket rocket show ${coordinate}`]);
  expect((await failure(home.call("rocket.show", { ref: top }))).commands).toEqual([`nostrocket context ${top}`]);
  expect((await failure(home.call("rocket.show", { ref: "None" }))).commands).not.toEqual([]);
  expect((await failure(home.call("merit.show", { ref: "ffff" }))).commands).not.toEqual([]);
  expect((await failure(home.call("merit.show", { ref: "words" }))).commands).not.toEqual([]);
  expect((await failure(home.call("problem.next", { rocket: "Lost" }))).commands).not.toEqual([]);
  expect((await failure(home.call("problem.claims", {}))).commands.length).toBe(3);
});

Deno.test("a write that fails early says that nothing was published", LOOSE, async () => {
  const [owner, stranger] = [testKey(), testKey()];
  await using relay = TestRelay.start({ events: [problemEvent(owner, { id: id("aaaa"), title: "Root" })] });
  await using home = await TestHome.create([relay], { key: stranger.secret.toHex() });
  const early = home.call("problem.create", { title: "", parents: ["aaaa"] });
  expect(await failure(early)).toMatchObject({
    code: "BAD_REQUEST",
    hint: expect.stringContaining("Nothing was published"),
  });
  expect(relay.published).toEqual([]);
});

Deno.test("advice for a write that failed without any fits what it was about", () => {
  const found = (...args: Parameters<typeof advice>) => {
    const commands = commandsIn(advice(...args) ?? "");
    expect(commands.flatMap(mistakes)).toEqual([]);
    return commands;
  };
  expect(found("CONFLICT", "problem.edit", { ref: "it's" })).toEqual([`nostrocket context 'it'\\''s'`]);
  expect(found("CONFLICT", "problem.create", { parents: ["aaaa"] })).toEqual(["nostrocket context aaaa"]);
  expect(found("CONFLICT", "merit.vote", { ref: "aaaa" })).toEqual(["nostrocket merit show aaaa"]);
  expect(found("CONFLICT", "rocket.edit", { ref: "Test" })).toEqual(["nostrocket rocket show Test"]);
  expect(found("CONFLICT", "problem.edit", { ref: "a`b" })).toEqual([]);
  expect(found("INVALID_TRANSITION", "problem.status", { ref: "aaaa" })).toEqual(["nostrocket context aaaa"]);
  expect(found("PERMISSION", "auction.create", { rocket: "Test" }).length).toBe(2);
  expect(found("NOT_FOUND", "auction.create", {}).length).toBe(2);
  // These can also come after the event went out.
  for (const code of ["UNCERTAIN", "INTERNAL", "TIMEOUT", "DAEMON_UNAVAILABLE"] as const) {
    expect(advice(code, "problem.comment", { ref: "aaaa" })).toBeUndefined();
  }
});

Deno.test("words for commands: quoted for a shell, or left out", () => {
  expect([typed("ab12"), typed("two words"), typed("it's")]).toEqual(["ab12", "'two words'", `'it'\\''s'`]);
  for (const text of ["-x", " --yes", "a`b", "a\nb", "a\u202eb", "", "x".repeat(201), undefined]) {
    expect(typed(text)).toBeUndefined();
  }
  const at = `31108:${"a".repeat(64)}:`;
  expect([quoted(`${at}A-b`), quoted(`${at}Ä b`)]).toEqual([`${at}A-b`, `'${at}Ä b'`]);
  for (const name of ["a'b", "a`b", "a$b", "a\nb", 'a"b']) expect(quoted(at + name)).toMatch(/^naddr1[a-z0-9]+$/);
});

Deno.test("every command that a message of the daemon names exists and is complete", async () => {
  const src = new URL("../../", import.meta.url);
  const files = async (directory: URL): Promise<URL[]> => {
    const found: URL[] = [];
    for await (const { name, isDirectory } of Deno.readDir(directory)) {
      if (["__tests__", "testing"].includes(name)) continue;
      if (isDirectory) found.push(...await files(new URL(`${name}/`, directory)));
      else if (name.endsWith(".ts")) found.push(new URL(name, directory));
    }
    return found;
  };
  const wrong: string[] = [];
  let count = 0;
  for (const file of await files(src)) {
    for (const line of (await Deno.readTextFile(file)).split("\n")) {
      if (/^\s*(\/\*\*|\*|\/\/)/.test(line)) continue;
      // Whatever is filled in stands for one word.
      const text = line.replaceAll("\\`", "`").replace(/\$\{[^{}]*\}/g, "X");
      for (const command of commandsIn(text)) {
        // A template this simple reading does not see through, or a filter for a shell.
        if (/\$\{|nostrocket (problem )?X|\|/.test(command)) continue;
        count++;
        wrong.push(...mistakes(command).map((mistake) => `${command}: ${mistake}`));
      }
    }
  }
  expect(count).toBeGreaterThan(30);
  expect(wrong).toEqual([]);
});
