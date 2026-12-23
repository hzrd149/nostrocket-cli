import { Command } from "@cliffy/command";
import { pathsFor, withDaemon } from "../context.ts";
import { fields, output, time } from "../output.ts";
import type { CacheStatus } from "../rpc/types.ts";

function render(status: CacheStatus) {
  fields([
    ["database", status.path],
    ["events", `${status.events} / ${status.capacity}`],
    ["oversized versions", status.unread],
    ["unsaved", status.unsaved],
  ]);
  for (const [relay, at] of Object.entries(status.syncedAt)) fields([["last synced", `${time(at)} ${relay}`]]);
}

const status = (options: unknown) =>
  withDaemon(options, async (rpc) => output(options, await rpc.call("cache.status", {}), render));

async function replace(options: { yes?: boolean }, operation: "clear" | "restore") {
  const { replaceCache } = await import("../daemon/cache-files.ts");
  output(
    options,
    await replaceCache(pathsFor(options), operation, options.yes === true),
    ({ path }) => fields([[operation === "clear" ? "cleared" : "restored", path]]),
  );
}

export const cacheCommand = new Command()
  .description("Manage this profile's local event cache.")
  .action(status)
  .command("status", "Show the database path, event count and last relay syncs without requesting events.")
  .action(status)
  .command("refresh", "Ask the configured relays for updates and report how complete the cache is.")
  .action((options) =>
    withDaemon(options, async (rpc) =>
      output(options, await rpc.call("cache.refresh", {}), (result) => {
        render(result);
        fields([["complete", result.freshness.complete]]);
      }))
  )
  .command("checkpoint", "Flush changes to the database and truncate the SQLite write-ahead log.")
  .action((options) =>
    withDaemon(options, async (rpc) => output(options, await rpc.call("cache.checkpoint", {}), render))
  )
  .command("backup", "Save a SQLite snapshot to events.db.backup, replacing this profile's previous backup.")
  .action((options) =>
    withDaemon(
      options,
      async (rpc) => output(options, await rpc.call("cache.backup", {}), ({ backup }) => fields([["backup", backup]])),
    )
  )
  .command("restore", "Replace the cache with this profile's last backup. Stop the daemon first.")
  .option("--yes", "Confirm replacing the current cache.")
  .action((options) => replace(options, "restore"))
  .command("clear", "Remove the local event cache, keeping the backup. Stop the daemon first.")
  .option("--yes", "Confirm clearing the current cache.")
  .action((options) => replace(options, "clear"));
