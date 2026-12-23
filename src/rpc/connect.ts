import { fromFileUrl } from "@std/path/from-file-url";
import { ensureDirs, type Paths, trustsSocket } from "../paths.ts";
import { RpcClient } from "./client.ts";
import { CliError } from "./errors.ts";
import type { SignerExpectation } from "./protocol.ts";

/** Permissions granted to a spawned daemon: storage, config, relays, `node:sqlite` and the OS keychain tool. */
export const DAEMON_PERMISSIONS: string[] = [
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-net",
  "--allow-sys",
  "--allow-run",
];

/**
 * Read once at the start: after `nostrocket update` replaced the file, Linux names it "… (deleted)" to a process that
 * still runs the old one, such as an MCP server, which could then start no daemon.
 */
const EXECUTABLE = Deno.execPath();

/** Options for {@link connectDaemon}. */
export interface ConnectOptions {
  /** Spawn a background daemon when none is listening (default true). */
  autostart?: boolean;
  /** Enable library debug logging in a spawned daemon: every trace, or the {@link debugPattern} given. */
  debug?: boolean | string;
  /** How long to wait for a spawned daemon's socket, in ms. */
  timeout?: number;
  /** Entry module to spawn; defaults to the CLI's `main.ts`. */
  entry?: URL;
}

function isNotListening(error: unknown): boolean {
  // A daemon that is shutting down can also reset or refuse mid-handshake.
  return error instanceof Deno.errors.NotFound || error instanceof Deno.errors.ConnectionRefused ||
    error instanceof Deno.errors.ConnectionReset || error instanceof Deno.errors.BrokenPipe;
}

/**
 * Try to connect without spawning; `undefined` when no daemon is listening. Throws `PERMISSION` when another user could
 * be the one listening.
 */
export async function tryConnect(paths: Paths, signer?: SignerExpectation): Promise<RpcClient | undefined> {
  if (!await trustsSocket(paths)) return undefined;
  try {
    return await RpcClient.connect(paths.socket, signer, paths.project);
  } catch (error) {
    if (isNotListening(error)) return undefined;
    throw error;
  }
}

/** The identity this process's `NOSTROCKET_KEY` stands for; loads the key helpers only when it is set. */
async function expectation(): Promise<SignerExpectation> {
  const value = Deno.env.get("NOSTROCKET_KEY");
  return value ? (await import("../signer.ts")).expectedSigner(value) : { stored: true };
}

/**
 * Connect to the data directory's daemon, spawning one in the background if needed. Every client goes through here, so
 * a process with `NOSTROCKET_KEY` never gets a write signed by a daemon that holds another identity, and one without
 * it never by a daemon that was given such a key.
 */
export async function connectDaemon(paths: Paths, options: ConnectOptions = {}): Promise<RpcClient> {
  const signer = await expectation();
  const existing = await tryConnect(paths, signer);
  if (existing) return existing;
  if (options.autostart === false) {
    throw new CliError("DAEMON_UNAVAILABLE", "The daemon is not running", "Start it with `nostrocket daemon start`.");
  }
  const child = await spawnDaemon(paths, options);
  return await waitForDaemon(paths, child, options.timeout ?? 20_000, signer);
}

/** Build the argv that runs the daemon in the foreground for `paths`. */
export function daemonArgs(
  paths: Paths,
  entry: URL,
  compiled: boolean = Deno.build.standalone,
): { args: string[]; cwd: string } {
  const command = ["daemon", "run", "--background", "--data-dir", paths.dataDir];
  // Stay out of the caller's directory, which the daemon would otherwise keep busy.
  if (compiled) return { args: command, cwd: paths.dataDir };
  const isFile = entry.protocol === "file:";
  const module = isFile ? fromFileUrl(entry) : entry.href;
  const args = [
    "run",
    ...DAEMON_PERMISSIONS,
    ...(!isFile ? ["--no-config", "--no-lock"] : []),
    module,
    ...command,
  ];
  // Run local checkouts from the module's folder so Deno discovers the workspace config and import map.
  return { args, cwd: isFile ? fromFileUrl(new URL(".", entry)) : paths.dataDir };
}

// `setsid` detaches the daemon from the terminal's process group so Ctrl-C on the spawning command cannot reach it;
// output goes to the daemon log because a Deno child cannot inherit a file as stdout.
const LAUNCHER = 'log="$1"; shift; ' +
  'if command -v setsid >/dev/null 2>&1; then exec setsid "$@" >>"$log" 2>&1 </dev/null; ' +
  'else exec "$@" >>"$log" 2>&1 </dev/null; fi';

/**
 * The `DEBUG` pattern for `--debug [scope]`: every Applesauce trace by default; a bare word such as `Relay`
 * selects that trace (`applesauce:*Relay*`); anything with `:` or `*` is passed through as a full pattern.
 */
export function debugPattern(debug: true | string): string {
  if (debug === true || debug === "") return "applesauce*";
  return /[:*,\s]/.test(debug) ? debug : `applesauce:*${debug}*`;
}

/** The size at which the next daemon starts a new log. */
export const MAX_LOG = 5 * 1024 * 1024;

/** Make sure of a log that only the user can read, and keep one old one when it has grown large. */
async function rotateLog(path: string): Promise<void> {
  const size = await Deno.stat(path).then((info) => info.size, () => 0);
  if (size > MAX_LOG) await Deno.rename(path, `${path}.1`);
  await Deno.writeTextFile(path, "", { append: true, mode: 0o600 });
  await Deno.chmod(path, 0o600);
}

/** Fail with the directory's name when nothing can be created in it, which the daemon could only tell its log. */
async function assertWritable(dir: string): Promise<void> {
  try {
    await Deno.remove(await Deno.makeTempFile({ dir, prefix: ".probe-" }));
  } catch (error) {
    throw new CliError(
      "PERMISSION",
      `Cannot write to the data directory ${dir}: ${(error as Error).message}`,
      "Make it writable and see that its disk has room, or use another one with --data-dir or NOSTROCKET_HOME.",
    );
  }
}

/** Spawn a detached background daemon; resolves once the process is started (not yet listening). */
export async function spawnDaemon(paths: Paths, options: ConnectOptions = {}): Promise<Deno.ChildProcess> {
  await ensureDirs(paths);
  await assertWritable(paths.dataDir);
  await rotateLog(paths.log);
  const launcher = Deno.env.get("NOSTROCKET_CLI_LAUNCHER");
  const entry = options.entry ?? (launcher ? new URL(launcher) : new URL("../../main.ts", import.meta.url));
  const { args, cwd } = daemonArgs(paths, entry);
  const env: Record<string, string> = {};
  if (options.debug) env.DEBUG = debugPattern(options.debug);
  const child = new Deno.Command("sh", {
    args: ["-c", LAUNCHER, "nostrocket-daemon", paths.log, EXECUTABLE, ...args],
    cwd,
    env,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  child.unref();
  return child;
}

/** Poll the socket until the daemon answers, the process exits, or `timeout` elapses. */
export async function waitForDaemon(
  paths: Paths,
  child: Deno.ChildProcess,
  timeout: number,
  signer?: SignerExpectation,
): Promise<RpcClient> {
  let exited: Deno.CommandStatus | undefined;
  child.status.then((status) => exited = status, () => {});
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const client = await tryConnect(paths, signer);
    if (client) return client;
    // `setsid` may fork and exit 0 immediately; only a failing launcher is fatal.
    if (exited && !exited.success) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new CliError(
    "DAEMON_UNAVAILABLE",
    exited && !exited.success
      ? `The daemon exited with code ${exited.code}`
      : `No daemon answers on ${paths.socket}. An old one may still be ending, or another process holds ${paths.lock}`,
    `See the log: ${paths.log}`,
  );
}
