import { expect } from "@std/expect";
import { Cli } from "../../testing/cli.ts";
import { problemEvent, testKey } from "../../testing/events.ts";
import { LOOSE } from "../../testing/home.ts";
import { TestRelay } from "../../testing/relay.ts";

Deno.test("cache maintenance preserves a live snapshot and restores it offline", LOOSE, async () => {
  await using cli = await Cli.create();
  const event = problemEvent(testKey(), { id: "c".repeat(64) });
  await using relay = TestRelay.start({ events: [event] });
  await cli.json(["config", "set", "relays", relay.url]);
  expect((await cli.json(["cache", "status"])).events).toBe(0);
  const refreshed = await cli.run(["cache", "refresh", "--json"]);
  expect(JSON.parse(refreshed.out)).toMatchObject({ events: 1, freshness: { complete: true } });
  expect((await cli.json(["cache", "checkpoint"])).events).toBe(1);
  expect((await cli.json(["cache", "backup"])).backup).toBe(`${cli.home}/events.db.backup`);
  for (const operation of ["clear", "restore"]) {
    const refused = await cli.run(["cache", operation, "--json"]);
    expect(JSON.parse(refused.err).error.code).toBe("CONFIRM_REQUIRED");
    const busy = await cli.run(["cache", operation, "--yes", "--json"]);
    expect(JSON.parse(busy.err).error.code).toBe("CONFLICT");
  }
  await relay.goOffline();
  await cli.json(["daemon", "stop"]);
  await cli.json(["cache", "clear", "--yes"]);
  expect(await cli.json(["cache", "status"])).toMatchObject({ events: 0, syncedAt: {} });
  await cli.json(["daemon", "stop"]);
  await cli.json(["cache", "restore", "--yes"]);
  expect(await cli.json(["cache", "status"])).toMatchObject({
    events: 1,
    syncedAt: JSON.parse(refreshed.out).syncedAt,
  });
  const offline = await cli.run(["problem", "list", "--offline", "--json"]);
  expect(JSON.parse(offline.out).total).toBe(1);
});
