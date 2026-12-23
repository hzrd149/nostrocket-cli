import { expect } from "@std/expect";
import { npubEncode } from "applesauce-core/helpers/pointers";
import { profileEvent, testKey } from "../../testing/events.ts";
import { parseProfile, safeName } from "../profile.ts";

Deno.test("a name is one short line that cannot hide, reorder or close what is around it", () => {
  const names: [string, string | undefined][] = [
    ["  Ann\n\tof  Rome ", "Ann of Rome"],
    ["Zoë 🚀", "Zoë 🚀"],
    ["ｊａｃｋ", "jack"],
    ["\x1b[31mred\x1b]0;title\x07", "31mred 0 title"],
    ["\u202egnp\u2066.exe\u200b\u200d\ufeff\u{e0041}", "gnp.exe"],
    ["\u3164\u2800\u200b", undefined],
    ["   ", undefined],
    ["jack), eve (", "jack eve"],
    ["jack（x）[UNVERIFIED]", "jack x UNVERIFIED"],
    ['run `rm`; "now"', "run rm now"],
    [`a${"\u0301".repeat(50)}`, "á\u0301\u0301"],
    ["x".repeat(100), `${"x".repeat(23)}…`],
  ];
  for (const [text, name] of names) expect([text, safeName(text)]).toEqual([text, name]);
  for (const other of [undefined, null, 5, {}, ["a"]]) expect(safeName(other)).toBeUndefined();
});

Deno.test("a name that looks like a key is none", () => {
  const { pubkey } = testKey();
  const npub = npubEncode(pubkey);
  for (
    const text of [
      npub,
      `${npub.slice(0, 12)}…${npub.slice(-6)}`,
      `jack (${npub})`,
      "NPUB1abc",
      "n\u200bpub1abc",
      "n p u b 1 abc",
      "ｎｐｕｂ1abc",
      "nprofile1abc",
      pubkey,
      pubkey.slice(0, 8),
      pubkey.slice(0, 12).toUpperCase(),
    ]
  ) expect([text, safeName(text)]).toEqual([text, undefined]);
  expect(safeName("Footnote 1")).toBe("Footnote 1");
});

Deno.test("a profile: `name`, else the display name; anything malformed is none", () => {
  const key = testKey();
  const read = (content: Record<string, unknown> | string) => parseProfile(profileEvent(key, content));
  expect(read({ name: "ann", display_name: "Ann ✨" })).toEqual({ name: "ann" });
  expect(read({ name: " ", display_name: "Ann" })).toEqual({ name: "Ann" });
  expect(read({ name: 7, displayName: "Ann" })).toEqual({ name: "Ann" });
  expect(read({ about: "no name" })).toEqual({});
  for (
    const content of ["", "{", "null", "[]", '"ann"', '{"name":"ann","website":["x"]}', `{"a":"${"x".repeat(40_000)}"}`]
  ) {
    expect(read(content)).toBeUndefined();
  }
  expect(parseProfile(key.sign({ kind: 1, content: '{"name":"ann"}' }))).toBeUndefined();
});
