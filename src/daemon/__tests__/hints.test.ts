import { bytesToHex } from "@noble/hashes/utils.js";
import { expect } from "@std/expect";
import { EMPTY, firstValueFrom, timeout } from "rxjs";
import { problemEvent, rocketEvent, testKey } from "../../testing/events.ts";
import { eventually, LOOSE, TestHome } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";
import { filterHints } from "../hints.ts";
import { createPool } from "../pool.ts";

const NAMES: Record<string, string[]> = {
  "relay.example": ["8.8.8.8", "2606:4700::1111"],
  "127.0.0.1.nip.example": ["127.0.0.1"],
  "mixed.example": ["8.8.8.8", "10.0.0.1"],
  "mapped.example": ["::ffff:192.168.1.1"],
  "link.example": ["fe80::1%eth0"],
  "assigned.example": ["192.0.0.8"],
  "empty.example": [],
};
const lookup = async (host: string) => {
  if (!NAMES[host]) throw new Error("ENOTFOUND");
  return NAMES[host];
};

/** A local service that is no relay: what is sent to it, and how many connections it got. */
function plainService() {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const received: Uint8Array[] = [];
  const seen = { port: listener.addr.port, connections: 0, received };
  const serving = (async () => {
    for await (const conn of listener) {
      seen.connections++;
      const bytes = new Uint8Array(4096);
      const read = await conn.read(bytes).catch(() => null);
      if (read) received.push(bytes.slice(0, read));
      await conn.write(new TextEncoder().encode("HTTP/1.1 400 Bad Request\r\n\r\n")).catch(() => {});
      conn.close();
    }
  })();
  return Object.assign(seen, {
    async [Symbol.asyncDispose]() {
      listener.close();
      await serving.catch(() => {});
    },
  });
}

Deno.test("a relay named by an event needs TLS and a name with only public addresses", async () => {
  const hints = [...Object.keys(NAMES), "unknown.example"].map((host) => `wss://${host}`);
  expect((await filterHints([...hints, "ws://relay.example"], {}, lookup)).allowed).toEqual(["wss://relay.example"]);
  // Hosts the user allowed need neither, and what is configured is dialed anyway.
  const config = { relays: ["ws://nas.lan"], allowHosts: ["mixed.example", "localhost"] };
  expect(
    await filterHints(["ws://mixed.example", "ws://localhost:1", "ws://nas.lan/", "ws://nas.lan:81"], config, lookup),
  )
    .toEqual({ allowed: ["ws://mixed.example", "ws://localhost:1", "ws://nas.lan/"], refused: ["ws://nas.lan:81"] });
});

Deno.test("a service that a wss:// URL leads to by surprise gets no HTTP request", LOOSE, async () => {
  await using service = plainService();
  const pool = createPool();
  const asked = pool.relay(`wss://127.0.0.1:${service.port}`).req({ kinds: [1] });
  await firstValueFrom(asked.pipe(timeout({ first: 1_500, with: () => EMPTY })), { defaultValue: null }).catch(
    () => {},
  );
  await eventually(() => service.received.length > 0, "the TLS hello");
  pool.close();
  for (const bytes of service.received) {
    // The start of a TLS handshake record.
    expect(bytes[0]).toBe(0x16);
    expect(new TextDecoder("latin1").decode(bytes)).not.toMatch(/GET \/|upgrade:|host:/i);
  }
});

Deno.test(
  "a hint whose name leads to a private host is not dialed by reads, publishes or relay lists",
  LOOSE,
  async () => {
    await using service = plainService();
    const hint = `wss://127.0.0.1.nip.example:${service.port}`;
    const owner = testKey(), author = testKey();
    const id = "a".repeat(64);
    const list = (key: typeof owner) => key.sign({ kind: 10002, tags: [["r", hint]] });
    await using relay = TestRelay.start({
      events: [
        rocketEvent(owner, { name: "Bait", tags: [["problem", `31971:${owner.pubkey}:${id}`, hint]] }),
        problemEvent(owner, { id, title: "Bait" }),
        list(owner),
        list(author),
      ],
    });
    const asked: string[] = [];
    await using home = await TestHome.create([relay], {
      key: bytesToHex(author.secret),
      lookup: async (host) => {
        asked.push(host);
        return await lookup(host);
      },
    });
    await home.call("rocket.list", {});
    await eventually(() => asked.length > 0, "the lookup");
    const comment = { ref: id, text: "Hi" };
    const { result } = await home.call("problem.comment", { ...comment, dryRun: true });
    expect(result).toMatchObject({ refused: [`${hint}/`] });
    await home.call("problem.comment", comment);
    expect(relay.published.length).toBe(1);
    expect(await home.session.filterHints([hint])).toEqual({ allowed: [], refused: [hint] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(service.connections).toBe(0);
  },
);
