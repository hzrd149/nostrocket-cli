import { expect } from "@std/expect";
import { fromFileUrl } from "@std/path/from-file-url";
import { assetFor, CHECKSUMS, compareVersions, GITHUB, TARGETS } from "../release.ts";

const read = (path: string) => Deno.readTextFile(new URL(`../../${path}`, import.meta.url));

Deno.test("versions compare by number, and a pre-release comes before its release", () => {
  expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
  expect(compareVersions("1.0.0", "1.0.1")).toBeLessThan(0);
  expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
  expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  expect(() => compareVersions("1.0", "1.0.0")).toThrow("not a version");
});

Deno.test("the release workflow publishes the files that update looks for", async () => {
  const workflow = await read(".github/workflows/release.yml");
  const built = [...workflow.matchAll(/os: (\w+), arch: (\w+) \}/g)].map(([, os, arch]) => `${os}-${arch}`);
  expect(built.toSorted()).toEqual([...TARGETS].sort());
  expect(workflow).toContain("ASSET: nostrocket-${{ matrix.os }}-${{ matrix.arch }}");
  expect(workflow).toContain(`tee ${CHECKSUMS}\n`);
});

/** Run install.sh with a `curl` that serves files from `dir`, and never the network. */
async function install(dir: string, env: Record<string, string> = {}) {
  await Deno.mkdir(`${dir}/tools`, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/tools/curl`,
    `#!/bin/sh
case "$*" in
  *url_effective*) printf %s "$LATEST" ;;
  *) echo "$2" >> "$FILES/requests"; cp "$FILES/\${2##*/}" "$4" ;;
esac
`,
    { mode: 0o755 },
  );
  const { success, stderr } = await new Deno.Command("sh", {
    args: [fromFileUrl(new URL("../../install.sh", import.meta.url))],
    env: {
      PATH: `${dir}/tools:${Deno.env.get("PATH")}`,
      FILES: dir,
      LATEST: "https://github.com/hzrd149/nostrocket-cli/releases/tag/v0.2.0",
      NOSTROCKET_VERSION: "",
      NOSTROCKET_INSTALL_DIR: `${dir}/bin`,
      ...env,
    },
  }).output();
  return { success, err: new TextDecoder().decode(stderr) };
}

Deno.test("install.sh installs what matches its checksum and otherwise changes nothing", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const content = new TextEncoder().encode("the new executable");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", content)).toHex();
    const asset = assetFor()!;
    await Deno.writeFile(`${dir}/${asset}`, content);
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(`${dir}/bin/nostrocket`, "the old executable");
    const installed = async () => [
      await Deno.readTextFile(`${dir}/bin/nostrocket`),
      (await Array.fromAsync(Deno.readDir(`${dir}/bin`))).length,
    ];

    await Deno.writeTextFile(`${dir}/${CHECKSUMS}`, `${"0".repeat(64)}  ${asset}\n`);
    const wrong = await install(dir);
    expect(wrong.success).toBe(false);
    expect(wrong.err).toContain("does not match its checksum");
    expect(await installed()).toEqual(["the old executable", 1]);

    await Deno.writeTextFile(`${dir}/${CHECKSUMS}`, `${digest}  nostrocket-other\n`);
    expect((await install(dir)).err).toContain("no checksum");
    const none = await install(dir, { LATEST: "https://github.com/hzrd149/nostrocket-cli/releases" });
    expect(none.success).toBe(false);
    expect(none.err).toContain("no release yet");
    expect(await installed()).toEqual(["the old executable", 1]);

    await Deno.remove(`${dir}/requests`);
    await Deno.writeTextFile(`${dir}/${CHECKSUMS}`, `${"0".repeat(64)}  nostrocket-other\n${digest}  ${asset}\n`);
    const right = await install(dir);
    expect([right.success, right.err]).toEqual([true, expect.stringContaining("Installed")]);
    expect(await installed()).toEqual(["the new executable", 1]);
    expect((await Deno.stat(`${dir}/bin/nostrocket`)).mode! & 0o777).toBe(0o755);
    expect((await Deno.readTextFile(`${dir}/requests`)).trim().split("\n")).toEqual([
      `${GITHUB.download}/v0.2.0/${CHECKSUMS}`,
      `${GITHUB.download}/v0.2.0/${asset}`,
    ]);

    await Deno.remove(`${dir}/requests`);
    expect((await install(dir, { NOSTROCKET_VERSION: "0.1.5" })).success).toBe(true);
    expect(await Deno.readTextFile(`${dir}/requests`)).toContain(`${GITHUB.download}/v0.1.5/${asset}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
