import { backup, DatabaseSync } from "node:sqlite";
import {
  AsyncEventStore,
  type DeleteEventNotification,
  type IAsyncDeleteManager,
  type IAsyncEventDatabase,
} from "applesauce-core/event-store";
import { getDeleteAddressStrings, getDeleteIds } from "applesauce-core/helpers/delete";
import { getReplaceableIdentifier, isReplaceable, type NostrEvent } from "applesauce-core/helpers/event";
import { type Filter, matchFilters } from "applesauce-core/helpers/filter";
import { addSeenRelay } from "applesauce-core/helpers/relays";
import { NativeSqliteEventDatabase } from "applesauce-sqlite/native";
import { NEVER } from "rxjs";
import { PROFILE_KIND } from "../protocol/mod.ts";
import { log } from "./main.ts";

const DELETION = 5;
/**
 * Problems and rockets stay in the cache when their author deletes them. Readers judge the deletion themselves: a
 * problem may have revisions by other keys, which without the owner's own would look like nobody's.
 */
const KEPT_WHEN_DELETED = new Set([31971, 31108]);

/** `kind:pubkey:d` split at the first two colons only, since a `d` may contain more. */
function parseAddress(address: string): { kind: number; pubkey: string; identifier: string } | undefined {
  const match = /^(\d+):([0-9a-f]{64}):([\s\S]*)$/.exec(address);
  return match ? { kind: Number(match[1]), pubkey: match[2], identifier: match[3] } : undefined;
}

/**
 * What NIP-09 deletions cover. Every entry is keyed by the deletion's author, so nobody can delete another's event,
 * and a deletion cannot itself be deleted. Replaces applesauce's manager, whose address entries move back in time when
 * an older deletion arrives after a newer one.
 */
class DeletionIndex implements IAsyncDeleteManager {
  /** Silent: {@link NostrEventStore} removes what a deletion covers itself, before `add` resolves. */
  readonly deleted$ = NEVER;
  readonly #ids = new Set<string>();
  readonly #addresses = new Map<string, number>();

  record(deletion: NostrEvent): void {
    for (const id of getDeleteIds(deletion)) this.#ids.add(`${deletion.pubkey}:${id}`);
    for (const address of getDeleteAddressStrings(deletion)) {
      if (parseAddress(address)?.pubkey !== deletion.pubkey) continue;
      this.#addresses.set(address, Math.max(this.#addresses.get(address) ?? 0, deletion.created_at));
    }
  }

  covers(event: NostrEvent): boolean {
    if (event.kind === DELETION || KEPT_WHEN_DELETED.has(event.kind)) return false;
    if (this.#ids.has(`${event.pubkey}:${event.id}`)) return true;
    if (!isReplaceable(event.kind)) return false;
    const until = this.#addresses.get(`${event.kind}:${event.pubkey}:${getReplaceableIdentifier(event)}`);
    return until !== undefined && until >= event.created_at;
  }

  add(deletion: NostrEvent): Promise<DeleteEventNotification[]> {
    this.record(deletion);
    return Promise.resolve([]);
  }

  check(event: NostrEvent): Promise<boolean> {
    return Promise.resolve(this.covers(event));
  }

  filter(events: NostrEvent[]): Promise<NostrEvent[]> {
    return Promise.resolve(events.filter((event) => !this.covers(event)));
  }
}

/** Most changes that are saved late at a time. */
const CATCH_UP = 250;

/**
 * The database of a cache that goes on in memory when it cannot be written, because the disk is full say: an event that
 * arrived, or was published, is no less true for that, and one that was deleted is gone.
 */
class CacheDatabase extends NativeSqliteEventDatabase {
  readonly #unsaved = new Map<string, NostrEvent>();
  readonly #unremoved = new Set<string>();
  #error?: string;
  /** How many events are held, not counting profiles: they only give names to what the others say. */
  size: number;

  constructor(db: DatabaseSync) {
    super(db);
    this.size = Number(db.prepare("SELECT count(*) AS n FROM events WHERE kind != ?").get(PROFILE_KIND)?.n ?? 0);
  }

  /** Why some changes are in memory only; undefined when all are saved. */
  get unsaved(): string | undefined {
    const count = this.#unsaved.size + this.#unremoved.size;
    if (!count) return undefined;
    return `${count === 1 ? "a change" : `${count} changes`} could not be saved in the cache (${this.#error})`;
  }

  /** `event` must be new. */
  override add(event: NostrEvent): NostrEvent {
    if (event.kind === PROFILE_KIND) {
      // One that cannot be saved is no gap in the cache: the name is missing, and is asked for again.
      this.#save(event);
      return event;
    }
    this.size++;
    if (this.#save(event)) this.catchUp();
    else this.#unsaved.set(event.id, event);
    return event;
  }

  override remove(id: string): boolean {
    const held = this.getEvent(id);
    const known = held !== undefined;
    if (held?.kind === PROFILE_KIND) return super.remove(id);
    if (!this.#unsaved.delete(id) && !super.remove(id) && known) {
      this.#failed("cannot delete");
      this.#unremoved.add(id);
    }
    if (known) this.size--;
    return known;
  }

  /** Save what could not be saved before, until that fails again. */
  catchUp(): void {
    for (const event of [...this.#unsaved.values()].slice(0, CATCH_UP)) {
      if (!this.#save(event)) return;
      this.#unsaved.delete(event.id);
    }
    for (const id of [...this.#unremoved].slice(0, CATCH_UP)) {
      if (!super.remove(id)) return;
      this.#unremoved.delete(id);
    }
  }

  override hasEvent(id: string): boolean {
    return this.#unsaved.has(id) || !this.#unremoved.has(id) && super.hasEvent(id);
  }

  override getEvent(id: string): NostrEvent | undefined {
    return this.#unsaved.get(id) ?? (this.#unremoved.has(id) ? undefined : super.getEvent(id));
  }

  /** Newest first. A `limit` is not applied to what is not saved. */
  override getByFilters(filters: Filter | Filter[]): NostrEvent[] {
    const saved = super.getByFilters(filters);
    if (!this.unsaved) return saved;
    const list = Array.isArray(filters) ? filters : [filters];
    const late = [...this.#unsaved.values()].filter((event) => matchFilters(list, event));
    return [...late, ...saved.filter((event) => !this.#unremoved.has(event.id))].sort(newest);
  }

  override getReplaceableHistory(kind: number, pubkey: string, identifier = ""): NostrEvent[] {
    if (!this.unsaved) return super.getReplaceableHistory(kind, pubkey, identifier);
    return this.getByFilters({ kinds: [kind], authors: [pubkey] })
      .filter((event) => getReplaceableIdentifier(event) === identifier);
  }

  #save(event: NostrEvent): boolean {
    try {
      super.add(event);
      return true;
    } catch (error) {
      // When the disk is full SQLite has ended the transaction already, and what is thrown says only that.
      const { message } = error as Error;
      this.#failed(message.includes("cannot rollback") ? "the disk may be full" : message);
      return false;
    }
  }

  #failed(error: string): void {
    if (!this.unsaved) log(`cannot save events: ${error}`);
    this.#error = error;
  }
}

/** Newest first; ties are ordered by ID, lowest first (NIP-01). */
export const newest = (a: NostrEvent, b: NostrEvent) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1);

/** Files SQLite keeps beside a database. */
const BESIDE = ["-wal", "-shm"];

/** Whether the file is damaged, rather than out of reach. Deno gives no error code. */
const isDamaged = (error: unknown) => /malformed|not a database/.test((error as Error).message);

/** Move a damaged database aside, replacing the one kept before. */
function moveAside(path: string): string {
  const kept = `${path}.damaged`;
  Deno.renameSync(path, kept);
  for (const suffix of BESIDE) {
    try {
      Deno.removeSync(path + suffix);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return kept;
}

/** SQLite gives the files it adds beside the database the permissions of the database. */
function keepPrivate(path: string): void {
  Deno.openSync(path, { create: true, write: true, mode: 0o600 }).close();
  for (const file of [path, ...BESIDE.map((suffix) => path + suffix)]) {
    try {
      Deno.chmodSync(file, 0o600);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

/**
 * The daemon's cache: every verified event, all versions of replaceable ones included, in SQLite.
 *
 * It differs from a plain `AsyncEventStore` over the same database in four ways:
 * - deletions (kind 5) are stored like any event and indexed again on open, so they survive a restart;
 * - what a deletion covers is gone when `add` resolves, except problems and rockets;
 * - replaceable reads always ask the database, because the store's memory may hold only some of the versions;
 * - adds run one at a time, so an event cannot slip in while the deletion covering it is being applied.
 *
 * Expired events (NIP-40) are kept: whether expiry matters is for the protocol code reading them to decide.
 */
export class NostrEventStore extends AsyncEventStore {
  readonly #db: DatabaseSync;
  readonly #events: CacheDatabase;
  readonly #deletions: DeletionIndex;
  #lane: Promise<unknown> = Promise.resolve();

  /** Where the database is that was damaged and replaced by an empty one. */
  readonly #damaged?: string;
  #told = false;

  private constructor(db: DatabaseSync, events: CacheDatabase, deletions: DeletionIndex, damaged?: string) {
    // The async store awaits every database call, so a synchronous database serves; only the types object.
    const database = events as unknown as IAsyncEventDatabase;
    super({ database, deleteManager: deletions, keepOldVersions: true, keepExpired: true });
    this.#db = db;
    this.#events = events;
    this.#deletions = deletions;
    this.#damaged = damaged;
  }

  /**
   * Open (or create) the database at `path`; `:memory:` keeps nothing. A damaged one is moved aside: all it held can be
   * asked for again.
   */
  static open(path: string): NostrEventStore {
    try {
      return this.#open(path);
    } catch (error) {
      if (!isDamaged(error)) throw error;
      const kept = moveAside(path);
      log(`${path} is damaged (${(error as Error).message}); moved it to ${kept}`);
      return this.#open(path, kept);
    }
  }

  static #open(path: string, damaged?: string): NostrEventStore {
    if (path !== ":memory:") keepPrivate(path);
    const db = new DatabaseSync(path);
    try {
      // A cache: losing the last commits in a power cut only means fetching them again.
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
      // The default checkpoints every few events while a relay is read, which takes most of the time of an insert. This
      // lets the log grow to 16 MB; a small disk would not have room for much more.
      db.exec("PRAGMA wal_autocheckpoint = 4000");
      const { quick_check: verdict } = db.prepare("PRAGMA quick_check(1)").get() as { quick_check: string };
      if (verdict !== "ok") throw new Error(`malformed: ${verdict}`);
      db.exec("CREATE TABLE IF NOT EXISTS relay_sync (relay TEXT PRIMARY KEY, at INTEGER NOT NULL)");
      db.exec("CREATE TABLE IF NOT EXISTS unread (address TEXT PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL)");
      const events = new CacheDatabase(db);
      const deletions = new DeletionIndex();
      for (const deletion of events.getByFilters({ kinds: [DELETION] })) deletions.record(deletion);
      return new NostrEventStore(db, events, deletions, damaged);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /**
   * Verify and store an event. Resolves the stored instance, or null when it was not stored: a bad signature, or
   * deleted by its author.
   */
  override add(event: NostrEvent, fromRelay?: string): Promise<NostrEvent | null> {
    const next = this.#lane.then(() => this.#add(event, fromRelay));
    this.#lane = next.catch(() => {});
    return next;
  }

  async #add(event: NostrEvent, fromRelay?: string): Promise<NostrEvent | null> {
    // Several relays send the same event: the held copy was verified, so the repeat needs no signature check.
    const held = await this.getEvent(event.id);
    if (held) {
      if (fromRelay) addSeenRelay(held, fromRelay);
      return held;
    }
    if (event.kind !== DELETION) return this.#deletions.covers(event) ? null : await super.add(event, fromRelay);
    // Verifies the deletion and indexes it, but neither stores nor announces it.
    if (!await super.add(event, fromRelay)) return null;
    for (const covered of this.#coveredBy(event)) await this.remove(covered);
    this.#events.add(event);
    this.memory.add(event);
    if (fromRelay) addSeenRelay(event, fromRelay);
    this.insert$.next(event);
    return event;
  }

  #coveredBy(deletion: NostrEvent): NostrEvent[] {
    const ids = getDeleteIds(deletion).filter((id) => /^[0-9a-f]{64}$/.test(id));
    const filters: Filter[] = [];
    if (ids.length) filters.push({ ids, authors: [deletion.pubkey] });
    for (const address of getDeleteAddressStrings(deletion)) {
      const target = parseAddress(address);
      if (!target || target.pubkey !== deletion.pubkey) continue;
      filters.push({ kinds: [target.kind], authors: [target.pubkey], until: deletion.created_at });
    }
    if (!filters.length) return [];
    // Through memory, so `remove$` carries the instances subscribers know.
    return this.#events.getByFilters(filters).filter((event) => this.#deletions.covers(event))
      .map((event) => this.memory.add(event));
  }

  /** Every stored version, newest first; ties are ordered by id, lowest first (NIP-01). */
  override async getReplaceableHistory(kind: number, pubkey: string, identifier = ""): Promise<NostrEvent[]> {
    return this.#events.getReplaceableHistory(kind, pubkey, identifier)
      .sort(newest)
      .map((event) => this.memory.add(event));
  }

  override async getReplaceable(kind: number, pubkey: string, identifier = ""): Promise<NostrEvent | undefined> {
    return (await this.getReplaceableHistory(kind, pubkey, identifier))[0];
  }

  /** How many events are held, not counting profiles. */
  count(): number {
    return this.#events.size;
  }

  /** How many profiles are held. */
  profileCount(): number {
    return Number(this.#db.prepare("SELECT count(*) AS n FROM events WHERE kind = ?").get(PROFILE_KIND)?.n ?? 0);
  }

  /** Run between complete event admissions, including all removals caused by a deletion. */
  maintain(operation: "checkpoint" | "backup", databasePath: string): Promise<void> {
    const next = this.#lane.then(async () => {
      if (this.catchUp()) throw new Error("Some cache changes are still in memory; free disk space and try again");
      if (operation === "checkpoint") {
        if (this.#db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy) throw new Error("Event cache is busy");
        return;
      }
      const temp = Deno.makeTempFileSync({ dir: databasePath.slice(0, databasePath.lastIndexOf("/")) });
      try {
        await backup(this.#db, temp);
        Deno.renameSync(temp, `${databasePath}.backup`);
      } catch (error) {
        Deno.removeSync(temp);
        throw error;
      }
    });
    this.#lane = next.catch(() => {});
    return next;
  }

  /** Why some changes are held in memory only; undefined when all are saved. */
  get unsaved(): string | undefined {
    return this.#events.unsaved;
  }

  /** Try once more to save them. Why that failed, if it did. */
  catchUp(): string | undefined {
    this.#events.catchUp();
    return this.#events.unsaved;
  }

  /** What became of a damaged database, once. */
  takeNotice(): string | undefined {
    if (this.#told || !this.#damaged) return undefined;
    this.#told = true;
    return `the event cache was damaged; it was moved to ${this.#damaged} and loaded again from the relays`;
  }

  /** When each relay last answered everything it was asked (unix seconds), across restarts. */
  syncedAt(): Map<string, number> {
    const rows = this.#db.prepare("SELECT relay, at FROM relay_sync").all() as { relay: string; at: number }[];
    return new Map(rows.map(({ relay, at }) => [relay, at]));
  }

  /** Record that a relay answered everything it was asked. Kept beside the events, so losing one loses the other. */
  markSynced(relay: string, at: number): void {
    this.#db.prepare("INSERT OR REPLACE INTO relay_sync (relay, at) VALUES (?, ?)").run(relay, at);
  }

  /** The newest version at this address that was too large to keep. */
  unread(address: string): { id: string; at: number } | undefined {
    return this.#db.prepare("SELECT id, at FROM unread WHERE address = ?").get(address) as
      | { id: string; at: number }
      | undefined;
  }

  /** Note a version that is too large to keep, unless a newer one is noted already. */
  markUnread(address: string, id: string, at: number): void {
    this.#db.prepare(
      "INSERT INTO unread (address, id, at) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT (address) DO UPDATE SET id = ?2, at = ?3 WHERE at < ?3",
    ).run(address, id, at);
  }

  /** How many addresses have a version that was too large to keep. */
  unreadCount(): number {
    return Number(this.#db.prepare("SELECT count(*) AS n FROM unread").get()?.n ?? 0);
  }

  /** Finish queued adds, then close the database. The store is unusable afterwards. */
  async close(): Promise<void> {
    await this.#lane;
    this.dispose();
    this.#db.close();
  }
}
