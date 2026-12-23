/**
 * Which relay hosts the daemon may contact when the URL came from somebody else's event (a relay hint, a NIP-65 list).
 * The user's own configured relays are trusted and never pass through here. Adapted from `@applesauce/concord`.
 */

/** Local and special-use names: loopback, mDNS, and the private-use `.internal`, `.home.arpa` and `.lan` suffixes. */
const LOCAL_NAMES = ["localhost", "local", "internal", "home.arpa", "lan"];

function isLocalIPv4Parts(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19));
}

/** Protocol assignments, documentation and the 6to4 relay: nothing public answers there. */
const SPECIAL_IPV4 = ["192.0.0", "192.0.2", "192.88.99", "198.51.100", "203.0.113"];

function isLocalIPv4(host: string): boolean {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const [a, b] = host.split(".").map(Number);
  return isLocalIPv4Parts(a, b) || SPECIAL_IPV4.some((net) => host.startsWith(`${net}.`));
}

const dotted = (high: number, low: number) => [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");

/** Expand a bracketed IPv6 literal, as the URL parser serializes it (embedded IPv4 already in hex), to 8 hextets. */
function ipv6Hextets(host: string): number[] | undefined {
  const [head, tail, extra] = host.slice(1, -1).split("::");
  if (extra !== undefined) return undefined;
  const parse = (part: string) => (part ? part.split(":").map((hextet) => parseInt(hextet, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const zeros = 8 - left.length - right.length;
  if (zeros < 0 || (tail === undefined && zeros !== 0)) return undefined;
  const hextets = [...left, ...new Array(zeros).fill(0), ...right];
  return hextets.every((value) => Number.isInteger(value) && value >= 0 && value <= 0xffff) ? hextets : undefined;
}

/**
 * Only global unicast (2000::/3) is public, minus Teredo (2001::/32) and 6to4 (2002::/16) of a local IPv4; NAT64
 * (64:ff9b::/96) follows its embedded IPv4. Everything else (loopback, mapped IPv4, ULA, link-local) is local.
 */
function isLocalIPv6(host: string): boolean {
  if (!host.startsWith("[")) return false;
  const h = ipv6Hextets(host);
  if (!h) return true;
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((value) => value === 0)) {
    return isLocalIPv4(dotted(h[6], h[7]));
  }
  if (h[0] === 0x2001 && h[1] === 0) return true;
  if (h[0] === 0x2002) return isLocalIPv4(dotted(h[1], h[2]));
  return h[0] < 0x2000 || h[0] >= 0x4000;
}

/** Whether a host, as the URL parser writes it, is a public address, or a name that is not local by its form. */
export function isPublicHost(host: string): boolean {
  if (!host || LOCAL_NAMES.some((name) => host === name || host.endsWith(`.${name}`))) return false;
  // Single-label names (`ws://nas/`) resolve only on the local network; IPv6 literals are checked below.
  if (!host.startsWith("[") && !host.includes(".")) return false;
  return !isLocalIPv4(host) && !isLocalIPv6(host);
}

/**
 * Whether an untrusted relay URL may be dialed, going by its text: a `wss://` URL without credentials whose host is
 * public, or a `ws://` or `wss://` one whose host is listed in `allowHosts` (already normalized by `parseHosts`; ports
 * are ignored). What the name resolves to is for `filterHints` in `daemon/hints.ts`.
 */
export function allowsRelay(value: unknown, allowHosts: readonly string[] = []): value is string {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if ((url.protocol !== "wss:" && url.protocol !== "ws:") || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return allowHosts.includes(host) || (url.protocol === "wss:" && isPublicHost(host));
}
