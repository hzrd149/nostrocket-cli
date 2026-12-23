/** The OS keychain through its own command-line tool. Adapted from nsyte's `lib/secrets/keychain.ts`. */

/** One keychain; an entry is a secret string named by service and account. */
export interface Keychain {
  /** Whether entries can be read and written now. */
  available(): Promise<boolean>;
  /** Store or replace a secret; throws when the keychain refuses. */
  store(account: string, secret: string): Promise<void>;
  /** Read a secret; undefined when there is none or the keychain is locked. */
  retrieve(account: string): Promise<string | undefined>;
  /** Delete a secret; false when there was none. */
  delete(account: string): Promise<boolean>;
}

const SERVICE = "nostrocket";
/** Long enough to type the password of a locked keychain, short enough that a headless daemon gives up. */
const TIMEOUT = 60_000;

/** Run a tool with `input` on stdin. Secrets only ever travel through stdin and stdout, never argv. */
async function run(command: string, args: string[], input = ""): Promise<{ code: number; stdout: string }> {
  const child = new Deno.Command(command, {
    args,
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
    signal: AbortSignal.timeout(TIMEOUT),
  }).spawn();
  const output = child.output();
  const writer = child.stdin.getWriter();
  // A tool that exits without reading closes the pipe; its exit code says what happened.
  await writer.write(new TextEncoder().encode(input)).catch(() => {});
  await writer.close().catch(() => {});
  const { code, stdout } = await output;
  return { code, stdout: new TextDecoder().decode(stdout) };
}

/** Linux Secret Service (GNOME Keyring, KWallet) through `secret-tool`. */
export class SecretServiceKeychain implements Keychain {
  constructor(private readonly command = "secret-tool") {}

  async available(): Promise<boolean> {
    if (!Deno.env.get("DBUS_SESSION_BUS_ADDRESS")) return false;
    try {
      // 0 and 1 both mean the service answered; anything else means no service, or no tool.
      return (await run(this.command, ["search", "service", `${SERVICE}-probe`])).code <= 1;
    } catch {
      return false;
    }
  }

  async store(account: string, secret: string): Promise<void> {
    const args = ["store", "--label", `nostrocket signer (${account})`, "service", SERVICE, "account", account];
    if ((await run(this.command, args, secret)).code !== 0) {
      throw new Error("The Secret Service refused to store the key");
    }
  }

  async retrieve(account: string): Promise<string | undefined> {
    const { code, stdout } = await run(this.command, ["lookup", "service", SERVICE, "account", account]);
    return code === 0 && stdout ? stdout.trim() : undefined;
  }

  async delete(account: string): Promise<boolean> {
    return (await run(this.command, ["clear", "service", SERVICE, "account", account])).code === 0;
  }
}

/** Quote an argument for `security -i`, which splits lines like a shell. */
function quote(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("Not a keychain value");
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/** macOS Keychain Services through `security`. */
export class MacKeychain implements Keychain {
  constructor(private readonly command = "security") {}

  async available(): Promise<boolean> {
    try {
      return (await run(this.command, ["default-keychain"])).code === 0;
    } catch {
      return false;
    }
  }

  async store(account: string, secret: string): Promise<void> {
    // `-w <password>` in argv would show the key to every process, so the command itself goes in through stdin.
    const line = `add-generic-password -U -s ${quote(SERVICE)} -a ${quote(account)} -w ${quote(secret)}\n`;
    // `security -i` reads lines into a 4096-byte buffer.
    if (new TextEncoder().encode(line).length >= 4096) throw new Error("The credential is too long for the keychain");
    // Interactive mode may exit 0 after a failed command: callers read the entry back.
    await run(this.command, ["-i"], line);
  }

  async retrieve(account: string): Promise<string | undefined> {
    const { code, stdout } = await run(this.command, ["find-generic-password", "-s", SERVICE, "-a", account, "-w"]);
    return code === 0 && stdout ? stdout.trim() : undefined;
  }

  async delete(account: string): Promise<boolean> {
    return (await run(this.command, ["delete-generic-password", "-s", SERVICE, "-a", account])).code === 0;
  }
}

/** This platform's keychain, whether or not it is usable now. */
export function systemKeychain(): Keychain | undefined {
  if (Deno.build.os === "linux") return new SecretServiceKeychain();
  if (Deno.build.os === "darwin") return new MacKeychain();
  return undefined;
}
