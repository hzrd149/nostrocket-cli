import { toJson } from "./output.ts";
import { learnNames, npubsIn, withNames } from "./people.ts";
import { type Paths, profileDataDir, type ProjectUse, resolvePaths } from "./paths.ts";
import type { RpcClient } from "./rpc/client.ts";
import { connectDaemon } from "./rpc/connect.ts";
import { CliError } from "./rpc/errors.ts";
import type { ReadOptions } from "./rpc/types.ts";
import { findProject, type ProjectChoice, type ProjectChoices, type ProjectFile } from "./project.ts";
import { cleanLine } from "./redact.ts";
import { VERSION } from "./version.ts";

/** Options every command inherits from the root command. */
export interface GlobalOptions {
  dataDir?: string;
  json?: boolean;
  autostart?: boolean;
}

/** Read the root command's global options from a subcommand's options object. */
export function globals(options: unknown): GlobalOptions {
  const o = (options ?? {}) as Record<string, unknown>;
  const profile = projectProfile(options);
  return {
    dataDir: typeof o.dataDir === "string"
      ? o.dataDir
      : typeof o.profile === "string"
      ? profileDataDir(o.profile)
      : profile === undefined
      ? undefined
      : profileDataDir(profile.value),
    json: o.json === true,
    autostart: o.autostart !== false,
  };
}

/** What the project files in this directory or above set; what they may not set is reported once on stderr. */
export function project(options: unknown): ProjectFile {
  const { rocket, root, profile } = loadProject(options);
  return { rocket: rocket?.value, root: root?.value, profile: profile?.value };
}

let loaded: ProjectChoices | undefined;

/** What the project files set, and which file does. */
export function loadProject(options: unknown): ProjectChoices {
  if (loaded) return loaded;
  const json = (options as { json?: unknown } | undefined)?.json === true;
  const { choices, warnings } = findProject(Deno.cwd());
  for (const warning of warnings) console.error(json ? toJson({ warning }) : `warning: ${cleanLine(warning)}`);
  return loaded = choices;
}

/** The project's profile, unless the options or the environment already say where the data is. */
function projectProfile(options: unknown): ProjectChoice | undefined {
  const o = (options ?? {}) as Record<string, unknown>;
  if (typeof o.dataDir === "string" || typeof o.profile === "string" || Deno.env.get("NOSTROCKET_HOME")) {
    return undefined;
  }
  return loadProject(options).profile;
}

/** What the project files have a say in, for {@link RpcClient} to act on. */
function projectUse(options: unknown): ProjectUse {
  return { rocket: loadProject(options).rocket, profile: projectProfile(options) };
}

/** Paths for the selected data directory. Every connection to a daemon is made with these. */
export function pathsFor(options: unknown): Paths {
  return { ...resolvePaths(globals(options).dataDir), project: projectUse(options) };
}

/** Connect to (or auto-start) the daemon, run `fn`, then close the connection. */
export async function withDaemon<T>(options: unknown, fn: (rpc: RpcClient) => Promise<T>): Promise<T> {
  const g = globals(options);
  const rpc = await connectDaemon(pathsFor(options), { autostart: g.autostart });
  rpc.onProgress = (message) => console.error(g.json ? toJson({ progress: message }) : `… ${cleanLine(message)}`);
  // Those that name somebody wait until it is known who that is.
  const about: string[] = [];
  const warn = (message: string) =>
    console.error(g.json ? toJson({ warning: message }) : `warning: ${cleanLine(withNames(message))}`);
  rpc.onWarning = (message) => void (!g.json && npubsIn(message).length ? about.push(message) : warn(message));
  const stale = await staleWarning(rpc);
  if (stale) rpc.onWarning(stale);
  try {
    return await fn(rpc);
  } catch (error) {
    // Reported when the connection is closed.
    if (!g.json && error instanceof CliError) {
      await learnNames(rpc, [error.message, error.hint, error.data], options as ReadOptions);
    }
    throw error;
  } finally {
    if (about.length) await learnNames(rpc, about, options as ReadOptions);
    about.forEach(warn);
    await rpc.close();
  }
}

/** Why the daemon runs other code than this command (another version, or an older commit); undefined when it does not. */
export async function staleWarning(rpc: Pick<RpcClient, "call">): Promise<string | undefined> {
  try {
    const source = await rpc.call("daemon.source", {});
    if (source.version === VERSION) return source.warning;
    return `the daemon runs v${source.version} but this command is v${VERSION}; run \`nostrocket daemon restart\``;
  } catch (error) {
    // The connection itself failing is the next call's to report.
    return error instanceof CliError && error.code === "UNKNOWN_METHOD"
      ? "the daemon predates this command; run `nostrocket daemon restart`"
      : undefined;
  }
}
