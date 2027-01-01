import { RelayPool } from "applesauce-relay";
import { map, merge, type Observable, tap, timer } from "rxjs";

/** The longest wait between attempts to reach a relay that went away. */
const MAX_RECONNECT_DELAY = 10_000;

const backoff = (attempt: number) => timer(Math.min(1_000 * 1.5 ** attempt, MAX_RECONNECT_DELAY));

/**
 * A WebSocket that reports a close it did not ask for as unclean. applesauce-relay takes a clean close as intended and
 * never reconnects: a relay that restarts politely, or drops idle clients, would silently end every subscription on it
 * without an error, a completion or an event ever again.
 */
class RelaySocket extends WebSocket {
  #closing = false;

  override close(code?: number, reason?: string): void {
    this.#closing = true;
    super.close(code, reason);
  }

  override set onclose(handler: ((this: WebSocket, event: CloseEvent) => unknown) | null) {
    super.onclose = handler && ((event) => {
      const { code, reason } = event;
      handler.call(this, this.#closing ? event : new CloseEvent("close", { code, reason, wasClean: false }));
    });
  }

  override get onclose(): ((this: WebSocket, event: CloseEvent) => unknown) | null {
    return super.onclose;
  }
}

/**
 * The daemon's relay pool. Subscriptions outlive any outage: they reconnect for as long as someone listens. One-shot
 * requests and publishes keep applesauce's own bounded retries.
 */
export function createPool(): RelayPool {
  return new RelayPool({
    WebSocket: RelaySocket,
    subscriptionReconnect: { count: Infinity, delay: (_error, attempt) => backoff(attempt), resetOnSuccess: true },
  });
}

/** RelayOptions has no reconnectTimer. Install it on each relay as the pool creates it. */
export function reconnectOnWake(pool: RelayPool, wake$: Observable<unknown>) {
  return pool.added$.pipe(tap((relay) => {
    relay.reconnectTimer = (_error, attempts) => merge(backoff(attempts), wake$.pipe(map(() => 0)));
  }));
}
