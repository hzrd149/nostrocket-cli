import { userInfo } from "node:os";
import { writePrivateFile } from "../config.ts";
import type { Paths } from "../paths.ts";
import { CliError } from "../rpc/errors.ts";
import { pubkeyOf, type StoredSigner } from "../signer.ts";
import { type Keychain, systemKeychain } from "./keychain.ts";

/**
 * `off` keeps the signer in `signer.json`; `on` insists on the OS keychain. Unset, only data directories in the
 * default location use the keychain, so tests and temporary homes never touch it.
 */
export const KEYCHAIN_ENV = "NOSTROCKET_KEYCHAIN";

/** What `signer.json` holds when the credential itself is in the keychain. Not secret. */
interface KeychainPointer {
  type: "keychain";
  account: string;
  holds: StoredSigner["type"];
  pubkey: string;
}

/** The stored signer without its secret. */
export interface SignerRecord {
  type: StoredSigner["type"];
  pubkey: string;
  storage: "keychain" | "file";
}

/**
 * Whether `dataDir` is the default data directory or one of its profiles. The home directory comes from the user
 * database, not `$HOME`, `$XDG_DATA_HOME` or `$NOSTROCKET_HOME`, because those are what a temporary home changes.
 */
export function inDefaultLocation(dataDir: string, home: string | undefined = userHome()): boolean {
  if (!home) return false;
  const base = `${home.replace(/\/+$/, "")}/.local/share/nostrocket`;
  return dataDir === base || (dataDir.startsWith(`${base}-`) && !dataDir.slice(base.length).includes("/"));
}

function userHome(): string | undefined {
  try {
    // Not `homedir()`, which prefers $HOME.
    return userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

/** Where one data directory keeps its signer: the OS keychain when it may and can, else `signer.json` (mode 0600). */
export class SignerStore {
  constructor(
    private readonly paths: Paths,
    private readonly keychain: Keychain | undefined = systemKeychain(),
    private readonly mode: string = Deno.env.get(KEYCHAIN_ENV) ?? "auto",
  ) {}

  /** The stored identity, without reading its secret. */
  async describe(): Promise<SignerRecord | undefined> {
    const held = await this.#read();
    if (!held) return undefined;
    if (held.type === "keychain") return { type: held.holds, pubkey: held.pubkey, storage: "keychain" };
    return { type: held.type, pubkey: held.type === "key" ? pubkeyOf(held.key) : held.pubkey, storage: "file" };
  }

  /** The stored credential; undefined when there is none. Throws when it exists but cannot be read. */
  async load(): Promise<StoredSigner | undefined> {
    const held = await this.#read();
    if (held?.type !== "keychain") return held;
    const secret = await this.keychain?.retrieve(held.account).catch(() => undefined);
    const stored = secret === undefined ? undefined : decode(secret);
    if (!stored) {
      throw new CliError(
        "NO_SIGNER",
        "The signer is in the OS keychain, which is locked, unavailable or no longer has it",
        "Unlock the keychain and run `nostrocket daemon restart`, or configure the signer again with --force.",
      );
    }
    return stored;
  }

  /** Persist a credential; a different one already there is kept as a backup first. */
  async save(stored: StoredSigner): Promise<void> {
    const same = await this.load().then((held) => JSON.stringify(held) === JSON.stringify(stored), () => false);
    if (same) return;
    const account = await this.#toKeychain(stored);
    const pointer: KeychainPointer | undefined = account
      ? {
        type: "keychain",
        account,
        holds: stored.type,
        pubkey: stored.type === "key" ? pubkeyOf(stored.key) : stored.pubkey,
      }
      : undefined;
    try {
      await this.#backup();
      // Renames over the old file, so a crash leaves either the old signer or the new one.
      await writePrivateFile(this.paths.signer, JSON.stringify(pointer ?? stored) + "\n");
    } catch (error) {
      if (account) await this.keychain?.delete(account).catch(() => false);
      throw error;
    }
  }

  /** Forget the stored credential, keeping it as a backup. */
  async clear(): Promise<void> {
    await this.#backup();
    await Deno.remove(this.paths.signer).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }

  /** Store in the keychain and read it back; undefined when the file is to be used instead. */
  async #toKeychain(stored: StoredSigner): Promise<string | undefined> {
    const required = this.mode === "on";
    if (this.mode === "off" || !(required || inDefaultLocation(this.paths.dataDir))) return undefined;
    // Every credential gets its own entry, so a replaced one stays readable through its backup pointer.
    const account = `${this.paths.dataDir}#${crypto.randomUUID()}`;
    const secret = encode(stored);
    try {
      if (this.keychain && await this.keychain.available()) {
        await this.keychain.store(account, secret);
        if (await this.keychain.retrieve(account) === secret) return account;
        await this.keychain.delete(account);
      }
    } catch {
      await this.keychain?.delete(account).catch(() => false);
    }
    if (required) {
      throw new CliError("NOT_READY", "The OS keychain is not available", `Unset ${KEYCHAIN_ENV} to use signer.json.`);
    }
    return undefined;
  }

  async #read(): Promise<StoredSigner | KeychainPointer | undefined> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.paths.signer);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
    const held = parse(text);
    // Never quote the file: a JSON parser's message would.
    if (!held) {
      throw new CliError("INTERNAL", `${this.paths.signer} is damaged`, "Restore a signer.json.*.bak beside it.");
    }
    return held;
  }

  /**
   * Copy the stored signer aside to `signer.json.<time>.bak` (same owner-only mode), so a forced replacement or a
   * logout never destroys an identity. A keychain entry stays where it is, named by the backup.
   */
  async #backup(): Promise<void> {
    const stamp = `${this.paths.signer}.${new Date().toISOString().replace(/[:.]/g, "-")}`;
    for (let n = 0;; n++) {
      const backup = `${stamp}${n ? `-${n}` : ""}.bak`;
      try {
        // A hard link fails when the name is taken, where a rename would overwrite an earlier backup.
        await Deno.link(this.paths.signer, backup);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return;
        if (error instanceof Deno.errors.AlreadyExists) continue;
        throw error;
      }
      return;
    }
  }
}

function encode(stored: StoredSigner): string {
  return btoa(JSON.stringify(stored));
}

function decode(secret: string): StoredSigner | undefined {
  try {
    const held = parse(atob(secret));
    return held?.type === "keychain" ? undefined : held;
  } catch {
    return undefined;
  }
}

function parse(text: string): StoredSigner | KeychainPointer | undefined {
  let value: Record<string, unknown> | null;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const hex = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
  if (value?.type === "key" && hex(value.key)) return value as StoredSigner;
  if (value?.type === "bunker" && typeof value.nbunksec === "string" && hex(value.pubkey)) return value as StoredSigner;
  if (value?.type === "keychain" && typeof value.account === "string" && hex(value.pubkey)) {
    return value as unknown as KeychainPointer;
  }
  return undefined;
}
