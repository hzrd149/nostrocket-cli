/**
 * The one way every write takes: resolve, ask the relays again, plan, confirm, sign, check what was signed, publish.
 * A handler supplies the plan; nothing here knows what a problem or a rocket is.
 */
import { type NostrEvent, verifyEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { getInboxes, getOutboxes } from "applesauce-core/helpers/mailboxes";
import { concatMap, groupBy, lastValueFrom, mergeMap, Subject, timer } from "rxjs";
import {
  DELETION_KIND,
  PROBLEM_KIND,
  type ProblemNode,
  ROCKET_KIND,
  type UnsignedTemplate,
} from "../../protocol/mod.ts";
import { mayRevise } from "../../protocol/authority.ts";
import { unixNow } from "../../reactive.ts";
import { CliError, type ErrorCode, toCliError } from "../../rpc/errors.ts";
import { typed } from "../../rpc/effects.ts";
import type {
  ConfirmOptions,
  RelayResult,
  WriteFailure,
  WriteOptions,
  WriteOutcome,
  WriteSubject,
} from "../../rpc/types.ts";
import { candidates, isoTime, npub, settleCommands } from "../dto.ts";
import { parseKey, Reader } from "../resolve.ts";
import type { Handlers } from "../main.ts";
import type { HandlerContext } from "../server.ts";
import type { SessionAccess, WriteSigner } from "../session.ts";
import { applyChanges, buildSnapshot, isRelevant, type Snapshot } from "../view.ts";
import { answers, ask, WRITE_TIMINGS } from "./ask.ts";

/** NIP-65. */
const RELAY_LIST_KIND = 10002;

/** Within this many seconds a repeat of the same text is a retry, not a second statement. */
export const RECENT = 3_600;
/** Relays used from the signer's NIP-65 list, from each tagged person's, and in all. */
const OWN_RELAYS = 5;
const THEIR_RELAYS = 3;
const LISTED_RELAYS = 10;
/** Answers may raise new questions, such as about the maintainers they name, this many times. */
const ROUNDS = 12;
/** After so many rounds questions that are only good to know stay as they are, or strangers could go on for ever. */
const MINOR_ROUNDS = 2;
/** ID of an event that is not signed yet, while its effect is tried out. */
export const UNSIGNED = "0".repeat(64);

/** The command that shows what a write is about, as far as what was typed says so. */
function subjectCommand(method: string, params: Record<string, unknown>): string | undefined {
  const show = (command: string, ref: unknown) => {
    const text = typed(ref);
    return text && `nostrocket ${command} ${text}`;
  };
  const { ref, rocket, parents } = params;
  if (method === "merit.vote" || method === "rocket.applyMerit") return show("merit show", ref);
  if (method.startsWith("problem.")) return show("context", ref ?? (parents as string[] | undefined)?.[0]);
  return show("rocket show", ref ?? rocket);
}

/** What to do about an error that comes without advice, mostly from the protocol library. */
export function advice(code: ErrorCode, method: string, params: Record<string, unknown>): string | undefined {
  const see = subjectCommand(method, params);
  switch (code) {
    case "BAD_REQUEST":
      return "Nothing was published. Correct the command; --help shows examples.";
    case "CONFLICT":
      return `Nothing was published. Read it again${see ? ` with \`${see}\`` : ""}, then decide anew.`;
    case "INVALID_TRANSITION":
      return `Nothing was published.${see && params.ref ? ` \`${see}\` lists the statuses you may set.` : ""}`;
    case "NOT_FOUND":
      return "Nothing was published. `nostrocket problem list --all-trees` and `nostrocket merit list --all-trees` " +
        "show IDs.";
    case "PERMISSION":
      return "Nothing was published. `nostrocket signer status` shows who you sign as" +
        (see ? `, and \`${see}\` who may do this.` : ".");
    case "REFUSED":
      return "Nothing was published.";
    default:
      // It may have failed after the event went out.
      return undefined;
  }
}

/**
 * Write handlers that always say what became of the event. When no relay answers while what was typed is looked up,
 * the readers that do it do not know that nothing was published. Errors without advice get some.
 */
export function writing(handlers: Handlers): Handlers {
  const table = Object.entries(handlers) as [string, (params: unknown, ctx: HandlerContext) => Promise<unknown>][];
  return Object.fromEntries(table.map(([method, run]) => [method, async (params: unknown, ctx: HandlerContext) => {
    try {
      return await run(params, ctx);
    } catch (thrown) {
      const error = toCliError(thrown);
      const { code, message, data } = error;
      const details = (data ?? {}) as Partial<WriteFailure>;
      const hint = error.hint ?? advice(code, method, params as Record<string, unknown>) ??
        (details.outcome === "not-published" ? "Nothing was published." : undefined);
      if (code !== "RELAYS_UNAVAILABLE" || details.outcome) throw new CliError(code, message, hint, data);
      throw new CliError(code, message, hint, { ...details, outcome: "not-published", retry: "safe" });
    }
  }])) as Handlers;
}

/** Runs jobs with the same key one after another, and others side by side. */
class Lanes {
  readonly #jobs$ = new Subject<{ key: string; run: () => Promise<void> }>();

  constructor() {
    // Lives as long as the session. A lane costs a few bytes, so none is ever closed.
    this.#jobs$.pipe(
      groupBy(({ key }) => key),
      mergeMap((lane$) => lane$.pipe(concatMap(({ run }) => run()))),
    ).subscribe();
  }

  run<T>(key: string, job: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => this.#jobs$.next({ key, run: () => job().then(resolve, reject) }));
  }
}

const lanes = new WeakMap<SessionAccess, Lanes>();

/** What a write is going to do, worked out from fresh state. */
export interface Plan {
  template: UnsignedTemplate;
  /** One sentence for whoever has to confirm it. */
  summary: string;
  subject: WriteSubject;
  checks?: string[];
  /** An event that already says this, so there is nothing to publish. */
  existing?: string;
  /** Needs `confirm: true`. */
  confirm?: boolean;
  /** Whether running the command again after an uncertain outcome could publish a second event. */
  retry: WriteFailure["retry"];
  /** The command that shows whether the event arrived. */
  check: (id: string) => string;
  /** Asks the relays again right before signing, and after it: the signer may take minutes, and live updates may fail. */
  recheck?: () => Promise<void>;
  /** Throws when the plan no longer fits the state. Runs before signing, and after it, which may take minutes. */
  still?: (snapshot: Snapshot) => void;
  /** Asks the relays again after publishing, so that `landed` sees what others published at the same time. */
  reask?: () => Promise<void>;
  /** Look a second time a moment later. For what another session of the same key could silently undo. */
  settle?: boolean;
  /** Looks at the state with the event in it: an error when it does not count, a string to warn. */
  landed?: (snapshot: Snapshot, id: string) => CliError | string | Landed | undefined;
}

/** Warn, and correct what the plan said about the outcome. */
export interface Landed {
  warning?: string;
  subject: WriteSubject;
}

/** One write in progress. */
export class Write {
  /** The newest NIP-65 relay list seen of each key. Whoever has none, or an unreachable one, is simply not in it. */
  readonly #lists = new Map<string, NostrEvent>();
  #listsAsked?: Promise<void>;
  #people: readonly string[] = [];
  /** What the relays said, for a dry run. */
  readonly #checks: string[] = [];
  readonly #warned = new Set<string>();

  private constructor(
    private readonly session: SessionAccess,
    private readonly params: WriteOptions & ConfirmOptions,
    readonly ctx: HandlerContext,
    readonly reader: Reader,
    /** Key the event is by. */
    readonly author: string,
    private readonly signer?: WriteSigner,
  ) {}

  static async begin(
    session: SessionAccess,
    params: WriteOptions & ConfirmOptions,
    ctx: HandlerContext,
  ): Promise<Write> {
    if (params.pubkey !== undefined && !params.dryRun) {
      throw new CliError("BAD_REQUEST", "--pubkey only works with --dry-run", "The daemon's signer signs real writes.");
    }
    const key = params.pubkey === undefined ? undefined : parseKey(params.pubkey);
    const signer = key ? undefined : await session.signer(ctx).catch((error) => {
      if (!params.dryRun || !(error instanceof CliError) || error.code !== "NO_SIGNER") throw error;
      throw new CliError("NO_SIGNER", error.message, "Add --pubkey <npub> to see what that key would publish.");
    });
    const reader = await Reader.open(session.feed, {}, ctx, false);
    return new Write(session, params, ctx, reader, key ?? signer!.pubkey, signer);
  }

  /** Warn once: a write asks the same questions several times. */
  warn(message: string): void {
    if (this.#warned.has(message)) return;
    this.#warned.add(message);
    this.ctx.warn(message);
  }

  get snapshot(): Snapshot {
    return this.reader.snapshot;
  }

  /** Run `job` when no other write with this key runs, so it builds on what the last one published. */
  lane<T>(key: string, job: () => Promise<T>): Promise<T> {
    if (this.params.dryRun) return job();
    const own = lanes.get(this.session) ?? new Lanes();
    lanes.set(this.session, own);
    return own.run(key, job);
  }

  /**
   * Ask the relays for what a decision depends on, until their answers raise no new question. Fails when none answered,
   * or with `all` when any did not; the author's own write relays are then asked too, since states are published there.
   * `people` will be told: their relay lists are fetched at the same time. `minor` questions concern what anybody can
   * publish, such as claims, or what only informs: no endless, incomplete or unreadable answer to them stops the
   * write. What `questions` asks for as well is decisive all the same.
   * With `onlyOwn` nothing but the author's own events has to be complete and readable: for what must work although
   * somebody else with a say publishes in order to prevent it.
   */
  async refresh(
    questions: (snapshot: Snapshot) => Filter[],
    { all = false, allowMissing = false, minor = () => [], onlyOwn = false, people = [] }: {
      all?: boolean;
      allowMissing?: boolean;
      minor?: (snapshot: Snapshot) => Filter[];
      onlyOwn?: boolean;
      people?: readonly string[];
    } = {},
  ): Promise<void> {
    if (people.length) this.#people = people;
    this.#listsAsked ??= this.#askLists([this.author, ...people]);
    const { store, feed } = this.session;
    const asked = new Map<string, Set<string>>();
    const silent = new Map<string, string>();
    const truncated: { relay: string; question: Filter }[] = [];
    const unread: { relay: string; event: NostrEvent; signed: boolean }[] = [];
    const ownList: Filter = { kinds: [RELAY_LIST_KIND], authors: [this.author] };
    let outboxes: string[] = [];
    let extra: Filter[] = [];
    const extras: Filter[] = [];
    /** What the write depends on, as things stand after the last round. */
    let decisive: Filter[] = [];
    const states = (asked: Filter[]) => asked.filter((question) => question["#d"] && question.authors);
    const admit = (wanted: Filter[]) => async (event: NostrEvent, relay: string) => {
      if (event.kind === RELAY_LIST_KIND) return this.#keepList(event);
      if (isRelevant(event) && await store.add(event)) return;
      if (answers(states(wanted), event)) unread.push({ relay, event, signed: verifyEvent({ ...event }) });
    };
    this.reader.snapshot = await feed.current();
    for (let round = 0;; round++) {
      if (all) outboxes = await this.#ownRelays();
      const relays = new Set([...await this.session.relays(), ...outboxes].map((url) => this.session.pool.relay(url)));
      if (round < MINOR_ROUNDS) extras.push(...extra = minor(this.snapshot));
      decisive = [...questions(this.snapshot), ...all ? [ownList] : []];
      const wanted = [...decisive, ...extra];
      const open = [...relays].filter(({ url }) => !silent.has(url)).flatMap((relay) => {
        const known = asked.get(relay.url) ?? new Set();
        const filters = wanted.filter((question) => !known.has(JSON.stringify(question)));
        asked.set(relay.url, new Set([...known, ...filters.map((question) => JSON.stringify(question))]));
        return filters.length ? [{ relay, filters }] : [];
      });
      if (!open.length) break;
      if (round >= ROUNDS) {
        throw new CliError(
          "CONFLICT",
          "Every answer from the relays named more people or problems to ask about; nothing was published",
          "Retry in a moment.",
        );
      }
      for (
        const answer of await ask(
          open,
          admit(wanted),
          all,
          extra.filter((question) => !isCovered(question, decisive)),
        )
      ) {
        if (answer.error) silent.set(answer.relay, answer.error);
        truncated.push(...answer.truncated.map((question) => ({ relay: answer.relay, question })));
      }
      this.reader.snapshot = await feed.current();
    }
    // Going on without a revision or state that was asked for by its address would undo what it says.
    const [crucial, others] = [true, false].map((it) =>
      unread.filter(({ event }) => answers(states(decisive), event) === it)
    );
    for (const { relay, signed } of crucial) {
      // An event nobody signed may have taken the place of a real one on a relay that does not check.
      if (!signed) silent.set(relay, "sent a state with an invalid signature");
    }
    const outbox = new Set(outboxes.map((url) => this.session.pool.relay(url).url));
    const own = new Set((await this.session.relays()).map((url) => this.session.pool.relay(url).url));
    const count = asked.size;
    const missing = [...silent].map(([relay, error]) =>
      `${relay} (${error}${outbox.has(relay) && !own.has(relay) ? "; from your relay list" : ""})`
    );
    const details = { outcome: "not-published", retry: "safe", relays: missing } as const;
    if (missing.length === count) {
      throw new CliError(
        "RELAYS_UNAVAILABLE",
        "No relay answered, so the current state is unknown; nothing was published",
        "Check the network and `nostrocket status`, then retry.",
        details,
      );
    }
    const newer = crucial.find(({ event, signed }) =>
      signed && (onlyOwn ? event.pubkey === this.author : hasSay(this.snapshot, event)) &&
      isNewest(this.snapshot, event)
    );
    if (newer) {
      const { event: { id, kind, pubkey, created_at } } = newer;
      throw new CliError(
        "REFUSED",
        `${newer.relay} has event ${id} (kind ${kind}, by ${npub(pubkey)}, ${
          isoTime(created_at)
        }), which is too large ` +
          "or malformed to read. Publishing without knowing what it says could undo it",
        "Nothing was published. Its author has to replace it with one that readers accept.",
        { ...details, unread: id },
      );
    }
    if (missing.length && all && !allowMissing) {
      throw new CliError(
        "RELAYS_UNAVAILABLE",
        `${missing.length} of ${count} relays did not answer, and one may hold a newer rocket state; nothing was ` +
          `published: ${missing.join(", ")}`,
        "Retry when they answer. Remove a dead relay with `nostrocket config set relays …`, or, when it is from your " +
          "relay list (kind 10002), with the app you keep that list in.",
        details,
      );
    }
    const matters = (question: Filter) =>
      onlyOwn
        ? isDecisive(question) && question.authors!.every((key) => key === this.author)
        : all || isDecisive(question);
    // One that later answers made pointless, such as about a maintainer who turns out to be removed, is let go.
    const cut = truncated.filter(({ question }) => isCovered(question, decisive) && matters(question));
    if (cut.length) {
      throw new CliError(
        "RELAYS_UNAVAILABLE",
        `${[...new Set(cut.map(({ relay }) => relay))].join(", ")} has more events than can be read, so what this ` +
          "depends on may be missing; nothing was published",
        "Somebody with a say here publishes very many events. Use relays that hold fewer of them. A problem's owner can " +
          "always take a maintainer's say away with `nostrocket problem maintainers remove PROBLEM NPUB`.",
        details,
      );
    }
    if (truncated.length) {
      const relays = [...new Set(truncated.map(({ relay }) => relay))].join(", ");
      this.warn(
        `${relays} did not send everything it has about this; claims, comments or other revisions may be missing`,
      );
    }
    const obscure = others.find(({ event, signed }) =>
      signed && hasSay(this.snapshot, event) && isNewest(this.snapshot, event)
    );
    if (obscure) {
      this.warn(`${obscure.relay} has event ${obscure.event.id}, which cannot be read; what is said here may be older`);
    }
    if (!minor(this.snapshot).every((question) => isCovered(question, extras))) {
      this.warn("claims kept arriving while the relays were asked; one that was withdrawn may still be counted");
    }
    if (missing.length) this.warn(`not asked for the current state: ${missing.join(", ")}`);
    this.#checks[0] = `${count - missing.length} of ${count} relays confirmed the state this builds on`;
  }

  /** The state as it would be with this event published. */
  tryOut(template: UnsignedTemplate): { event: NostrEvent; snapshot: Snapshot } {
    const event = { ...template, pubkey: this.author, id: UNSIGNED, sig: "0".repeat(128) };
    const { held } = this.snapshot;
    const next = applyChanges(held, [{ type: "add", event, revision: held.revision }]);
    return { event, snapshot: buildSnapshot(next, unixNow(), this.snapshot) };
  }

  /** Carry the plan out, or with `dryRun` describe it. */
  async commit(plan: Plan): Promise<WriteOutcome> {
    const { template, subject, existing } = plan;
    if (!existing && !isRelevant({ ...template, pubkey: this.author, id: UNSIGNED, sig: "0".repeat(128) })) {
      throw new CliError("REFUSED", "Readers would not take this event: it is too large or malformed");
    }
    if (!existing) this.#mustKeep(plan);
    if (this.params.dryRun) return await this.#describe(plan);
    if (existing) return { id: existing, unchanged: true, ...subject, relays: { accepted: [], failed: [] } };
    if (plan.confirm && this.params.confirm !== true) {
      throw new CliError(
        "CONFIRM_REQUIRED",
        `Needs confirmation: ${plan.summary}`,
        "Nothing was published. Look at it with --dry-run, then repeat the command with --yes (confirm: true).",
        { summary: plan.summary, ...subject, kind: template.kind },
      );
    }
    const hints = await this.#hints();
    const event = await this.#sign(plan);
    return await this.#publish(plan, event, hints);
  }

  async #describe(plan: Plan): Promise<WriteOutcome> {
    const { kind, created_at, tags, content } = plan.template;
    const { allowed, refused } = await this.session.filterHints(await this.#hints());
    // `relay()` normalizes URLs, so two spellings of one relay are one.
    const relays = [...await this.session.relays(), ...allowed].map((url) => this.session.pool.relay(url).url);
    const own = this.session.signerStatus();
    return {
      dryRun: true,
      event: { kind, pubkey: this.author, created_at, tags, content },
      ...(own.state === "ready" && own.pubkey === this.author ? {} : { withoutSigner: true }),
      summary: plan.summary,
      checks: [...this.#checks, ...plan.checks ?? []],
      ...(plan.confirm ? { needsConfirm: true } : {}),
      ...(plan.existing ? { existing: plan.existing } : {}),
      ...plan.subject,
      // It would follow on an event that does not exist, perhaps with an ID that a real run does not use.
      next: undefined,
      relays: plan.existing ? [] : [...new Set(relays)],
      ...(refused.length ? { refused } : {}),
    };
  }

  /** A daemon that forgets what it learns, a withdrawn vote say, has no business changing a ledger. */
  #mustKeep({ template }: Plan): void {
    const unsaved = template.kind === ROCKET_KIND ? this.session.store.catchUp() : undefined;
    if (!unsaved) return;
    throw new CliError(
      "REFUSED",
      `A rocket's ledger is not changed while the daemon cannot save what it learns: ${unsaved}`,
      "Nothing was published. Make room on the disk of the data directory, then run the command again.",
      { outcome: "not-published", retry: "safe" },
    );
  }

  async #sign(plan: Plan): Promise<NostrEvent> {
    try {
      await plan.recheck?.();
      plan.still?.(await this.session.feed.current());
      if (this.ctx.signal.aborted) throw new CliError("TIMEOUT", "The caller went away; nothing was published");
      this.#mustKeep(plan);
      const event = checkSigned(await this.signer!.sign(plan.template), plan.template, this.author);
      await plan.recheck?.();
      plan.still?.(await this.session.feed.current());
      return event;
    } catch (thrown) {
      const { code, message, hint, data } = toCliError(thrown);
      const known = typeof data === "object" && data !== null && !Array.isArray(data) ? data : {};
      throw new CliError(code, message, hint, { ...known, outcome: "not-published", retry: "safe" });
    }
  }

  async #publish(plan: Plan, event: NostrEvent, hints: string[]): Promise<WriteOutcome> {
    const { id } = event;
    const { relays, unsaved } = await this.session.publish(event, { hints }).catch((error) => {
      throw publishFailure(error, plan, id);
    });
    if (unsaved) this.warn(`published, but not saved in the local cache: ${unsaved}. Do not publish it again`);
    const accepted = relays.filter(({ ok }) => ok).map(({ relay }) => relay);
    const failed = compact(relays);
    if (failed.length) {
      this.warn(
        `${failed.length} of ${relays.length} relays did not confirm it: ` +
          failed.map(({ relay, reason, message }) => `${relay} (${message ?? reason})`).join(", "),
      );
    }
    // The event is out, so whatever goes wrong from here on must not look as if it were not.
    let subject = await this.#look(plan, id);
    if (plan.settle) {
      if (!await this.#isLive()) {
        this.warn(
          "no configured relay sends live updates, so a change that another session of yours publishes at the same time " +
            "may replace this one unnoticed. Use one session at a time",
        );
      }
      await lastValueFrom(timer(WRITE_TIMINGS.settle));
      subject = await this.#look(plan, id);
    }
    const own = new Set((await this.session.relays()).map((url) => this.session.pool.relay(url).url));
    if (!accepted.some((relay) => own.has(relay))) {
      const details: WriteFailure = {
        id,
        outcome: "elsewhere",
        retry: "check-first",
        check: plan.check(id),
        accepted,
        relays: failed,
      };
      throw new CliError(
        "UNCERTAIN",
        `Event ${id} was published, but only on ${accepted.join(", ")}. None of the configured relays took it, so ` +
          "whoever reads those does not see it",
        "`details.relays` has each reason. Do not run the command again before a configured relay accepts such events.",
        details,
      );
    }
    return { id, ...plan.subject, ...subject, relays: { accepted, failed } };
  }

  /** Ask what became of a published event. Throws when it does not count. */
  async #look(plan: Plan, id: string): Promise<WriteSubject> {
    await plan.reask?.().catch(() => this.warn("could not check whether somebody else published at the same time"));
    const landed = plan.landed?.(await this.session.feed.current(), id);
    if (landed instanceof CliError) throw landed;
    const { warning, subject } = typeof landed === "object" ? landed : { warning: landed, subject: {} };
    if (warning) this.warn(warning);
    return subject;
  }

  /** Whether some configured relay reports new events by itself. */
  async #isLive(): Promise<boolean> {
    const health = await this.session.feed.health();
    return [...health?.values() ?? []].some(({ hint, state, unfollowed }) =>
      !hint && state === "live" && unfollowed.length > 0 && unfollowed.every((refusal) => refusal === undefined)
    );
  }

  /** Relays to publish to besides the configured ones: where the author writes, and where those concerned read. */
  async #hints(): Promise<string[]> {
    await (this.#listsAsked ??= this.#askLists([this.author]));
    const own = this.#lists.get(this.author);
    const theirs = this.#people.flatMap((key) => {
      const list = this.#lists.get(key);
      return list ? getInboxes(list).slice(0, THEIR_RELAYS) : [];
    });
    return [...new Set([...own ? getOutboxes(own).slice(0, OWN_RELAYS) : [], ...theirs])].slice(0, LISTED_RELAYS);
  }

  /** The author's own write relays that events go to and that may be contacted. */
  async #ownRelays(): Promise<string[]> {
    await this.#listsAsked;
    const list = this.#lists.get(this.author);
    return list ? (await this.session.filterHints(getOutboxes(list).slice(0, OWN_RELAYS))).allowed : [];
  }

  #keepList(event: NostrEvent): void {
    if ((this.#lists.get(event.pubkey)?.created_at ?? -1) < event.created_at && verifyEvent(event)) {
      this.#lists.set(event.pubkey, event);
    }
  }

  async #askLists(keys: readonly string[]): Promise<void> {
    const filters = [{ kinds: [RELAY_LIST_KIND], authors: [...new Set(keys)] }];
    const relays = new Set((await this.session.relays()).map((url) => this.session.pool.relay(url)));
    await ask([...relays].map((relay) => ({ relay, filters })), (event) => this.#keepList(event), false);
  }
}

/** Whether what a question asks for decides who may write or what is current, rather than being good to know. */
const isDecisive = ({ kinds = [], authors, ...rest }: Filter): boolean =>
  authors !== undefined &&
  kinds.every((kind) =>
    kind === ROCKET_KIND || kind === DELETION_KIND || (kind === PROBLEM_KIND && rest["#d"] !== undefined)
  );

/** Whether one of the questions asked for everything that this one asks for. */
const isCovered = (question: Filter, asked: readonly Filter[]): boolean =>
  asked.some((other) => {
    const [mine, theirs] = [question, other].map((filter) => new Map<string, unknown>(Object.entries(filter)));
    return [...theirs].every(([key, values]) => {
      const wanted = mine.get(key);
      return Array.isArray(values) && Array.isArray(wanted)
        ? wanted.every((value) => values.includes(value))
        : values === wanted;
    });
  });

/** Whether the author of an event decides anything at its address as things stand, so that not reading it is a risk. */
function hasSay({ state }: Snapshot, { kind, pubkey, tags }: NostrEvent): boolean {
  if (kind !== PROBLEM_KIND) return true; // A rocket's states are only asked for from its creator.
  const id = tags.find(([name]) => name === "d")?.[1];
  return [...state.problems.values()].some((node) => node.problemId === id && mayRevise(state, node, pubkey));
}

/** Whether nothing newer is held from the same key at the same address. */
function isNewest({ held }: Snapshot, { kind, pubkey, created_at, tags }: NostrEvent): boolean {
  const address = (tags: string[][]) => tags.find(([name]) => name === "d")?.[1];
  return ![...held.problems.values()].some((event) =>
    event.kind === kind && event.pubkey === pubkey && event.created_at > created_at &&
    address(event.tags) === address(tags)
  );
}

/**
 * The signed event with nothing but its own fields, or `REFUSED` when it is not exactly what was asked for. The session
 * compares the fields too; this is the last check before an event leaves, so it trusts nobody.
 */
export function checkSigned(event: NostrEvent, template: UnsignedTemplate, author: string): NostrEvent {
  const { id, pubkey, created_at, kind, tags, content, sig } = event;
  // A new object: `verifyEvent` remembers its verdict on the one it was given.
  const clean = { id, pubkey, created_at, kind, tags, content, sig };
  const same = pubkey === author && kind === template.kind && created_at === template.created_at &&
    content === template.content && JSON.stringify(tags) === JSON.stringify(template.tags);
  if (!same) throw new CliError("REFUSED", "The signer returned a different event than the one it was given");
  if (!verifyEvent(clean)) throw new CliError("REFUSED", "The signer returned an event with an invalid signature");
  return clean;
}

/** The error for an event that is published but does not count, because another one was at the same time. */
export function superseded(
  what: string,
  id: string,
  current: { id: string; author: string } | undefined,
  /** Whether the current one lacks the change. */
  reapply: boolean,
  check: string,
): CliError {
  const by = current ? `${current.id} by ${npub(current.author)}` : "another one with the same timestamp";
  const details: WriteFailure = {
    id,
    outcome: "superseded",
    retry: "check-first",
    check,
    ...(current ? { current: current.id } : {}),
    reapply,
  };
  return new CliError(
    "CONFLICT",
    `Event ${id} was published, but ${what} published at the same time counts instead: ${by}`,
    reapply
      ? `It does not have your change. Read it with \`${check}\`; if you still want the change, run the command again.`
      : "It already says what you wanted to change, so there is nothing to do again.",
    details,
  );
}

/** The error for a revision that is published but shares its second with another, so that neither counts. */
export function tied(id: string, node: ProblemNode, check: string): CliError {
  const details: WriteFailure = {
    id,
    outcome: "unresolved",
    retry: "check-first",
    check,
    candidates: candidates(node),
  };
  return new CliError(
    "CONFLICT",
    `Event ${id} was published, but another revision has the same timestamp, so neither counts until somebody ` +
      "settles it",
    `Do not repeat the command. Compare them with \`${check}\`, then settle it by building on one: ` +
      settleCommands(node),
    details,
  );
}

const compact = (relays: readonly RelayResult[]): Omit<RelayResult, "ok">[] =>
  relays.filter(({ ok }) => !ok).map(({ relay, reason, message }) => ({
    relay,
    reason,
    ...(message ? { message } : {}),
  }));

/** Say whether an event that no relay accepted may be out there, and what to do about it. */
function publishFailure(thrown: unknown, { retry, check }: Plan, id: string): CliError {
  const error = toCliError(thrown);
  const relays = (error.data as { relays?: RelayResult[] } | undefined)?.relays;
  if (relays && !relays.some(({ reason }) => reason === "timeout")) {
    const details: WriteFailure = { id, outcome: "not-published", retry: "safe", relays: compact(relays) };
    return error.code === "REFUSED"
      ? new CliError(error.code, error.message, "Nothing was published. `details.relays` has each reason.", details)
      : new CliError(
        error.code,
        "No relay could be reached; nothing was published",
        "Check `nostrocket status`, then run the same command again.",
        details,
      );
  }
  // Without results nothing is known either: the daemon may have failed after sending.
  const details: WriteFailure = {
    id,
    outcome: "uncertain",
    retry,
    check: check(id),
    ...(relays ? { relays: compact(relays) } : {}),
  };
  return new CliError(
    "UNCERTAIN",
    `Event ${id} was sent, but no relay confirmed it. It may or may not be published`,
    retry === "safe"
      ? `Run the same command again: it publishes nothing twice. \`${details.check}\` shows whether it arrived.`
      : `First see whether it arrived: \`${details.check}\`. If not, run the same command again.`,
    details,
  );
}
