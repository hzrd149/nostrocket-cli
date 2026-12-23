/** `nostrocket update`: replace the installed executable by the one of the latest GitHub release. Needs no daemon. */
import { Command } from "@cliffy/command";
import { globals } from "../context.ts";
import { fields, output, toJson } from "../output.ts";
import { compareVersions, type InstallOptions, installRelease, latestRelease } from "../release.ts";
import { CliError } from "../rpc/errors.ts";
import { VERSION } from "../version.ts";

/** How this program was installed. Only a `binary` is ever replaced. */
export type Installation = "binary" | "deno" | "nix" | "source";

/**
 * How the running program was installed. Unless it was compiled, the executable is Deno itself and not ours.
 *
 * @param executable the running executable, with links resolved
 * @param module any module of this program
 */
export function installation(
  executable: string,
  standalone: boolean = Deno.build.standalone,
  module: string = import.meta.url,
): Installation {
  if (standalone) return executable.startsWith("/nix/store/") ? "nix" : "binary";
  if (module.startsWith("file:///nix/store/")) return "nix";
  return module.startsWith("file:") ? "source" : "deno";
}

const RESTART = "Then run `nostrocket daemon restart`.";

/** How to get a newer version of each. */
const UPGRADE: Record<Installation, string> = {
  binary: "Run `nostrocket update` to install it.",
  deno: "Run `deno install --global --force --name nostrocket --allow-read --allow-write --allow-env --allow-net " +
    `--allow-sys --allow-run jsr:@hzrd149/nostrocket-cli\`. ${RESTART}`,
  nix: `Update the flake that provides it, with \`nix flake update\` or \`nix profile upgrade\`. ${RESTART}`,
  source: `Run \`git pull\` in the checkout. ${RESTART}`,
};

/** What `nostrocket update` found or did. */
export interface UpdateReport {
  /** The version of the program that ran the command. */
  version: string;
  /** The version of the latest release; missing when there is none yet. */
  latest?: string;
  /** `ahead` means that the running version is newer than the latest release. */
  state: "unreleased" | "current" | "ahead" | "available" | "updated";
  installation: Installation;
  /** The executable that was replaced. */
  path?: string;
  /** What to do next. */
  hint?: string;
}

/** Options for {@link update}; all but `check` exist for tests. */
export interface UpdateOptions extends Omit<InstallOptions, "path"> {
  /** Only report. */
  check?: boolean;
  version?: string;
  installation?: Installation;
  executable?: string;
  progress?: (message: string) => void;
}

/** Compare with the latest release and, unless `check` is set, install it. Never installs an older version. */
export async function update(options: UpdateOptions = {}): Promise<UpdateReport> {
  const { check = false, version = VERSION, progress = () => {} } = options;
  const path = await Deno.realPath(options.executable ?? Deno.execPath());
  const installed = options.installation ?? installation(path);
  if (!check && installed !== "binary") {
    const from = { deno: "from `deno install`", nix: "from the Nix store", source: "from a checkout" }[installed];
    throw new CliError("REFUSED", `This nostrocket runs ${from}, so it cannot replace itself`, UPGRADE[installed]);
  }
  const release = await latestRelease(options.releases, options.silence);
  const report = { version, latest: release?.version, installation: installed };
  if (!release) return { ...report, state: "unreleased", hint: "No release has been published yet." };
  const order = compareVersions(version, release.version);
  if (order === 0) return { ...report, state: "current" };
  if (order > 0) {
    return {
      ...report,
      state: "ahead",
      hint: "This is newer than the latest release. To go back to an older version, install that one by hand.",
    };
  }
  if (check) return { ...report, state: "available", hint: UPGRADE[installed] };
  progress(`downloading nostrocket ${release.version}`);
  await installRelease(release, { ...options, path });
  return {
    ...report,
    state: "updated",
    path,
    hint: "A running daemon keeps the old code: run `nostrocket daemon restart` for every profile you use. " +
      "If you installed the skill, run `nostrocket skill install` too.",
  };
}

/** `nostrocket update`. */
export const updateCommand = new Command()
  .description(
    "Install the latest release from GitHub in place of this executable, after comparing its checksum. " +
      "Installations with Deno or Nix, and checkouts, are only told how to upgrade.",
  )
  .option("--check", "Only say whether there is a newer release; change nothing.")
  .example("See if there is a newer version", "nostrocket update --check")
  .action(async (options) => {
    const { json } = globals(options);
    const progress = (message: string) => console.error(json ? toJson({ progress: message }) : `… ${message}`);
    output(options, await update({ check: options.check, progress }), (report) => {
      fields([
        ["version", report.version],
        ["latest", report.latest ?? "none"],
        ["state", report.state],
        ["installed at", report.path],
        ["next", report.hint],
      ]);
    });
  });
