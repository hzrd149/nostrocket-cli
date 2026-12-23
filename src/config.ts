import type { Paths } from "./paths.ts";
import type { ConfigDto } from "./rpc/types.ts";

/** User configuration stored in `<dataDir>/config.json`. Unset fields fall back to the defaults. */
export interface CliConfig {
  /** Relays read from and published to; {@link DEFAULT_RELAYS} when unset. */
  relays?: string[];
  /** Relays added to `relays`, so the defaults can be extended without repeating them. */
  extraRelays?: string[];
  /** Local or private hosts that relay URLs found in events may reach. */
  allowHosts?: string[];
}

/** Relays that carry Nostrocket events, used until `relays` is configured. */
export const DEFAULT_RELAYS: readonly string[] = [
  "wss://relay.routstr.com",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.ditto.pub",
];

/**
 * Asked for the profiles that the configured relays lack, when the signer has no lookup relay list (kind 10086). Of 18
 * people in Nostrocket the first had 15 profiles, the default relays of that time 11, and the others together 8, all of
 * which those default relays had too.
 */
const LOOKUP_RELAYS: readonly string[] = [
  "wss://profiles.nostr1.com",
  "wss://user.kindpag.es",
  "wss://relay.vertexlab.io",
  "wss://index.hzrd149.com",
];
/** Has relay lists but no profiles, so it is not told whose profile is wanted. */
const LIST_RELAYS: readonly string[] = ["wss://indexer.coracle.social"];

/** Config keys settable through `nostrocket config set`, mapped to their parsers. */
export const CONFIG_KEYS: Record<string, { field: keyof CliConfig; parse: (values: string[]) => string[] }> = {
  "relays": { field: "relays", parse: parseRelays },
  "extra-relays": { field: "extraRelays", parse: parseRelays },
  "allow-hosts": { field: "allowHosts", parse: parseHosts },
};

/** The relays every request and publish uses: the configured (or default) ones plus the extras. */
export function configuredRelays(config: CliConfig): string[] {
  return [...new Set([...(config.relays?.length ? config.relays : DEFAULT_RELAYS), ...(config.extraRelays ?? [])])];
}

/**
 * Shipped relays to ask for profiles that the configured ones lack, and for the signer's own relay lists: none for
 * people who chose their relays themselves.
 */
export function defaultLookupRelays(config: CliConfig): { profiles: string[]; lists: string[] } {
  return config.relays?.length
    ? { profiles: [], lists: [] }
    : { profiles: [...LOOKUP_RELAYS], lists: [...LOOKUP_RELAYS, ...LIST_RELAYS] };
}

/** The settings in effect, and which of them were set by the user. */
export function describeConfig(config: CliConfig): ConfigDto {
  return {
    relays: config.relays?.length ? config.relays : [...DEFAULT_RELAYS],
    extraRelays: config.extraRelays ?? [],
    allowHosts: config.allowHosts ?? [],
    configured: Object.keys(CONFIG_KEYS).filter((key) => config[CONFIG_KEYS[key].field] !== undefined),
  };
}

/** Split, trim, validate and normalize relay URLs (comma or whitespace separated). */
export function parseRelays(values: string[]): string[] {
  const relays = values.flatMap((value) => value.split(/[\s,]+/)).filter(Boolean).map((relay) => {
    let url: URL;
    try {
      url = new URL(relay);
    } catch {
      throw new Error(`Not a relay URL: ${relay}`);
    }
    if ((url.protocol !== "wss:" && url.protocol !== "ws:") || url.username || url.password) {
      throw new Error(`Not a relay URL: ${relay}`);
    }
    url.hash = "";
    // A bare host keeps its short form, so what was typed is what `config get` prints.
    return url.pathname === "/" && !url.search
      ? url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin
      : url.href;
  });
  if (!relays.length) throw new Error("Name at least one relay (wss://…)");
  return [...new Set(relays)];
}

/**
 * Split hosts (comma or whitespace separated) and normalize each the way a URL parser would, so `LOCALHOST`,
 * `localhost:10547` and `http://localhost:24242/` all name `localhost`. Ports and paths are ignored; IPv6 literals
 * need brackets (`[fd00::1]`).
 */
export function parseHosts(values: string[]): string[] {
  const hosts = values.flatMap((value) => value.split(/[\s,]+/)).filter(Boolean).map((entry) => {
    let hostname: string;
    try {
      hostname = new URL(entry.includes("://") ? entry.replace(/^wss?:/i, "http:") : `http://${entry}`).hostname;
    } catch {
      throw new Error(`Not a host: ${entry}`);
    }
    if (!hostname) throw new Error(`Not a host: ${entry}`);
    return hostname.replace(/\.$/, "");
  });
  if (!hosts.length) throw new Error("Name at least one host");
  return [...new Set(hosts)];
}

/** Read the config file; a missing file is an empty config. */
export async function loadConfig(paths: Paths): Promise<CliConfig> {
  let text: string;
  try {
    text = await Deno.readTextFile(paths.config);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return {};
    throw error;
  }
  try {
    return JSON.parse(text) as CliConfig;
  } catch {
    throw new Error(`${paths.config} is not valid JSON; fix or delete it`);
  }
}

/** Write the config file atomically. */
export async function saveConfig(paths: Paths, config: CliConfig): Promise<void> {
  await writePrivateFile(paths.config, JSON.stringify(config, null, 2) + "\n");
}

/** Atomically write a file readable only by the current user (mode 0600). */
export async function writePrivateFile(path: string, content: string): Promise<void> {
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  await Deno.writeTextFile(tmp, content, { mode: 0o600 });
  await Deno.chmod(tmp, 0o600).catch(() => {});
  await Deno.rename(tmp, path);
}
