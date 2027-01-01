import type { EventTemplate, NostrEvent } from "applesauce-core/helpers/event";
import type { RelayPool } from "applesauce-relay";
import { NostrConnectSigner, PrivateKeySigner } from "applesauce-signers";
import { filter, firstValueFrom, merge, takeUntil } from "rxjs";
import {
  ADDRESS_KIND,
  AUCTION_KIND,
  CLAIM_KIND,
  COMMENT_KIND,
  DELETION_KIND,
  MERIT_REQUEST_KIND,
  MERIT_VOTE_KIND,
  PROBLEM_KIND,
  PRODUCT_KIND,
  ROCKET_KIND,
  SOLUTION_KIND,
} from "../protocol/types.ts";
import { aborted$ } from "../reactive.ts";
import { redact } from "../redact.ts";
import { CliError } from "../rpc/errors.ts";
import type { Credential, StoredSigner } from "../signer.ts";

/** A signer able to answer now. */
export type LiveSigner = PrivateKeySigner | NostrConnectSigner;

/** The event kinds this CLI writes, and the only ones it asks a remote signer to sign. */
export const SIGNED_KINDS: readonly number[] = [
  PROBLEM_KIND,
  COMMENT_KIND,
  CLAIM_KIND,
  SOLUTION_KIND,
  DELETION_KIND,
  ROCKET_KIND,
  MERIT_REQUEST_KIND,
  MERIT_VOTE_KIND,
  AUCTION_KIND,
  ADDRESS_KIND,
  PRODUCT_KIND,
];

/** The NIP-46 permissions requested from a remote signer. */
export const PERMISSIONS: string[] = NostrConnectSigner.buildSigningPermissions([...SIGNED_KINDS]);

/** How long a remote signer may take to answer a connection request. */
export const CONNECT_TIMEOUT = 30_000;

/** Called with a URL the user must open to approve a request. It is the remote's text: display it, never open it. */
export type OnAuth = (url: string) => void;

/** Options for a session with a remote signer over the daemon's relays. */
export function remoteOptions(pool: RelayPool, onAuth: OnAuth) {
  return { pool, onAuth: async (url: string) => onAuth(url) };
}

/** Build a signer from its stored form without waiting for the network. */
export async function restoreSigner(stored: StoredSigner, pool: RelayPool, onAuth: OnAuth): Promise<LiveSigner> {
  if (stored.type === "key") return PrivateKeySigner.fromKey(stored.key);
  return await NostrConnectSigner.fromNbunksec(stored.nbunksec, {
    ...remoteOptions(pool, onAuth),
    pubkey: stored.pubkey,
  });
}

/**
 * Connect to the remote signer a bunker URI or nbunksec names and learn its user's pubkey. Errors never repeat the
 * credential, whose secret a parser or the remote may echo.
 *
 * `client` is this end's key towards the bunker. Pass the same one when retrying a bunker URI: the bunker may have
 * accepted an attempt whose answer was lost, and it gives the URI's secret to the first client that uses it.
 */
export async function connectRemote(
  credential: Exclude<Credential, { type: "key" }>,
  pool: RelayPool,
  onAuth: OnAuth,
  signal: AbortSignal = AbortSignal.timeout(CONNECT_TIMEOUT),
  client: PrivateKeySigner = new PrivateKeySigner(),
): Promise<{ signer: NostrConnectSigner; pubkey: string }> {
  let relays: string[], secret: string | undefined;
  try {
    const parsed = credential.type === "bunker"
      ? NostrConnectSigner.parseBunkerURI(credential.value)
      : NostrConnectSigner.parseNbunksec(credential.value);
    relays = parsed.relays;
    secret = parsed.bunkerSecret;
  } catch {
    throw new CliError("BAD_REQUEST", "Not a valid bunker:// URI or nbunksec1… session");
  }
  const options = remoteOptions(pool, onAuth);
  const opened: { signer?: NostrConnectSigner } = {};
  try {
    const connect = async () => {
      let signer: NostrConnectSigner;
      if (credential.type === "nbunksec") {
        // The session already exists, so asking for the pubkey is what proves the remote still honours it.
        signer = opened.signer = await NostrConnectSigner.fromNbunksec(credential.value, options);
      } else {
        const { remote } = NostrConnectSigner.parseBunkerURI(credential.value);
        signer = opened.signer = new NostrConnectSigner({
          ...options,
          relays,
          remote,
          bunkerSecret: secret,
          signer: client,
        });
      }
      await signer.open();
      signal.throwIfAborted();
      // Nothing is sent before a relay is there. A queued request would still go out after this attempt was given up.
      await reachable(pool, relays, signal);
      if (credential.type === "bunker") await signer.connect(secret, PERMISSIONS);
      return { signer, pubkey: await signer.getPublicKey() };
    };
    return await withSignal(connect(), signal);
  } catch (error) {
    await opened.signer?.close().catch(() => {});
    if (error instanceof CliError) throw error;
    throw remoteError(error, [secret, credential.value]);
  }
}

/** Wait until one of the relays is connected; rejects when `signal` aborts first. */
function reachable(pool: RelayPool, relays: readonly string[], signal: AbortSignal): Promise<unknown> {
  const connected = merge(...relays.map((url) => pool.relay(url).connected$)).pipe(filter(Boolean));
  return firstValueFrom(connected.pipe(takeUntil(aborted$(signal))));
}

/** Describe a remote signer's failure: silence is a `TIMEOUT`, an answer is a `REFUSED`. */
export function remoteError(error: unknown, secrets: readonly (string | undefined)[] = []): CliError {
  const message = redact(error instanceof Error ? error.message : String(error), secrets).slice(0, 300);
  if (/did not respond|timeout/i.test(message)) {
    return new CliError(
      "TIMEOUT",
      "The remote signer did not answer in time",
      "Check that the signer app is online and approve the request, then retry.",
    );
  }
  return new CliError("REFUSED", `The remote signer failed: ${message}`, "See `nostrocket signer status`.");
}

/** Sign `template`, and refuse a result that is not exactly that event by `pubkey`. */
export async function signExactly(signer: LiveSigner, pubkey: string, template: EventTemplate): Promise<NostrEvent> {
  // Only the event's own fields: anything else on the object is not the remote signer's business.
  const { kind, created_at, tags, content } = template;
  let event: NostrEvent;
  try {
    event = await signer.signEvent({ kind, created_at, tags, content });
  } catch (error) {
    if (signer instanceof NostrConnectSigner) throw remoteError(error, [signer.bunkerSecret]);
    throw error;
  }
  if (
    event.pubkey !== pubkey || event.kind !== kind || event.created_at !== created_at || event.content !== content ||
    JSON.stringify(event.tags) !== JSON.stringify(tags)
  ) {
    throw new CliError("REFUSED", "The signer returned a different event than the one it was given; nothing was sent");
  }
  return event;
}

/** Settle with `promise`, or reject when `signal` aborts. */
export function withSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  reason = () => new CliError("TIMEOUT", "The remote signer did not answer in time"),
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(reason());
    if (signal.aborted) {
      promise.catch(() => {});
      return onAbort();
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
