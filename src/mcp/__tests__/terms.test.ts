import { expect } from "@std/expect";
import type { DryRunResult } from "../../rpc/types.ts";
import { EFFECTS } from "../../rpc/effects.ts";
import { confirmCode } from "../confirm.ts";
import { inToolTerms, toolCall, translate } from "../terms.ts";
import { tools } from "../tools.ts";

const ID = "ab".repeat(32);

Deno.test("every command the daemon suggests for a tool's own writes is a valid tool call", () => {
  const used = Object.entries(EFFECTS).flatMap(([method, effect]) =>
    typeof effect === "object"
      ? [[method, effect.check({ ref: ID, title: "it's here", rocket: `31108:${ID}:My X` })]]
      : []
  );
  const others = [
    `nostrocket watch --problem ${ID} --type status --cursor problem-abab --once --timeout 10m --json`,
    `nostrocket problem unclaim ${ID} --claim 3f2a91c0`,
    `nostrocket problem withdraw ${ID}`,
    `nostrocket problem solve ${ID} --proof URL`,
    `nostrocket problem create --parent ${ID}`,
    `nostrocket problem edit ${ID} --expect ${ID}`,
    `nostrocket problem status ${ID} open`,
    `nostrocket problem ack-claim ${ID}`,
    `nostrocket problem status ${ID} claimed`,
    `nostrocket merit list --rocket '31108:${ID}:My X' --mine`,
    `nostrocket context ${ID}`,
    `nostrocket problem list --status rfm --root ${ID}`,
    "nostrocket problem list --status rfm --all-trees",
    `nostrocket problem show ${ID} --full`,
    `nostrocket problem status ${ID} patched --solution ${ID}`,
    "nostrocket next",
    `nostrocket next --rocket '31108:${ID}:My X' --root ${ID} --json`,
    `nostrocket rocket show 31108:${ID}:X --json`,
    "nostrocket rocket list --json",
    "nostrocket rocket list --active --stats --json",
    "nostrocket discover --here --json",
    `nostrocket context ${ID} --here --json`,
    `nostrocket context ${ID} --rocket 31108:${ID}:X --offline --json`,
  ].map((line) => ["", line]);
  for (const [method, line] of [...used, ...others]) {
    const call = toolCall(line);
    const tool = tools(true).find(({ name }) => name === call?.tool);
    expect([method, line, tool?.input.safeParse(call!.arguments).error]).toEqual([method, line, undefined]);
  }
  expect(toolCall("nostrocket claims --key KEY --all --coordinates --limit 9 --refresh"))
    .toEqual({ tool: "list_claims", arguments: { key: "KEY", all: true, coordinates: true, limit: 9, refresh: true } });
  expect(toolCall(`nostrocket problem unclaim ${ID} --claim 77ab01c9`))
    .toEqual({ tool: "release_claim", arguments: { problem: ID, claim: "77ab01c9" } });
  expect(toolCall(`nostrocket problem withdraw ${ID}`))
    .toEqual({ tool: "withdraw_solution", arguments: { solution: ID } });
  expect(toolCall("nostrocket context ID --here --json")).toEqual({
    tool: "get_problem",
    arguments: { problem: "ID", here: true },
  });
  expect(toolCall("nostrocket rocket list --active --stats --json"))
    .toEqual({ tool: "rockets", arguments: { active: true } });
  const wide = "nostrocket next --rocket X --search ' -a | b' --has-repo --updated-since 1797988649 --explain " +
    "--with-context --limit 0 --offline --json";
  expect(toolCall(wide)).toEqual({
    tool: "next_problems",
    arguments: { rocket: "X", search: " -a | b", has_repo: true, updated_since: "1797988649", context: true, limit: 0 },
  });
  expect(toolCall("nostrocket problem search 'it'\\''s here' --all-trees --refresh"))
    .toEqual({ tool: "list_problems", arguments: { query: "it's here", everywhere: true, refresh: true } });
  expect(toolCall(`nostrocket watch --problem ${ID} --type status --cursor x --since 1797988649 --once --json`))
    .toEqual({ tool: "wait_for_events", arguments: { problem: ID, types: ["status"], since: "1797988649" } });
  expect(toolCall(`nostrocket problem status ${ID} patched --solution 5be0077d`))
    .toEqual({ tool: "set_problem_status", arguments: { problem: ID, status: "patched", solution: "5be0077d" } });
  expect(toolCall(`nostrocket problem ack-claim ${ID} --claim 77ab01c9`))
    .toEqual({ tool: "review_problem", arguments: { problem: ID, action: "acknowledge_claim", event: "77ab01c9" } });
  expect(toolCall(`nostrocket problem accept ${ID} --solution ID`))
    .toEqual({ tool: "review_problem", arguments: { problem: ID, action: "accept_solution", event: "ID" } });
  expect(toolCall(`nostrocket rocket history X --refresh --json | grep ${ID}`))
    .toEqual({ tool: "rockets", arguments: { rocket: "X", view: "history", refresh: true } });
});

Deno.test("hints name tools and arguments, and never how to set a vote aside", () => {
  expect(inToolTerms(
    "Nothing was published. `nostrocket merit show 12ab` shows the votes. The rocket's creator can override them with " +
      "--override-votes --reason <text>.",
  )).toBe('Nothing was published. merit_requests {"request":"12ab"} shows the votes.');
  expect(inToolTerms("Name the problem it is part of with --parent <problem>, or start a new tree with --as-root."))
    .toBe("Name the problem it is part of with parents <problem>, or start a new tree with new_tree.");
  expect(inToolTerms("Run `nostrocket signer login` first."))
    .toBe("Run `nostrocket signer login` (the user, in a terminal) first.");
  expect(inToolTerms("If not, run the same command again.")).toBe("If not, run the same call again.");
});

Deno.test("only the daemon's own fields are translated", () => {
  const text = "Run `nostrocket signer logout` with --force.";
  expect(
    translate({ content: text, title: text, next: `nostrocket context ${ID}`, items: [{ settle: "nostrocket x" }] }),
  )
    .toEqual({ content: text, title: text, next: { tool: "get_problem", arguments: { problem: ID } }, items: [{}] });
  expect(translate({ rfm: { total: 2, list: `nostrocket problem list --status rfm --root ${ID}` } }))
    .toEqual({ rfm: { total: 2, list: { tool: "list_problems", arguments: { status: ["rfm"], root: ID } } } });
});

Deno.test("a confirm code changes with the action and its basis, not with the time", () => {
  const plan = (at: number, parent: string, votes: string[] = []): DryRunResult => ({
    dryRun: true,
    event: {
      kind: 31108,
      pubkey: ID,
      created_at: at,
      content: "",
      tags: [["parent", parent], ["proof_full", JSON.stringify({ kind: 1411, created_at: at, tags: votes })]],
    },
    summary: "Issue 5 merits",
    checks: [],
    relays: [],
  });
  const code = confirmCode(plan(1, "a"));
  expect(confirmCode(plan(2, "a"))).toBe(code);
  expect(confirmCode(plan(1, "b"))).not.toBe(code);
  expect(confirmCode(plan(1, "a", ["vote"]))).not.toBe(code);
  expect(confirmCode({ ...plan(1, "a"), summary: "Issue 6 merits" })).not.toBe(code);
});
