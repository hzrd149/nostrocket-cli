import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ProjectChoice } from "./project.ts";
import { CliError } from "./rpc/errors.ts";

/** Filesystem locations for one CLI identity (one data directory, one daemon). */
export interface Paths {
  /** Root of everything this identity owns; created with mode 0700. */
  dataDir: string;
  /** Unix socket the daemon listens on. */
  socket: string;
  /** Exclusive lock file that elects a single daemon per data directory. */
  lock: string;
  /** Daemon pid, written after the socket is listening. */
  pid: string;
  /** Daemon log (stdout and stderr of a background daemon). */
  log: string;
  /** User configuration (relays, allowed hosts). */
  config: string;
  /** Stored signer, or a pointer to its OS keychain entry; mode 0600. */
  signer: string;
  /** SQLite cache of every event the daemon has verified. */
  database: string;
  /** What the project files have to do with it; see {@link ProjectUse}. */
  project?: ProjectUse;
}

/**
 * What a command draws from project files. They may come with a cloned repository, the local one too, so they never
 * decide who signs.
 */
export interface ProjectUse {
  /** The profile, when nothing but a file selects it. */
  profile?: ProjectChoice;
  /** The default rocket. */
  rocket?: ProjectChoice;
}

// AF_UNIX sun_path is 108 bytes on Linux and 104 on macOS; keep headroom for the NUL terminator.
const MAX_SOCKET_PATH = 100;

function env(name: string): string | undefined {
  try {
    return Deno.env.get(name) || undefined;
  } catch {
    return undefined;
  }
}

/** The default data directory: `NOSTROCKET_HOME`, else `$XDG_DATA_HOME/nostrocket`, else `~/.local/share/nostrocket`. */
export function defaultDataDir(): string {
  const home = env("NOSTROCKET_HOME");
  if (home) return home;
  const xdg = env("XDG_DATA_HOME");
  if (xdg) return `${xdg}/nostrocket`;
  const userHome = env("HOME");
  if (!userHome) throw new Error("Cannot resolve a data directory: set NOSTROCKET_HOME or pass --data-dir");
  return `${userHome}/.local/share/nostrocket`;
}

/**
 * The data directory of a named profile: `nostrocket-<name>` beside the default data directory (so
 * `~/.local/share/nostrocket-bellows`), one identity per profile.
 */
export function profileDataDir(name: string, base: string = defaultDataDir()): string {
  if (!/^[\w.-]{1,64}$/.test(name) || name.startsWith(".")) {
    throw new CliError("BAD_REQUEST", `Invalid profile name "${name}"`, "Use letters, digits, '.', '_' or '-'.");
  }
  const parent = base.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";
  return `${parent === "/" ? "" : parent}/nostrocket-${name}`;
}

function absolute(path: string): string {
  if (path.startsWith("/")) return path.replace(/\/+$/, "") || "/";
  return `${Deno.cwd()}/${path}`.replace(/\/\.\//g, "/").replace(/\/+$/, "");
}

/** Resolve every path for a data directory. A socket path that would overflow `sun_path` moves to the runtime dir. */
export function resolvePaths(dataDir: string = defaultDataDir()): Paths {
  const dir = absolute(dataDir);
  let socket = `${dir}/daemon.sock`;
  if (new TextEncoder().encode(socket).length > MAX_SOCKET_PATH) {
    const runtime = env("XDG_RUNTIME_DIR") ?? "/tmp";
    const hash = bytesToHex(sha256(new TextEncoder().encode(dir))).slice(0, 16);
    socket = `${runtime}/nostrocket-${hash}/daemon.sock`;
  }
  return {
    dataDir: dir,
    socket,
    lock: `${dir}/daemon.lock`,
    pid: `${dir}/daemon.pid`,
    log: `${dir}/daemon.log`,
    config: `${dir}/config.json`,
    signer: `${dir}/signer.json`,
    database: `${dir}/events.db`,
  };
}

/** Create a directory (and parents) readable only by the current user, or make it so. */
export async function ensurePrivateDir(path: string): Promise<void> {
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  if (openToOthers(await ownDirectory(path))) await Deno.chmod(path, 0o700);
}

/** What the daemon alone writes, and what may be there before it first runs. */
const TRACES = ["daemon.lock", "daemon.log", "daemon.pid", "daemon.sock", "events.db", "signer.json"];
const PREPARED = ["config.json", "cursors"];
/** What another command that is starting, or saving a setting, has there for a moment. */
const PASSING = /^(\.probe-.*|config\.json\.[0-9a-f-]{36}\.tmp)$/;

/**
 * Create the directories a daemon needs, or close them to others. For starting a daemon only. Refuses those that others
 * could have prepared, and a folder that holds something else, which a mistyped path would close to whoever shares it.
 */
export async function ensureDirs(paths: Paths): Promise<void> {
  if (await exists(paths.dataDir)) {
    await ownDirectory(paths.dataDir);
    const names = await Array.fromAsync(Deno.readDir(paths.dataDir), ({ name }) => name);
    if (
      !names.some((name) => TRACES.includes(name)) &&
      !names.every((name) => PREPARED.includes(name) || PASSING.test(name))
    ) {
      throw new CliError(
        "BAD_REQUEST",
        `${paths.dataDir} holds other files, and is not a nostrocket data directory`,
        "Nothing was changed. Name a new or empty directory with --data-dir or NOSTROCKET_HOME.",
      );
    }
  }
  await ensurePrivateDir(paths.dataDir);
  if (directoryOf(paths.socket) === paths.dataDir) return;
  await Deno.mkdir(directoryOf(paths.socket), { recursive: true, mode: 0o700 });
  await checkSocketDir(paths);
}

/**
 * Whether there is a socket that only this user's daemon can have made. Throws when somebody else had a hand in it:
 * whoever listens there is sent private keys. Changes nothing.
 */
export async function trustsSocket(paths: Paths): Promise<boolean> {
  const info = await exists(paths.socket);
  if (!info) return false;
  if (directoryOf(paths.socket) !== paths.dataDir) await checkSocketDir(paths);
  else if (((await ownDirectory(paths.dataDir)).mode ?? 0) & 0o022) {
    throw unsafe(paths.dataDir, "other users can write to it");
  }
  ownedByUser(paths.socket, info);
  // A leftover of another kind: the next daemon replaces it.
  return info.isSocket !== false;
}

/** The user's own directory, or their link to one; a link made by somebody else is a trap. */
async function ownDirectory(path: string): Promise<Deno.FileInfo> {
  const link = await Deno.lstat(path);
  ownedByUser(path, link);
  const info = link.isSymlink ? await Deno.stat(path) : link;
  ownedByUser(path, info);
  if (!info.isDirectory) throw unsafe(path, "it is not a directory");
  return info;
}

const directoryOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** A directory for the socket alone may be in `/tmp`, where anybody can create it first. */
async function checkSocketDir(paths: Paths): Promise<void> {
  const path = directoryOf(paths.socket);
  const info = await Deno.lstat(path);
  if (!info.isDirectory) throw unsafe(path, "it is not a directory");
  ownedByUser(path, info);
  if (openToOthers(info)) throw unsafe(path, "other users have access to it");
}

async function exists(path: string): Promise<Deno.FileInfo | undefined> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.NotADirectory) return undefined;
    if (error instanceof Deno.errors.PermissionDenied) throw unsafe(path, "it is closed to you");
    throw error;
  }
}

const openToOthers = ({ mode }: Deno.FileInfo) => mode !== null && (mode & 0o077) !== 0;

function ownedByUser(path: string, { uid }: Deno.FileInfo): void {
  if (uid !== null && uid !== Deno.uid()) throw unsafe(path, "it belongs to another user");
}

const unsafe = (path: string, why: string) =>
  new CliError(
    "PERMISSION",
    `${path} is not safe to use: ${why}`,
    "Nothing was sent. Remove it, close it to others with chmod 700, or choose another place with --data-dir, NOSTROCKET_HOME or XDG_RUNTIME_DIR.",
  );
