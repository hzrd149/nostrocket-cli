/** An in-process NIP-01 relay for tests: nothing in the test suite may reach a public one. */
import { getReplaceableIdentifier, isReplaceable, type NostrEvent, verifyEvent } from "applesauce-core/helpers/event";
import { type Filter, matchFilters } from "applesauce-core/helpers/filter";

/** Options for {@link TestRelay.start}. */
export interface TestRelayOptions {
  /** Keep only the newest version per replaceable address, as most public relays do. Default: keep them all. */
  newestOnly?: boolean;
  /** Events stored from the start (not verified). */
  events?: NostrEvent[];
  /** Never send more stored events than this for one filter, whatever its `limit` asks. */
  maxLimit?: number;
  /** Say so in the relay information document (NIP-11). */
  statesLimit?: boolean;
}

interface Client {
  socket: WebSocket;
  subscriptions: Map<string, Filter[]>;
}

/** A relay on `127.0.0.1` with switches for every way a real one fails. */
export class TestRelay implements AsyncDisposable {
  /** `ws://127.0.0.1:<port>`; stable across {@link goOffline} and {@link goOnline}. */
  readonly url: string;
  /** Every EVENT received, accepted or not. */
  readonly published: NostrEvent[] = [];
  /** Filters of every REQ received. */
  readonly requests: Filter[][] = [];
  /** Refuse every EVENT with this `OK false` message. */
  reject: string | undefined;
  /** Stay connected but never answer: `publish` stores the event and withholds the OK, `req` ignores REQs. */
  hang: "all" | "publish" | "req" | undefined;
  /** Wait this many ms before answering a REQ. */
  delay = 0;
  /** Send these with every REQ's stored events, whatever it asked for. */
  stray: NostrEvent[] = [];
  /** Send nothing stored for a filter that names only kinds, as relays that want an author, id or tag. */
  scopedOnly = false;
  /** Answer every REQ with this CLOSED reason. */
  refuse: string | undefined;
  /** Say nothing at all to a request like this, as relays that only send a NOTICE do. */
  ignoreWhen?: (filters: Filter[]) => boolean;
  /** Answer a REQ with the CLOSED reason this returns, if any. */
  refuseWhen: ((filters: Filter[]) => string | undefined) | undefined;

  readonly #events = new Map<string, NostrEvent>();
  readonly #clients = new Set<Client>();
  #server?: Deno.HttpServer<Deno.NetAddr>;

  private constructor(
    private readonly newestOnly: boolean,
    private readonly maxLimit = Infinity,
    private readonly statesLimit = false,
  ) {
    this.url = `ws://127.0.0.1:${this.#listen(0)}`;
  }

  static start(options: TestRelayOptions = {}): TestRelay {
    const relay = new TestRelay(options.newestOnly === true, options.maxLimit, options.statesLimit);
    for (const event of options.events ?? []) relay.add(event);
    return relay;
  }

  /** Stored events, newest first. */
  get events(): NostrEvent[] {
    return sorted([...this.#events.values()]);
  }

  /** How many subscriptions are open. */
  get subscriptions(): number {
    return [...this.#clients].reduce((sum, client) => sum + client.subscriptions.size, 0);
  }

  /** How many sockets are open. */
  get connections(): number {
    return this.#clients.size;
  }

  /** Store an event without publishing it over a socket, and send it to matching subscriptions. False for a repeat. */
  add(event: NostrEvent): boolean {
    if (this.#events.has(event.id)) return false;
    if (this.newestOnly && isReplaceable(event.kind)) {
      const address = (e: NostrEvent) => `${e.kind}:${e.pubkey}:${getReplaceableIdentifier(e)}`;
      const held = [...this.#events.values()].find((e) => isReplaceable(e.kind) && address(e) === address(event));
      if (held) {
        if (sorted([held, event])[0] === held) return false;
        this.#events.delete(held.id);
      }
    }
    this.#events.set(event.id, event);
    for (const client of this.#clients) {
      for (const [id, filters] of client.subscriptions) {
        if (matchFilters(filters, event)) send(client, ["EVENT", id, event]);
      }
    }
    return true;
  }

  /** Drop an event, as a relay that forgets. */
  forget(id: string): void {
    this.#events.delete(id);
  }

  /** Close every subscription with a CLOSED message. */
  closeSubscriptions(reason = "error: closed by test"): void {
    for (const client of this.#clients) {
      for (const id of client.subscriptions.keys()) send(client, ["CLOSED", id, reason]);
      client.subscriptions.clear();
    }
  }

  /** Cut every connection and refuse new ones until {@link goOnline}. */
  async goOffline(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    for (const { socket } of this.#clients) {
      if (socket.readyState <= WebSocket.OPEN) socket.close();
    }
    this.#clients.clear();
    // Upgraded sockets are already closing; waiting for the peer to finish the handshake would only slow tests.
    await server?.shutdown();
  }

  /** Listen again on the same port, with the events still there. */
  goOnline(): void {
    if (!this.#server) this.#listen(Number(new URL(this.url).port));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.goOffline();
  }

  #listen(port: number): number {
    this.#server = Deno.serve({ hostname: "127.0.0.1", port, onListen() {} }, (request) => {
      if (request.headers.get("upgrade") !== "websocket") {
        return this.statesLimit
          ? Response.json({ limitation: { max_limit: this.maxLimit } })
          : new Response("test relay", { status: 400 });
      }
      const { socket, response } = Deno.upgradeWebSocket(request);
      const client: Client = { socket, subscriptions: new Map() };
      socket.onopen = () => this.#clients.add(client);
      socket.onclose = () => this.#clients.delete(client);
      socket.onerror = () => this.#clients.delete(client);
      socket.onmessage = (message) => this.#receive(client, String(message.data));
      return response;
    });
    return this.#server.addr.port;
  }

  #receive(client: Client, text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return send(client, ["NOTICE", "error: not JSON"]);
    }
    if (!Array.isArray(message)) return send(client, ["NOTICE", "error: not a message"]);
    const [verb, ...rest] = message;
    if (verb === "EVENT") this.#publish(client, rest[0] as NostrEvent);
    else if (verb === "REQ") this.#request(client, String(rest[0]), rest.slice(1) as Filter[]);
    else if (verb === "CLOSE") client.subscriptions.delete(String(rest[0]));
    else send(client, ["NOTICE", `error: unknown message ${verb}`]);
  }

  #publish(client: Client, event: NostrEvent): void {
    this.published.push(event);
    if (this.hang === "all") return;
    const answer = (ok: boolean, reason = "") => {
      if (!this.hang || this.hang === "req") send(client, ["OK", event?.id, ok, reason]);
    };
    if (this.reject !== undefined) return answer(false, this.reject);
    let valid = false;
    try {
      // A fresh object: a verified mark cached on the publisher's instance must not vouch for this one.
      valid = verifyEvent({ ...event });
    } catch {
      // malformed
    }
    if (!valid) return answer(false, "invalid: bad event");
    // NIP-01: ephemeral events are passed on, never stored.
    if (event.kind >= 20000 && event.kind < 30000) {
      this.add(event);
      this.forget(event.id);
      return answer(true);
    }
    const known = this.#events.has(event.id);
    this.add(event);
    answer(true, known ? "duplicate: already have this event" : "");
  }

  #request(client: Client, id: string, filters: Filter[]): void {
    this.requests.push(filters);
    if (this.hang === "all" || this.hang === "req" || this.ignoreWhen?.(filters)) return;
    const refusal = this.refuse ?? this.refuseWhen?.(filters);
    if (refusal !== undefined) return send(client, ["CLOSED", id, refusal]);
    client.subscriptions.set(id, filters);
    const answer = () => {
      const found = new Map<string, NostrEvent>();
      for (const filter of filters) {
        if (
          this.scopedOnly && !Object.keys(filter).some((key) => key === "ids" || key === "authors" || key[0] === "#")
        ) {
          continue;
        }
        const matches = this.events.filter((event) => matchFilters([filter], event));
        const limit = Math.min(filter.limit ?? matches.length, this.maxLimit);
        for (const event of matches.slice(0, limit)) found.set(event.id, event);
      }
      for (const event of [...sorted([...found.values()]), ...this.stray]) send(client, ["EVENT", id, event]);
      send(client, ["EOSE", id]);
    };
    if (this.delay) setTimeout(answer, this.delay);
    else answer();
  }
}

function send(client: Client, message: unknown[]): void {
  if (client.socket.readyState === WebSocket.OPEN) client.socket.send(JSON.stringify(message));
}

/** Newest first; ties by lowest id (NIP-01). */
function sorted(events: NostrEvent[]): NostrEvent[] {
  return events.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
}
