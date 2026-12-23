/**
 * Which relays that somebody's event names may be dialed, for reads, publishes and people's relay lists alike.
 *
 * What remains: the name is looked up here and once more by the connection, and again when it reconnects. If its
 * address changes to a private one in between, that address gets a TCP connection and a TLS hello. It gets no HTTP
 * request, as hints are `wss://` only and the certificate has to match the name first.
 */
import { lookup } from "node:dns/promises";
import { type CliConfig, configuredRelays } from "../config.ts";
import { allowsRelay, isPublicHost } from "../network.ts";

/** Resolve a name to all of its addresses. */
export type Lookup = (host: string) => Promise<string[]>;

/** The system's resolver, which also knows `/etc/hosts` and the local network's names, as the connection will. */
const systemLookup: Lookup = async (host) => (await lookup(host, { all: true })).map(({ address }) => address);

/** How long (ms) a name may take to resolve. */
const TIMEOUT = 5_000;
/** Most relays looked up for one question. */
const MAX_CHECKED = 20;

const within = <T>(promise: Promise<T>): Promise<T> => {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT);
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/** Whether every address of a host is public; not when it has none or cannot be resolved. */
async function isPublic(host: string, resolve: Lookup): Promise<boolean> {
  // The literal address has passed `allowsRelay`.
  if (/^[\d.]+$|^\[/.test(host)) return true;
  const addresses = await within(resolve(host)).catch(() => []);
  return addresses.length > 0 &&
    addresses.every((address) => isPublicHost(address.includes(":") ? `[${address}]` : address));
}

/** Split relay URLs from events into those that may be dialed and those refused, in order and without repeats. */
export async function filterHints(
  relays: readonly unknown[],
  config: CliConfig,
  resolve: Lookup = systemLookup,
): Promise<{ allowed: string[]; refused: string[] }> {
  const allowHosts = config.allowHosts ?? [];
  // What the user configured is dialed anyway.
  const own = new Set(configuredRelays(config).map((url) => new URL(url).href));
  const urls = [...new Set(relays.map(String))];
  const allowed = await Promise.all(urls.map(async (url, at) => {
    if (URL.canParse(url) && own.has(new URL(url).href)) return true;
    if (!allowsRelay(url, allowHosts)) return false;
    const host = new URL(url).hostname.replace(/\.$/, "");
    return allowHosts.includes(host) || (at < MAX_CHECKED && await isPublic(host, resolve));
  }));
  return { allowed: urls.filter((_, at) => allowed[at]), refused: urls.filter((_, at) => !allowed[at]) };
}
