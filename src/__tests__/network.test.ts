import { expect } from "@std/expect";
import { parseHosts } from "../config.ts";
import { allowsRelay } from "../network.ts";

Deno.test("relay URLs from events may only name public hosts", () => {
  for (const url of ["wss://nos.lol", "wss://relay.example:7777/path", "wss://8.8.8.8", "wss://[2606:4700::1111]"]) {
    expect([url, allowsRelay(url)]).toEqual([url, true]);
  }
  for (
    const url of [
      "wss://localhost:10547",
      "wss://LOCALHOST.",
      "wss://a.localhost",
      "wss://nas",
      "wss://nas.local",
      "wss://x.internal",
      "wss://router.lan",
      "wss://127.0.0.1",
      "wss://2130706433", // 127.0.0.1 as an integer
      "wss://0x7f.1",
      "wss://0.0.0.0",
      "wss://10.1.2.3",
      "wss://172.16.0.1",
      "wss://192.168.1.20:4869",
      "wss://169.254.169.254",
      "wss://100.64.0.1",
      "wss://192.0.0.8",
      "wss://192.0.2.1",
      "wss://[::1]",
      "wss://[::]",
      "wss://[::ffff:127.0.0.1]",
      "wss://[fd00::1]",
      "wss://[fe80::1]",
      "wss://[64:ff9b::7f00:1]",
      "wss://user:pass@nos.lol",
      "ws://relay.example",
      "https://nos.lol",
      "file:///etc/passwd",
      "nonsense",
      "",
      undefined,
      42,
    ]
  ) expect([url, allowsRelay(url)]).toEqual([url, false]);
});

Deno.test("allow-hosts admits the listed hosts and nothing else", () => {
  const hosts = parseHosts(["localhost,192.168.1.20", "[FD00::1]:80"]);
  const urls = ["ws://localhost:1", "ws://[fd00::1]", "wss://localhost", "ws://192.168.1.21", "wss://nos.lol"];
  expect(urls.filter((url) => allowsRelay(url, hosts))).toEqual([
    "ws://localhost:1",
    "ws://[fd00::1]",
    "wss://localhost",
    "wss://nos.lol",
  ]);
});
