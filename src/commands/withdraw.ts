import { runWrite, writeCommand, writeParams } from "./write-shared.ts";

export const unclaim = writeCommand("Give up your unexpired claim by requesting its deletion.")
  .arguments("<problem:string>")
  .option("--claim <event:string>", "Claim event ID or 4+ hex prefix. Required when you have several claims here.")
  .example("Release your claim", "nostrocket problem unclaim 3f2a91c0 --json")
  .action(async (options, ref) => {
    await runWrite(
      options,
      (rpc) => rpc.call("problem.unclaim", { ...writeParams(options), ref, claim: options.claim }),
    );
  });

export const withdraw = writeCommand(
  "Request deletion of your solution by event ID or 4+ hex prefix. This does not change the problem's status.",
)
  .arguments("<solution:string>")
  .example("Preview the request", "nostrocket problem withdraw 77ab01c9 --dry-run --json")
  .action(async (options, solution) => {
    await runWrite(options, (rpc) => rpc.call("problem.withdraw", { ...writeParams(options), solution }));
  });
