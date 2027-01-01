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
  groupBy,
  map,
  merge,
  mergeMap,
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

/** Run jobs in order per key. Separate keys can progress independently. */
export class Queue {
  readonly #jobs$ = new Subject<{ key: string; run: () => Promise<void>; done: Promise<void> }>();
  readonly run$: Observable<unknown> = this.#jobs$.pipe(
    groupBy(({ key }) => key, {
      // Reclaim the group when the last queued job settles. An idle timer could
      // split a group while the signer is waiting for the user.
      duration: (jobs) => jobs.pipe(switchMap(({ done }) => done)),
    }),
    mergeMap((jobs) => jobs.pipe(concatMap(({ run }) => run()))),
  );

  add<T>(job: () => Promise<T>, key = ""): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.#jobs$.next({
      key,
      // Let groupBy observe this job before it can enqueue another job itself.
      run: () => Promise.resolve().then(job).then(resolve, reject),
      done: promise.then(() => undefined, () => undefined),
    });
    return promise;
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
