/** Stream helpers shared by the daemon and the CLI. */
import {
  asyncScheduler,
  catchError,
  concatMap,
  concatWith,
  defer,
  EMPTY,
  expand,
  fromEvent,
  map,
  merge,
  NEVER,
  type Observable,
  of,
  Subject,
  switchMap,
  take,
  throwError,
  timer,
} from "rxjs";

/** Emitted when an attempt ended; the next one starts after `retryIn` ms. */
export interface Down {
  type: "down";
  error: unknown;
  retryIn: number;
}

/** What an attempt that completed is reported as. */
export class Ended extends Error {
  override message = "the stream ended";
}

export interface KeepRunningOptions {
  /** First wait after a failure, in ms. It doubles up to `max`, and starts over after an attempt that outlived `max`. */
  first: number;
  max: number;
  /** Cuts a wait short; says whether somebody asked for that. */
  now$?: Observable<boolean>;
  /** Errors that end the whole stream. */
  fatal?: (error: unknown) => boolean;
}

/**
 * Run `attempt` again whenever it fails or completes. Unlike `retry`, the outage itself is part of the stream, so
 * whoever reports health or progress sees it. `attempt` is told whether somebody asked for it, rather than a timer.
 */
export function keepRunning<T extends { type: string }>(
  attempt: (asked: boolean) => Observable<T>,
  { first, max, now$ = NEVER, fatal = () => false }: KeepRunningOptions,
): Observable<T | Down> {
  const run = (asked: boolean, retryIn: number) =>
    defer((): Observable<T | Down> => {
      const began = asyncScheduler.now();
      return attempt(asked).pipe(
        concatWith(throwError(() => new Ended())),
        catchError((error) => {
          if (fatal(error)) return throwError(() => error);
          return of<Down>({ type: "down", error, retryIn: asyncScheduler.now() - began > max ? first : retryIn });
        }),
      );
    });
  // `expand` keeps the restarts flat: resubscribing from inside `catchError` would nest one level deeper each time.
  return run(true, first).pipe(expand((message) => {
    if (message.type !== "down") return EMPTY;
    const { retryIn } = message as Down;
    return merge(timer(retryIn).pipe(map(() => false)), now$).pipe(
      take(1),
      switchMap((asked) => run(asked, Math.min(retryIn * 2, max))),
    );
  }));
}

/** Seconds since the epoch, by the scheduler's clock so tests can move it. */
export const unixNow = (): number => Math.floor(asyncScheduler.now() / 1000);

/** Emits once when `signal` is aborted, at once if it already is. */
export const aborted$ = (signal: AbortSignal): Observable<unknown> =>
  defer(() => signal.aborted ? of(true) : fromEvent(signal, "abort").pipe(take(1)));

/** Runs jobs one at a time, in order, while {@link run$} is subscribed. */
export class Queue {
  readonly #jobs$ = new Subject<() => Promise<void>>();
  readonly run$: Observable<unknown> = this.#jobs$.pipe(concatMap((job) => job()));

  add<T>(job: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => this.#jobs$.next(() => job().then(resolve, reject)));
  }
}

/**
 * Gives the event loop a turn after every `budget` ms of work. Promises alone never do: a long run of them holds up
 * timers, sockets and everybody who waits for an answer.
 */
export function breather(budget: number): () => Promise<void> {
  let since = -Infinity;
  return async () => {
    if (performance.now() - since < budget) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    since = performance.now();
  };
}
