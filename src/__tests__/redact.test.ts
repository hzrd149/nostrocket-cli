import { expect } from "@std/expect";
import { nsecEncode } from "applesauce-core/helpers/pointers";
import { hexToBytes } from "@noble/hashes/utils.js";
import { toJson } from "../output.ts";
import { cleanLine, cleanText, redact } from "../redact.ts";
import { generateKey } from "../signer.ts";

Deno.test("redact masks every credential form and any known secret", () => {
  const nsec = nsecEncode(hexToBytes(generateKey()));
  const text = redact(`${nsec} bunker://abc?relay=wss://r&secret=hush nbunksec1qqq said s3cret`, ["s3cret", undefined]);
  expect(text).toBe("nsec1… bunker://… nbunksec1… said …");
});

Deno.test("untrusted text cannot drive a terminal", () => {
  const evil = "a\x1b[2J\x9b31m\u202eb\r\nc\td\x07";
  expect(cleanLine(evil)).toBe("a[2J31mb c d");
  expect(cleanText(evil)).toBe("a[2J31mb\nc\td");
  expect(toJson({ x: "\x9b\x1b" })).toBe('{"x":"\\u009b\\u001b"}');
  expect(JSON.parse(toJson({ x: evil }))).toEqual({ x: evil });
});
