import { Command } from "@cliffy/command";
import { globals, withDaemon } from "../context.ts";
import { fields, show } from "../output.ts";
import { person } from "../people.ts";
import { cleanLine } from "../redact.ts";
import { CliError } from "../rpc/errors.ts";
import type { SignerStatus } from "../rpc/types.ts";

const SOURCES: Record<NonNullable<SignerStatus["storage"]>, string> = {
  keychain: "stored in the OS keychain",
  file: "stored in signer.json",
  env: "NOSTROCKET_KEY, as the daemon was started with; only commands that set it too can sign",
};

function renderSigner(status: SignerStatus): void {
  fields([
    ["type", status.type],
    ["state", status.state],
    ["npub", status.npub && person(status.npub)],
    ["pubkey", status.pubkey],
    ["source", status.storage && SOURCES[status.storage]],
    ["remote", status.remote],
    ["relays", status.relays],
    ["error", status.error],
  ]);
}

/** Read a secret from stdin or a hidden prompt; there is no option that would put it in argv. */
async function readSecret(stdin: boolean | undefined, prompt: string, missing: string): Promise<string> {
  let secret: string;
  if (stdin) secret = (await new Response(Deno.stdin.readable).text()).trim();
  else if (Deno.stdin.isTerminal()) secret = (await (await import("@cliffy/prompt")).Secret.prompt(prompt)).trim();
  else throw new CliError("BAD_REQUEST", missing);
  if (!secret) throw new CliError("BAD_REQUEST", "Nothing was entered");
  return secret;
}

/** Relay most signer apps can reach; offered as the default for `signer login`. */
const DEFAULT_SIGNER_RELAY = "wss://relay.nsec.app";

/** Print NIP-46 progress to stderr so `--json` stdout stays a single result. */
function onSignerEvent(data: unknown, json: boolean | undefined): void {
  const event = data as { auth?: string };
  if (!event.auth) return;
  if (json) console.error(JSON.stringify({ auth: event.auth }));
  else console.error(`Your signer asks you to approve this connection at:\n  ${cleanLine(event.auth)}`);
}

/** Walk through the Nostr Connect handshake: steps, QR code and link, then wait. */
async function onLoginEvent(data: unknown, json: boolean | undefined, showQr: boolean): Promise<void> {
  const { uri } = data as { uri?: string };
  if (!uri) return onSignerEvent(data, json);
  if (json) return console.error(JSON.stringify({ uri }));
  const qr = showQr ? [(await import("../qr.ts")).renderQr(uri), ""] : [];
  console.error(
    [
      "",
      "Log in with your remote signer app:",
      "",
      "  1. Open the signer app (Amber, nsec.app, …) and choose to connect a new app.",
      `  2. ${showQr ? "Scan this QR code, or paste the link below." : "Paste this link into it."}`,
      "  3. Approve the connection.",
      "",
      ...qr,
      `  ${uri}`,
      "",
      "Waiting for the signer app… (Ctrl-C to cancel)",
    ].join("\n"),
  );
}

/** The relays for the handshake: asked for when interactive, otherwise the default. */
async function askRelays(interactive: boolean): Promise<string[]> {
  if (!interactive) return [DEFAULT_SIGNER_RELAY];
  console.error("Your signer app and this CLI exchange messages through a relay both can reach.");
  const { List } = await import("@cliffy/prompt");
  return await List.prompt({
    message: "Signer relays",
    default: [DEFAULT_SIGNER_RELAY],
    hint: "Comma-separated; press Enter for the default.",
    minTags: 1,
    validate: (value) => /^wss?:\/\/./.test(value.trim()) || "Relays start with wss:// or ws://",
  });
}

const FORCE = "Replace the identity this data directory already has (the old one is kept as a backup).";

/** `nostrocket signer …`. */
export const signerCommand = new Command()
  .description("Configure the identity the daemon signs with.")
  .action(function () {
    this.showHelp();
  })
  .command("status", "Show the configured signer.")
  .action((options) =>
    withDaemon(options, async (rpc) => show(rpc, options, await rpc.call("signer.status", {}), renderSigner))
  )
  .command("login", "Log in with a remote signer app (Amber, nsec.app, …) by scanning a QR code.")
  .option("-r, --relay <url:string>", "Relay the signer app talks over (repeatable; asked for when omitted).", {
    collect: true,
  })
  .option("--name <name:string>", "App name shown in the signer app.", { default: "nostrocket" })
  .option("--no-qr", "Print only the link, not a QR code.")
  .option("--timeout <seconds:integer>", "How long to wait for the signer app.", { default: 300 })
  .option("--force", FORCE)
  .action(async (options) => {
    const { json } = globals(options);
    const interactive = Deno.stdin.isTerminal() && Deno.stderr.isTerminal() && !json;
    const relays = options.relay?.length ? options.relay : await askRelays(interactive);
    for (const relay of relays) {
      if (!/^wss?:\/\/./.test(relay)) throw new CliError("BAD_REQUEST", `Not a relay URL: ${relay}`);
    }
    const showQr = options.qr !== false && Deno.stderr.isTerminal();
    await withDaemon(options, async (rpc) => {
      const status = await rpc.stream(
        "signer.nostrconnect",
        { relays, name: options.name, timeout: options.timeout * 1000, force: options.force },
        (data) => void onLoginEvent(data, json, showQr),
      );
      await show(rpc, options, status, renderSigner);
    });
  })
  .command("connect", "Use a NIP-46 remote signer; asks for its bunker:// URI or nbunksec1… session.")
  .option("--stdin", "Read the URI or session from stdin instead of asking.")
  .option("--force", FORCE)
  .action(async (options) => {
    const uri = await readSecret(options.stdin, "bunker:// URI or nbunksec1… session", "Pass --stdin");
    await withDaemon(options, async (rpc) => {
      const status = await rpc.stream(
        "signer.connect",
        { uri, force: options.force },
        (data) => onSignerEvent(data, globals(options).json),
      );
      await show(rpc, options, status, renderSigner);
    });
  })
  .command("set-key", "Use a local private key; asks for it unless --stdin or --generate is given.")
  .option("--stdin", "Read an nsec or hex key from stdin.")
  .option("--generate", "Generate a new key.", { conflicts: ["stdin"] })
  .option("--force", FORCE)
  .action(async (options) => {
    const key = options.generate
      ? undefined
      : await readSecret(options.stdin, "nsec or hex private key", "Pass --stdin or --generate");
    await withDaemon(options, async (rpc) => {
      const params = { key, generate: options.generate, force: options.force };
      await show(rpc, options, await rpc.call("signer.setKey", params), renderSigner);
    });
  })
  .command("logout", "Forget the signer (it is kept as a backup in the data directory or keychain).")
  .option("--force", "Needed to forget a local key.")
  .action((options) =>
    withDaemon(
      options,
      async (rpc) => show(rpc, options, await rpc.call("signer.logout", { force: options.force }), renderSigner),
    )
  );
