/**
 * Credentials: parsing keys and NIP-46 credentials, and naming the identity a `NOSTROCKET_KEY` stands for. Commands
 * load this too, so it stays free of `applesauce-signers`; the daemon builds live signers in `daemon/live-signer.ts`.
 */
import { generateSecretKey, getPublicKey, normalizeToSecretKey } from "applesauce-core/helpers/keys";
import { npubEncode } from "applesauce-core/helpers/pointers";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { CliError } from "./rpc/errors.ts";
import type { SignerExpectation } from "./rpc/protocol.ts";

/** Supplies an nsec, hex key, nbunksec session or bunker URI that overrides the stored signer and is never saved. */
export const KEY_ENV = "NOSTROCKET_KEY";

/** A credential as stored in the keychain or in `signer.json` (mode 0600). */
export type StoredSigner =
  | { type: "key"; key: string }
  | {
    type: "bunker";
    nbunksec: string;
    /** The user the remote signer signs as, so a restart needs no answer from it. */
    pubkey: string;
    /** Fingerprints of the credentials this session came from; see {@link fingerprint}. */
    credentials?: string[];
  };

/** What `NOSTROCKET_KEY` or a prompt may hold. */
export type Credential =
  | { type: "key"; key: string }
  | { type: "nbunksec"; value: string }
  | { type: "bunker"; value: string };

/** Recognize a credential by its form; throws `BAD_REQUEST`, never quoting the input. */
export function parseCredential(input: string): Credential {
  const value = input.trim();
  if (value.startsWith("nbunksec1")) return { type: "nbunksec", value };
  if (value.startsWith("bunker://")) return { type: "bunker", value };
  return { type: "key", key: parseSecretKey(value) };
}

/** Normalize an nsec or 64-char hex secret key to hex; throws `BAD_REQUEST`, never quoting the input. */
export function parseSecretKey(input: string): string {
  try {
    const value = input.trim();
    const key = normalizeToSecretKey(/^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : value);
    // Deriving the pubkey also rejects 32 bytes that are not a valid scalar.
    if (key) return getPublicKey(key) && bytesToHex(key);
  } catch {
    // fall through
  }
  throw new CliError("BAD_REQUEST", "Not a valid nsec or hex private key");
}

/** A freshly generated hex secret key. */
export function generateKey(): string {
  return bytesToHex(generateSecretKey());
}

/** The pubkey of a hex secret key. */
export function pubkeyOf(hexKey: string): string {
  return getPublicKey(hexToBytes(hexKey));
}

/** Safe npub encoding (undefined on invalid input). */
export function toNpub(pubkey: string | undefined): string | undefined {
  if (!pubkey) return undefined;
  try {
    return npubEncode(pubkey);
  } catch {
    return undefined;
  }
}

/** A one-way name for a whole credential, compared to tell whether two processes hold the same one. */
export function fingerprint(credential: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(`nostrocket-credential\0${credential.trim()}`)));
}

/**
 * The identity a `NOSTROCKET_KEY` stands for, in a form that may cross the socket.
 *
 * A private key names its pubkey, so any daemon signing as that user matches. A bunker URI or nbunksec does not reveal
 * the user it signs for, and its remote-signer pubkey is no substitute: one remote signer can serve several users,
 * told apart only by the secret. So the check is on the credential itself: only a daemon started with, or connected
 * from, exactly this credential matches. That can refuse a daemon that would have signed as the right user, but never
 * accepts one that would sign as the wrong user.
 */
export function expectedSigner(value: string): SignerExpectation {
  try {
    const credential = parseCredential(value);
    return credential.type === "key"
      ? { pubkey: pubkeyOf(credential.key) }
      : { credential: fingerprint(credential.value) };
  } catch {
    return { invalid: true };
  }
}
