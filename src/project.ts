import { dirname, join } from "@std/path";
import { cleanLine } from "./redact.ts";

/** The project file's name, looked for in the working directory and every one above it. */
export const PROJECT_FILE = ".nostrocket.json";

/** One user's own settings beside it, or instead of it; meant to stay out of version control. */
export const LOCAL_PROJECT_FILE = ".nostrocket.local.json";

/**
 * Defaults a project may set. A repository can come from anybody, so relays, keys and everything else that decides who
 * is talked to, or as whom beyond the user's own profiles, is not among them.
 */
export interface ProjectFile {
  /** Default for `--rocket`. */
  rocket?: string;
  /** Default for `--root`. */
  root?: string;
  /** Default for `--profile`. */
  profile?: string;
}

const KEYS = ["rocket", "root", "profile"] as const;
const MAX_SIZE = 64_000;

function read(path: string): string | undefined {
  try {
    if (Deno.statSync(path).size > MAX_SIZE) throw new Error("it is too large");
    return Deno.readTextFileSync(path);
  } catch (error) {
    // Not there, or in a directory that may not be read: look further up.
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.NotCapable) return undefined;
    throw error;
  }
}

/** A setting, and the file it comes from. */
export interface ProjectChoice {
  value: string;
  file: string;
}

export type ProjectChoices = { [K in keyof ProjectFile]: ProjectChoice };

interface Parsed {
  choices: ProjectChoices;
  warnings: string[];
}

/** Read one project file; undefined when there is none. Whatever is wrong with it is a warning, never a failure. */
function parse(path: string): Parsed | undefined {
  const choices: ProjectChoices = {};
  const warnings: string[] = [];
  try {
    const text = read(path);
    if (text === undefined) return undefined;
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("it is not an object");
    for (const [key, setting] of Object.entries(value)) {
      const known = KEYS.find((item) => item === key);
      if (!known) {
        warnings.push(`${path}: ignored "${cleanLine(key).slice(0, 40)}"; it may only set ${KEYS.join(", ")}`);
      } else if (typeof setting !== "string" || !setting.trim()) {
        warnings.push(`${path}: ignored "${known}"; it must be text`);
      } else if (known === "profile" && !/^(?!\.)[\w.-]{1,64}$/.test(setting)) {
        warnings.push(`${path}: ignored "profile"; it may only contain letters, digits, ".", "_" and "-"`);
      } else choices[known] = { value: setting, file: path };
    }
    return { choices, warnings };
  } catch (error) {
    return { choices: {}, warnings: [`${path} was ignored: ${cleanLine((error as Error).message)}`] };
  }
}

/** The local file's settings over the shared ones. Another rocket also drops the shared root, which is not in it. */
function merge(shared: ProjectChoices, local: ProjectChoices): ProjectChoices {
  const { root, ...rest } = shared;
  return { ...rest, ...(root && !local.rocket ? { root } : {}), ...local };
}

/** The settings of the nearest directory that has a project file, a local one, or both. */
export function findProject(from: string): Parsed {
  for (let directory = from;; directory = dirname(directory)) {
    const shared = parse(join(directory, PROJECT_FILE));
    const local = parse(join(directory, LOCAL_PROJECT_FILE));
    if (shared || local) {
      return {
        choices: merge(shared?.choices ?? {}, local?.choices ?? {}),
        warnings: [...shared?.warnings ?? [], ...local?.warnings ?? []],
      };
    }
    if (dirname(directory) === directory) return { choices: {}, warnings: [] };
  }
}
