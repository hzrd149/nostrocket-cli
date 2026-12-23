import { expect } from "@std/expect";
import { assetFor, CHECKSUMS, type Releases } from "../../release.ts";
import { Cli } from "../../testing/cli.ts";
import { installation, update, type UpdateOptions } from "../update.ts";

const ASSET = "nostrocket-linux-x64";
const OLD = "the old executable";
const program = (version: string) => `#!/bin/sh\necho "nostrocket ${version}"\n`;

const sha256 = async (text: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toHex();

type Answer = () => Response | Promise<Response>;

/** A local stand-in for GitHub with one release, and an installed executable to replace. */
class Fixture implements AsyncDisposable {
  /** The headers of each request, in order. */
  readonly requests: [string, string][][] = [];
  /** Answers by path; everything else is not found. */
  readonly answers = new Map<string, Answer>();

  private constructor(
    readonly dir: string,
    readonly path: string,
    readonly server: Deno.HttpServer<Deno.NetAddr>,
  ) {}

  static async create(
    { tag = "v0.2.0", content = program("0.2.0"), sum = "", files = [ASSET, CHECKSUMS] }: {
      tag?: string;
      content?: string;
      sum?: string;
      files?: string[];
    } = {},
  ) {
    const dir = await Deno.realPath(await Deno.makeTempDir());
    const path = `${dir}/nostrocket`;
    await Deno.writeTextFile(path, OLD);
    await Deno.chmod(path, 0o750);
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async (request) => {
      fixture.requests.push([...request.headers]);
      const answer = fixture.answers.get(new URL(request.url).pathname);
      return answer ? await answer() : Response.json({ message: "Not Found" }, { status: 404 });
    });
    const fixture: Fixture = new Fixture(dir, path, server);
    const sums = `${"0".repeat(64)}  nostrocket-darwin-x64\n${sum || await sha256(content)}  ${ASSET}\n`;
    fixture.answers.set("/latest", () => Response.json({ tag_name: tag, assets: files.map((name) => ({ name })) }));
    fixture.answers.set(`/download/${tag}/${ASSET}`, () => new Response(content));
    fixture.answers.set(`/download/${tag}/${CHECKSUMS}`, () => new Response(sums));
    return fixture;
  }

  get releases(): Releases {
    const base = `http://127.0.0.1:${this.server.addr.port}`;
    return { latest: `${base}/latest`, download: `${base}/download` };
  }

  update(options: UpdateOptions = {}) {
    return update({
      releases: this.releases,
      executable: this.path,
      installation: "binary",
      version: "0.1.0",
      asset: ASSET,
      ...options,
    });
  }

  /** The update must fail like this and leave everything as it was. */
  async fails(expected: { code: string; message?: unknown; hint?: unknown }, options?: UpdateOptions) {
    await expect(this.update(options)).rejects.toMatchObject(expected);
    await this.unchanged();
  }

  async unchanged() {
    expect(await Deno.readTextFile(this.path)).toBe(OLD);
    expect((await Deno.stat(this.path)).mode! & 0o777).toBe(0o750);
    expect((await Array.fromAsync(Deno.readDir(this.dir))).map(({ name }) => name)).toEqual(["nostrocket"]);
  }

  async [Symbol.asyncDispose]() {
    await this.server.shutdown();
    await Deno.remove(this.dir, { recursive: true });
  }
}

const matching = (text: string) => expect.stringContaining(text);

Deno.test("update replaces the executable, keeps its mode, and leaves nothing else behind", async () => {
  await using fixture = await Fixture.create();
  const progress: string[] = [];
  const report = await fixture.update({ progress: (message) => progress.push(message) });
  expect(report).toEqual({
    version: "0.1.0",
    latest: "0.2.0",
    installation: "binary",
    state: "updated",
    path: fixture.path,
    hint: matching("nostrocket daemon restart"),
  });
  expect(progress).toEqual(["downloading nostrocket 0.2.0"]);
  expect(await Deno.readTextFile(fixture.path)).toBe(program("0.2.0"));
  expect((await Deno.stat(fixture.path)).mode! & 0o777).toBe(0o750);
  expect((await Array.fromAsync(Deno.readDir(fixture.dir))).length).toBe(1);
  // Nothing in a request says who asks.
  expect(fixture.requests.length).toBe(3);
  for (const headers of fixture.requests) {
    expect(headers.filter(([name]) => !name.startsWith("accept") && name !== "host")).toEqual([
      ["user-agent", "nostrocket"],
    ]);
  }
});

Deno.test("update follows a link to the executable and keeps the link", async () => {
  await using fixture = await Fixture.create();
  await using links = await Fixture.create();
  await Deno.remove(links.path);
  await Deno.symlink(fixture.path, links.path);
  expect((await fixture.update({ executable: links.path })).path).toBe(fixture.path);
  expect((await Deno.lstat(links.path)).isSymlink).toBe(true);
  expect(await Deno.readTextFile(fixture.path)).toBe(program("0.2.0"));
});

Deno.test("update --check only reports, for every kind of installation", async () => {
  for (
    const [kind, hint] of [
      ["binary", "nostrocket update"],
      ["deno", "jsr:@hzrd149/nostrocket-cli"],
      ["nix", "nix profile upgrade"],
      ["source", "git pull"],
    ] as const
  ) {
    await using fixture = await Fixture.create();
    const report = await fixture.update({ check: true, installation: kind });
    expect(report).toEqual({
      version: "0.1.0",
      latest: "0.2.0",
      installation: kind,
      state: "available",
      hint: matching(hint),
    });
    expect(fixture.requests.length).toBe(1);
    await fixture.unchanged();
  }
});

Deno.test("update installs neither the same nor an older version", async () => {
  for (const [version, state] of [["0.2.0", "current"], ["0.10.0", "ahead"], ["0.3.0-rc.1", "ahead"]] as const) {
    await using fixture = await Fixture.create();
    expect(await fixture.update({ version })).toMatchObject({ version, latest: "0.2.0", state });
    expect(fixture.requests.length).toBe(1);
    await fixture.unchanged();
  }
});

Deno.test("update says that there is no release yet", async () => {
  await using fixture = await Fixture.create();
  fixture.answers.clear();
  const report = await fixture.update();
  expect(report).toMatchObject({ version: "0.1.0", state: "unreleased", hint: matching("No release") });
  expect(report.latest).toBeUndefined();
  await fixture.unchanged();
});

Deno.test("only a compiled executable outside the Nix store replaces itself", async () => {
  expect(installation("/home/me/bin/nostrocket", true, "file:///tmp/deno-compile-nostrocket/main.ts")).toBe("binary");
  expect(installation("/nix/store/x-nostrocket/bin/nostrocket", true)).toBe("nix");
  expect(installation("/nix/store/x-deno/bin/deno", false, "file:///nix/store/x-nostrocket/src/x.ts")).toBe("nix");
  expect(installation("/usr/bin/deno", false, "file:///home/me/nosrocket-cli/src/x.ts")).toBe("source");
  expect(installation("/usr/bin/deno", false, "https://jsr.io/@hzrd149/nostrocket-cli/0.1.0/src/x.ts")).toBe("deno");

  for (const [kind, hint] of [["deno", "deno install"], ["nix", "nix"], ["source", "git pull"]] as const) {
    await using fixture = await Fixture.create();
    await fixture.fails({ code: "REFUSED", hint: matching(hint) }, { installation: kind });
    expect(fixture.requests).toEqual([]);
  }
});

Deno.test("the real command refuses from a checkout and leaves Deno alone", async () => {
  const deno = async () => {
    const { ino, size, mtime, mode } = await Deno.stat(Deno.execPath());
    return { ino, size, mtime, mode };
  };
  const before = await deno();
  await using cli = await Cli.create();
  const { code, out, err } = await cli.run(["update", "--json"]);
  expect([code, out]).toEqual([1, ""]);
  expect(JSON.parse(err)).toEqual({
    error: { code: "REFUSED", message: matching("from a checkout"), hint: matching("git pull") },
  });
  expect(await deno()).toEqual(before);
});

Deno.test("update explains what is wrong with GitHub", async () => {
  await using fixture = await Fixture.create();
  const code = "GITHUB_UNAVAILABLE";
  const answer = (value: Answer) => fixture.answers.set("/latest", value);

  const limited = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" };
  answer(() => new Response("", { status: 403, headers: limited }));
  await fixture.fails({ code, message: matching("no more"), hint: matching("2027-01-15T08:00:00Z") });
  answer(() => new Response("", { status: 429 }));
  await fixture.fails({ code, hint: matching("in an hour") });
  answer(() => new Response("", { status: 503 }));
  await fixture.fails({ code, message: matching("503") });
  answer(() => new Response("<html>"));
  await fixture.fails({ code, message: matching("does not understand") });
  answer(() => Response.json({ tag_name: "v../../x", assets: [] }));
  await fixture.fails({ code, message: matching("does not understand") });
  const late = Promise.withResolvers<Response>();
  answer(() => late.promise);
  await fixture.fails({ code, message: matching("Cannot reach") }, { silence: 100 });
  late.resolve(new Response());

  const closed = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const nobody = `http://127.0.0.1:${closed.addr.port}`;
  closed.close();
  await fixture.fails({ code, message: matching("Cannot reach"), hint: matching("connection") }, {
    releases: { latest: nobody, download: nobody },
  });
});

Deno.test("update leaves the old executable when the release is incomplete or damaged", async () => {
  const cases: [Parameters<typeof Fixture.create>[0], { code: string; message: unknown }][] = [
    [{ files: [CHECKSUMS] }, { code: "NOT_FOUND", message: matching(ASSET) }],
    [{ files: [ASSET] }, { code: "NOT_FOUND", message: matching(CHECKSUMS) }],
    [{ sum: "nonsense" }, { code: "NOT_FOUND", message: matching("checksum") }],
    [{ sum: "a".repeat(64) }, { code: "REFUSED", message: matching("does not match") }],
    [{ content: program("0.1.9") }, { code: "REFUSED", message: matching("0.1.9") }],
    [{ content: "\x7fELF" }, { code: "REFUSED", message: matching("does not run") }],
  ];
  for (const [release, expected] of cases) {
    await using fixture = await Fixture.create(release);
    await fixture.fails(expected);
  }
  // Listed, but not there.
  await using fixture = await Fixture.create();
  fixture.answers.delete(`/download/v0.2.0/${ASSET}`);
  await fixture.fails({ code: "NOT_FOUND", message: matching(ASSET) });
});

Deno.test("update gives up when the download stops halfway", async () => {
  await using fixture = await Fixture.create();
  const start = (controller: ReadableStreamDefaultController) =>
    controller.enqueue(new TextEncoder().encode("#!/bin/sh"));
  fixture.answers.set(`/download/v0.2.0/${ASSET}`, () => new Response(new ReadableStream({ start })));
  await fixture.fails({ code: "GITHUB_UNAVAILABLE", message: matching("nothing arrived for 0.3 seconds") }, {
    silence: 300,
  });
});

Deno.test("update needs to write to the directory, and finds out before it downloads", async () => {
  if (Deno.uid() === 0) return; // root may write anywhere
  await using fixture = await Fixture.create();
  await Deno.chmod(fixture.dir, 0o555);
  try {
    await fixture.fails({ code: "PERMISSION", message: matching(fixture.dir), hint: matching("Nothing was changed") });
    expect(fixture.requests.length).toBe(1);
  } finally {
    await Deno.chmod(fixture.dir, 0o755);
  }
});

Deno.test("releases have an executable for Linux and macOS only", () => {
  expect(assetFor({ os: "linux", arch: "x86_64" })).toBe("nostrocket-linux-x64");
  expect(assetFor({ os: "darwin", arch: "aarch64" })).toBe("nostrocket-darwin-arm64");
  expect(assetFor({ os: "windows", arch: "x86_64" })).toBeUndefined();
});
