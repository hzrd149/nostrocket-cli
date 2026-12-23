import { Command } from "@cliffy/command";
import { globals, withDaemon } from "../context.ts";
import { fields, output, show, time } from "../output.ts";
import { learnNames, person } from "../people.ts";
import type { DaemonStatus } from "../rpc/types.ts";

/** Render a daemon status for humans. */
export function renderStatus(status: DaemonStatus): void {
  const { signer } = status;
  fields([
    ["daemon", `running (pid ${status.pid}, v${status.version}), since ${time(status.startedAt)}`],
    ["data dir", status.dataDir],
    [
      "signer",
      signer.type === "none" && signer.state === "none"
        ? "none; reads work, writes need `nostrocket signer login`, `signer connect` or `signer set-key`"
        : `${signer.type} ${signer.state}${
          signer.storage ? ` (${signer.storage === "env" ? "from NOSTROCKET_KEY" : signer.storage})` : ""
        }`,
    ],
    ["npub", signer.npub && person(signer.npub)],
    ["signer error", signer.error],
    ["relays", status.relays.map((relay) => `${relay.url}${relayNote(relay)}`)],
    ["events", status.events],
    ["cache error", status.storeError],
    ["code", sourceLine(status.source)],
  ]);
}

/** `nostrocket status`. */
export const statusCommand = new Command()
  .description("Show the daemon, signer, relays and local cache, starting the daemon if needed.")
  .option("--watch", "Keep running, and print the status again whenever it changes.")
  .example("As JSON", "nostrocket status --json")
  .action(async (options) => {
    if (options.watch) {
      // Loaded only here, so that other commands start without RxJS.
      const { follow$, stream$ } = await import("./follow.ts");
      const { concatMap } = await import("rxjs");
      const { json } = globals(options);
      return await follow$(
        options,
        (rpc) =>
          stream$<DaemonStatus>(rpc, "daemon.watch", {}).pipe(concatMap(async (status) => {
            if (!json) await learnNames(rpc, status);
            return status;
          })),
      ).forEach((message) => {
        if (message.type === "item") output(options, message.item, renderStatus);
      });
    }
    await withDaemon(options, async (rpc) => show(rpc, options, await rpc.call("daemon.status", {}), renderStatus));
  });

function relayNote({ state, error, connected, hint, lookup }: DaemonStatus["relays"][number]): string {
  const notes = [
    error ? `${state}: ${error}` : state ?? (connected ? "connected" : ""),
    hint ? "hint" : "",
    lookup ? "profile lookup" : "",
  ];
  const shown = notes.filter(Boolean).join(", ");
  return shown ? ` (${shown})` : "";
}

function sourceLine(source: DaemonStatus["source"]): string | undefined {
  if (!source?.commit) return undefined;
  const at = `started at ${source.commit.slice(0, 8)}`;
  if (source.state === "stale") return `${at}; STALE, checkout is at ${source.checkout?.slice(0, 8)} (restart it)`;
  return source.state === "current" ? `${at}, current` : `${at}, freshness unknown`;
}
