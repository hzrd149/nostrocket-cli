import { expect } from "@std/expect";
import { NostrConnectProvider, PrivateKeySigner } from "applesauce-signers";
import { createPool } from "../../daemon/pool.ts";
import { Cli } from "../../testing/cli.ts";
import { actionEvent, problemAt, problemEvent, rocketEvent, testKey } from "../../testing/events.ts";
import { eventually, LOOSE } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";

const NOW = Math.floor(Date.now() / 1000);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const id = (start: string) => start.padEnd(64, "0");

function world() {
  const owner = testKey();
  const top = problemAt(owner.pubkey, id("aaaa"));
  const root = problemEvent(owner, { id: id("aaaa"), title: "Root", status: "children", at: NOW - 900 });
  const leaf = problemEvent(owner, {
    id: id("bbbb"),
    title: "Leaf \x1b]0;owned\x07\x1b[31mred",
    root: top,
    parents: [top],
    at: NOW - 800,
    content: "First\nline \x1b[2J",
  });
  const other = problemEvent(testKey(), { id: id("cccc"), title: "Elsewhere", at: NOW - 700 });
  const rocket = rocketEvent(owner, { name: "Test", problem: top, at: NOW - 900 });
  const says = (content: string, at = Math.floor(Date.now() / 1000)) =>
    actionEvent(testKey(), problemAt(owner.pubkey, id("bbbb")), leaf.id, { content, at });
  const bare = rocketEvent(owner, { name: "Bare", at: NOW - 900 });
  return { owner, says, events: [root, leaf, other, rocket, bare] };
}

/** Collects the JSON lines a running command prints. */
function lines(child: Deno.ChildProcess): Record<string, unknown>[] {
  const seen: Record<string, unknown>[] = [];
  (async () => {
    let rest = "";
    for await (const text of child.stdout.pipeThrough(new TextDecoderStream())) {
      const parts = (rest + text).split("\n");
      rest = parts.pop()!;
      seen.push(...parts.map((line) => JSON.parse(line)));
    }
  })().catch(() => {});
  return seen;
}

Deno.test(
  "tracker workflow through the CLI: reads, scoped next and an unsigned comment preview",
  LOOSE,
  async () => {
    const w = world();
    await using relay = TestRelay.start({ events: w.events });
    await using cli = await Cli.create();
    await cli.json(["config", "set", "relays", relay.url]);
    await cli.run(["problem", "list"]);
    const next = await cli.json(["next", "--rocket", "Test"]);
    expect([next.total, next.problems[0].id]).toEqual([1, id("bbbb")]);
    expect(next.freshness).toEqual({ at: expect.any(Number), complete: true });
    const preview = await cli.json([
      "problem",
      "comment",
      next.problems[0].id,
      "Ready",
      "--dry-run",
      "--pubkey",
      w.owner.pubkey,
    ]);
    expect(preview).toMatchObject({ dryRun: true, event: { content: "Ready", pubkey: w.owner.pubkey } });
    expect(preview.event.sig).toBeUndefined();
    expect(relay.published).toEqual([]);
    const bare = await cli.run(["next", "--rocket", "Bare", "--json"]);
    expect([bare.code, bare.out, JSON.parse(bare.err).error.code]).toEqual([1, "", "ROCKET_HAS_NO_TREE"]);
    for (
      const args of [
        ["problem", "list"],
        ["problem", "show", "bbbb"],
        ["problem", "tree", "aaaa"],
        ["problem", "search", "leaf"],
        ["problem", "history", "bbbb"],
        ["problem", "comments", "bbbb"],
        ["next"],
        ["context", "bbbb"],
        ["context", "bbbb", "--rocket", "Test"],
        ["rocket", "list"],
        ["rocket", "list", "--stats", "--active"],
        ["rocket", "show", "Test"],
        ["rocket", "history", "Test"],
        ["rocket", "merits", "Test"],
        ["merit", "list"],
        ["product", "list"],
        ["auction", "list"],
        ["address", "list"],
        ["status"],
      ]
    ) {
      const { code, out, err } = await cli.run(args);
      expect([args, code, err]).toEqual([args, 0, ""]);
      // deno-lint-ignore no-control-regex
      expect([args, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(out)]).toEqual([args, false]);
    }
    await relay.goOffline();
    await cli.run(["daemon", "stop"]);
    const offline = await cli.run(["problem", "list", "--offline", "--json"]);
    expect([offline.code, JSON.parse(offline.out).total]).toEqual([0, 3]);
    expect(JSON.parse(offline.out).freshness).toEqual({ at: expect.any(Number), complete: false, offline: true });
    expect(offline.err.trim().split("\n").map((line) => JSON.parse(line).warning)).toEqual([
      expect.stringContaining("offline"),
    ]);
  },
);

Deno.test(
  "dates are local with a distance for people, and exact and the same for everyone in --json",
  LOOSE,
  async () => {
    const w = world();
    const claimant = testKey();
    const [, leaf] = w.events;
    const at = NOW - 750;
    const claim = actionEvent(claimant, problemAt(w.owner.pubkey, id("bbbb")), leaf.id, { marker: "claim", at });
    await using relay = TestRelay.start({ events: [...w.events, claim] });
    await using cli = await Cli.create();
    await cli.json(["config", "set", "relays", relay.url]);
    // The daemon keeps running in UTC and US English.
    await cli.run(["problem", "list"]);
    const german = { env: { LC_ALL: "", LC_TIME: "de_DE.UTF-8", TZ: "Asia/Tokyo" } };
    const [day, clock] = [String.raw`\d{1,2}\.\d{1,2}\.\d{4}`, String.raw`\d\d:\d\d`];
    const list = (await cli.run(["problem", "list"], german)).out;
    expect(list).toMatch(
      new RegExp(`^bbbb0000  open +${day} \\(1\\d minutes ago\\) .*\\(until ${day}, in 23 hours\\)$`, "m"),
    );
    const { out } = await cli.run(["problem", "show", "bbbb"], german);
    expect(out).toMatch(new RegExp(`^blocked: .*\\(until ${day}, ${clock}, in 23 hours\\) *$`, "m"));
    expect(out).toMatch(new RegExp(`^updated: +${day}, ${clock} \\(1\\d minutes ago\\), 1 revisions$`, "m"));
    const expires = new Intl.DateTimeFormat("de-DE", {
      timeZone: "Asia/Tokyo",
      dateStyle: "medium",
    }).format((at + 86_400) * 1000).replace(/^0|(?<=\.)0/g, "");
    expect((await cli.run(["claims", "--key", claimant.pubkey], german)).out).toContain(`${expires} (in 23 hours)`);
    const old = await cli.run(["watch", "--latest", "1", "--type", "claim"], german);
    expect(old.out).toMatch(new RegExp(`^${day}, ${clock}:\\d\\d \\(1\\d minutes ago\\) npub1`));
    for (const LC_ALL of ["", "C", "POSIX", "xx@bad", "en_DK.UTF-8"]) {
      const { code, err } = await cli.run(["problem", "list"], { env: { LC_ALL, LANG: "", TZ: "No/Where" } });
      expect([LC_ALL, code, err]).toEqual([LC_ALL, 0, ""]);
    }

    for (const args of [["problem", "show", "bbbb"], ["problem", "list"], ["claims", "--key", claimant.pubkey]]) {
      const { freshness: _, ...plain } = await cli.json([...args, "--offline"]);
      const { freshness: __, ...abroad } = await cli.json([...args, "--offline"], german);
      expect(abroad).toEqual(plain);
    }
    const iso = new Date((at + 86_400) * 1000).toISOString().replace(".000Z", "Z");
    expect((await cli.json(["problem", "show", "bbbb"], german)).blocked).toEqual([
      expect.stringContaining(`(until ${iso})`),
    ]);

    await relay.goOffline();
    await cli.run(["daemon", "stop"]);
    const [human, json] = [
      await cli.run(["problem", "list", "--offline"], german),
      await cli.run(["problem", "list", "--offline", "--json"]),
    ];
    expect(human.err + human.out).toMatch(new RegExp(`cache from ${day}, ${clock} \\(`));
    expect(json.err).toMatch(/cache from \d{4}-\d\d-\d\dT[\d:]+Z/);
  },
);

Deno.test("--coordinates names every listed problem in full, and only when asked", LOOSE, async () => {
  const w = world();
  const me = testKey();
  const leaf = problemAt(w.owner.pubkey, id("bbbb"));
  const claim = actionEvent(me, leaf, w.events[1].id, { marker: "claim", at: NOW - 60 });
  const top = problemAt(w.owner.pubkey, id("aaaa"));
  const free = problemEvent(w.owner, { id: id("dddd"), title: "Free leaf", root: top, parents: [top], at: NOW - 600 });
  await using relay = TestRelay.start({ events: [...w.events, free, claim] });
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  const lists = [
    ["problem", "list", "--rocket", "Test"],
    ["problem", "search", "leaf"],
    ["problem", "tree", "--rocket", "Test"],
    ["next", "--all-trees"],
    ["claims", "--key", me.pubkey],
  ];
  for (const args of lists) {
    const rows = (result: { problems?: unknown[]; claims?: { problem: unknown }[] }) =>
      (result.problems ?? result.claims!.map(({ problem }) => problem)) as { id: string; coordinate?: string }[];
    const plain = rows(await cli.json(args));
    const full = rows(await cli.json([...args, "--coordinates"]));
    expect([args, plain.length > 0, plain.some((row) => "coordinate" in row)]).toEqual([args, true, false]);
    expect(full.map((row) => row.id)).toEqual(plain.map((row) => row.id));
    for (const row of full) expect(row.coordinate).toMatch(new RegExp(`^31971:[0-9a-f]{64}:${row.id}$`));
    const { out } = await cli.run([...args, "--coordinates"]);
    for (const row of full) expect(out).toContain(row.coordinate);
  }
});

Deno.test("no cache and no relay: exit 1 with RELAYS_UNAVAILABLE and nothing on stdout", LOOSE, async () => {
  await using relay = TestRelay.start();
  await relay.goOffline();
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  const { code, out, err } = await cli.run(["problem", "list", "--json"]);
  expect([code, out]).toEqual([1, ""]);
  expect(JSON.parse(err.trim().split("\n").at(-1)!).error.code).toBe("RELAYS_UNAVAILABLE");
});

Deno.test(".nostrocket.json gives defaults that options replace, and cannot name relays", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  await cli.run(["problem", "list"]);
  const cwd = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${cwd}/.nostrocket.json`, '{"rocket":"Test"}');
    expect((await cli.json(["problem", "list"], { cwd })).total).toBe(2);
    expect((await cli.json(["problem", "list", "--all-trees"], { cwd })).total).toBe(3);
    expect((await cli.json(["problem", "list", "--root", "cccc"], { cwd })).total).toBe(1);
    expect((await cli.json(["rocket", "show"], { cwd })).name).toBe("Test");
    await Deno.writeTextFile(`${cwd}/.nostrocket.json`, '{"rocket":"Test","relays":["wss://evil.example"]}');
    const { out, err } = await cli.run(["problem", "list", "--json"], { cwd });
    expect(JSON.parse(out).total).toBe(2);
    expect(JSON.parse(err).warning).toContain('ignored "relays"');
    expect((await cli.run(["config", "get"])).out).not.toContain("evil");
    for (const file of [".nostrocket.json", ".nostrocket.local.json"]) {
      await Deno.writeTextFile(`${cwd}/${file}`, '{"rocket":"Bare"}');
      const { err } = await cli.run(["next", "--json"], { cwd });
      expect(JSON.parse(err).error.hint).toContain(`beside "rocket" in ${file}.`);
      await Deno.writeTextFile(`${cwd}/${file}`, '{"rocket":"Bare","root":"aaaa"}');
      const next = await cli.json(["next"], { cwd });
      expect([next.total, next.problems[0].id]).toEqual([1, id("bbbb")]);
    }
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test("watch survives a daemon restart, and its cursor resumes without loss or repeats", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  await cli.run(["problem", "list"]);
  const child = cli.spawn(["watch", "--cursor", "inbox", "--json"]);
  const seen = lines(child);
  child.stderr.cancel().catch(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    relay.add(w.says("1"));
    await eventually(() => seen.length === 1, "the first comment");
    await cli.json(["daemon", "restart"]);
    relay.add(w.says("2"));
    await eventually(() => seen.length === 2, "the second comment", 15_000);
    // Killed between printing an event and saving the cursor, the next run would print it again.
    const file = `${cli.home}/cursors/inbox.json`;
    await eventually(
      () => seen.every(({ id }) => Deno.readTextFileSync(file).includes(String(id))),
      "the cursor to be saved",
    );
  } finally {
    child.kill("SIGTERM");
    await child.status;
  }
  relay.add(w.says("3"));
  const rest = await cli.run(["watch", "--cursor", "inbox", "--once", "--timeout", "15s", "--json"]);
  expect(rest.code).toBe(0);
  const resumed = rest.out.trim().split("\n").map((line) => JSON.parse(line).content);
  expect([...seen.map((event) => event.content), ...resumed]).toEqual(["1", "2", "3"]);
  const idle = await cli.run(["watch", "--cursor", "inbox", "--timeout", "1s", "--json"]);
  expect([idle.code, idle.out]).toEqual([3, ""]);
});

Deno.test("watch: --latest, --count, and where a new cursor starts", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: [...w.events, w.says("a", NOW - 300), w.says("b", NOW - 200)] });
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  const watch = async (...args: string[]) => {
    const { code, out, err } = await cli.run(["watch", "--type", "comment", ...args, "--json"]);
    return { code, err, texts: out.split("\n").filter(Boolean).map((line) => JSON.parse(line).content) };
  };
  expect(await watch("--latest", "1")).toMatchObject({ code: 0, texts: ["b"] });
  expect(await watch("--latest", "5")).toMatchObject({ code: 0, texts: ["a", "b"] });
  for (const option of ["--count", "--latest"]) expect((await watch(option, "0")).code).toBe(2);
  const now = await watch("--cursor", "now", "--once", "--timeout", "1s");
  expect([now.code, now.texts, now.err]).toEqual([3, [], expect.stringContaining("add --since")]);
  // The same command again goes on where it was.
  const early = ["--cursor", "early", "--since", "1h", "--once", "--timeout", "1s"];
  expect(await watch(...early, "--count", "1")).toMatchObject({ code: 0, texts: ["a"] });
  expect(await watch(...early)).toMatchObject({ code: 0, texts: ["b"] });
  expect(await watch(...early)).toMatchObject({ code: 3, texts: [] });
});

Deno.test("watch: what a closed pipe did not take is not marked as read", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  await cli.run(["problem", "list"]);
  const child = cli.spawn(["watch", "--cursor", "pipe", "--json"]);
  child.stderr.cancel().catch(() => {});
  const file = `${cli.home}/cursors/pipe.json`;
  const saved = () => Deno.readTextFile(file).catch(() => "");
  await eventually(async () => (await saved()) !== "", "the cursor", 10_000);
  await pause(1_000);
  const [first, second] = [w.says("taken"), w.says("lost")];
  relay.add(first);
  const reader = child.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("taken");
  await reader.cancel();
  await eventually(async () => (await saved()).includes(first.id), "the first event to be saved");
  relay.add(second);
  expect((await child.status).code).toBe(0);
  expect(await saved()).not.toContain(second.id);
  const rest = await cli.run(["watch", "--cursor", "pipe", "--once", "--timeout", "10s", "--json"]);
  expect(rest.out.trim().split("\n").map((line) => JSON.parse(line).content)).toEqual(["lost"]);
});

Deno.test("status --watch prints again when something changes", LOOSE, async () => {
  await using relay = TestRelay.start({ events: world().events });
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  const child = cli.spawn(["status", "--watch", "--json"]);
  const seen = lines(child);
  child.stderr.cancel().catch(() => {});
  try {
    await eventually(() => seen.length === 1, "the first status", 10_000);
    await cli.run(["problem", "list"]);
    await eventually(() => JSON.stringify(seen.at(-1)).includes('"live"'), "the relay to be live", 10_000);
  } finally {
    child.kill("SIGTERM");
    await child.status;
  }
});

Deno.test("every read command has a description and an example", async () => {
  await using cli = await Cli.create();
  const groups: Record<string, string[]> = {
    problem: ["list", "show", "tree", "search", "history", "comments"],
    rocket: ["list", "show", "history", "merits"],
    merit: ["list", "show"],
    product: ["list"],
    auction: ["list"],
    address: ["list"],
  };
  const commands = [["next"], ["context"], ["claims"], ["watch"], ["status"]];
  for (const [group, names] of Object.entries(groups)) commands.push(...names.map((name) => [group, name]));
  await Promise.all(commands.map(async (command) => {
    const { code, out } = await cli.run([...command, "--help"]);
    expect([command, code, out.includes("Examples:"), out.includes("Description:")]).toEqual([command, 0, true, true]);
  }));
});

Deno.test("watch --timeout counts from the last event, and --for-me waits for a connecting signer", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  const pool = createPool();
  const provider = new NostrConnectProvider({
    relays: [relay.url],
    upstream: new PrivateKeySigner(w.owner.secret),
    bunkerSecret: "s",
    pool,
    onConnect: () => true,
  });
  await provider.start();
  await using cli = await Cli.create();
  try {
    await cli.json(["config", "set", "relays", relay.url]);
    await cli.json(["daemon", "stop"]);
    const env = { NOSTROCKET_KEY: await provider.getBunkerURI(), NOSTROCKET_KEYCHAIN: "off" };
    const child = cli.spawn(["watch", "--for-me", "--timeout", "3s", "--json"], { env });
    const seen = lines(child);
    child.stderr.cancel().catch(() => {});
    for (const count of [1, 2, 3]) {
      // The first may come while the daemon starts; each one after that comes within the time, but not all together.
      await new Promise((resolve) => setTimeout(resolve, 1_800));
      relay.add(w.says(String(count)));
      await eventually(() => seen.length === count, `event ${count}`);
    }
    expect((await child.status).code).toBe(0);
  } finally {
    await provider.stop();
    pool.close();
  }
});

Deno.test("watch: exit code 3 only when something could have been heard", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using cli = await Cli.create();
  await cli.json(["config", "set", "relays", relay.url]);
  const watch = async (...args: string[]) => {
    const { code, out, err } = await cli.run(["watch", ...args, "--json"]);
    expect(out).toBe("");
    return { code, err, error: err.split("\n").map((line) => /"code":"(\w+)"/.exec(line)?.[1]).find(Boolean) };
  };
  const once = ["--once", "--timeout", "1500ms"];
  await relay.goOffline();
  // Nothing cached, so there is nothing to begin with.
  expect(await watch("--latest", "5")).toMatchObject({ code: 1, error: "RELAYS_UNAVAILABLE" });
  expect(await watch(...once)).toMatchObject({ code: 1, error: "RELAYS_UNAVAILABLE" });
  relay.goOnline();
  await pause(1_100);
  await cli.run(["problem", "list", "--json"]);
  expect((await watch(...once)).code).toBe(3);
  // Cached, but deaf.
  await relay.goOffline();
  await eventually(async () => (await cli.json(["status"])).relays[0].state === "failed", "the outage", 10_000);
  expect(await watch(...once)).toMatchObject({ code: 1, error: "RELAYS_UNAVAILABLE" });
  // A daemon that does not answer.
  const { pid } = await cli.json(["status"]);
  Deno.kill(pid, "SIGSTOP");
  try {
    const [latest, frozen] = await Promise.all([watch("--latest", "5"), watch("--once", "--timeout", "12s")]);
    expect(latest).toMatchObject({ code: 1, error: "DAEMON_UNAVAILABLE" });
    expect(frozen).toMatchObject({ code: 1, error: "DAEMON_UNAVAILABLE" });
    expect(frozen.err).not.toContain("reconnected");
  } finally {
    Deno.kill(pid, "SIGCONT");
  }
});
