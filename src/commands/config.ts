import { Command } from "@cliffy/command";
import { CONFIG_KEYS } from "../config.ts";
import { withDaemon } from "../context.ts";
import { fields, output } from "../output.ts";
import type { ConfigDto } from "../rpc/types.ts";

function renderConfig(config: ConfigDto): void {
  const list = (values: string[], none: string) => values.length ? values.join(", ") : none;
  fields([
    ["relays", `${list(config.relays, "(none)")}${config.configured.includes("relays") ? "" : " (default)"}`],
    ["extra-relays", list(config.extraRelays, "(none)")],
    ["allow-hosts", list(config.allowHosts, "(none: local and private hosts named by events are refused)")],
  ]);
}

const keys = Object.keys(CONFIG_KEYS).join(", ");
const show = (options: unknown) =>
  withDaemon(options, async (rpc) => output(options, await rpc.call("config.get", {}), renderConfig));

/** `nostrocket config …`. */
export const configCommand = new Command()
  .description(`Read or change settings (${keys}).`)
  .action((options) => show(options))
  .command("get", "Show all settings.")
  .action((options) => show(options))
  .command("set <key:string> <values...:string>", `Set a setting (${keys}); repeat values or separate with commas.`)
  .action((options, key, ...values) =>
    withDaemon(options, async (rpc) => output(options, await rpc.call("config.set", { key, values }), renderConfig))
  )
  .command("unset <key:string>", "Reset a setting to its default.")
  .action((options, key) =>
    withDaemon(options, async (rpc) => output(options, await rpc.call("config.unset", { key }), renderConfig))
  );
