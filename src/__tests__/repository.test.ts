import { expect } from "@std/expect";
import { naddrEncode, npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import { repositoryCoordinate, repositoryDestinations, repositoryLocation } from "../repository.ts";
import { parseRepository } from "../protocol/repository.ts";
import { testKey } from "../testing/events.ts";

Deno.test("only usable public destinations are shown verbatim, once and in announcement order", () => {
  const owner = testKey();
  const nostr = `nostr://${npubEncode(owner.pubkey)}`;
  const clone = ["git@code.example.org:owner/Code.git", "ssh://git@code.example.org:2222/Code", `${nostr}/Code`];
  const announcement = parseRepository(owner.sign({
    kind: 30617,
    tags: [
      ["d", "Code"],
      ["clone", ...clone, `${nostr}/localhost/Code`, "ssh://git:secret@code.example.org/Code"],
      ["clone", ...clone, "file:///tmp/Code", "git@private.local:Code"],
      ["web", "https://code.example.org/Code", "https://code.example.org/Code#credential"],
      ["web", "javascript:alert(1)", "https://code.example.org/\u202eCode"],
      ["relays", "wss://relay.example.org", "https://relay.example.org", "wss://secret@relay.example.org"],
    ],
  }))!;
  expect(repositoryDestinations(announcement)).toEqual({
    web: ["https://code.example.org/Code"],
    clone,
    relays: ["wss://relay.example.org"],
  });
});

Deno.test("addresses of one repository are the same location, whatever the transport", () => {
  const same = (location: string, addresses: string[]) => {
    for (const address of addresses) expect([address, repositoryLocation(address)]).toEqual([address, location]);
  };
  same("github.com/owner/repo", [
    "https://github.com/owner/repo",
    "https://github.com/owner/repo.git",
    "https://github.com/owner/repo.git/",
    "https://GitHub.com:443/Owner/Repo/",
    "http://github.com:80/owner/repo",
    "https://github.com./owner//repo",
    " https://user:secret@github.com/owner/repo.git?token=secret#secret ",
    "ssh://git@github.com/owner/repo.git",
    "ssh://git@github.com:22/owner/repo",
    "git+ssh://git@github.com/owner/repo",
    "git://github.com:9418/owner/repo",
    "git@github.com:owner/repo.git",
    "git@github.com:/owner/repo/",
    "github.com:owner/repo",
    "user:secret@github.com:owner/repo",
  ]);
  same("git.sr.ht/~user/repo", ["https://git.sr.ht/~user/repo", "git@git.sr.ht:~user/repo"]);
  same("git.example.com:8443/repo", ["https://git.example.com:8443/repo.git", "http://git.example.com:8443/repo"]);
});

Deno.test("what may be another repository is another location", () => {
  for (
    const [a, b] of [
      ["https://github.com/owner/repo", "https://github.com/fork/repo"],
      ["https://github.com/owner/repo", "https://gitlab.com/owner/repo"],
      ["https://github.com/owner/repo", "https://github.com/owner/repo-2"],
      ["https://github.com/owner/repo", "https://github.com/owner/repo/tree/main"],
      ["https://github.com/owner/repo", "https://github.com.evil.example/owner/repo"],
      // Paths are case-sensitive unless the host is known not to care.
      ["https://git.example.com/a/Repo", "https://git.example.com/a/repo"],
      ["https://git.example.com/a/repo", "https://git.example.com:8443/a/repo"],
      ["https://git.example.com/a/repo", "ssh://git@git.example.com:443/a/repo"],
    ]
  ) {
    const [x, y] = [repositoryLocation(a), repositoryLocation(b)];
    expect([a, x === undefined || y === undefined]).toEqual([a, false]);
    expect([a, b, x === y]).toEqual([a, b, false]);
  }
});

Deno.test("what is no public address, or may be misread, has no location", () => {
  for (
    const address of [
      "",
      "/srv/git/repo.git",
      "../repo",
      "file:///srv/git/repo.git",
      "C:\\git\\repo",
      "work:owner/repo",
      "https://localhost:3000/owner/repo",
      "http://192.168.1.4/owner/repo",
      "git@nas.local:owner/repo",
      "https://github.com",
      "https://github.com/.git",
      "ext::sh -c touch% /tmp/x",
      "a.example::https://github.com/owner/repo",
      "javascript://github.com/owner/repo",
      "nostr://npub1abc/repo",
      // An unescaped "/", "?" or "#" in a password would make the rest of it look like a path.
      "https://user:pa/ss@github.com/owner/repo",
      "https://user.name:12/secret@github.com/owner/repo",
      "https://user.name:12?secret@github.com/owner/repo",
      "https://user.name:12#secret@github.com/owner/repo",
      "user.name:sec/ret@github.com:owner/repo",
      `https://github.com/${"a".repeat(2_000)}`,
    ]
  ) expect([address, repositoryLocation(address)]).toEqual([address, undefined]);
});

Deno.test("a nostr:// address names a coordinate, unless it needs a lookup", () => {
  const key = testKey();
  const npub = npubEncode(key.pubkey);
  const naddr = (kind: number) => naddrEncode({ kind, pubkey: key.pubkey, identifier: "Repo", relays: [] });
  for (
    const address of [
      `nostr://${npub}/Repo`,
      `nostr://${npub}/relay.example.com/Repo`,
      `nostr://${npub}/wss%3A%2F%2Frelay.example.com/Repo?x=secret#secret`,
      `nostr://user@ssh/${npub}/Repo`,
      `nostr://user@${npub}/Repo`,
      `nostr://${naddr(30617)}`,
    ]
  ) expect([address, repositoryCoordinate(address)]).toEqual([address, `30617:${key.pubkey}:Repo`]);
  expect(repositoryCoordinate(`nostr://${npub}/my%20repo`)).toBe(`30617:${key.pubkey}:my repo`);
  for (
    const address of [
      `nostr://${npub}`,
      `nostr://${npub}/%`,
      "nostr://name@example.com/Repo",
      "nostr://example.com/Repo",
      `nostr://${nsecEncode(key.secret)}/Repo`,
      `nostr://${naddr(30023)}`,
      `https://${npub}/Repo`,
    ]
  ) expect([address, repositoryCoordinate(address)]).toEqual([address, undefined]);
});
