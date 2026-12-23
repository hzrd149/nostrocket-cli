/** `nostrocket skill …`: the bundled instructions that teach an agent to use this command. */
import { Command } from "@cliffy/command";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { dirname, join, resolve } from "@std/path";
import { output } from "../output.ts";
import { CliError } from "../rpc/errors.ts";
import { VERSION } from "../version.ts";

/** Beside the code wherever that is: a checkout, the compiled binary's files, the Nix store or the JSR registry. */
const SKILL = new URL("../../skills/nostrocket/SKILL.md", import.meta.url);

/** The bundled skill. */
export async function readSkill(url: URL = SKILL): Promise<string> {
  if (url.protocol === "file:") return await Deno.readTextFile(url);
  const response = await fetch(url).catch((error) => {
    throw new CliError("INTERNAL", `Cannot load the skill: ${error.message}`, "This installation reads it online.");
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new CliError("INTERNAL", `Cannot load the skill: ${url} answered ${response.status}`);
  }
  return await response.text();
}

const digest = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));

async function readIfThere(path: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/** What an installation did, or with a dry run would do. */
export interface SkillInstall {
  path: string;
  state: "installed" | "updated" | "unchanged";
  dryRun?: true;
}

/** Records what was installed, so that a later version can tell an old copy from an edited one. */
const RECORD = ".nostrocket-skill.json";

/** Put the skill in `<directory>/nostrocket/SKILL.md`. A file somebody edited is left alone unless `force`. */
export async function installSkill(
  directory: string,
  { force = false, dryRun = false }: { force?: boolean; dryRun?: boolean } = {},
): Promise<SkillInstall> {
  const text = await readSkill();
  const path = join(resolve(directory), "nostrocket", "SKILL.md");
  const record = join(dirname(path), RECORD);
  const present = await readIfThere(path);
  if (present !== undefined && present !== text && !force) {
    const known = await readIfThere(record);
    if (known === undefined || !known.includes(`"${digest(present)}"`)) {
      throw new CliError("CONFLICT", `${path} was changed since it was installed`, "Replace it with --force.", {
        path,
      });
    }
  }
  const state = present === undefined ? "installed" : present === text ? "unchanged" : "updated";
  if (dryRun) return { path, state, dryRun };
  if (state !== "unchanged") {
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, text);
  }
  await Deno.writeTextFile(record, JSON.stringify({ version: VERSION, sha256: digest(text) }) + "\n");
  return { path, state };
}

function defaultDirectory(): string {
  const home = Deno.env.get("HOME");
  if (!home) throw new CliError("BAD_REQUEST", "HOME is not set", "Name the directory with --dir.");
  return join(home, ".claude", "skills");
}

/** `nostrocket skill …`. */
export const skillCommand = new Command()
  .description("Teach an AI agent to use this command, with the skill that comes with it. Needs no daemon.")
  .action(function () {
    this.showHelp();
  })
  .command("print", "Print the skill.")
  .action(async (options) => {
    const text = await readSkill();
    output(options, { skill: text }, () => console.log(text.trimEnd()));
  })
  .command("install", "Install the skill, or update it after an upgrade. A copy you edited is kept unless --force.")
  .option("--dir <directory:string>", "Skills directory of the agent (default: ~/.claude/skills).")
  .option("--force", "Replace a copy that was edited.")
  .option("--dry-run", "Say what would be done; write nothing.")
  .example("For Claude Code, in every project", "nostrocket skill install")
  .example("For this project only", "nostrocket skill install --dir .claude/skills")
  .example("For another agent", "nostrocket skill install --dir ~/.codex/skills")
  .action(async (options) => {
    const { dir, force, dryRun } = options;
    output(options, await installSkill(dir ?? defaultDirectory(), { force, dryRun }), ({ path, state }) => {
      console.log(dryRun ? `DRY RUN: would be ${state}: ${path}` : `${state}: ${path}`);
    });
  });
