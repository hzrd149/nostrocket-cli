/**
 * What the working directory says about its project, for the daemon to match with what it knows.
 *
 * The git files are read here rather than by `git`. A checkout is untrusted, and git runs programs that its config
 * names. Reading a few files cannot run anything, needs no git on the PATH and no permission beyond reading. The price
 * is that `include` and `insteadOf` have no effect: such a remote is not recognised, never taken for another one.
 */
import { basename, dirname, join, resolve } from "@std/path";
import type { ProjectChoices } from "./project.ts";
import { repositoryCoordinate, repositoryLocation } from "./repository.ts";
import type { Checkout } from "./rpc/types.ts";

const MAX_SIZE = 1_000_000;
const MAX_REMOTES = 50;

/** A regular file's text; undefined for anything else, such as a pipe that would never end. */
function read(path: string): string | undefined {
  try {
    const { isFile, size } = Deno.statSync(path);
    return isFile && size <= MAX_SIZE ? Deno.readTextFileSync(path) : undefined;
  } catch {
    return undefined;
  }
}

/** The config of the repository around a directory. In linked worktrees and submodules `.git` is a file. */
function gitConfig(from: string): string | undefined {
  for (let directory = from;; directory = dirname(directory)) {
    const dotGit = join(directory, ".git");
    const pointer = /^gitdir: (.+?)\s*$/.exec(read(dotGit) ?? "")?.[1];
    const own = pointer === undefined ? dotGit : resolve(directory, pointer);
    if (read(join(own, "HEAD")) !== undefined) {
      const common = read(join(own, "commondir"))?.trim();
      return read(join(common ? resolve(own, common) : own, "config")) ?? "";
    }
    if (dirname(directory) === directory) return undefined;
  }
}

/** A part of a value: quoted, whose blanks count, escaped, or plain. A comment ends the value. */
const PART = /"((?:[^"\\\n]|\\[^])*)"|(\\[^])|([^"\\\n#;]+)/y;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", b: "\b", "\n": "" };

/** The addresses of a git config's remotes. Not exported: they can contain passwords. */
function remoteAddresses(config: string): string[] {
  const text = config.replace(/\r\n/g, "\n");
  const urls = new Map<string, string[]>();
  let remote: string | undefined;
  let at = 0;
  const next = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match) at = pattern.lastIndex;
    return match;
  };
  while (at < text.length) {
    if (next(/[\s\ufeff]+|[#;].*/y)) continue;
    const section = next(/\[([\w.-]+)(?:[ \t]+"((?:[^"\\\n]|\\.)*)")?\]/y);
    if (section) {
      const [, name, sub] = section;
      remote = name.toLowerCase() === "remote" ? sub?.replace(/\\(.)/g, "$1") : undefined;
      continue;
    }
    const key = next(/([a-z][a-z0-9-]*)[ \t]*(=[ \t]*)?/iy);
    // Git refuses the whole file. What came before is as good as it was.
    if (!key) break;
    if (!key[2]) continue;
    let value = "";
    for (let part = next(PART); part; part = next(PART)) {
      const [, quoted, escaped, plain] = part;
      value += plain ?? (quoted ?? escaped).replace(/\\([^])/g, (_, char) => ESCAPES[char] ?? char);
    }
    next(/.*/y);
    if (remote === undefined || key[1].toLowerCase() !== "url") continue;
    // An empty one takes back those before it.
    urls.set(remote, value.trim() ? [...urls.get(remote) ?? [], value.trim()] : []);
  }
  return [...urls.values()].flat();
}

/** Where a git config's remotes are: `host/path`, or the coordinate a `nostr://` one names. Never credentials. */
export const remotesIn = (config: string): string[] =>
  [...new Set(remoteAddresses(config).flatMap((url) => repositoryCoordinate(url) ?? repositoryLocation(url) ?? []))]
    .slice(0, MAX_REMOTES);

/** Read the checkout around a directory. `project`: what the project files there set. */
export function readCheckout(from: string, { rocket, root }: ProjectChoices): Checkout {
  const file = (rocket ?? root)?.file;
  const config = gitConfig(from);
  return {
    ...(file === undefined ? {} : { project: { file: basename(file), rocket: rocket?.value, root: root?.value } }),
    git: config !== undefined,
    remotes: remotesIn(config ?? ""),
  };
}
