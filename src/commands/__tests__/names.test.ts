import { expect } from "@std/expect";
import { npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import { learnNames, npubsIn, person, shortPerson, withNames } from "../../people.ts";
import { sentence } from "../../output.ts";
import type { RpcClient } from "../../rpc/client.ts";
import { CliError } from "../../rpc/errors.ts";
import { Cli } from "../../testing/cli.ts";
import { actionEvent, problemAt, problemEvent, profileEvent, rocketEvent, testKey } from "../../testing/events.ts";
import { LOOSE } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";

const NOW = Math.floor(Date.now() / 1000);
const id = (start: string) => start.padEnd(64, "0");
const short = (npub: string) => `${npub.slice(0, 12)}…${npub.slice(-6)}`;

Deno.test("names stand beside the npubs for people, and nowhere in JSON", LOOSE, async () => {
  const [owner, talker, nameless] = [testKey(), testKey(), testKey()];
  const [ann, eve, none] = [owner, talker, nameless].map((key) => npubEncode(key.pubkey));
  const top = problemAt(owner.pubkey, id("aaaa"));
  const own = problemAt(owner.pubkey, id("bbbb"));
  const leaf = problemEvent(owner, { id: id("bbbb"), title: "Leaf", root: top, parents: [top], at: NOW - 800 });
  await using relay = TestRelay.start({
    events: [
      problemEvent(owner, { id: id("aaaa"), title: "Root", status: "children", at: NOW - 900 }),
      leaf,
      rocketEvent(owner, { name: "Test", problem: top, at: NOW - 900 }),
      actionEvent(talker, own, leaf.id, { content: `ask ${none}`, at: NOW - 700 }),
      actionEvent(nameless, own, leaf.id, { marker: "claim", at: NOW - 600 }),
      profileEvent(owner, { name: "Ann" }),
      profileEvent(talker, { name: `Ann (${short(ann)})\x1b[31m`, display_name: "Eve\u202e\n) x" }),
    ],
  });
  const asked = () => relay.requests.filter(([filter]) => filter.kinds?.includes(0)).length;
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);

  const list = await cli.json(["rocket", "list"]);
  expect([list.rockets[0].creator, asked()]).toEqual([ann, 0]);
  const offline = await cli.run(["rocket", "list", "--offline"]);
  expect([offline.out.includes(`  ${short(ann)}  `), asked()]).toEqual([true, 0]);

  const shows = async (args: string[], ...texts: string[]) => {
    const { code, out, err } = await cli.run(args);
    expect([args, code, err]).toEqual([args, 0, ""]);
    for (const text of texts) expect(out).toContain(text);
  };
  await shows(["rocket", "list"], `Ann (${short(ann)})`);
  await shows(["rocket", "show", "Test"], `Ann (${ann})`);
  await shows(["problem", "show", "bbbb"], `owner:      Ann (${ann})`, `claimed by ${none} (`);
  await shows(["problem", "history", "bbbb"], `Ann (${short(ann)})`);
  // The hostile name is not taken, and the text of a comment stays as it was written.
  await shows(["problem", "comments", "bbbb"], `  Eve x (${eve})\n  ask ${none}\n`);
  await shows(["watch", "--latest", "10"], `Eve x (${short(eve)}) bbbb`, `Ann (${short(ann)}) updated rocket Test`);
  await shows(["problem", "comment", "bbbb", "hi", "--dry-run", "--pubkey", ann], `checked: Ann (${ann}) may`);
  await shows(["rocket", "list", "--offline"], `Ann (${short(ann)})`);

  const edit = ["problem", "edit", "bbbb", "--title", "New", "--expect", "ffffffff", "--dry-run", "--pubkey", ann];
  const refused = await cli.run(edit);
  expect([refused.code, refused.err]).toEqual([1, expect.stringContaining(`: Ann (${ann}) published`)]);
  expect((await cli.run([...edit, "--json"])).err).toContain(`: ${ann} published`);

  const count = asked();
  expect(await cli.json(["rocket", "list"])).toEqual(list);
  for (const args of [["problem", "show", "bbbb"], ["watch", "--latest", "3"], ["context", "bbbb"]]) {
    expect((await cli.run([...args, "--json"])).out).not.toContain("Ann");
  }
  expect((await cli.run(["rocket", "list"])).code).toBe(0);
  expect(asked()).toBe(count);
});

Deno.test("the signer is shown with its name", LOOSE, async () => {
  const me = testKey();
  await using relay = TestRelay.start({ events: [profileEvent(me, { name: "Me" })] });
  await using cli = await Cli.create();
  const env = { NOSTROCKET_KEY: nsecEncode(me.secret) };
  await cli.json(["config", "set", "relays", relay.url], { env });
  const npub = `Me (${npubEncode(me.pubkey)})`;
  expect((await cli.run(["signer", "status"], { env })).out).toContain(npub);
  expect((await cli.run(["status"], { env })).out).toContain(npub);
  expect((await cli.json(["signer", "status"], { env })).npub).toBe(npubEncode(me.pubkey));
});

Deno.test("npubs in texts: the daemon's sentences get names, commands and rockets of a key do not", async () => {
  const npub = npubEncode(testKey().pubkey);
  const daemon = (names: Record<string, string>) => ({ call: async () => ({ names }) }) as unknown as RpcClient;
  await learnNames(daemon({ [npub]: "Ann" }), { by: npub });
  expect(withNames(`claimed by ${npub} (until), see \`x ${npub}\` or ${npub}/Test`))
    .toBe(`claimed by Ann (${npub}) (until), see \`x ${npub}\` or ${npub}/Test`);
  expect(withNames(`Close "ask ${npub}" of ${npub}`)).toBe(`Close "ask ${npub}" of Ann (${npub})`);
  // A name like a date stays a name, and the claim's date becomes a local one.
  await learnNames(daemon({ [npub]: "until 2020-01-01" }), { by: npub });
  const both = sentence(`claimed by ${npub} (until 2026-12-24T16:58:37Z)`);
  expect(both).toContain(`claimed by until 2020-01-01 (${npub}) (until `);
  expect(both).not.toContain("16:58:37Z");
  expect(npubsIn({ a: [npub, { note: `by ${npub}.` }], content: npubEncode(testKey().pubkey) })).toEqual([npub]);
  // The name was taken back.
  await learnNames(daemon({}), { by: npub });
  expect([person(npub), shortPerson(npub), shortPerson(undefined)]).toEqual([npub, short(npub), ""]);
});

Deno.test("an older daemon, or one that hangs, costs only the names", async () => {
  const npub = npubEncode(testKey().pubkey);
  const older = { call: () => Promise.reject(new CliError("UNKNOWN_METHOD", "Unknown method: profile.names")) };
  await learnNames(older as unknown as RpcClient, npub);
  const began = Date.now();
  await learnNames({ call: () => new Promise(() => {}) } as unknown as RpcClient, npub);
  expect([person(npub), Date.now() - began < 3_500]).toEqual([npub, true]);
});
