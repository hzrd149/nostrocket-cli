import { CliError } from "./errors.ts";
import type { MethodName } from "./methods.ts";
import type { WriteFailure } from "./types.ts";

/** What a method does with the identity of the data directory it runs in. */
export type Effect =
  /** Nothing: it reads, or manages the daemon process. */
  | "none"
  /** Changes who signs, or whom the daemon talks to. */
  | "settings"
  /** Signs and publishes. */
  | Signs;

interface Signs {
  /** Whether running it again could publish twice; the same as the daemon says about a publish nobody confirmed. */
  retry: WriteFailure["retry"];
  /** The command that shows whether it arrived. */
  check: (params: Record<string, unknown>) => string;
}

/** Quote a word for a shell. */
export const word = (value: unknown) =>
  /^[\w:.@/-]+$/.test(`${value}`) ? `${value}` : `'${`${value}`.replace(/'/g, "'\\''")}'`;
/**
 * What somebody typed as a word of a command to suggest; undefined when it cannot stand there, because it would read as
 * an option or end the code span around the command.
 */
export const typed = (text: unknown): string | undefined =>
  typeof text === "string" && text.length <= 200 && !/^\s*(-|$)|[`\p{C}\p{Zl}\p{Zp}]/u.test(text)
    ? word(text)
    : undefined;
const signs = (retry: Signs["retry"], check: Signs["check"]): Signs => ({ retry, check });
const revision = signs("safe", ({ ref }) => `nostrocket problem history ${word(ref)} --refresh`);
const comment = signs("check-first", ({ ref }) => `nostrocket problem comments ${word(ref)} --refresh`);
const rocketState = signs("safe", ({ ref }) => `nostrocket rocket history ${word(ref)} --refresh`);
const list = (retry: Signs["retry"], noun: string) =>
  signs(
    retry,
    ({ rocket }) =>
      `nostrocket ${noun} list ${rocket === undefined ? "--all-trees" : `--rocket ${word(rocket)}`} --refresh`,
  );

/**
 * Every method, so that the type checker asks about a new one. The client refuses and explains by this table, whatever
 * command or tool makes the call. A method missing here (a newer daemon's, say) is taken to sign.
 */
export const EFFECTS: Record<MethodName, Effect> = {
  "daemon.status": "none",
  "daemon.watch": "none",
  "daemon.stop": "none",
  "daemon.source": "none",
  "signer.status": "none",
  "signer.setKey": "settings",
  "signer.connect": "settings",
  "signer.nostrconnect": "settings",
  "signer.logout": "settings",
  "config.get": "none",
  "cache.status": "none",
  "cache.refresh": "none",
  "cache.checkpoint": "settings",
  "cache.backup": "settings",
  "config.set": "settings",
  "config.unset": "settings",
  "profile.names": "none",
  "problem.list": "none",
  "problem.search": "none",
  "problem.tree": "none",
  "problem.show": "none",
  "problem.history": "none",
  "problem.comments": "none",
  "problem.next": "none",
  "problem.context": "none",
  "problem.claims": "none",
  "rocket.discover": "none",
  "rocket.list": "none",
  "rocket.show": "none",
  "rocket.history": "none",
  "rocket.merits": "none",
  "merit.list": "none",
  "merit.show": "none",
  "product.list": "none",
  "auction.list": "none",
  "address.list": "none",
  "watch": "none",
  "problem.create": signs(
    "check-first",
    ({ title }) => `nostrocket problem search ${word(title)} --all-trees --refresh`,
  ),
  "problem.edit": revision,
  "problem.status": revision,
  "problem.move": revision,
  "problem.maintainers": revision,
  "problem.ackClaim": revision,
  "problem.accept": revision,
  "problem.unclaim": signs("check-first", () => "nostrocket claims --refresh"),
  "problem.withdraw": signs(
    "check-first",
    ({ solution }) => `nostrocket problem show ${word(solution)} --refresh --full`,
  ),
  "problem.claim": signs("safe", () => "nostrocket claims --refresh"),
  "problem.solve": signs("check-first", ({ ref }) => `nostrocket problem show ${word(ref)} --refresh`),
  "problem.comment": comment,
  "rocket.create": signs("safe", () => "nostrocket rocket list --refresh"),
  "rocket.edit": rocketState,
  "rocket.editors": rocketState,
  "rocket.applyMerit": signs("safe", ({ ref }) => `nostrocket merit show ${word(ref)} --refresh`),
  "merit.request": list("check-first", "merit"),
  "merit.vote": signs("safe", ({ ref }) => `nostrocket merit show ${word(ref)} --refresh`),
  "product.create": list("check-first", "product"),
  "auction.create": list("check-first", "auction"),
  "address.create": signs("safe", () => "nostrocket address list --all-trees --refresh"),
};

const UNKNOWN: Effect = signs("check-first", () => "nostrocket watch --self --since 10m --once");

export const effectOf = (method: string): Effect =>
  Object.hasOwn(EFFECTS, method) ? EFFECTS[method as MethodName] : UNKNOWN;

/** The daemon went away after it was asked to do this. For a method that signs, nobody knows how far it got. */
export function lostAnswer(method: string, params: unknown): CliError {
  const effect = effectOf(method);
  const asked = (params ?? {}) as Record<string, unknown>;
  if (typeof effect === "string" || asked.dryRun === true) {
    return new CliError(
      "DAEMON_UNAVAILABLE",
      "The daemon closed the connection",
      effect === "settings"
        ? "`nostrocket signer status` and `nostrocket config get` show whether it took effect."
        : "Run the command again: the daemon starts by itself. `nostrocket daemon logs` shows why it stopped.",
    );
  }
  const { retry } = effect;
  const check = effect.check(asked);
  return new CliError(
    "UNCERTAIN",
    "The daemon went away before it answered. The event may or may not be published",
    retry === "safe"
      ? `Run the same command again: it publishes nothing twice. \`${check}\` shows whether it arrived.`
      : `First see whether it arrived: \`${check}\`. If not, run the same command again.`,
    { outcome: "uncertain", retry, check } satisfies WriteFailure,
  );
}
