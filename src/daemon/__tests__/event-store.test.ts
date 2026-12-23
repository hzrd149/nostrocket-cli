import { expect } from "@std/expect";
import { DatabaseSync } from "node:sqlite";
import { testKey } from "../../testing/events.ts";
import { NostrEventStore } from "../event-store.ts";

const D = "a".repeat(64);

/** Run `fn` against a database file; `reopen` closes the store and opens the file again, as a daemon restart does. */
async function withStore(
  fn: (store: NostrEventStore, reopen: () => Promise<NostrEventStore>, path: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  let store = NostrEventStore.open(`${dir}/events.db`);
  try {
    await fn(store, async () => {
      await store.close();
      return store = NostrEventStore.open(`${dir}/events.db`);
    }, `${dir}/events.db`);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("every version of a replaceable event is kept, in any order of arrival and across a restart", async () => {
  await withStore(async (store, reopen) => {
    const key = testKey();
    const [v1, v2, v3] = [1, 2, 3].map((n) => key.sign({ kind: 31971, created_at: n, tags: [["d", D]] }));
    for (const event of [v2, v3, v1]) expect(await store.add(event)).toBe(event);
    const ids = async () => (await store.getReplaceableHistory(31971, key.pubkey, D)).map((e) => e.id);
    expect(await ids()).toEqual([v3.id, v2.id, v1.id]);
    store = await reopen();
    // Reading one old version first must not make the store forget there are newer ones.
    expect((await store.getEvent(v1.id))?.id).toBe(v1.id);
    expect((await store.getReplaceable(31971, key.pubkey, D))?.id).toBe(v3.id);
    expect(await ids()).toEqual([v3.id, v2.id, v1.id]);
    expect(store.count()).toBe(3);
  });
});

Deno.test("two versions with the same timestamp are both kept, lowest id first", async () => {
  await withStore(async (store) => {
    const key = testKey();
    const tied = ["x", "y"].map((content) => key.sign({ kind: 31971, created_at: 5, content, tags: [["d", D]] }));
    for (const event of tied) await store.add(event);
    const ids = (await store.getReplaceableHistory(31971, key.pubkey, D)).map((e) => e.id);
    expect(ids).toEqual(tied.map((e) => e.id).sort());
  });
});

Deno.test("a deletion removes only its own author's events, before add resolves", async () => {
  await withStore(async (store, reopen) => {
    const alice = testKey(), mallory = testKey();
    const listing = alice.sign({ kind: 30617, created_at: 10, tags: [["d", D]] });
    const comment = alice.sign({ kind: 1111, created_at: 10 });
    await store.add(listing);
    await store.add(comment);
    const tags = [["e", listing.id], ["e", comment.id], ["a", `30617:${alice.pubkey}:${D}`]];
    await store.add(mallory.sign({ kind: 5, created_at: 20, tags }));
    expect(await store.hasEvent(listing.id)).toBe(true);
    expect(await store.hasEvent(comment.id)).toBe(true);
    store = await reopen();
    expect(await store.hasEvent(listing.id)).toBe(true);

    const removed: string[] = [];
    store.remove$.subscribe((event) => removed.push(event.id));
    await store.add(alice.sign({ kind: 5, created_at: 20, tags }));
    expect(await store.hasEvent(listing.id)).toBe(false);
    expect(await store.hasEvent(comment.id)).toBe(false);
    expect(removed.sort()).toEqual([listing.id, comment.id].sort());
  });
});

Deno.test("a deletion survives a restart: relays sending the event again do not bring it back", async () => {
  await withStore(async (store, reopen) => {
    const key = testKey();
    const address = `30617:${key.pubkey}:${D}`;
    const [v1, v2, later] = [1, 2, 9].map((n) => key.sign({ kind: 30617, created_at: n, tags: [["d", D]] }));
    const comment = key.sign({ kind: 1111, created_at: 1 });
    await store.add(v1);
    await store.add(v2);
    const deletion = key.sign({ kind: 5, created_at: 5, tags: [["a", address], ["e", comment.id]] });
    expect(await store.add(deletion)).toBe(deletion);
    store = await reopen();
    // The deletion itself is stored and can be read back.
    expect((await store.getByFilters({ kinds: [5] })).map((e) => e.id)).toEqual([deletion.id]);
    for (const event of [v1, v2, comment]) {
      expect(await store.add(event)).toBeNull();
      expect(await store.hasEvent(event.id)).toBe(false);
    }
    // An address deletion covers versions up to its own time (NIP-09); a newer one stands.
    expect((await store.add(later))?.id).toBe(later.id);
  });
});

Deno.test("an older deletion arriving late does not weaken a newer one, before or after a restart", async () => {
  await withStore(async (store, reopen) => {
    const key = testKey();
    const deletion = (created_at: number) =>
      key.sign({ kind: 5, created_at, tags: [["a", `30617:${key.pubkey}:${D}`]] });
    await store.add(deletion(20));
    await store.add(deletion(10));
    const event = key.sign({ kind: 30617, created_at: 15, tags: [["d", D]] });
    expect(await store.add(event)).toBeNull();
    store = await reopen();
    expect(await store.add(event)).toBeNull();
  });
});

Deno.test("a deleted problem stays readable, so its deletion can be judged against other keys' revisions", async () => {
  await withStore(async (store, reopen) => {
    const key = testKey();
    const problem = key.sign({ kind: 31971, created_at: 1, tags: [["d", D]] });
    await store.add(problem);
    await store.add(key.sign({ kind: 5, created_at: 2, tags: [["a", `31971:${key.pubkey}:${D}`], ["e", problem.id]] }));
    expect(await store.hasEvent(problem.id)).toBe(true);
    store = await reopen();
    expect(await store.hasEvent(problem.id)).toBe(true);
    expect(store.count()).toBe(2);
  });
});

Deno.test("a deletion cannot be deleted, forged, or outrun by a concurrent add", async () => {
  await withStore(async (store, reopen) => {
    const key = testKey();
    const event = key.sign({ kind: 1111, created_at: 1 });
    const deletion = key.sign({ kind: 5, created_at: 2, tags: [["e", event.id]] });
    const { id, pubkey, created_at, kind, tags, sig } = deletion;
    expect(await store.add({ id, pubkey, created_at, kind, tags, sig, content: "forged" })).toBeNull();
    await Promise.all([store.add(event), store.add(deletion), store.add(event)]);
    expect(await store.hasEvent(event.id)).toBe(false);
    await store.add(key.sign({ kind: 5, created_at: 3, tags: [["e", deletion.id]] }));
    store = await reopen();
    expect(await store.add(event)).toBeNull();
  });
});

Deno.test("bad signatures are refused and repeats are announced once", async () => {
  await withStore(async (store) => {
    const event = testKey().sign({ kind: 1 });
    const { id, pubkey, created_at, kind, tags, sig } = event;
    const seen: string[] = [];
    store.insert$.subscribe((e) => seen.push(e.id));
    expect(await store.add({ id, pubkey, created_at, kind, tags, sig, content: "forged" })).toBeNull();
    const copy = () => JSON.parse(JSON.stringify(event));
    const first = await store.add(copy(), "wss://one.example");
    expect(await store.add(copy(), "wss://two.example")).toBe(first);
    expect(seen).toEqual([id]);
  });
});

Deno.test("only the user can read the cache, also one that others could before", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/events.db`;
  try {
    await Deno.writeTextFile(path, "");
    await Deno.chmod(path, 0o644);
    const store = NostrEventStore.open(path);
    store.markSynced("wss://relay.example", 1);
    const modes = [...Deno.readDirSync(dir)].map(({ name }) => [name, Deno.statSync(`${dir}/${name}`).mode! & 0o777]);
    expect(modes.length).toBe(3);
    expect(modes.every(([, mode]) => mode === 0o600)).toBe(true);
    await store.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("what cannot be written is held in memory, and written once that is possible again", async () => {
  await withStore(async (store, reopen, path) => {
    const key = testKey();
    const note = (n: number) => key.sign({ kind: 31971, created_at: n, tags: [["d", D]] });
    const disk = new DatabaseSync(path);
    disk.exec("CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    const lost = note(1);
    expect(await store.add(lost)).toBe(lost);
    expect([await store.hasEvent(lost.id), store.count()]).toEqual([true, 1]);
    expect(store.unsaved).toContain("disk is full");
    disk.exec("DROP TRIGGER full");
    disk.close();
    await store.add(note(2));
    expect(store.unsaved).toBe(undefined);
    store = await reopen();
    expect([await store.hasEvent(lost.id), store.count()]).toEqual([true, 2]);
  });
});

Deno.test("a damaged database is moved aside, one copy at most, and an empty one used instead", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/events.db`;
  for (const garbage of ["first ", "second "]) {
    await Deno.writeTextFile(path, garbage.repeat(1_000));
    const store = NostrEventStore.open(path);
    expect(store.count()).toBe(0);
    expect(store.takeNotice()).toContain(`${path}.damaged`);
    expect(store.takeNotice()).toBe(undefined);
    await store.close();
    expect(await Deno.readTextFile(`${path}.damaged`)).toContain(garbage);
  }
  // Damage inside a file that still opens.
  let store = NostrEventStore.open(path);
  const key = testKey();
  for (let n = 1; n < 60; n++) await store.add(key.sign({ kind: 1, created_at: n, content: "x".repeat(500) }));
  await store.close();
  const bytes = await Deno.readFile(path);
  await Deno.writeFile(path, bytes.fill(7, bytes.length / 3, bytes.length * 2 / 3));
  store = NostrEventStore.open(path);
  expect([store.count(), store.takeNotice() !== undefined]).toEqual([0, true]);
  await store.close();
  await Deno.remove(dir, { recursive: true });
});

Deno.test("a deletion covers what could not be saved, and what cannot be deleted from the disk", async () => {
  await withStore(async (store, reopen, path) => {
    const key = testKey();
    const vote = (n: number) => key.sign({ kind: 1410, created_at: n, tags: [["vote", "up"]] });
    const withdraw = (id: string) => key.sign({ kind: 5, created_at: 10, tags: [["e", id]] });
    const [saved, unsaved] = [vote(1), vote(2)];
    await store.add(saved);
    const disk = new DatabaseSync(path);
    for (const what of ["INSERT", "DELETE"]) {
      disk.exec(`CREATE TRIGGER no_${what} BEFORE ${what} ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END`);
    }
    await store.add(unsaved);
    const removed: string[] = [];
    store.remove$.subscribe((event) => removed.push(event.id));
    const votes = async () => (await store.getByFilters({ kinds: [1410] })).map((event) => event.id);
    expect(await votes()).toEqual([unsaved.id, saved.id]);
    for (const { id } of [saved, unsaved]) await store.add(withdraw(id));
    expect(removed).toEqual([saved.id, unsaved.id]);
    expect([await votes(), await store.hasEvent(saved.id), store.count()]).toEqual([[], false, 2]);
    expect(store.catchUp()).toContain("disk is full");
    for (const what of ["INSERT", "DELETE"]) disk.exec(`DROP TRIGGER no_${what}`);
    disk.close();
    expect(store.catchUp()).toBe(undefined);
    store = await reopen();
    expect([await votes(), store.count()]).toEqual([[], 2]);
  });
});

Deno.test("the newest version counts before it is saved", async () => {
  await withStore(async (store, _reopen, path) => {
    const key = testKey();
    const version = (n: number) => key.sign({ kind: 31971, created_at: n, tags: [["d", D]] });
    const [old, latest] = [version(1), version(2)];
    await store.add(old);
    const disk = new DatabaseSync(path);
    disk.exec("CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    disk.close();
    await store.add(latest);
    expect((await store.getReplaceable(31971, key.pubkey, D))?.id).toBe(latest.id);
  });
});
