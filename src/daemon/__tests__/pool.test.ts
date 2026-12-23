import { expect } from "@std/expect";
import { testKey } from "../../testing/events.ts";
import { TestRelay } from "../../testing/relay.ts";
import { createPool } from "../pool.ts";

const options = { sanitizeOps: false, sanitizeResources: false };

async function until(condition: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the test condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

Deno.test("a subscription survives a relay that closes cleanly and comes back", options, async () => {
  await using relay = TestRelay.start();
  const pool = createPool();
  const seen: string[] = [];
  const sub = pool.subscription([relay.url], [{ kinds: [1] }]).subscribe((event) => seen.push(event.id));
  await until(() => relay.requests.length === 1);
  await relay.goOffline();
  const missed = testKey().sign({ kind: 1 });
  relay.add(missed);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  relay.goOnline();
  await until(() => seen.includes(missed.id));
  const live = testKey().sign({ kind: 1 });
  relay.add(live);
  await until(() => seen.includes(live.id));
  sub.unsubscribe();
  pool.close();
});

Deno.test("an unused connection is closed and stays closed", options, async () => {
  await using relay = TestRelay.start();
  const pool = createPool();
  pool.relay(relay.url).keepAlive = 50;
  const sub = pool.subscription([relay.url], [{ kinds: [1] }]).subscribe();
  await until(() => relay.connections === 1);
  sub.unsubscribe();
  await until(() => relay.connections === 0);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  expect([relay.connections, relay.requests.length]).toEqual([0, 1]);
  pool.close();
});
