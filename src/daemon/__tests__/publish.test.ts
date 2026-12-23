import { expect } from "@std/expect";
import type { RelayResult } from "../../rpc/types.ts";
import { testKey } from "../../testing/events.ts";
import { eventually } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";
import { createPool } from "../pool.ts";
import { publishEvent } from "../publish.ts";

// Closed sockets and their timers outlive a test by a few ms, which Deno's leak checks would report.
const options = { sanitizeOps: false, sanitizeResources: false };
const reasons = (results: RelayResult[]) => results.map((r) => r.ok ? "ok" : r.reason);

Deno.test("publish reports each relay's answer, in order, and keeps the grace period short", options, async () => {
  await using good = TestRelay.start();
  await using refusing = TestRelay.start();
  await using silent = TestRelay.start();
  await using offline = TestRelay.start();
  refusing.reject = "blocked: not here";
  silent.hang = "publish";
  await offline.goOffline();
  const pool = createPool();
  const event = testKey().sign({ kind: 1 });
  const started = Date.now();
  const relays = [good.url, refusing.url, silent.url, offline.url, `${good.url}/`];
  const results = await publishEvent(pool, relays, event, { grace: 200 });
  expect(reasons(results)).toEqual(["ok", "rejected", "timeout", "unreachable"]);
  expect(results[1].message).toBe("blocked: not here");
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(good.published.length).toBe(1);
  pool.close();
});

Deno.test(
  "zero accepts is an error: REFUSED when all said no, UNCERTAIN when one was silent, else RELAYS_UNAVAILABLE",
  options,
  async () => {
    await using refusing = TestRelay.start();
    await using silent = TestRelay.start();
    await using offline = TestRelay.start();
    refusing.reject = "auth-required: log in";
    silent.hang = "publish";
    await offline.goOffline();
    const pool = createPool();
    const event = testKey().sign({ kind: 1 });
    const fail = (...relays: string[]) => publishEvent(pool, relays, event, { timeout: 700 }).catch((e) => e);
    const refused = await fail(refusing.url);
    expect(refused.code).toBe("REFUSED");
    expect(refused.data.id).toBe(event.id);
    expect(reasons(refused.data.relays)).toEqual(["auth-required"]);
    const uncertain = await fail(refusing.url, silent.url, offline.url);
    expect(uncertain.code).toBe("UNCERTAIN");
    expect(reasons(uncertain.data.relays)).toEqual(["auth-required", "timeout", "unreachable"]);
    expect(uncertain.hint).toContain("may still have stored it");
    const unavailable = await fail(offline.url);
    expect([unavailable.code, unavailable.hint]).toEqual([
      "RELAYS_UNAVAILABLE",
      expect.stringContaining("Nothing was published"),
    ]);
    pool.close();
  },
);

Deno.test(
  "a relay that receives the event and hangs up may have it, whether or not another accepted",
  options,
  async () => {
    for (const accepted of [false, true]) {
      await using good = TestRelay.start();
      await using dropping = TestRelay.start();
      dropping.hang = "publish";
      const pool = createPool();
      const urls = accepted ? [dropping.url, good.url] : [dropping.url];
      const outcome = publishEvent(pool, urls, testKey().sign({ kind: 1 }), { timeout: 3_000, grace: 1_500 })
        .catch((error) => error);
      await eventually(() => dropping.published.length > 0, "the event");
      await dropping.goOffline();
      const result = await outcome;
      expect(reasons(accepted ? result : result.data.relays)).toEqual(accepted ? ["timeout", "ok"] : ["timeout"]);
      if (!accepted) expect(result.code).toBe("UNCERTAIN");
      pool.close();
    }
  },
);
