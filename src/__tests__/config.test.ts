import { expect } from "@std/expect";
import { configuredRelays, DEFAULT_RELAYS, describeConfig, parseHosts, parseRelays } from "../config.ts";

Deno.test("parseRelays accepts ws:// and .onion relays beside wss:// ones, normalized and once each", () => {
  const onion = "ws://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion";
  expect(parseRelays([`wss://Relay.example/, ws://192.168.1.20:4869 ${onion}`, "wss://relay.example"])).toEqual([
    "wss://relay.example",
    "ws://192.168.1.20:4869",
    onion,
  ]);
  expect(parseRelays(["wss://relay.example/path"])).toEqual(["wss://relay.example/path"]);
});

Deno.test("parseRelays refuses non-relay schemes, credentials, malformed URLs and an empty list", () => {
  for (const bad of ["https://relay.example", "file:///tmp/relay", "not a url", "wss://u:p@relay.example"]) {
    expect(() => parseRelays([bad])).toThrow("Not a relay URL");
  }
  expect(() => parseRelays([","])).toThrow("at least one relay");
});

Deno.test("parseHosts normalizes hosts like a URL parser and ignores ports and paths", () => {
  expect(parseHosts(["LOCALHOST:10547, http://localhost:24242/ 192.168.1.20", "[FD00::1]:80 ws://nas.lan."])).toEqual([
    "localhost",
    "192.168.1.20",
    "[fd00::1]",
    "nas.lan",
  ]);
  expect(() => parseHosts(["http://"])).toThrow("Not a host");
});

Deno.test("extra relays extend the defaults, and the described config says what was set", () => {
  const config = { extraRelays: ["wss://extra.example", DEFAULT_RELAYS[0]] };
  expect(configuredRelays(config)).toEqual([...DEFAULT_RELAYS, "wss://extra.example"]);
  expect(configuredRelays({ relays: ["wss://only.example"] })).toEqual(["wss://only.example"]);
  expect(describeConfig(config).configured).toEqual(["extra-relays"]);
  expect(describeConfig({}).relays).toEqual([...DEFAULT_RELAYS]);
});
