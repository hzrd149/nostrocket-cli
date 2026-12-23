import { expect } from "@std/expect";
import { ensureDirs, resolvePaths } from "../paths.ts";

/** Whether a daemon may be started in a directory that holds these files. */
async function accepts(...names: string[]): Promise<boolean> {
  const home = await Deno.makeTempDir();
  try {
    for (const name of names) await Deno.writeTextFile(`${home}/${name}`, "");
    return await ensureDirs(resolvePaths(home)).then(() => true, () => false);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

Deno.test("what another first command has in the data directory for a moment does not look like a stranger's file", async () => {
  expect(await accepts(".probe-1a2b3c")).toBe(true);
  expect(await accepts("config.json", `config.json.${crypto.randomUUID()}.tmp`)).toBe(true);
  expect(await accepts("notes.txt")).toBe(false);
  expect(await accepts(".probe-1a2b3c", "notes.txt")).toBe(false);
});
