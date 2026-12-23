import { ProtocolError } from "../protocol/types.ts";
import { redact } from "../redact.ts";

/** Stable error codes shared by the daemon and the CLI. */
export type ErrorCode =
  | "BAD_REQUEST"
  | "UNKNOWN_METHOD"
  | "NO_SIGNER"
  | "NOT_READY"
  | "NOT_FOUND"
  /** The rocket exists, but names no problem, so there is no tree to look at: neither spelling nor refreshing helps. */
  | "ROCKET_HAS_NO_TREE"
  | "AMBIGUOUS"
  | "PERMISSION"
  | "SIGNER_EXISTS"
  /** The world is not what the caller assumed: another identity signs, two heads are tied, or a tip moved. */
  | "CONFLICT"
  /** The problem's current status does not allow the requested one. */
  | "INVALID_TRANSITION"
  /** The action needs an explicit `--yes` (`confirm: true`). */
  | "CONFIRM_REQUIRED"
  | "TIMEOUT"
  /** A relay or remote signer refused the request, and retrying will meet the same refusal. */
  | "REFUSED"
  /** No relay answered, so an empty result would be a lie or a write reached nobody. */
  | "RELAYS_UNAVAILABLE"
  /** `update` could not ask GitHub for the latest release, or not get all of it. Nothing was changed. */
  | "GITHUB_UNAVAILABLE"
  /** An event was sent but no configured relay confirmed it. It may or may not be published: look before retrying. */
  | "UNCERTAIN"
  | "DAEMON_UNAVAILABLE"
  | "INTERNAL";

/** An error that crosses the socket intact: a stable code, a message, and an optional next step for the user. */
export class CliError extends Error {
  override name = "CliError";
  constructor(readonly code: ErrorCode, message: string, readonly hint?: string, readonly data?: unknown) {
    super(message);
  }
}

/** Serialized form of a {@link CliError} inside a JSON-RPC error response's `data`. */
export interface ErrorData {
  code: ErrorCode;
  hint?: string;
  details?: unknown;
}

/** JSON-RPC error code used for every application error; the stable code rides in `data.code`. */
export const APP_ERROR = -32000;

/** Convert any thrown value to a {@link CliError}; messages of unexpected errors are masked for secrets. */
export function toCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof ProtocolError) return new CliError(error.code, error.message, error.hint);
  return new CliError("INTERNAL", redact(error instanceof Error ? error.message : String(error)));
}
