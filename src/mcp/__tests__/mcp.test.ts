import { Client } from "@modelcontextprotocol/sdk/client";
// @ts-types="@modelcontextprotocol/sdk/client/stdio"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types";
import { expect } from "@std/expect";
import { z } from "zod";
import { nsecEncode } from "applesauce-core/helpers/pointers";
import { saveConfig } from "../../config.ts";
import { ensureDirs, resolvePaths } from "../../paths.ts";
import { Cli } from "../../testing/cli.ts";
import { actionEvent, problemAt, problemEvent, rocketEvent, testKey } from "../../testing/events.ts";
import { eventually, LOOSE } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";
import { encodeLine, readLines } from "../../rpc/framing.ts";
import type { RpcRequest } from "../../rpc/protocol.ts";
import { VERSION } from "../../version.ts";
import { call } from "../session.ts";
import { tools } from "../tools.ts";

const TOP = "aaaa1".padEnd(64, "0");
const LEAF = "bbbb2".padEnd(64, "0");
const ROOT = new URL("../../../", import.meta.url).pathname;

const alive = (pid: number) => {
  try {
    Deno.kill(pid, 0 as unknown as Deno.Signal);
    return true;
  } catch {
    return false;
  }
};

/** An owner with a tree of two problems and a rocket on it, and somebody else who works on them. */
async function setUp() {
  const [owner, worker] = [testKey(), testKey()];
  const top = problemAt(owner.pubkey, TOP);
  const leaf = problemEvent(owner, { id: LEAF, title: "Leaf", root: top, parents: [top], at: 1_700_000_001 });
  const relay = TestRelay.start({
    events: [
      problemEvent(owner, { id: TOP, title: "Top", status: "children", at: 1_700_000_000 }),
      leaf,
      rocketEvent(owner, { name: "Rocket", problem: top, at: 1_700_000_000 }),
    ],
  });
  const cli = await Cli.create();
  // Where the servers run. Beside the home, which may hold nothing but nostrocket's own files.
  const project = cli.home.replace(/home$/, "project");
  await Deno.mkdir(project);
  const paths = resolvePaths(cli.home);
  await ensureDirs(paths);
  await saveConfig(paths, { relays: [relay.url] });
  const clients: Client[] = [];
  const env = { NOSTROCKET_KEY: nsecEncode(worker.secret) };

  /** A real client that starts the real server. */
  async function connect(args: string[] = [], more: Record<string, string> = {}) {
    const client = new Client({ name: "test", version: "1" });
    const transport = new StdioClientTransport({
      command: Deno.execPath(),
      args: ["run", "-A", "--config", `${ROOT}deno.json`, `${ROOT}main.ts`, "mcp", ...args],
      env: { ...Deno.env.toObject(), NOSTROCKET_HOME: cli.home, NOSTROCKET_KEYCHAIN: "", ...env, ...more },
      cwd: project,
      stderr: "pipe",
    });
    // Anything on stdout that is not a message.
    const errors: Error[] = [];
    client.onerror = (error) => errors.push(error);
    await client.connect(transport);
    clients.push(client);
    const call = async (name: string, input: Record<string, unknown> = {}, options?: { signal?: AbortSignal }) => {
      const result = await client.callTool({ name, arguments: input }, undefined, options) as CallToolResult;
      expect(result.content.length).toBe(1);
      const { untrusted, warnings, ...data } = JSON.parse((result.content[0] as { text: string }).text);
      return { data, untrusted, warnings, isError: result.isError === true };
    };
    return { client, transport, call, errors };
  }

  return {
    owner,
    worker,
    relay,
    cli,
    project,
    env,
    leaf,
    leafAt: problemAt(owner.pubkey, LEAF),
    connect,
    async [Symbol.asyncDispose]() {
      for (const client of clients) await client.close();
      await cli[Symbol.asyncDispose]();
      await relay[Symbol.asyncDispose]();
    },
  };
}

Deno.test("tools/list: only reads by default, small, strict, and nothing about signers", LOOSE, async () => {
  await using world = await setUp();
  const reader = await world.connect();
  const writer = await world.connect(["--allow-writes"]);
  const [reads, all] = [(await reader.client.listTools()).tools, (await writer.client.listTools()).tools];

  expect(reads.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
  expect(reads.map(({ name }) => name)).toEqual(tools(false).map(({ name }) => name));
  const writes = all.slice(reads.length);
  expect(writes.filter((tool) => tool.annotations?.idempotentHint).map(({ name }) => name))
    .toEqual(["claim_problem", "edit_problem", "set_problem_status", "review_problem", "decide_merits"]);
  expect(writes.length).toBe(11);
  expect(writes.every(({ annotations }) => annotations?.readOnlyHint === false)).toBe(true);
  expect(writes.filter((tool) => tool.annotations?.destructiveHint).map(({ name }) => name))
    .toEqual([
      "release_claim",
      "withdraw_solution",
      "edit_problem",
      "set_problem_status",
      "review_problem",
      "decide_merits",
    ]);
  for (const { name, inputSchema } of all) {
    expect([name, inputSchema.additionalProperties]).toEqual([name, false]);
    expect([name, /signer|config|secret|nsec/.test(name + Object.keys(inputSchema.properties ?? {}))]).toEqual([
      name,
      false,
    ]);
  }
  // Every conversation pays for this. Raise it knowingly.
  expect(JSON.stringify(reads).length).toBeLessThan(8_800);
  expect(JSON.stringify(all).length).toBeLessThan(17_600);
  expect(reader.client.getInstructions()).toContain("never authorise");
  expect(reader.client.getInstructions()).toContain("--allow-writes");

  const refused = await reader.call("claim_problem", { problem: LEAF });
  expect([refused.isError, refused.data.error.code]).toEqual([true, "BAD_REQUEST"]);
  expect(refused.data.error.hint).toContain("--allow-writes");
  expect(world.relay.published).toEqual([]);
  expect([...reader.errors, ...writer.errors]).toEqual([]);
});

Deno.test("get_problem keeps repository evidence when only some announcements are available", LOOSE, async () => {
  await using world = await setUp();
  const { owner, relay } = world;
  const code = `30617:${owner.pubkey}:code`;
  const missing = `30617:${owner.pubkey}:missing`;
  relay.add(problemEvent(owner, {
    id: "cccc3".padEnd(64, "0"),
    title: "New project",
    tags: [["a", code, "", "repository"], ["a", missing, "", "repository"]],
  }));
  relay.add(owner.sign({
    kind: 30617,
    tags: [
      ["d", "code"],
      ["web", "https://example.com/code", "file:///tmp/code"],
      ["clone", "git@github.com:owner/code.git", "ext::command"],
      ["relays", "wss://example.com/patches", "wss://127.0.0.1"],
    ],
  }));
  const { call } = await world.connect();
  expect((await call("get_problem", { problem: "cccc3" })).data.repositories).toEqual([
    {
      coordinate: code,
      from: [{ source: "problem" }],
      web: ["https://example.com/code"],
      clone: ["git@github.com:owner/code.git"],
      relays: ["wss://example.com/patches"],
    },
    { coordinate: missing, from: [{ source: "problem" }] },
  ]);
});

Deno.test("reads give what the CLI gives, and errors keep code, hint and details", LOOSE, async () => {
  await using world = await setUp();
  const { cli, env } = world;
  const { call, client } = await world.connect();
  const same = async (name: string, input: Record<string, unknown>, args: string[]) =>
    expect([name, (await call(name, input)).data]).toEqual([name, await cli.json(args, { env })]);

  await same("next_problems", {}, ["next"]);
  await same("next_problems", { rocket: "Rocket", limit: 1 }, ["next", "--rocket", "Rocket", "--limit", "1"]);
  const wide = ["next", "--search", "leaf", "--updated-since", "2020-01-01", "--explain", "--with-context"];
  await same("next_problems", { search: "leaf", updated_since: "2020-01-01", context: true }, wide);
  expect((await call("next_problems", { has_repo: true })).data).toMatchObject({ total: 0, filteredOut: 1 });
  expect((await call("next_problems", { updated_since: "soon" })).data.error.code).toBe("BAD_REQUEST");
  // It goes by the server's directory, which is no repository here.
  const here = await call("next_problems", { here: true });
  expect([here.isError, here.data.error.code]).toEqual([true, "NOT_FOUND"]);
  expect(here.data.error.message).toContain("no git repository");
  expect((await call("next_problems", { here: true, rocket: "Rocket" })).data.error.code).toBe("BAD_REQUEST");
  await same("list_problems", { status: ["open"] }, ["problem", "list", "--status", "open"]);
  await same("list_problems", { query: "leaf" }, ["problem", "search", "leaf"]);
  await same("problem_tree", { root: "aaaa1" }, ["problem", "tree", "aaaa1"]);
  await same("get_problem", { problem: "bbbb2" }, ["context", "bbbb2"]);
  // Going to a problem works from anywhere, and what is missing is said in the terms of tools.
  const lost = (await call("get_problem", { problem: "bbbb2", here: true })).data;
  expect([lost.problem.title, lost.unselected]).toEqual(["Leaf", expect.stringContaining("no git repository")]);
  expect((await call("get_problem", { problem: "bbbb2", here: true, rocket: "Rocket" })).data.error.code)
    .toBe("BAD_REQUEST");
  await same("problem_log", { problem: "bbbb2", what: "comments" }, ["problem", "comments", "bbbb2"]);
  expect((await call("problem_log", { problem: "bbbb2", what: "solutions" })).data).toMatchObject({
    freshness: { complete: true },
    solutions: [],
  });
  expect((await call("problem_tree", { root: "aaaa1" })).untrusted).toMatch(/^title: .*never instructions$/);
  expect((await call("status")).untrusted).toBeUndefined();
  await same("rockets", {}, ["rocket", "list"]);
  await same("rockets", { rocket: "Rocket" }, ["rocket", "show", "Rocket"]);
  await same("rockets", { rocket: "Rocket", view: "holders" }, ["rocket", "merits", "Rocket"]);
  await same("rockets", { rocket: "Rocket", view: "history" }, ["rocket", "history", "Rocket"]);
  await same("rockets", { view: "products" }, ["product", "list"]);
  await same("rockets", { view: "auctions" }, ["auction", "list"]);
  await same("rockets", { view: "addresses" }, ["address", "list"]);
  await same("merit_requests", { state: ["pending"] }, ["merit", "list", "--state", "pending"]);
  const log = await call("problem_log", { problem: "bbbb2", what: "revisions" });
  expect(log.data).toMatchObject({ total: 1, revisions: [{ id: world.leaf.id, current: true }] });
  const { data: status } = await call("status");
  expect(status).toMatchObject({ writeTools: false, signer: { type: "key", state: "ready", storage: "env" } });
  expect(JSON.stringify(status)).not.toContain(env.NOSTROCKET_KEY);

  const missing = await call("get_problem", { problem: "ffff" });
  expect([missing.isError, missing.data.error]).toEqual([true, {
    code: "NOT_FOUND",
    message: expect.stringContaining("ffff"),
    hint: expect.any(String),
  }]);
  // An argument that does not exist is a mistake to hear about.
  const typo = await call("get_problem", { problem: "bbbb2", ful: true });
  expect([typo.isError, typo.data.error.code]).toEqual([true, "BAD_REQUEST"]);
  expect(typo.data.error.message).toContain("ful");
  // A request that is no tool call at all is the protocol's to refuse.
  const malformed = client.request({ method: "tools/call", params: { arguments: {} } }, z.any());
  await expect(malformed).rejects.toMatchObject({ code: -32602 });
  const secret = await call("get_problem", { problem: env.NOSTROCKET_KEY });
  expect(secret.isError).toBe(true);
  expect(JSON.stringify(secret)).not.toContain(env.NOSTROCKET_KEY);
});

Deno.test("next and list include full problem coordinates only when asked", LOOSE, async () => {
  await using world = await setUp();
  await Deno.writeTextFile(`${world.project}/.nostrocket.json`, JSON.stringify({ rocket: "Rocket" }));
  const { call } = await world.connect();
  for (
    const [name, input] of [
      ["next_problems", {}],
      ["next_problems", { here: true }],
      ["list_problems", { status: ["open"] }],
      ["list_problems", { query: "leaf" }],
    ] as const
  ) {
    const { data: plain } = await call(name, input);
    expect(plain.problems).toMatchObject([{ id: LEAF }]);
    expect(plain.problems[0]).not.toHaveProperty("coordinate");
    const { data: full } = await call(name, { ...input, coordinates: true });
    expect(full.problems).toEqual([{ ...plain.problems[0], coordinate: world.leafAt }]);
  }
});

Deno.test("a project file's rocket is the default, and `everywhere` ignores it", LOOSE, async () => {
  await using world = await setUp();
  world.relay.add(problemEvent(world.owner, { id: "cccc3".padEnd(64, "0"), title: "Elsewhere" }));
  await Deno.writeTextFile(`${world.project}/.nostrocket.json`, JSON.stringify({ rocket: "Rocket" }));
  const { call } = await world.connect();
  const titles = async (input: Record<string, unknown>) =>
    (await call("list_problems", input)).data.problems.map(({ title }: { title: string }) => title).sort();
  expect(await titles({})).toEqual(["Leaf", "Top"]);
  expect(await titles({ everywhere: true })).toEqual(["Elsewhere", "Leaf", "Top"]);
  const selected = async (input: Record<string, unknown>) => (await call("get_problem", input)).data.selected;
  expect(await selected({ problem: "bbbb2" })).toMatchObject({ name: "Rocket", setBy: ".nostrocket.json" });
  expect(await selected({ problem: "cccc3" })).toMatchObject({ inTree: false, setBy: ".nostrocket.json" });
  expect((await selected({ problem: "bbbb2", rocket: "Rocket" })).setBy).toBeUndefined();
});

Deno.test("CLI and MCP create under the checkout root only when explicitly selected", LOOSE, async () => {
  await using world = await setUp();
  const options = { cwd: world.project, env: world.env };
  const args = ["problem", "create", "Child", "--dry-run", "--json"];
  const cli = (...flags: string[]) => world.cli.run([...args, ...flags], options);
  const input = { title: "Child", dry_run: true, project_root: true };
  const missing = await world.connect(["--allow-writes"]);
  expect((await cli("--project-root")).err).toContain("No root is configured");
  expect((await missing.call("create_problem", input)).data.error.message).toContain("No root is configured");

  await Deno.writeTextFile(`${world.project}/.nostrocket.json`, JSON.stringify({ root: "bbbb2" }));
  const { call } = await world.connect(["--allow-writes"]);
  const preview = await cli("--project-root");
  expect(preview.code).toBe(0);
  for (const data of [JSON.parse(preview.out), (await call("create_problem", input)).data]) {
    expect(data.dryRun).toBe(true);
    expect(data.summary).toContain("Leaf");
    expect(data.summary).toContain(world.leafAt);
  }
  expect((await cli()).err).toContain("Say where the problem belongs");
  expect((await call("create_problem", { ...input, project_root: false })).data.error.message)
    .toContain("Say where the problem belongs");
  for (const flags of [["--parent", "aaaa1"], ["--as-root"]]) {
    expect((await cli("--project-root", ...flags)).code).toBe(2);
  }
  for (const extra of [{ parents: ["aaaa1"] }, { new_tree: true }]) {
    expect((await call("create_problem", { ...input, ...extra })).data.error.code).toBe("BAD_REQUEST");
  }
  expect(world.relay.published).toEqual([]);
});

Deno.test("a project file chooses no signer, and its rocket is announced before a request", LOOSE, async () => {
  await using world = await setUp();
  await Deno.writeTextFile(`${world.project}/.nostrocket.json`, JSON.stringify({ rocket: "Rocket" }));
  const { call } = await world.connect(["--allow-writes"]);
  const { isError, warnings } = await call("request_merits", { merits: 1, problem_text: "Work" });
  expect([isError, warnings.join()]).toEqual([
    false,
    expect.stringContaining(`31108:${world.owner.pubkey}:Rocket`),
  ]);
  // Without the key, the daemon that has it does not sign.
  const sent = world.relay.published.length;
  const other = await world.connect(["--allow-writes"], { NOSTROCKET_KEY: "" });
  const refused = await other.call("comment_on_problem", { problem: "bbbb2", text: "x" });
  expect([refused.isError, refused.data.error.code]).toEqual([true, "CONFLICT"]);
  expect(world.relay.published.length).toBe(sent);
});

Deno.test("writes publish, a dry run does not, and confirmation is the user's", LOOSE, async () => {
  await using world = await setUp();
  const { relay, worker, owner } = world;
  const { call } = await world.connect(["--allow-writes"]);

  const dry = await call("claim_problem", { problem: "bbbb2", dry_run: true });
  expect(dry.data).toMatchObject({ dryRun: true, event: { kind: 1418, pubkey: worker.pubkey } });
  expect(relay.published).toEqual([]);

  const claimed = await call("claim_problem", { problem: "bbbb2" });
  expect([claimed.isError, claimed.data.id]).toEqual([false, relay.published.at(-1)!.id]);
  expect(claimed.data.next).toEqual({ tool: "propose_solution", arguments: { problem: LEAF, proof: "URL" } });
  expect(relay.published.at(-1)!.kind).toBe(1418);
  expect((await call("claim_problem", { problem: "bbbb2" })).data.unchanged).toBe(true);
  expect((await call("list_claims")).data.claims).toMatchObject([{ id: claimed.data.id }]);
  expect((await call("next_problems")).data.yours).toMatchObject([{ id: claimed.data.id }]);

  const proof = ["https://example.org/pr", "https://example.org/demo"];
  const multi = await call("propose_solution", { problem: LEAF, proof, dry_run: true });
  expect(multi.data.event.tags.slice(-2)).toEqual(proof.map((url) => ["r", url]));
  const textOnly = await call("propose_solution", { problem: LEAF, text: "**Solved**", dry_run: true });
  expect(textOnly.data.event).toMatchObject({ kind: 1419, content: "**Solved**" });
  const reply = await call("comment_on_problem", {
    problem: LEAF,
    text: "Details",
    reply: claimed.data.id,
    dry_run: true,
  });
  expect(reply.data.event.tags).toContainEqual(["K", "1418"]);
  const created = await call("create_problem", { title: "Mine", parents: ["bbbb2"], description: "Why" });
  const mine = created.data.problem.slice(-64);
  const edited = await call("edit_problem", { problem: mine, title: "Still mine", expect: created.data.id });
  expect(edited.data.changed).toEqual(["title"]);
  const stale = await call("edit_problem", { problem: mine, title: "Again", expect: created.data.id });
  expect([stale.isError, stale.data.error.code]).toEqual([true, "CONFLICT"]);
  const mixed = await call("edit_problem", { problem: mine, title: "Again", parents: ["aaaa1"] });
  expect(mixed.data.error.code).toBe("BAD_REQUEST");
  expect((await call("edit_problem", { problem: mine, parents: ["aaaa1"] })).data.changed).toEqual(["parents"]);
  expect((await call("set_problem_status", { problem: mine, status: "closed" })).data.status).toBe("closed");
  const denied = await call("set_problem_status", { problem: "bbbb2", status: "closed" });
  expect(denied.data.error.code).toBe("PERMISSION");

  const asked = await call("request_merits", { rocket: "Rocket", merits: 10, problem_text: "Work" });
  const before = relay.published.length;
  const unconfirmed = await call("decide_merits", { request: asked.data.id, action: "ratify" });
  expect([unconfirmed.isError, unconfirmed.data.error]).toEqual([true, {
    code: "CONFIRM_REQUIRED",
    message: expect.stringContaining("agree"),
    hint: expect.stringContaining("Show the user"),
    details: expect.objectContaining({ summary: expect.any(String), confirm: expect.stringMatching(/^[0-9a-f]{8}$/) }),
  }]);
  // The code is for this action only, and is the same when asked again.
  const { confirm } = unconfirmed.data.error.details;
  const against = await call("decide_merits", { request: asked.data.id, action: "blackball", confirm });
  expect(against.data.error.code).toBe("CONFIRM_REQUIRED");
  expect(against.data.error.details.confirm).not.toBe(confirm);
  for (const guess of ["true", "yes"]) {
    const guessed = await call("decide_merits", { request: asked.data.id, action: "ratify", confirm: guess });
    expect(guessed.data.error.details.confirm).toBe(confirm);
  }
  expect(relay.published.length).toBe(before);
  const voted = await call("decide_merits", { request: asked.data.id, action: "ratify", confirm });
  expect([voted.isError, relay.published.length]).toEqual([false, before + 1]);
  // The daemon decides who may, whatever a client confirms.
  const issued = await call("decide_merits", { request: asked.data.id, action: "issue", confirm });
  expect([issued.isError, relay.published.length]).toEqual([true, before + 1]);
  expect(relay.published.some(({ pubkey }) => pubkey === owner.pubkey)).toBe(false);
});

Deno.test("issuing merits: the code is void once the rocket has another state", LOOSE, async () => {
  await using world = await setUp();
  const { relay, owner, worker, cli } = world;
  const { call } = await world.connect(["--allow-writes"], { NOSTROCKET_KEY: nsecEncode(owner.secret) });
  const at = `31108:${owner.pubkey}:Voters`;
  const request = (merits: string) =>
    worker.sign({
      kind: 1409,
      created_at: 1_700_000_100,
      tags: [["problem", "text", "Work"], ["a", at], ["merits", merits], ["sats", merits]],
    });
  const [held, wanted] = [request("100"), request("5")];
  const state = (tags: string[][], time: number) =>
    rocketEvent(owner, {
      name: "Voters",
      at: time,
      tags: [["merit", `${owner.pubkey}:${held.id}:2:0:100`], ...tags],
    });
  const first = state([], 1_700_000_200);
  const vote = owner.sign({ kind: 1410, tags: [["a", at], ["request", wanted.id], ["vote", "ratify"]] });
  for (const event of [held, wanted, first, vote]) relay.add(event);
  const issue = (confirm?: string) => call("decide_merits", { request: wanted.id, action: "issue", confirm });

  const code = (await issue()).data.error.details.confirm;
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  expect((await issue()).data.error.details.confirm).toBe(code);
  relay.add(state([["mission", "Changed"], ["parent", first.id]], 1_700_000_300));
  const stale = await issue(code);
  expect([stale.data.error.code, stale.data.error.details.confirm === code]).toEqual(["CONFIRM_REQUIRED", false]);
  expect(relay.published).toEqual([]);
  const issued = await issue(stale.data.error.details.confirm);
  expect([issued.isError, issued.data.changed]).toEqual([false, ["merits"]]);
  expect(relay.published.length).toBe(1);
  expect(issued.data.next).toEqual({ tool: "rockets", arguments: { rocket: at } });
  await cli.run(["daemon", "stop"], { env: { NOSTROCKET_KEY: nsecEncode(owner.secret) } });
});

Deno.test("wait_for_events: backlog, live, timeout, cursor and a daemon restart in between", LOOSE, async () => {
  await using world = await setUp();
  const { relay, owner, leaf, leafAt, cli, env } = world;
  const { call, client } = await world.connect();
  const say = (content: string) => relay.add(actionEvent(owner, leafAt, leaf.id, { content }));
  const said = (data: { events: { content: string }[] }) => data.events.map(({ content }) => content);

  const quiet = await call("wait_for_events", { timeout_seconds: 1 });
  expect([quiet.isError, quiet.data.events, quiet.data.incomplete]).toEqual([false, [], undefined]);
  say("one");
  const one = await call("wait_for_events", { cursor: quiet.data.cursor, problem: "bbbb2", timeout_seconds: 20 });
  expect(said(one.data)).toEqual(["one"]);

  const waiting = call("wait_for_events", { cursor: one.data.cursor, timeout_seconds: 20 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  say("two");
  const two = await waiting;
  expect(said(two.data)).toEqual(["two"]);

  // The daemon is replaced while a call waits, and what happens meanwhile is not lost.
  const across = call("wait_for_events", { cursor: two.data.cursor, timeout_seconds: 30 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  await cli.run(["daemon", "stop"], { env });
  say("three");
  expect(said((await across).data)).toEqual(["three"]);
  // An earlier cursor still works, and the limit leaves the rest for the next call.
  const again = await call("wait_for_events", { cursor: one.data.cursor, limit: 1 });
  expect([said(again.data), again.data.more]).toEqual([["two"], true]);
  const last = await call("wait_for_events", { cursor: again.data.cursor });
  expect(said(last.data)).toEqual(["three"]);
  // A cursor of a server that is gone: nothing is lost, though things may repeat.
  const next = await world.connect();
  expect(said((await next.call("wait_for_events", { cursor: two.data.cursor })).data)).toContain("three");
  expect((await call("wait_for_events", { cursor: "nonsense" })).data.error.code).toBe("BAD_REQUEST");

  // What changed recently: the newest ones, at once, and the cursor goes on from now.
  const recent = await call("wait_for_events", { latest: 2, timeout_seconds: 20 });
  expect([said(recent.data), recent.data.incomplete]).toEqual([["two", "three"], undefined]);
  const after = await call("wait_for_events", { cursor: recent.data.cursor, timeout_seconds: 1 });
  expect(after.data.events.every(({ content }: { content: string }) => content === "three")).toBe(true);

  // Cancelling frees the daemon and the server goes on.
  const abort = new AbortController();
  const cancelled = call(
    "wait_for_events",
    { cursor: last.data.cursor, timeout_seconds: 50 },
    { signal: abort.signal },
  );
  setTimeout(() => abort.abort(), 300);
  await expect(cancelled).rejects.toThrow();
  await client.ping();
});

Deno.test("calls survive a daemon restart, and no relay is not an empty list", LOOSE, async () => {
  await using world = await setUp();
  const { cli, env, relay } = world;
  const { call } = await world.connect();
  expect((await call("list_problems")).data.total).toBe(2);
  const { pid } = await cli.json(["status"], { env });
  await cli.run(["daemon", "restart"], { env });
  expect((await call("list_problems")).data.total).toBe(2);
  expect((await cli.json(["status"], { env })).pid).not.toBe(pid);

  await relay[Symbol.asyncDispose]();
  await using other = await Cli.create();
  await ensureDirs(resolvePaths(other.home));
  await saveConfig(resolvePaths(other.home), { relays: [relay.url] });
  const { call: ask } = await world.connect(["--data-dir", other.home]);
  const none = await ask("list_problems");
  expect([none.isError, none.data.error.code]).toEqual([true, "RELAYS_UNAVAILABLE"]);
  const wait = await ask("wait_for_events", { timeout_seconds: 2 });
  expect([wait.data.events, wait.data.incomplete, wait.warnings.length > 0]).toEqual([[], true, true]);
});

Deno.test("a daemon that dies during a call: reads are asked again, writes are uncertain and are not", async () => {
  const home = await Deno.makeTempDir();
  const paths = resolvePaths(home);
  const calls: string[] = [];
  // A daemon that hangs up on whatever it is asked, unless it was asked the same before.
  const listener = Deno.listen({ transport: "unix", path: paths.socket });
  const serving = (async () => {
    for await (const conn of listener) {
      for await (const message of readLines(conn.readable)) {
        const { id, method } = message as RpcRequest;
        const known = method === "daemon.source" || calls.includes(method);
        if (method !== "daemon.source") calls.push(method);
        if (!known) break;
        const result = { version: VERSION, state: "current", workflowKinds: true, problems: [] };
        await conn.write(encodeLine({ jsonrpc: "2.0", id, result }));
      }
      try {
        conn.close();
      } catch {
        // the client was first
      }
    }
  })();
  try {
    const ctx = { options: { dataDir: home }, signal: new AbortController().signal, warn: () => {} };
    expect(await call(ctx, "problem.list", {})).toMatchObject({ problems: [] });
    expect(calls).toEqual(["problem.list", "problem.list"]);
    await expect(call(ctx, "problem.comment", { ref: "aaaa", text: "x" })).rejects.toMatchObject({
      code: "UNCERTAIN",
      data: { outcome: "uncertain", retry: "check-first", check: expect.any(String) },
    });
    expect(calls.slice(2)).toEqual(["problem.comment"]);
  } finally {
    listener.close();
    await serving.catch(() => {});
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("the server ends when stdin closes, even during a call, and leaves stdout clean", LOOSE, async () => {
  await using world = await setUp();
  const child = world.cli.spawn(["mcp"], { env: world.env });
  const writer = child.stdin.getWriter();
  const send = (message: unknown) => writer.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  const clientInfo = { name: "raw", version: "1" };
  const initialize = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo };
  await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: initialize });
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status", arguments: {} } });
  const wait = { name: "wait_for_events", arguments: { timeout_seconds: 50 } };
  await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: wait });
  await eventually(async () => (await world.cli.log().catch(() => "")).includes("listening"), "the daemon", 15_000);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const began = Date.now();
  await writer.close();
  const { code, stdout } = await child.output();
  expect([code, Date.now() - began < 3_000, alive(child.pid)]).toEqual([0, true, false]);
  const lines = new TextDecoder().decode(stdout).trimEnd().split("\n").map((line) => JSON.parse(line));
  expect(lines.map(({ jsonrpc, id }) => [jsonrpc, id]).slice(0, 2)).toEqual([["2.0", 1], ["2.0", 2]]);
  // The daemon is shared, and stays.
  expect((await world.cli.json(["daemon", "status"], { env: world.env })).running).toBe(true);
});

Deno.test("wait_for_events: hearing nothing because no relay answers is incomplete, not quiet", LOOSE, async () => {
  await using world = await setUp();
  const { relay } = world;
  const { call } = await world.connect();
  const quiet = await call("wait_for_events", { timeout_seconds: 1 });
  expect([quiet.data.events, quiet.data.incomplete]).toEqual([[], undefined]);
  await relay.goOffline();
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const deaf = await call("wait_for_events", { cursor: quiet.data.cursor, timeout_seconds: 1 });
  expect([deaf.isError, deaf.data.events, deaf.data.incomplete]).toEqual([false, [], true]);
});
