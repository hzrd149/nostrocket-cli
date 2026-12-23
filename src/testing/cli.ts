import { expect } from "@std/expect";
import { dirname } from "@std/path";
import { resolvePaths } from "../paths.ts";

const MAIN = new URL("../../main.ts", import.meta.url).href;
const CONFIG = new URL("../../deno.json", import.meta.url).pathname;

/** Runs the real CLI in its own home, and stops that home's daemon at the end. */
export class Cli implements AsyncDisposable {
  private constructor(readonly home: string) {}

  static async create(): Promise<Cli> {
    return new Cli(`${await Deno.makeTempDir()}/home`);
  }

  /** Start the CLI and leave it running. */
  spawn(args: string[], { env = {}, cwd }: { env?: Record<string, string>; cwd?: string } = {}): Deno.ChildProcess {
    return new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--config", CONFIG, MAIN, ...args],
      // Not the checkout: a developer's own .nostrocket.local.json there would choose the rocket.
      cwd: cwd ?? dirname(this.home),
      env: {
        NOSTROCKET_HOME: this.home,
        NOSTROCKET_KEY: "",
        NOSTROCKET_KEYCHAIN: "",
        NO_COLOR: "1",
        LC_ALL: "en_US.UTF-8",
        TZ: "UTC",
        ...env,
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  }

  async run(
    args: string[],
    { stdin = "", ...options }: { stdin?: string; env?: Record<string, string>; cwd?: string } = {},
  ) {
    const child = this.spawn(args, options);
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin)).catch(() => {});
    await writer.close().catch(() => {});
    const { code, stdout, stderr } = await child.output();
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) };
  }

  /** The JSON result of a command that must succeed. */
  async json(args: string[], options?: Parameters<Cli["run"]>[1]) {
    const { code, out, err } = await this.run([...args, "--json"], options);
    expect([code, err]).toEqual([0, ""]);
    expect(out.trimEnd()).not.toContain("\n");
    return JSON.parse(out);
  }

  async log(): Promise<string> {
    return await Deno.readTextFile(resolvePaths(this.home).log);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.run(["daemon", "stop"]);
    await Deno.remove(this.home.replace(/\/home$/, ""), { recursive: true });
  }
}
