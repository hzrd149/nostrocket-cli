import { expect } from "@std/expect";
import {
  asyncScheduler,
  firstValueFrom,
  lastValueFrom,
  map,
  type Observable,
  of,
  Subject,
  throwError,
  timer,
} from "rxjs";
import { TestScheduler } from "rxjs/testing";
import { aborted$, keepRunning, Queue } from "../reactive.ts";

/** When each attempt started within `total` ms of virtual time, and whether it was asked for. */
function starts(
  total: number,
  attempt: (count: number) => Observable<{ type: string }>,
  ask?: number,
): [at: number, asked: boolean][] {
  const found: [number, boolean][] = [];
  new TestScheduler(() => {}).run(({ flush }) => {
    const began = asyncScheduler.now();
    const now$ = new Subject<boolean>();
    const running = keepRunning((asked) => {
      found.push([asyncScheduler.now() - began, asked]);
      return attempt(found.length);
    }, { first: 100, max: 800, now$ }).subscribe();
    if (ask !== undefined) timer(ask).subscribe(() => now$.next(true));
    timer(total).subscribe(() => running.unsubscribe());
    flush();
  });
  return found;
}

const failing = (after = 0) =>
  timer(after).pipe(map(() => {
    throw new Error("x");
  }));

Deno.test("keepRunning waits longer after each failure, up to a limit", () => {
  expect(starts(4_000, () => failing()).map(([at]) => at)).toEqual([0, 100, 300, 700, 1_500, 2_300, 3_100, 3_900]);
});

Deno.test("keepRunning starts over with short waits after an attempt that lasted", () => {
  const lasts = (count: number) => failing(count === 4 ? 5_000 : 0);
  expect(starts(6_100, lasts).map(([at]) => at)).toEqual([0, 100, 300, 700, 5_800, 6_000]);
});

Deno.test("keepRunning cuts a wait short when asked", () => {
  expect(starts(1_000, () => failing(), 350)).toEqual([[0, true], [100, false], [300, false], [350, true]]);
});

Deno.test("keepRunning also repeats what completes, reports every end, and stops at a fatal error", () => {
  const seen: string[] = [];
  let count = 0;
  new TestScheduler(() => {}).run(({ flush }) => {
    keepRunning(() => ++count < 3 ? of({ type: "value" }) : throwError(() => new Error("fatal")), {
      first: 10,
      max: 10,
      fatal: (error) => (error as Error).message === "fatal",
    }).subscribe({ next: ({ type }) => seen.push(type), error: (error) => seen.push(error.message) });
    flush();
  });
  expect(seen).toEqual(["value", "down", "value", "down", "fatal"]);
});

Deno.test("aborted$ also tells of a signal aborted before it was listened to", async () => {
  expect(await firstValueFrom(aborted$(AbortSignal.abort()).pipe(map(() => "gone")))).toBe("gone");
  const later = new AbortController();
  const gone = lastValueFrom(aborted$(later.signal).pipe(map(() => "gone")));
  later.abort();
  expect(await gone).toBe("gone");
});

Deno.test("Queue runs one job at a time, and a failure is only its own caller's", async () => {
  const queue = new Queue();
  const running = queue.run$.subscribe();
  const log: string[] = [];
  const job = (name: string) => async () => {
    log.push(`${name} starts`);
    await Promise.resolve();
    if (name === "b") throw new Error(name);
    log.push(`${name} ends`);
    return name;
  };
  const results = await Promise.allSettled(["a", "b", "c"].map((name) => queue.add(job(name))));
  running.unsubscribe();
  expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect(log).toEqual(["a starts", "a ends", "b starts", "c starts", "c ends"]);
});

Deno.test("Queue keeps a key serialized through failures and lets other keys run", async () => {
  const queue = new Queue();
  const running = queue.run$.subscribe();
  try {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const log: string[] = [];
    const a = queue.add(async () => {
      log.push("first");
      await first.promise;
    }, "same");
    const b = queue.add(async () => {
      log.push("second");
      started.resolve();
      await second.promise;
    }, "same");
    await queue.add(async () => {
      log.push("other");
    }, "independent");
    first.resolve();
    await a;
    await started.promise;
    const c = queue.add(() => {
      throw new Error("refused");
    }, "same");
    const d = queue.add(async () => {
      log.push("last");
    }, "same");
    await queue.add(async () => {
      log.push("other again");
    }, "independent");
    expect(log).toEqual(["first", "other", "second", "other again"]);
    second.resolve();
    await b;
    await expect(c).rejects.toThrow("refused");
    await d;
    expect(log.at(-1)).toBe("last");
  } finally {
    running.unsubscribe();
  }
});

Deno.test("Queue observes the newest job even when it was queued inside a job", async () => {
  const queue = new Queue();
  const running = queue.run$.subscribe();
  const pending = Promise.withResolvers<void>();
  try {
    await queue.add(async () => {
      void queue.add(() => pending.promise);
    });
    await queue.add(async () => {}, "other");
    const log: string[] = [];
    const last = queue.add(async () => {
      log.push("last");
    });
    await queue.add(async () => {
      log.push("other");
    }, "other");
    pending.resolve();
    await last;
    expect(log).toEqual(["other", "last"]);
  } finally {
    running.unsubscribe();
  }
});
