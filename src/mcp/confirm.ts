/** Agreement to one exact action: the code a user's yes is passed on with. */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { CliError } from "../rpc/errors.ts";
import type { DryRunResult } from "../rpc/types.ts";

/** An event without the times that differ with every attempt: its own, and that of the proof a ledger entry carries. */
function timeless({ created_at: _, ...event }: DryRunResult["event"]) {
  const tags = event.tags.map(([name, ...values]) => {
    if (name !== "proof_full") return [name, ...values];
    const { created_at: _, ...proof } = JSON.parse(values[0]);
    return [name, proof];
  });
  return { ...event, tags };
}

/**
 * Names a plan: what would be published, on top of what, and how it was put to the user. Anything that changes one of
 * them gives another code, so nothing has to be remembered between the calls.
 */
export function confirmCode(plan: DryRunResult): string {
  const text = JSON.stringify([timeless(plan.event), plan.summary]);
  return bytesToHex(sha256(new TextEncoder().encode(text))).slice(0, 8);
}

/** Refuse unless `given` is the code of this plan. */
export function assertConfirmed(plan: DryRunResult, given: string | undefined): void {
  const confirm = confirmCode(plan);
  if (given?.trim().toLowerCase() === confirm) return;
  const { summary, rocket, request, note } = plan;
  throw new CliError(
    "CONFIRM_REQUIRED",
    given === undefined ? "The user has to agree to this" : "That is not the code for this action as it stands now",
    "Nothing was published. Show the user the summary. Only once they have agreed to it, repeat the call with this " +
      "confirm code.",
    { summary, rocket, request, ...(note ? { note } : {}), confirm },
  );
}
