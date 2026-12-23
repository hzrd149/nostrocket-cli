import { expect } from "@std/expect";
import { type Paths, resolvePaths } from "../../paths.ts";
import { generateKey, pubkeyOf, type StoredSigner } from "../../signer.ts";
import type { Keychain } from "../keychain.ts";
import { inDefaultLocation, SignerStore } from "../store.ts";

class FakeKeychain implements Keychain {
  readonly entries = new Map<string, string>();
  usable = true;
  touched = 0;
  async available() {
    this.touched++;
    return this.usable;
  }
  async store(account: string, secret: string) {
    this.touched++;
    this.entries.set(account, secret);
  }
  async retrieve(account: string) {
    this.touched++;
    return this.usable ? this.entries.get(account) : undefined;
  }
  async delete(account: string) {
    return this.entries.delete(account);
  }
}

async function withPaths(fn: (paths: Paths, backups: () => Promise<string[]>) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await fn(resolvePaths(dir), async () => {
      const names: string[] = [];
      for await (const entry of Deno.readDir(dir)) if (entry.name.endsWith(".bak")) names.push(`${dir}/${entry.name}`);
      return names.sort();
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const newKey = (): StoredSigner => ({ type: "key", key: generateKey() });

Deno.test("only the real default data directory and its profiles use the keychain", () => {
  expect(inDefaultLocation("/home/u/.local/share/nostrocket", "/home/u")).toBe(true);
  expect(inDefaultLocation("/home/u/.local/share/nostrocket-agent", "/home/u/")).toBe(true);
  for (
    const dir of ["/tmp/x", "/home/u/.local/share/nostrocket-a/b", "/home/u/.local/share/nostrocketeer", "/home/u"]
  ) {
    expect([dir, inDefaultLocation(dir, "/home/u")]).toEqual([dir, false]);
  }
  // A temporary $HOME does not move the default location: it comes from the user database.
  const home = Deno.env.get("HOME");
  try {
    Deno.env.set("HOME", "/tmp/fake-home");
    expect(inDefaultLocation("/tmp/fake-home/.local/share/nostrocket")).toBe(false);
  } finally {
    if (home) Deno.env.set("HOME", home);
  }
});

Deno.test("a temporary data directory uses an owner-only file and leaves the keychain alone", async () => {
  await withPaths(async (paths) => {
    const keychain = new FakeKeychain();
    const store = new SignerStore(paths, keychain, "auto");
    expect(await store.load()).toBeUndefined();
    const stored = newKey();
    await store.save(stored);
    expect((await Deno.stat(paths.signer)).mode! & 0o777).toBe(0o600);
    expect(await store.load()).toEqual(stored);
    expect((await store.describe())?.storage).toBe("file");
    expect(keychain.touched).toBe(0);
  });
});

Deno.test("replacing or clearing a signer keeps the old one as an owner-only backup", async () => {
  await withPaths(async (paths, backups) => {
    const store = new SignerStore(paths, undefined, "off");
    const first = newKey();
    await store.save(first);
    await store.save(first);
    expect(await backups()).toEqual([]);
    await store.save(newKey());
    const [kept] = await backups();
    expect(JSON.parse(await Deno.readTextFile(kept))).toEqual(first);
    expect((await Deno.stat(kept)).mode! & 0o777).toBe(0o600);
    await store.clear();
    await store.clear();
    expect(await store.load()).toBeUndefined();
    expect((await backups()).length).toBe(2);
  });
});

Deno.test("with the keychain, signer.json holds only a pointer, and a replaced key stays recoverable", async () => {
  await withPaths(async (paths, backups) => {
    const keychain = new FakeKeychain();
    const store = new SignerStore(paths, keychain, "on");
    const first = { type: "key" as const, key: generateKey() };
    await store.save(first);
    const text = await Deno.readTextFile(paths.signer);
    expect(text).not.toContain(first.key);
    expect(await store.describe()).toEqual({ type: "key", pubkey: pubkeyOf(first.key), storage: "keychain" });
    expect(await store.load()).toEqual(first);
    await store.save(newKey());
    expect(keychain.entries.size).toBe(2);
    // Putting the backup back restores the first identity.
    await Deno.rename((await backups())[0], paths.signer);
    expect(await store.load()).toEqual(first);

    keychain.usable = false;
    const error = await store.load().catch((e) => e);
    expect(error.code).toBe("NO_SIGNER");
    // Who it is stays known, so nothing overwrites the identity just because the keychain is locked.
    expect((await store.describe())?.pubkey).toBe(pubkeyOf(first.key));
    await expect(store.save(newKey())).rejects.toMatchObject({ code: "NOT_READY" });
    expect(await store.describe()).toBeDefined();
  });
});

Deno.test("a damaged signer.json is reported without quoting it", async () => {
  await withPaths(async (paths) => {
    const key = generateKey();
    await Deno.writeTextFile(paths.signer, `{"type":"key","key":"${key}"`);
    const error = await new SignerStore(paths, undefined, "off").load().catch((e) => e);
    expect(error.message).toContain("is damaged");
    expect(JSON.stringify([error.message, error.hint])).not.toContain(key.slice(0, 8));
  });
});
