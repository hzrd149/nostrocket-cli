import { expect } from "@std/expect";
import { Subject } from "rxjs";
import { problemAt, problemEvent, testKey } from "../../testing/events.ts";
import { eventually } from "../../testing/home.ts";
import { applyChanges, buildSnapshot, NOTHING_HELD, type Revision, type Snapshot, snapshots$ } from "../view.ts";

const id = "a".repeat(64);
const owner = testKey();
const at = problemAt(owner.pubkey, id);
const now = Math.floor(Date.now() / 1000);
const status = (snapshot: Snapshot) => snapshot.state.problems.get(at)?.head?.status;

Deno.test("an event dated ahead changes the state when it comes due, and only what changed is rebuilt", () => {
  const open = problemEvent(owner, { id, at: now - 10 });
  const closed = problemEvent(owner, { id, status: "closed", previous: open.id, genesis: open.id, at: now + 5_000 });
  const add = (event: typeof open, revision: number): Revision => ({ type: "add", event, revision });
  const held = applyChanges(NOTHING_HELD, [add(open, 1), add(closed, 2)]);
  const first = buildSnapshot(held, now);
  expect([status(first), first.due > now, held.revision]).toEqual(["open", true, 2]);
  const same = buildSnapshot({ ...held, revision: 3 }, first.due - 1, first);
  expect([same.state === first.state, same.actions === first.actions]).toEqual([true, true]);
  expect(status(buildSnapshot(held, first.due, first))).toBe("closed");
});

Deno.test("the state follows the clock without a new event", async () => {
  // The allowed clock skew is 900 s, so this one comes due in about a second.
  const open = problemEvent(owner, { id, at: now - 10 });
  const ahead = Math.floor(Date.now() / 1000) + 902;
  const closed = problemEvent(owner, { id, status: "closed", previous: open.id, genesis: open.id, at: ahead });
  const seen: (string | undefined)[] = [];
  const following = snapshots$(async () => [open, closed], new Subject()).subscribe((it) => seen.push(status(it)));
  try {
    await eventually(() => seen.length > 0, "the first state");
    await eventually(() => seen.at(-1) === "closed", "the event to come due");
    expect(seen[0]).toBe("open");
  } finally {
    following.unsubscribe();
  }
});

Deno.test("a burst of changes makes few states, and none is missing at the end", async () => {
  const changes$ = new Subject<Revision>();
  const seen: Snapshot[] = [];
  const following = snapshots$(async () => [], changes$).subscribe((it) => seen.push(it));
  try {
    for (let n = 0; n < 200; n++) {
      const event = problemEvent(owner, { id: n.toString(16).padStart(64, "0"), at: now });
      changes$.next({ type: "add", event, revision: n + 1 });
    }
    await eventually(() => seen.at(-1)?.held.revision === 200, "the last change");
    expect([seen.at(-1)!.state.problems.size, seen.length < 5]).toEqual([200, true]);
  } finally {
    following.unsubscribe();
  }
});
