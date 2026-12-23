import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Relay, RelayPool } from "applesauce-relay";
import {
  catchError,
  connect,
  defer,
  delay,
  EMPTY,
  endWith,
  filter,
  ignoreElements,
  lastValueFrom,
  map,
  merge,
  type Observable,
  of,
  take,
  takeUntil,
  toArray,
} from "rxjs";
import { CliError } from "../rpc/errors.ts";
import type { RelayResult } from "../rpc/types.ts";

const CHOOSE_RELAYS = "Choose some with `nostrocket config set relays wss://relay.example.com`.";
const REFUSED_HINT = "Nothing was published. The details have each relay's reason. " + CHOOSE_RELAYS;

/** How long one relay has to accept an event. */
export const PUBLISH_TIMEOUT = 10_000;
/** Once a relay has accepted, how much longer the others are waited for. */
export const PUBLISH_GRACE = 3_000;

/** Ends with a value when `source$` completes; for `takeUntil`, which ignores a notifier that only completes. */
const ended = (source$: Observable<unknown>) => source$.pipe(ignoreElements(), endWith(undefined));

/**
 * Send `event` to one relay and describe what is known, the last word last; never errors. As soon as a socket is open
 * the relay may have the event, so until it answers that is a `timeout`, even if it hangs up. A relay that says nothing
 * at all here was never reached.
 */
function publishTo(relay: Relay, event: NostrEvent, timeout: number): Observable<RelayResult> {
  const { url } = relay;
  return defer(() => relay.publish(event, { timeout, retries: { count: 1, delay: 500 }, waitForAuth: false })).pipe(
    map(({ ok, message }): RelayResult =>
      ok
        ? { relay: url, ok, message: message || undefined }
        : { relay: url, ok, reason: "rejected", message: message || undefined }
    ),
    catchError((error: Error) =>
      /^auth-required:/.test(error.message) || error.name === "AuthRequiredError"
        ? of<RelayResult>({ relay: url, ok: false, reason: "auth-required", message: error.message })
        : EMPTY
    ),
    connect((answer$) =>
      merge(
        relay.connected$.pipe(
          filter(Boolean),
          take(1),
          map((): RelayResult => ({ relay: url, ok: false, reason: "timeout" })),
          takeUntil(ended(answer$)),
        ),
        answer$,
      )
    ),
  );
}

/**
 * Publish to every relay and report each one's answer, in the order given. Throws when none accepted: `REFUSED` when
 * every relay said no, `UNCERTAIN` when one may have the event without having said so, else `RELAYS_UNAVAILABLE`. The
 * results are in the error's details either way.
 */
export async function publishEvent(
  pool: RelayPool,
  relays: readonly string[],
  event: NostrEvent,
  { timeout = PUBLISH_TIMEOUT, grace = PUBLISH_GRACE }: { timeout?: number; grace?: number } = {},
): Promise<RelayResult[]> {
  if (!relays.length) throw new CliError("BAD_REQUEST", "No relays to publish to", CHOOSE_RELAYS);
  // `relay()` normalizes URLs, so two spellings of one relay are one publish.
  const targets = [...new Set(relays.map((url) => pool.relay(url)))];
  const answers = await lastValueFrom(
    merge(...targets.map((relay) => publishTo(relay, event, timeout))).pipe(
      // The first acceptance starts the clock for the others.
      connect((shared$) => shared$.pipe(takeUntil(shared$.pipe(filter(({ ok }) => ok), take(1), delay(grace))))),
      toArray(),
    ),
  );
  const results = targets.map((relay) =>
    answers.findLast((answer) => answer.relay === relay.url) ??
      { relay: relay.url, ok: false, reason: "unreachable" as const }
  );
  if (results.some((result) => result.ok)) return results;
  const refused = results.every((result) => result.reason === "rejected" || result.reason === "auth-required");
  const details = { id: event.id, relays: results };
  if (refused) throw new CliError("REFUSED", "Every relay refused the event", REFUSED_HINT, details);
  if (results.some((result) => result.reason === "timeout")) {
    throw new CliError(
      "UNCERTAIN",
      "The event was sent, but no relay confirmed it",
      `A relay that did not answer may still have stored it: look for event ${event.id} before retrying.`,
      details,
    );
  }
  throw new CliError(
    "RELAYS_UNAVAILABLE",
    "No relay could be reached",
    "Nothing was published. Check the connection and `nostrocket config get`, then retry.",
    details,
  );
}
