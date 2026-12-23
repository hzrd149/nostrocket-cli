import { expect } from "@std/expect";
import type { Filter } from "applesauce-core/helpers/filter";
import { testKey } from "../events.ts";
import { TestRelay } from "../relay.ts";

/** A raw socket, so the relay is tested without the library it exists to test. */
async function dial(url: string) {
  const socket = new WebSocket(url);
  const inbox: unknown[][] = [];
  let wake = () => {};
  socket.onmessage = (message) => {
    inbox.push(JSON.parse(message.data));
    wake();
  };
  const closed = new Promise<void>((resolve) => socket.onclose = () => resolve());
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("refused"));
  });
  const next = async (): Promise<unknown[]> => {
    while (!inbox.length) await new Promise<void>((resolve) => wake = resolve);
    return inbox.shift()!;
  };
  return {
    closed,
    inbox,
    next,
    send: (...message: unknown[]) => socket.send(JSON.stringify(message)),
    async query(...filters: Filter[]): Promise<string[]> {
      socket.send(JSON.stringify(["REQ", "q", ...filters]));
      const ids: string[] = [];
      for (;;) {
        const [verb, , event] = await next();
        if (verb === "EOSE") break;
        ids.push((event as { id: string }).id);
      }
      socket.send(JSON.stringify(["CLOSE", "q"]));
      return ids;
    },
    async close() {
      socket.close();
      await closed;
    },
  };
}

Deno.test("the test relay answers filters by kind, author, tag, time and limit, newest first", async () => {
  await using relay = TestRelay.start();
  const alice = testKey(), bob = testKey();
  const a = alice.sign({ kind: 1, created_at: 100, tags: [["t", "x"]] });
  const b = bob.sign({ kind: 1, created_at: 200, tags: [["t", "y"]] });
  const c = alice.sign({ kind: 2, created_at: 300 });
  for (const event of [a, b, c]) relay.add(event);
  const client = await dial(relay.url);
  expect(await client.query({})).toEqual([c.id, b.id, a.id]);
  expect(await client.query({ limit: 1 })).toEqual([c.id]);
  expect(await client.query({ kinds: [1], authors: [alice.pubkey] })).toEqual([a.id]);
  expect(await client.query({ "#t": ["x", "z"] })).toEqual([a.id]);
  expect(await client.query({ since: 200, until: 200 })).toEqual([b.id]);
  expect(await client.query({ ids: [a.id] }, { kinds: [2] })).toEqual([c.id, a.id]);
  await client.close();
});

Deno.test("the test relay verifies, reports duplicates, rejects on demand and feeds live subscriptions", async () => {
  await using relay = TestRelay.start();
  const event = testKey().sign({ kind: 1 });
  const client = await dial(relay.url);
  client.send("REQ", "live", { kinds: [1] });
  expect(await client.next()).toEqual(["EOSE", "live"]);
  client.send("EVENT", event);
  expect((await client.next()).slice(0, 2)).toEqual(["EVENT", "live"]);
  expect(await client.next()).toEqual(["OK", event.id, true, ""]);
  client.send("EVENT", event);
  expect((await client.next())[3]).toMatch(/^duplicate:/);
  client.send("EVENT", { ...event, content: "forged" });
  expect((await client.next())[2]).toBe(false);
  relay.reject = "blocked: no";
  client.send("EVENT", testKey().sign({ kind: 1 }));
  expect((await client.next()).slice(2)).toEqual([false, "blocked: no"]);
  expect(relay.events.map((e) => e.id)).toEqual([event.id]);
  expect(relay.published.length).toBe(4);
  relay.closeSubscriptions("error: bye");
  expect(await client.next()).toEqual(["CLOSED", "live", "error: bye"]);
  await client.close();
});

Deno.test("the test relay can keep only the newest version per address", async () => {
  const key = testKey();
  const versions = [1, 3, 2].map((created_at) => key.sign({ kind: 31971, created_at, tags: [["d", "x"]] }));
  await using all = TestRelay.start({ events: versions });
  await using newest = TestRelay.start({ events: versions, newestOnly: true });
  expect(all.events.length).toBe(3);
  expect(newest.events.map((e) => e.created_at)).toEqual([3]);
});

Deno.test("the test relay hangs, goes offline and comes back on the same port", async () => {
  await using relay = TestRelay.start();
  relay.hang = "all";
  const client = await dial(relay.url);
  client.send("REQ", "q", {});
  client.send("EVENT", testKey().sign({ kind: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(client.inbox).toEqual([]);
  await relay.goOffline();
  await client.closed;
  await expect(dial(relay.url)).rejects.toThrow("refused");
  relay.hang = undefined;
  relay.goOnline();
  const again = await dial(relay.url);
  expect(await again.query({})).toEqual([]);
  await again.close();
});
