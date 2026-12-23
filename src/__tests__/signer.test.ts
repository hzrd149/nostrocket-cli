import { expect } from "@std/expect";
import { nsecEncode } from "applesauce-core/helpers/pointers";
import { hexToBytes } from "@noble/hashes/utils.js";
import { profileDataDir, resolvePaths } from "../paths.ts";
import { expectedSigner, fingerprint, generateKey, parseSecretKey, pubkeyOf } from "../signer.ts";

Deno.test("parseSecretKey accepts nsec and hex and rejects garbage without quoting it", () => {
  const hex = generateKey();
  expect(parseSecretKey(hex)).toBe(hex);
  expect(parseSecretKey(hex.toUpperCase())).toBe(hex);
  expect(parseSecretKey(` ${nsecEncode(hexToBytes(hex))}\n`)).toBe(hex);
  for (const bad of ["nope", "", "0".repeat(64), hex.slice(1), `${nsecEncode(hexToBytes(hex))}q`]) {
    expect(() => parseSecretKey(bad)).toThrow(/^Not a valid nsec or hex private key$/);
  }
});

Deno.test("NOSTROCKET_KEY is reduced to something that is not a key before it can cross the socket", () => {
  const hex = generateKey();
  const nsec = nsecEncode(hexToBytes(hex));
  expect(expectedSigner(hex)).toEqual({ pubkey: pubkeyOf(hex) });
  expect(expectedSigner(nsec)).toEqual({ pubkey: pubkeyOf(hex) });
  const uri = `bunker://${pubkeyOf(hex)}?relay=wss%3A%2F%2Fr.example&secret=hush`;
  expect(expectedSigner(uri)).toEqual({ credential: fingerprint(uri) });
  expect(JSON.stringify(expectedSigner(uri))).not.toContain("hush");
  // The same remote signer with another secret may be another user.
  expect(expectedSigner(uri + "2")).not.toEqual(expectedSigner(uri));
  expect(expectedSigner("typo")).toEqual({ invalid: true });
});

Deno.test("profileDataDir puts nostrocket-<name> beside the default data directory", () => {
  expect(profileDataDir("bellows", "/x/nostrocket")).toBe("/x/nostrocket-bellows");
  expect(profileDataDir("a.b_c", "/x/nostrocket/")).toBe("/x/nostrocket-a.b_c");
  expect(() => profileDataDir("../x", "/x/nostrocket")).toThrow("Invalid profile name");
});

Deno.test("a data directory too long for a Unix socket moves only the socket", () => {
  const paths = resolvePaths(`/tmp/${"x".repeat(120)}`);
  expect(paths.socket.length).toBeLessThan(100);
  expect(paths.signer.startsWith(paths.dataDir)).toBe(true);
});
