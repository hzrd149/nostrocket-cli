import { expect } from "@std/expect";
import { nsecEncode } from "applesauce-core/helpers/pointers";
import { saveConfig } from "../../config.ts";
import { ensureDirs, resolvePaths } from "../../paths.ts";
import { Cli } from "../../testing/cli.ts";
import { actionEvent, problemAt, problemEvent, testKey } from "../../testing/events.ts";
import { LOOSE, TestHome } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";

Deno.test("problem comment --reply keeps each thread separate and visible to a fresh reader", LOOSE, async () => {
  const owner = testKey();
  const author = testKey();
  const id = "aaaa1".padEnd(64, "0");
  const problem = problemEvent(owner, { id, at: 1_700_000_000 });
  const coordinate = problemAt(owner.pubkey, id);
  const claim = actionEvent(author, coordinate, problem.id, { marker: "claim" });
  const solution = actionEvent(author, coordinate, problem.id, { marker: "patched" });
  await using relay = TestRelay.start({ events: [problem, claim, solution] });
  await using cli = await Cli.create();
  const paths = resolvePaths(cli.home);
  await ensureDirs(paths);
  await saveConfig(paths, { relays: [relay.url] });
  const env = { NOSTROCKET_KEY: nsecEncode(owner.secret) };
  const reply = (event: string) =>
    cli.json(["problem", "comment", "aaaa1", "Thank you", "--reply", event.slice(0, 12)], { env });
  const first = await reply(claim.id);
  expect(await reply(claim.id)).toMatchObject({ id: first.id, unchanged: true });
  const second = await reply(solution.id);
  const nested = await reply(first.id);
  expect(relay.published.length).toBe(3);
  expect(first.id).not.toBe(second.id);
  await using reader = await TestHome.create([relay]);
  const { result } = await reader.call("problem.comments", { ref: id });
  const replies = Object.fromEntries(result.comments.map((item) => [item.id, item.replyTo]));
  expect(replies).toEqual({ [first.id]: claim.id, [second.id]: solution.id, [nested.id]: first.id });
  expect(relay.requests.flat().some((filter) => filter["#E"]?.includes(solution.id))).toBe(true);
});
