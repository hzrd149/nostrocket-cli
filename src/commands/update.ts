import { Command } from "@cliffy/command";
import { CliError } from "../rpc/errors.ts";

// Placeholder until a release repository exists; applesauce-concord's `cli/src/commands/update.ts` is the reference.
/** `nostrocket update`. */
export const updateCommand = new Command()
  .description("Update nostrocket (not available until a release repository is configured).")
  .action(() => {
    throw new CliError("REFUSED", "Updates are not available until a release repository is configured");
  });
