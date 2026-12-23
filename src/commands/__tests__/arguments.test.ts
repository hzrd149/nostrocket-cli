import { expect } from "@std/expect";
import { Cli } from "../../testing/cli.ts";
import { nostrocket } from "../../../main.ts";
import { checkArguments, plainText } from "../arguments.ts";

Deno.test("arguments: a word or time that cannot be read is a usage error", async () => {
  await using cli = await Cli.create();
  for (
    const [says, ...args] of [
      ["Known: ", "watch", "--type", "foo"],
      ["Unrecognized time", "watch", "--since", "bla"],
      ["Unrecognized duration", "watch", "--timeout", "soon"],
      ["Unrecognized time", "cursor", "reset", "inbox", "--since", "bla"],
    ]
  ) {
    const { code, err } = await cli.run([...args, "--json", "--no-autostart"]);
    expect([args, code, JSON.parse(err).error.message]).toEqual([args, 2, expect.stringContaining(says)]);
  }
});

Deno.test("arguments: what follows `--` is an argument, or refused where none is taken", () => {
  expect(slip("next", "--limit", "1", "--", "--json")).toContain("takes no arguments");
  expect(slip("problem", "list", "--", "--status", "rfm")).toContain("takes no arguments");
  expect(checkArguments(nostrocket, ["problem", "list", "--"])).toEqual(["problem", "list"]);
  const args = checkArguments(nostrocket, ["problem", "show", "--json", "--", "--weird", "-x"]);
  expect(args.slice(0, 3)).toEqual(["problem", "show", "--json"]);
  expect(args.slice(3).map((value) => plainText({ value }))).toEqual(["--weird", "-x"]);
  expect(args.some((word) => word.startsWith("-") && word !== "--json")).toBe(false);
});

const slip = (...args: string[]): string => {
  try {
    checkArguments(nostrocket, args);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

Deno.test("arguments: a mistyped option is never taken for text", () => {
  expect(slip("problem", "create", "--sumary", "--as-root")).toContain('Did you mean "--summary"');
  expect(slip("problem", "comment", "3f2a", "--jsno")).toContain('Did you mean "--json"');
  expect(slip("rocket", "create", "--weird", "--mission", "x")).toContain('Unknown option "--weird"');
  expect(slip("problem", "search", "--weird")).toContain("after `--`");
  expect(slip("problem", "create", "T", "--summary", "--dry-run")).toContain("--summary=--dry-run");
  for (
    const args of [
      ["problem", "comment", "3f2a", "--", "--weird"],
      ["problem", "comment", "3f2a", "- an item"],
      ["problem", "comment", "3f2a", "-"],
      ["problem", "edit", "3f2a", "--title=--weird", "--dry-run"],
      ["--data-dir", "/x", "--json", "problem", "create", "status", "--as-root"],
      ["--no-autostart", "status"],
      ["-h"],
      ["problem", "create", "--help"],
      ["--version"],
    ]
  ) expect([args, slip(...args)]).toEqual([args, ""]);
});
