import { DatabaseSync } from "node:sqlite";
import { ensureDirs, type Paths } from "../paths.ts";
import { CliError } from "../rpc/errors.ts";

/** Replace the whole cache only while no feed, writer, or daemon startup can use it. */
export async function replaceCache(paths: Paths, operation: "clear" | "restore", confirmed: boolean) {
  if (!confirmed) throw new CliError("CONFIRM_REQUIRED", `cache ${operation} replaces the local cache; pass --yes`);
  if (paths.project?.profile) {
    throw new CliError("CONFLICT", "Name the cache profile explicitly with --profile, --data-dir or NOSTROCKET_HOME");
  }
  await ensureDirs(paths);
  using lock = await Deno.open(paths.lock, { create: true, write: true, mode: 0o600 });
  if (!await lock.tryLock(true)) {
    throw new CliError("CONFLICT", "The cache is in use", "Run `nostrocket daemon stop`, then retry.");
  }
  const { database: path } = paths;
  const temp = await Deno.makeTempFile({ dir: paths.dataDir });
  try {
    if (operation === "restore") {
      const backup = `${path}.backup`;
      try {
        await Deno.copyFile(backup, temp);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) throw new CliError("NOT_FOUND", `No cache backup at ${backup}`);
        throw error;
      }
      const copy = new DatabaseSync(temp);
      try {
        copy.exec("PRAGMA journal_mode=DELETE");
        if (copy.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Damaged cache backup");
        copy.prepare("SELECT id FROM events LIMIT 0").all();
      } finally {
        copy.close();
      }
    }
    // Recover any journal left by a crash before replacing the main file. A journal from the old generation must
    // never be replayed over the new one.
    const old = new DatabaseSync(path);
    try {
      if (old.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") {
        throw new CliError("CONFLICT", "Cannot checkpoint the event cache");
      }
    } finally {
      old.close();
    }
    if (operation === "restore") await Deno.rename(temp, path);
    else await Deno.remove(path);
    return { operation, path };
  } finally {
    await Deno.remove(temp).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}
