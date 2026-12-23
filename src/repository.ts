/** Git addresses for checkout matching and public destinations for display. Pure. */
import { decodePointer } from "applesauce-core/helpers/pointers";
import { allowsRelay, isPublicHost } from "./network.ts";
import type { RepositoryAnnouncement } from "./protocol/repository.ts";
import { redact } from "./redact.ts";

/** Schemes git fetches with, and their default ports. */
const PORTS: Record<string, number> = {
  "https": 443,
  "http": 80,
  "ssh": 22,
  "git+ssh": 22,
  "ssh+git": 22,
  "git": 9418,
};

/** Hosts known to ignore case in paths. Elsewhere it may tell two repositories apart. */
const CASELESS = ["github.com", "gitlab.com", "codeberg.org"];

const MAX_LENGTH = 1_000;

/** Unlike checkout matching, a displayed destination must be safe to expose in its original spelling. */
export function repositoryDestinations(announcement: RepositoryAnnouncement) {
  const safe = (addresses: string[], accepts: (address: string) => boolean) =>
    [...new Set(addresses)].filter((address) =>
      address.length <= MAX_LENGTH && /^[\w.:/@%~+[\]-]+$/.test(address) &&
      redact(address) === address && accepts(address)
    );
  const publicWeb = (address: string) => {
    const url = URL.parse(address);
    return /^https?:\/\/[^/]/i.test(address) && !address.includes("@") && !!url &&
      isPublicHost(url.hostname.replace(/\.$/, ""));
  };
  const cloneAddress = (address: string) => {
    if (/^nostr:\/\//i.test(address)) {
      const match = /^nostr:\/\/(?:npub1|naddr1)[a-z0-9]+(?:\/(?:([\w.-]+)\/)?[\w.~-]+)?$/i.exec(address);
      return !!match && (!match[1] || allowsRelay(`wss://${match[1]}`)) && !!repositoryCoordinate(address);
    }
    if (!repositoryLocation(address)) return false;
    if (publicWeb(address)) return true;
    if (/^(?:git@)?[\w.][\w.-]*:(?!:|\/\/)[\w./~%-]+$/.test(address)) return true;
    const url = URL.parse(address);
    return /^(?:ssh|git\+ssh|ssh\+git|git):\/\/[^/]/i.test(address) && !!url &&
      (!url.username || url.username === "git") && !url.password && !url.pathname.includes("@");
  };
  const web = safe(announcement.web, publicWeb);
  const clone = safe(announcement.clone, cloneAddress);
  const relays = safe(announcement.relays, (address) => /^wss:\/\/[^/]/i.test(address) && allowsRelay(address));
  return {
    ...(web.length ? { web } : {}),
    ...(clone.length ? { clone } : {}),
    ...(relays.length ? { relays } : {}),
  };
}

/**
 * `host/path` of a git address, whatever the scheme, or `host:port/path` when the port is not the scheme's own. Without
 * user, password, query and fragment, which may hold credentials. Undefined for whatever is no public address: a path,
 * a transport helper, an SSH alias, a local host. An address that may be misread, so that a part of a password would
 * look like a path, is undefined too.
 */
export function repositoryLocation(address: string): string | undefined {
  const text = address.trim();
  if (text.length > MAX_LENGTH) return undefined;
  const url = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\\]+)(.*)$/is.exec(text);
  // `git@host:owner/name`. Two colons are a transport helper, which can be any program.
  const scp = url ? null : /^(?:[^/?#\\]*@)?([^/?#\\:@]+):(?!:|\/\/)(.*)$/s.exec(text);
  const [scheme, authority, rest] = url
    ? [url[1].toLowerCase(), url[2].slice(url[2].lastIndexOf("@") + 1), url[3]]
    : scp
    ? ["ssh", scp[1], `/${scp[2]}`]
    : [];
  if (!scheme || !authority || !Object.hasOwn(PORTS, scheme)) return undefined;
  const [, name, port = ""] = /^(\[[^\]]*\]|[^:[\]]+)(?::(\d*))?$/.exec(authority) ?? [];
  // Always as https: the parser treats hosts and paths of other schemes as opaque.
  const parsed = name === undefined ? null : URL.parse(`https://${name}${rest}`);
  if (!parsed || parsed.pathname.includes("@")) return undefined;
  const host = parsed.hostname.replace(/\.$/, "");
  if (!isPublicHost(host)) return undefined;
  const path = parsed.pathname.split("/").filter(Boolean).join("/").replace(/\.git$/, "");
  if (!path || path.endsWith("/")) return undefined;
  const other = port && Number(port) !== PORTS[scheme] ? `:${Number(port)}` : "";
  return `${host}${other}/${CASELESS.includes(host) ? path.toLowerCase() : path}`;
}

/** Transports that ngit lets stand before the key. */
const NOSTR_TRANSPORTS = ["https", "http", "ssh", "git"];

/**
 * The `30617:<pubkey>:<name>` that a `nostr://` address (NIP-34) names. Undefined for one that gives a NIP-05 name in
 * place of the key: looking it up would tell a server about the checkout.
 */
export function repositoryCoordinate(address: string): string | undefined {
  const text = address.trim();
  if (text.length > MAX_LENGTH) return undefined;
  const match = /^nostr:\/\/([^?#]+)/i.exec(text);
  if (!match) return undefined;
  const parts = match[1].split("/").filter(Boolean);
  // `user@ssh/npub1…/name`
  const [first, ...rest] = parts.map((part, at) => at ? part : part.slice(part.lastIndexOf("@") + 1));
  const [key, ...names] = NOSTR_TRANSPORTS.includes(first) ? rest : [first, ...rest];
  try {
    const pointer = decodePointer(key);
    if (pointer.type === "naddr" && !names.length && pointer.data.kind === 30617 && pointer.data.identifier) {
      return `30617:${pointer.data.pubkey}:${pointer.data.identifier}`;
    }
    // The name comes last, after an optional relay.
    if (pointer.type === "npub" && (names.length === 1 || names.length === 2)) {
      return `30617:${pointer.data}:${decodeURIComponent(names.at(-1)!)}`;
    }
  } catch {
    // Not a key, or not an address.
  }
  return undefined;
}
