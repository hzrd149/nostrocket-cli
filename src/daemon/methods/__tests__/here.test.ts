import { expect } from "@std/expect";
import { npubEncode } from "applesauce-core/helpers/pointers";
import { problemAt, problemEvent, rocketEvent, type TestKey, testKey } from "../../../testing/events.ts";
import { eventually, LOOSE, TestHome } from "../../../testing/home.ts";
import { TestRelay } from "../../../testing/relay.ts";
import { CliError } from "../../../rpc/errors.ts";
import type { Checkout, Discovery } from "../../../rpc/types.ts";

const T = Math.floor(Date.now() / 1000) - 10_000;
const hex = (start: string) => start.padEnd(64, "0");
const at = (...remotes: string[]): Checkout => ({ git: true, remotes });

const repositoryEvent = (key: TestKey, name: string, tags: string[][], created_at = T) =>
  key.sign({ kind: 30617, created_at, tags: [["d", name], ...tags] });

/** A rocket with a root and an open leaf, which names the repository `code` that `coder` announced. */
function world() {
  const [owner, coder, stranger] = [testKey(), testKey(), testKey()];
  const top = problemAt(owner.pubkey, hex("aaaa1"));
  const code = `30617:${coder.pubkey}:code`;
  const events = [
    problemEvent(owner, { id: hex("aaaa1"), title: "Root", status: "children", at: T }),
    problemEvent(owner, { id: hex("bbbb1"), title: "Leaf", root: top, parents: [top], at: T + 1 }),
    rocketEvent(owner, { name: "Test", problem: top, at: T, tags: [["repo", code]] }),
    repositoryEvent(coder, "code", [
      ["clone", "https://github.com/Owner/Code.git", "https://git.example.com/code.git"],
      ["web", "https://code.example.com/code"],
      ["r", "ab".repeat(20), "euc"],
    ]),
  ];
  return { owner, coder, stranger, top, code, events, rocket: `31108:${owner.pubkey}:Test` };
}

async function failure(promise: Promise<unknown>): Promise<CliError> {
  const error = await promise.then(() => undefined, (error) => error);
  expect(error).toBeInstanceOf(CliError);
  return error;
}

Deno.test("one match: discover describes it, and next goes on with it and says so", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const here = at("github.com/owner/code", "github.com/fork/code");
  const { result } = await home.call("rocket.discover", { here });
  const { next, ...match } = result.candidates[0];
  expect(result).toMatchObject({ total: 1, reason: "One project matches this checkout." });
  // It rereads the cache by itself, which says nothing about how fresh that is.
  const fresh = { at: expect.any(Number), complete: true };
  expect(result.freshness).toEqual(fresh);
  expect(match).toEqual({
    rocket: { coordinate: w.rocket, name: "Test", creator: npubEncode(w.owner.pubkey) },
    root: { id: hex("aaaa1"), title: "Root", status: "children" },
    governs: true,
    repositories: [{
      coordinate: w.code,
      announcedBy: npubEncode(w.coder.pubkey),
      remote: "github.com/owner/code",
      matched: "clone",
    }],
    reason: "The remote github.com/owner/code is a clone address of a repository that the rocket names; another key " +
      "than the rocket's creator announced it. The rocket governs the problem tree.",
  });
  expect(next).toBe(`nostrocket next --rocket ${w.rocket} --json`);
  const list = (await home.call("problem.next", { here })).result;
  expect(list.freshness).toEqual(fresh);
  expect([list.here, list.rocket, list.problems.map(({ title }) => title)]).toEqual([match, w.rocket, ["Leaf"]]);
  expect((await home.call("problem.next", {})).result.here).toBeUndefined();

  const matched = async (remote: string) =>
    (await home.call("rocket.discover", { here: at(remote) })).result.candidates.flatMap((it) => it.repositories!)
      .map((it) => it.matched);
  expect(await matched(w.code)).toEqual(["coordinate"]);
  expect(await matched("code.example.com/code")).toEqual(["web"]);
  expect(await matched("git.example.com/code")).toEqual(["clone"]);
});

Deno.test("no match: a fork, another host or key; discover says why and next fails", LOOSE, async () => {
  const w = world();
  const events = [
    ...w.events,
    // An announcement that nothing names is no way in.
    repositoryEvent(w.stranger, "code", [["clone", "https://github.com/fork/code"]]),
    rocketEvent(w.stranger, { name: "Gone", tags: [["repo", `30617:${w.stranger.pubkey}:gone`]] }),
  ];
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  const none = async (here: Checkout) => {
    const { result } = await home.call("rocket.discover", { here });
    expect([result.total, result.candidates, result.next]).toEqual([0, [], "nostrocket rocket list --json"]);
    const error = await failure(home.call("problem.next", { here }));
    expect([error.code, error.message]).toEqual(["NOT_FOUND", result.reason]);
    expect(error.hint).toContain("nostrocket rocket list");
    return result.reason;
  };
  for (const remote of ["github.com/fork/code", "gitlab.com/owner/code", `30617:${w.stranger.pubkey}:code`]) {
    expect(await none(at(remote))).toContain("No known rocket or unfinished problem names a repository");
  }
  expect(await none(at("github.com/fork/code"))).toContain("1 of the 2 they name are unknown");
  expect(await none(at())).toContain("no remote with a public address");
  expect(await none({ git: false, remotes: [] })).toContain("no git repository");
});

Deno.test("several matches: next refuses to pick, and each says who has authority", LOOSE, async () => {
  const w = world();
  const events = [
    ...w.events,
    // A part of the first rocket, one that claims its tree without a right to, and one without a tree.
    rocketEvent(w.owner, { name: "Part", problem: w.top, tags: [["repo", w.code], ["parent", w.rocket]] }),
    rocketEvent(w.stranger, { name: "it's mine", problem: w.top, tags: [["repo", w.code]] }),
    rocketEvent(w.stranger, { name: "Bare", tags: [["repo", w.code]] }),
  ];
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  const here = at("github.com/owner/code");
  const { result } = await home.call("rocket.discover", { here });
  expect([result.total, result.reason]).toEqual([4, expect.stringContaining("4 projects match")]);
  const by = Object.fromEntries(result.candidates.map((item) => [item.rocket!.name, item]));
  expect([by.Test.governs, by.Test.governedBy]).toEqual([true, undefined]);
  for (const name of ["Part", "it's mine"]) expect([by[name].governs, by[name].governedBy]).toEqual([false, w.rocket]);
  expect(by.Part.reason).toContain("which this one is a part of");
  expect(by["it's mine"].reason).toContain("Another rocket governs");
  expect([by.Bare.governs, by.Bare.root]).toEqual([false, undefined]);
  expect(by.Bare.next).toBe(`nostrocket rocket show 31108:${w.stranger.pubkey}:Bare --json`);
  expect(by["it's mine"].next).toBe(`nostrocket next --rocket '31108:${w.stranger.pubkey}:it'\\''s mine' --json`);
  const error = await failure(home.call("problem.next", { here }));
  expect([error.code, error.data]).toEqual(["AMBIGUOUS", result.candidates]);
});

Deno.test("a problem that names the repository leads to its part of the tree, or to the tree", LOOSE, async () => {
  const w = world();
  const [api, app, junk] = ["api", "app", "junk"].map((name) => `30617:${w.coder.pubkey}:${name}`);
  const named = (coordinate: string) => ({ tags: [["a", coordinate, "", "repository"]] });
  const add = (id: string, repository: string, fields = {}) =>
    problemEvent(w.owner, {
      id: hex(id),
      title: id,
      root: w.top,
      parents: [w.top],
      at: T + 5,
      ...named(repository),
      ...fields,
    });
  const lone = problemEvent(w.stranger, { id: hex("eeee1"), title: "Lone", ...named(junk) });
  const announce = (name: string) => repositoryEvent(w.coder, name, [["clone", `https://github.com/owner/${name}`]]);
  const events = [
    ...w.events,
    add("cccc1", api, { status: "children" }),
    add("cccc2", api, { parents: [problemAt(w.owner.pubkey, hex("cccc1"))] }),
    add("dddd1", app),
    add("dddd2", app),
    add("dddd3", junk, { status: "closed" }),
    lone,
    ...["api", "app", "junk"].map(announce),
  ];
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  const only = async (name: string): Promise<Discovery["candidates"][number]> => {
    const { result } = await home.call("rocket.discover", { here: at(`github.com/owner/${name}`) });
    expect([name, result.total]).toEqual([name, 1]);
    return result.candidates[0];
  };
  const part = await only("api");
  expect([part.rocket?.coordinate, part.root?.id, part.governs]).toEqual([w.rocket, hex("cccc1"), true]);
  expect(part.problems).toEqual({
    total: 1,
    items: [{ id: hex("cccc1"), title: "cccc1", status: "children", by: npubEncode(w.owner.pubkey) }],
  });
  expect(part.next).toBe(`nostrocket next --rocket ${w.rocket} --root ${hex("cccc1")} --json`);
  const { problems } = (await home.call("problem.next", { here: at("github.com/owner/api") })).result;
  expect(problems.map(({ title }) => title)).toEqual(["cccc2"]);
  const both = await only("app");
  expect([both.root?.id, both.problems?.total]).toEqual([hex("aaaa1"), 2]);
  const loose = await only("junk");
  expect([loose.rocket, loose.root?.id, loose.governs]).toEqual([undefined, hex("eeee1"), false]);
  // `next` lists what is below a problem, and there is nothing.
  expect(loose.next).toBe(`nostrocket context ${hex("eeee1")} --json`);
  expect(loose.reason).toContain(loose.next);
  // A stranger's rocket does not hide that the tree itself names the repository.
  const claim = rocketEvent(w.stranger, { name: "Claim", problem: w.top, tags: [["repo", api]] });
  relay.add(claim);
  await eventually(async () => {
    const { result } = await home.call("rocket.discover", { here: at("github.com/owner/api") });
    return result.candidates.map((item) => item.governs).join() === "false,true";
  }, "both candidates");
});

Deno.test("a project file decides before the remotes, and may be wrong or ambiguous", LOOSE, async () => {
  const w = world();
  const other = problemEvent(w.stranger, { id: hex("eeee1"), title: "Other" });
  const events = [
    ...w.events,
    other,
    rocketEvent(w.stranger, { name: "Other", problem: problemAt(w.stranger.pubkey, hex("eeee1")) }),
    rocketEvent(w.stranger, { name: "test" }),
  ];
  await using relay = TestRelay.start({ events });
  await using home = await TestHome.create([relay]);
  const with_ = (project: { rocket?: string; root?: string }): Checkout => ({
    project: { file: ".nostrocket.json", ...project },
    ...at("github.com/owner/code"),
  });
  const { here, problems } = (await home.call("problem.next", { here: with_({ rocket: "Other" }) })).result;
  expect([here?.rocket?.name, here?.repositories, problems.length]).toEqual(["Other", undefined, 0]);
  expect(here?.reason).toContain(".nostrocket.json names it. The rocket governs the problem tree.");
  const root = (await home.call("problem.next", { here: with_({ root: "bbbb1" }) })).result;
  expect([root.here?.rocket?.name, root.here?.root?.title]).toEqual(["Test", "Leaf"]);
  const { result } = await home.call("rocket.discover", { here: with_({ rocket: "TEST" }) });
  expect(result.candidates.map((item) => item.rocket?.name).sort()).toEqual(["Test", "test"]);
  expect((await failure(home.call("problem.next", { here: with_({ rocket: "TEST" }) }))).code).toBe("AMBIGUOUS");
  const asked = relay.requests.length;
  const absent = { rocket: `31108:${"c".repeat(64)}:Private` };
  const none = await home.call("rocket.discover", { here: with_(absent) });
  expect([none.result.total, none.result.reason]).toEqual([0, ".nostrocket.json names a rocket that is not known."]);
  expect(relay.requests.length).toBe(asked);
});

Deno.test("only announcements that something names are asked for, and never because of a checkout", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.next", {});
  const asked = relay.requests.length;
  const secret = `30617:${"d".repeat(64)}:private`;
  for (const remote of ["github.com/me/private", secret, "github.com/owner/code"]) {
    await home.call("rocket.discover", { here: at(remote) });
  }
  expect(relay.requests.length).toBe(asked);
  await home.call("rocket.discover", { here: at("github.com/me/private", secret), refresh: true });
  const text = JSON.stringify(relay.requests);
  for (const part of ["private", "d".repeat(64), "github"]) expect([part, text.includes(part)]).toEqual([part, false]);
  const announcements = relay.requests.flat().filter((filter) => filter.kinds?.includes(30617));
  expect(announcements.length).toBeGreaterThan(0);
  for (const { authors, "#d": names } of announcements) expect([authors, names]).toEqual([[w.coder.pubkey], ["code"]]);
});

Deno.test("the newest announcement counts, a deleted one does not, and the cache serves offline", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  const total = async (remote: string, options = {}) =>
    (await home.call("rocket.discover", { here: at(remote), ...options })).result.total;
  expect(await total("github.com/owner/code")).toBe(1);
  relay.add(repositoryEvent(w.coder, "code", [["clone", "https://github.com/owner/moved"]], T + 9));
  expect([await total("github.com/owner/moved", { refresh: true }), await total("github.com/owner/code")])
    .toEqual([1, 0]);
  await home.restart();
  expect(await total("github.com/owner/moved", { offline: true })).toBe(1);
  await total("github.com/owner/moved");
  relay.add(w.coder.sign({ kind: 5, tags: [["a", w.code]] }));
  await eventually(async () => await total("github.com/owner/moved") === 0, "the deletion");
});

Deno.test("without any answer from a relay nothing is said to be missing", LOOSE, async () => {
  const w = world();
  await using relay = TestRelay.start({ events: w.events });
  await using home = await TestHome.create([relay]);
  await home.call("problem.next", {});
  await home.restart();
  await relay.goOffline();
  const error = await failure(home.call("rocket.discover", { here: at("github.com/fork/code") }));
  expect(error.code).toBe("RELAYS_UNAVAILABLE");
  expect((await home.call("rocket.discover", { here: at("github.com/owner/code") })).result.total).toBe(1);
});
