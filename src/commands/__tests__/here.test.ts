import { expect } from "@std/expect";
import { npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import { Cli } from "../../testing/cli.ts";
import { problemAt, problemEvent, rocketEvent, testKey } from "../../testing/events.ts";
import { LOOSE } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";

const SECRET = "hunter2";

/** A git repository with these remotes, in a directory whose name says something private. */
async function repository(...urls: string[]): Promise<string> {
  const directory = `${await Deno.makeTempDir()}/private-place`;
  await Deno.mkdir(`${directory}/src`, { recursive: true });
  const git = async (...args: string[]) => {
    const { success } = await new Deno.Command("git", { args: ["-C", directory, ...args] }).output();
    expect([args, success]).toEqual([args, true]);
  };
  await git("init", "-q");
  for (const [at, url] of urls.entries()) await git("remote", "add", `remote${at}`, url);
  return directory;
}

Deno.test("from an unfamiliar checkout to a problem, with nothing said about the checkout", LOOSE, async () => {
  const [owner, coder, me] = [testKey(), testKey(), testKey()];
  const top = problemAt(owner.pubkey, "aaaa".padEnd(64, "0"));
  const rocket = (name: string, repository: string) =>
    rocketEvent(owner, { name, problem: top, tags: [["repo", `30617:${coder.pubkey}:${repository}`]] });
  const announce = (name: string) =>
    coder.sign({
      kind: 30617,
      tags: [
        ["d", name],
        ["clone", `https://github.com/owner/${name}`, `https://user:${SECRET}@git.example.com/${name}`],
        ["web", `https://browse.example.com/${name}`, `https://browse.example.com/${name}?token=${SECRET}`],
        ["relays", "wss://patches.example.com", `wss://patches.example.com/\x1b[31m${SECRET}`],
      ],
    });
  await using relay = TestRelay.start({
    events: [
      problemEvent(owner, { id: "aaaa".padEnd(64, "0"), title: "Top", status: "children" }),
      problemEvent(owner, { id: "bbbb".padEnd(64, "0"), title: "Leaf", root: top, parents: [top] }),
      rocket("One", "code"),
      rocketEvent(owner, { name: "Two", tags: [["repo", `30617:${coder.pubkey}:shared`]] }),
      rocketEvent(owner, { name: "Three", tags: [["repo", `30617:${coder.pubkey}:shared`]] }),
      announce("code"),
      announce("shared"),
    ],
  });
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  await cli.run(["problem", "list"]);
  const one = await repository(
    `https://me:${SECRET}@github.com/Owner/Code.git?token=${SECRET}#${SECRET}`,
    `https://me:12/${SECRET}@github.com/owner/other`,
    `nostr://${npubEncode(me.pubkey)}/unannounced`,
  );
  const several = await repository(`https://${SECRET}@github.com/owner/shared`);
  const none = await repository(`${SECRET}@github.com:someone/private-fork`);
  const printed: string[] = [];
  const run = async (cwd: string, ...args: string[]) => {
    const { code, out, err } = await cli.run(args, { cwd, env: { NOSTROCKET_KEY: nsecEncode(me.secret) } });
    printed.push(out, err);
    return { code, out, err };
  };
  try {
    const { here, problems } = JSON.parse((await run(`${one}/src`, "next", "--here", "--json")).out);
    expect([here.rocket.name, problems[0].title]).toEqual(["One", "Leaf"]);
    const counts: number[] = [];
    for (const cwd of [one, several, none]) {
      const { code, out } = await run(cwd, "discover", "--here", "--json");
      expect(code).toBe(0);
      counts.push(JSON.parse(out).total);
    }
    expect(counts).toEqual([1, 2, 0]);
    // The second call keeps the match, without a project file.
    const second = JSON.parse((await run(one, "context", problems[0].id, "--here", "--json")).out);
    expect([second.here, second.selected.setBy]).toEqual([here, "git remotes"]);
    expect(second.repositories).toEqual([{
      coordinate: `30617:${coder.pubkey}:code`,
      from: [{ source: "governing", rocket: `31108:${owner.pubkey}:One` }],
      web: ["https://browse.example.com/code"],
      clone: ["https://github.com/owner/code"],
      relays: ["wss://patches.example.com"],
    }]);
    const human = (await run(one, "context", "bbbb", "--here")).out;
    expect(human).toContain("nothing proven ties the two");
    expect(human).toMatch(/browse:\s+https:\/\/browse\.example\.com\/code/);
    expect(human).toMatch(/clone:\s+https:\/\/github\.com\/owner\/code/);
    expect(human).toMatch(/patch\/PR relays:\s+wss:\/\/patches\.example\.com/);
    for (const cwd of [several, none]) {
      const { code, out } = await run(cwd, "context", "bbbb", "--here", "--json");
      expect([code, JSON.parse(out).selected, JSON.parse(out).unselected]).toEqual([0, undefined, expect.any(String)]);
    }
    expect(JSON.parse((await run(one, "next", "--here", "--root", "aaaa", "--json")).out).total).toBe(1);
    // The project file goes with both.
    await Deno.writeTextFile(`${one}/.nostrocket.local.json`, JSON.stringify({ rocket: "One" }));
    const wide = JSON.parse((await run(one, "next", "--here", "--with-context", "--explain", "--json")).out);
    expect([wide.context.selected.setBy, wide.problems[0].rank.place, wide.problems[0].repositories])
      .toEqual([".nostrocket.local.json", 1, [0]]);
    const context = JSON.parse((await run(one, "context", wide.problems[0].id, "--json")).out);
    expect(context.selected).toMatchObject({ name: "One", setBy: ".nostrocket.local.json" });
    const text = (await run(one, "next", "--search", "leaf", "--has-repo", "--with-context", "--explain")).out;
    expect(text).toContain("rank 1: nothing here ranks before it");
    expect(text).toMatch(/below: aaaa0000 {2}Top/);
    expect((await run(one, "next", "--search", "nothing")).out).toContain("they can be started: 1");
    expect((await run(one, "next", "--updated-since", "soon")).code).toBe(2);
    await Deno.remove(`${one}/.nostrocket.local.json`);
    const ambiguous = await run(several, "next", "--here", "--json");
    const { error } = JSON.parse(ambiguous.err);
    expect([ambiguous.code, ambiguous.out, error.code, error.details.length]).toEqual([1, "", "AMBIGUOUS", 2]);
    const missing = await run(none, "next", "--here", "--json");
    expect([missing.code, JSON.parse(missing.err).error.code]).toEqual([1, "NOT_FOUND"]);
    for (const cwd of [one, several, none]) {
      await run(cwd, "discover", "--here", "--refresh");
      await run(cwd, "next", "--here");
    }
    expect((await run(one, "next", "--here", "--rocket", "One")).code).toBe(2);
    expect((await run(one, "next", "--here", "--all-trees")).code).toBe(2);
    expect((await run(one, "context", "bbbb", "--here", "--rocket", "One")).code).toBe(2);
    expect((await run(one, "discover")).code).toBe(2);

    expect(printed.join("\n")).not.toContain(SECRET);
    expect(await cli.log()).not.toContain(SECRET);
    const asked = JSON.stringify(relay.requests);
    for (const part of [SECRET, "github", "private", "unannounced", me.pubkey, "someone"]) {
      expect([part, asked.includes(part)]).toEqual([part, false]);
    }
    expect(relay.published).toEqual([]);
    // Nothing was written into the checkouts.
    for (const cwd of [one, several, none]) {
      expect((await Array.fromAsync(Deno.readDir(cwd), ({ name }) => name)).sort()).toEqual([".git", "src"]);
    }
  } finally {
    for (const cwd of [one, several, none]) await Deno.remove(cwd.replace(/\/[^/]*$/, ""), { recursive: true });
  }
});
