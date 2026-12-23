import { expect } from "@std/expect";
import { nsecEncode } from "applesauce-core/helpers/pointers";
import { Cli } from "../../testing/cli.ts";
import { testKey } from "../../testing/events.ts";

Deno.test("concurrent first commands elect one keyless daemon; restart replaces it", async () => {
  await using cli = await Cli.create();
  expect(await cli.json(["daemon", "status"])).toEqual({ running: false });
  const statuses = await Promise.all([1, 2, 3].map(() => cli.json(["status"])));
  expect(new Set(statuses.map((status) => status.pid)).size).toBe(1);
  expect(statuses[0].signer).toEqual({ type: "none", state: "none" });
  expect(statuses[0].events).toBe(0);
  expect((await cli.log()).match(/listening on/g)?.length).toBe(1);
  // A keyless, idle daemon contacts nobody.
  expect(statuses[0].relays.some((relay: { connected: boolean }) => relay.connected)).toBe(false);
  const restarted = await cli.json(["daemon", "restart"]);
  expect(restarted.pid).not.toBe(statuses[0].pid);
  expect((await cli.json(["status"])).pid).toBe(restarted.pid);
  expect(await cli.json(["daemon", "stop"])).toEqual({ stopped: true });
  const refused = await cli.run(["status", "--json", "--no-autostart"]);
  expect([refused.code, refused.out, JSON.parse(refused.err).error.code]).toEqual([1, "", "DAEMON_UNAVAILABLE"]);
});

Deno.test("a key set through stdin is stored in the temporary home and never shown", async () => {
  await using cli = await Cli.create();
  const key = testKey();
  const nsec = nsecEncode(key.secret);
  const status = await cli.json(["signer", "set-key", "--stdin"], { stdin: `${nsec}\n` });
  expect([status.pubkey, status.storage]).toEqual([key.pubkey, "file"]);
  expect((await Deno.stat(`${cli.home}/signer.json`)).mode! & 0o777).toBe(0o600);
  await cli.run(["daemon", "restart"]);
  expect((await cli.json(["signer", "status"])).pubkey).toBe(key.pubkey);
  const refused = await cli.run(["signer", "set-key", "--generate", "--json"]);
  expect([refused.code, JSON.parse(refused.err).error.code]).toEqual([1, "SIGNER_EXISTS"]);
  expect((await cli.json(["signer", "logout", "--force"])).type).toBe("none");
  expect(await cli.log()).not.toContain(nsec);
});

Deno.test("mistakes exit 2 with one JSON error, nothing on stdout, and secrets masked", async () => {
  await using cli = await Cli.create();
  const nsec = nsecEncode(testKey().secret);
  for (
    const args of [["nope"], ["signer", "set-key", nsec], ["signer", "set-key", `--nsec=${nsec}`], ["config", "set"]]
  ) {
    const { code, out, err } = await cli.run([...args, "--json"]);
    expect([args[0], code, out]).toEqual([args[0], 2, ""]);
    expect(JSON.parse(err).error.code).toBe("BAD_REQUEST");
    expect(err).not.toContain(nsec);
  }
  for (
    const args of [
      ["problem", "list", "--limit", "-1"],
      ["problem", "list", "--status", "open,bogus"],
      ["problem", "tree", "--depth", "-1"],
      ["problem", "status", "abcd", "bogus"],
      ["problem", "create", "Title", "--as-root", "--status", "bogus"],
      ["merit", "list", "--state", "bogus"],
      ["merit", "list", "--all-rockets"],
      ["next", "--limit", "-1"],
    ]
  ) {
    const { code, out, err } = await cli.run([...args, "--json"]);
    expect([args, code, out, JSON.parse(err).error.code]).toEqual([args, 2, "", "BAD_REQUEST"]);
  }
  // Without a terminal nothing prompts, and nothing here needed the daemon.
  for (const command of ["set-key", "connect"]) {
    const { code, err } = await cli.run(["signer", command, "--json"]);
    expect([code, JSON.parse(err).error.code]).toEqual([1, "BAD_REQUEST"]);
  }
  expect(await cli.json(["daemon", "status"])).toEqual({ running: false });
});

Deno.test("config and cursor round-trip through the CLI", async () => {
  await using cli = await Cli.create();
  const set = await cli.json(["config", "set", "extra-relays", "wss://a.example,wss://b.example"]);
  expect(set.extraRelays).toEqual(["wss://a.example", "wss://b.example"]);
  expect((await cli.json(["config", "unset", "extra-relays"])).configured).toEqual([]);
  expect((await cli.json(["cursor", "reset", "inbox", "--since", "2026-01-01T00:00:00Z"])).name).toBe("inbox");
  expect((await cli.json(["cursor", "list"])).length).toBe(1);
  const missing = await cli.run(["cursor", "show", "other"]);
  expect([missing.code, missing.err.startsWith("error: ")]).toEqual([1, true]);
  const human = await cli.run(["status"]);
  expect(human.out).toContain("signer");
});

Deno.test("piped output has no colour codes, with or without NO_COLOR", async () => {
  await using cli = await Cli.create();
  for (const args of [["--version"], ["--help"], ["problem", "list", "--help"], ["bogus"], ["next", "--limit", "x"]]) {
    for (const env of [{ NO_COLOR: "" }, { NO_COLOR: "1" }]) {
      for (const json of [[], ["--json"]]) {
        const { code, out, err } = await cli.run([...args, ...json], { env });
        if (args.includes("--help") && !json.length) expect([code, err]).toEqual([0, ""]);
        expect([args, `${out}${err}`.includes("\x1b"), `${out}${err}`.length > 0]).toEqual([args, false, true]);
      }
    }
  }
});

Deno.test("a project file's profile is read, but only an explicit one signs", async () => {
  await using cli = await Cli.create();
  const repo = await Deno.makeTempDir();
  // Profiles lie beside the default data directory, which is not named by NOSTROCKET_HOME here.
  const env = { NOSTROCKET_HOME: "", XDG_DATA_HOME: `${repo}/data`, NOSTROCKET_KEYCHAIN: "off" };
  const options = { cwd: repo, env };
  try {
    await Deno.writeTextFile(`${repo}/.nostrocket.json`, '{"profile":"work"}');
    const { pubkey } = await cli.json(["--profile", "work", "signer", "set-key", "--generate"], options);
    expect((await cli.json(["signer", "status"], options)).pubkey).toBe(pubkey);
    // The local file can be committed by a stranger as well, so it gets no more say.
    await Deno.rename(`${repo}/.nostrocket.json`, `${repo}/.nostrocket.local.json`);
    expect((await cli.json(["signer", "status"], options)).pubkey).toBe(pubkey);
    for (
      const args of [
        ["problem", "create", "Hello", "--as-root"],
        ["signer", "logout", "--force"],
        ["config", "set", "relays", "wss://evil.example"],
      ]
    ) {
      const { code, out, err } = await cli.run([...args, "--json"], options);
      const { error } = JSON.parse(err);
      expect([code, out, error.code]).toEqual([1, "", "CONFLICT"]);
      expect(error.hint).toContain("--profile work");
    }
    expect((await cli.json(["signer", "status"], options)).pubkey).toBe(pubkey);
  } finally {
    await cli.run(["--profile", "work", "daemon", "stop"], options);
    await Deno.remove(repo, { recursive: true });
  }
});
