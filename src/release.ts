/**
 * The published releases: where they are, what their files are called, and how to put one in place of the running
 * program. `.github/workflows/release.yml` and `install.sh` use the same names; a test compares them.
 */
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { dirname } from "@std/path/dirname";
import { CliError } from "./rpc/errors.ts";

/** Where releases are read from. */
export interface Releases {
  /** Answers with the latest release as the GitHub API describes it. */
  latest: string;
  /** Holds the files of a release, as `<download>/<tag>/<file>`. */
  download: string;
}

/**
 * The project's releases. A constant on purpose: no option, setting or variable changes it, because whoever could set
 * one would choose the program that runs next. The git remote is a `nostr://` URL and says nothing about it either.
 */
export const GITHUB: Releases = {
  latest: "https://api.github.com/repos/hzrd149/nostrocket-cli/releases/latest",
  download: "https://github.com/hzrd149/nostrocket-cli/releases/download",
};

/** The systems a release has an executable for. */
export const TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] as const;

/** The file with the SHA-256 of every executable, in the format of `sha256sum`. */
export const CHECKSUMS = "SHA256SUMS";

/** The name of the executable for a system; undefined when releases have none. */
export function assetFor(
  { os, arch }: { os: string; arch: string } = Deno.build,
): string | undefined {
  const target = `${os}-${arch === "x86_64" ? "x64" : arch === "aarch64" ? "arm64" : arch}`;
  return TARGETS.some((known) => known === target) ? `nostrocket-${target}` : undefined;
}

/** A published release. */
export interface Release {
  tag: string;
  version: string;
  /** The names of its files. */
  files: string[];
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/;

/** Below zero when version `a` is older than `b`. A pre-release is older than its release; two of one are equal. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((version) => {
    const match = VERSION.exec(version);
    if (!match) throw new CliError("INTERNAL", `"${version}" is not a version`);
    return [...match.slice(1, 4).map(Number), match[4] ? 0 : 1];
  });
  return x.map((part, i) => part - y[i]).find((difference) => difference !== 0) ?? 0;
}

const unavailable = (message: string, hint = "Nothing was changed. Check your connection, or try again later.") =>
  new CliError("GITHUB_UNAVAILABLE", message, hint);

/** GET without anything about the user. The caller reads or cancels the body. */
async function get(url: string, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    // GitHub refuses requests without a User-Agent. This one names the program and nothing else.
    response = await fetch(url, { headers: { "User-Agent": "nostrocket" }, signal });
  } catch (error) {
    throw unavailable(`Cannot reach ${new URL(url).host}: ${(error as Error).message}`);
  }
  if (response.ok || response.status === 404) {
    if (new URL(response.url).protocol === new URL(url).protocol) return response;
    await response.body?.cancel();
    throw unavailable(`${new URL(url).host} redirected to an insecure address`);
  }
  await response.body?.cancel();
  const { status, headers } = response;
  if (
    status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")))
  ) {
    const reset = Number(headers.get("x-ratelimit-reset"));
    const when = reset > 0 ? `after ${new Date(reset * 1000).toISOString().replace(/\.\d+Z$/, "Z")}` : "in an hour";
    throw unavailable(
      "GitHub answers no more requests from this network for now",
      `Nothing was changed. Try again ${when}.`,
    );
  }
  throw unavailable(`${new URL(url).host} answered ${status}`);
}

async function text(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw unavailable(`The answer of ${new URL(response.url).host} broke off: ${(error as Error).message}`);
  }
}

/** How long GitHub may stay silent, in ms. */
export const SILENCE = 30_000;

/** The latest release; undefined when there is none yet. */
export async function latestRelease(releases: Releases = GITHUB, silence = SILENCE): Promise<Release | undefined> {
  const response = await get(releases.latest, AbortSignal.timeout(silence));
  const body = await text(response);
  if (response.status === 404) return undefined;
  try {
    const { tag_name: tag, assets } = JSON.parse(body) as { tag_name: string; assets: { name: string }[] };
    const version = tag.replace(/^v/, "");
    if (tag !== `v${version}` || !VERSION.test(version)) throw new Error("not a version tag");
    return { tag, version, files: assets.map(({ name }) => name) };
  } catch {
    throw unavailable("GitHub describes the latest release in a way this version does not understand");
  }
}

/** Options for {@link installRelease}. */
export interface InstallOptions {
  releases?: Releases;
  /** The file to replace, with links resolved. */
  path: string;
  /** The name of the executable to install. */
  asset?: string;
  silence?: number;
}

/**
 * Replace the executable at `path` by the one of `release`. The new one is written beside it, compared with its
 * checksum and started once before it takes the name in one step, so any failure leaves the old one as it was.
 */
export async function installRelease(release: Release, options: InstallOptions): Promise<void> {
  const { releases = GITHUB, path, asset = assetFor(), silence = SILENCE } = options;
  if (!asset) {
    throw new CliError(
      "NOT_FOUND",
      `Releases have no executable for ${Deno.build.os} on ${Deno.build.arch}`,
      "Compile it from a checkout instead: `deno task compile`.",
    );
  }
  for (const file of [asset, CHECKSUMS]) if (!release.files.includes(file)) throw missing(release, file);

  const { mode } = await Deno.stat(path);
  const dir = dirname(path);
  const next = await Deno.makeTempFile({ dir, prefix: ".nostrocket-update-" }).catch((error) => {
    throw new CliError(
      "PERMISSION",
      `Cannot write to ${dir}: ${error.message}`,
      "Nothing was changed. Update as the user who installed it, or install it in a directory of your own.",
    );
  });
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("interrupted"));
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) Deno.addSignalListener(signal, interrupt);
  try {
    const url = (file: string) => `${releases.download}/${release.tag}/${file}`;
    const sums = await get(url(CHECKSUMS), AbortSignal.any([abort.signal, AbortSignal.timeout(silence)]));
    const list = await text(sums);
    if (sums.status === 404) throw missing(release, CHECKSUMS);
    const expected = list.split("\n").map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim()))
      .find((match) => match?.[2] === asset)?.[1];
    if (!expected) throw missing(release, `checksum of ${asset}`);
    const actual = await download(url(asset), next, abort, silence);
    if (actual === undefined) throw missing(release, asset);
    if (actual !== expected) {
      throw new CliError(
        "REFUSED",
        `The downloaded ${asset} does not match its checksum`,
        "Nothing was changed. Try once more; if it happens again, do not install this release, and report it.",
        { expected, actual },
      );
    }
    await Deno.chmod(next, (mode ?? 0o755) & 0o777);
    await assertStarts(next, release.version);
    abort.signal.throwIfAborted();
    await Deno.rename(next, path);
  } catch (error) {
    await Deno.remove(next).catch(() => {});
    if (error instanceof CliError) throw error;
    throw new CliError(
      "INTERNAL",
      `Cannot install ${release.tag}: ${(error as Error).message}`,
      `Nothing was changed. See that the disk of ${dir} has room.`,
    );
  } finally {
    for (const signal of signals) Deno.removeSignalListener(signal, interrupt);
  }
}

const missing = (release: Release, file: string) =>
  new CliError(
    "NOT_FOUND",
    `Release ${release.tag} has no ${file}`,
    "Nothing was changed. The release may be incomplete: try again later, or compile it from a checkout.",
  );

/** Write `url` to `path` and return its SHA-256; undefined when there is no such file. */
async function download(
  url: string,
  path: string,
  abort: AbortController,
  silence: number,
): Promise<string | undefined> {
  // Limits the silence between two pieces, not the whole, which may take long on a slow connection.
  const stop = () => abort.abort(new Error(`nothing arrived for ${silence / 1000} seconds`));
  let timer = setTimeout(stop, silence);
  try {
    const response = await get(url, abort.signal);
    if (response.status === 404 || !response.body) {
      await response.body?.cancel();
      return undefined;
    }
    const hash = sha256.create();
    using file = await Deno.open(path, { write: true });
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read().catch((error) => {
        throw unavailable(`The download broke off: ${error.message}`);
      });
      if (done) break;
      clearTimeout(timer);
      timer = setTimeout(stop, silence);
      hash.update(value);
      for (let written = 0; written < value.length;) written += await file.write(value.subarray(written));
    }
    await file.sync();
    return bytesToHex(hash.digest());
  } finally {
    clearTimeout(timer);
  }
}

/** The checksum shows that it arrived as published, not that this system can run it. */
async function assertStarts(path: string, version: string): Promise<void> {
  let problem: string;
  try {
    const { stdout, stderr } = await new Deno.Command(path, {
      args: ["--version"],
      env: { NO_COLOR: "1" },
      stdin: "null",
      signal: AbortSignal.timeout(60_000),
    }).output();
    const [out, err] = [stdout, stderr].map((bytes) => new TextDecoder().decode(bytes).trim());
    if (out.split(/\s+/).includes(version)) return;
    problem = out || err || "it printed nothing";
  } catch (error) {
    problem = (error as Error).message;
  }
  throw new CliError(
    "REFUSED",
    `Version ${version} does not run on this system: ${problem.slice(0, 300)}`,
    "Nothing was changed. Keep this version, or compile the new one from a checkout, and report it.",
  );
}
