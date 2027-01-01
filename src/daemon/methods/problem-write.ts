import { sameCommentParent } from "../../protocol/comments.ts";
import { setShortTextContent } from "applesauce-core/operations/content";
import {
  buildChildProblem,
  buildRevision,
  buildRootProblem,
  buildWorkflowEvent,
  type ChildStatus,
  CLAIM_KIND,
  CLAIM_SECONDS,
  claimsBy,
  createProblemId,
  DELETION_KIND,
  descendants,
  type EffectiveClaim,
  effectiveClaim,
  GENESIS_STATUSES,
  type GenesisStatus,
  type InterruptedClaim,
  interruptedClaims,
  isProblemStatus,
  isTied,
  nextCreatedAt,
  type NostrEvent,
  openChildren,
  parseProblem,
  pendingClaims,
  permissions,
  PROBLEM_KIND,
  PROBLEM_STATUSES,
  type ProblemActionName,
  type ProblemChanges,
  type ProblemNode,
  type ProblemRevision,
  type ProblemStatus,
  type Reference,
  settlePermission,
  solutions,
  STATUS_TRANSITIONS,
  waitingSolutions,
  type WorkflowInput,
} from "../../protocol/mod.ts";
import { unixNow } from "../../reactive.ts";
import { CliError } from "../../rpc/errors.ts";
import type { ExpectOptions, WriteOptions, WriteOutcome } from "../../rpc/types.ts";
import { changedFields, claimDto, givesBack, isoTime, npub, settable, whoMay } from "../dto.ts";
import type { Handlers } from "../main.ts";
import { parseKey } from "../resolve.ts";
import type { HandlerContext } from "../server.ts";
import type { SessionAccess } from "../session.ts";
import { chooseRevision, type Snapshot } from "../view.ts";
import { type Landed, type Plan, RECENT, superseded, tied, UNSIGNED, Write } from "./write.ts";
import {
  assertExpectedHead,
  bitcoinBlock,
  byId,
  crossed,
  deletionQuestions,
  inQuotes,
  markdown,
  paragraphs,
  problemContext,
  problemQuestions,
  repository,
  requiredText,
  settled,
  showCommand,
  titled,
  titleText,
  unsettled,
} from "./write-input.ts";

/**
 * The command that waits for the next thing to happen to a problem, and ends. `since` is when the wait began: what
 * arrived before the command runs is told too.
 */
const waitFor = (problemId: string, since: number, type?: string) =>
  `nostrocket watch --problem ${problemId}${type ? ` --type ${type}` : ""} --cursor problem-${problemId.slice(0, 12)}` +
  `${type ? `-${type}` : ""} --since ${since} --once --timeout 10m --json`;

type Settled = ReturnType<typeof settled>;
type OneProblem = WriteOptions & { ref: string };

/** What a revision builds on. */
interface Basis {
  /** With the chosen one as the head when revisions are tied. */
  snapshot: Snapshot;
  node: Settled;
  /** The tied revisions that were not chosen. */
  others: ProblemRevision[];
}

const bad = (message: string, hint?: string) => new CliError("BAD_REQUEST", message, hint);

const changedIn = (before: ProblemRevision, after: ProblemRevision): string[] => [
  ...changedFields(before, after),
  ...JSON.stringify(before.bitcoin) === JSON.stringify(after.bitcoin) ? [] : ["bitcoin"],
];

/** Whether the current revision is this one, or was built on it. */
function buildsOn({ head, trusted }: ProblemNode, id: string): boolean {
  const chain = new Set(head ? [head.id] : []);
  for (const at of chain) for (const previous of trusted.get(at)?.previousIds ?? []) chain.add(previous);
  return chain.has(id);
}

/**
 * Everything a new problem says, without what differs each time it is made: its ID and where its relatives were last
 * seen. The signature of a problem has no place in it either, so a draft and a published problem compare equal.
 */
const meaning = ({ tags, content }: Pick<NostrEvent, "tags" | "content">, problemId: string): string =>
  JSON.stringify([
    content,
    tags.map((tag) =>
      tag.map((value, at) => at === 2 && /^[aep]$/i.test(tag[0]) ? "" : value.replaceAll(problemId, "itself"))
    ),
  ]);

/** Throw unless `author` may do this, saying what else it could do. */
function assertMay(snapshot: Snapshot, node: Settled, author: string, action: ProblemActionName): string | undefined {
  const claim = effectiveClaim(node, snapshot.actions, unixNow());
  const { nextStatuses, roles, actions } = permissions(snapshot.state, node, author, claim);
  const permission = actions[action];
  if (permission.allowed) return permission.note;
  const { code, reason } = permission;
  const possible = settable(snapshot, node, nextStatuses, unixNow());
  const hint = code === "INVALID_TRANSITION" && possible.length
    ? `This key can set: ${possible.join(", ")}. See \`nostrocket context ${node.problemId}\`.`
    : `\`nostrocket context ${node.problemId}\` shows what this key may do.`;
  throw new CliError(code, reason, hint, {
    problem: node.coordinate,
    status: node.head.status,
    key: npub(author),
    roles: roles.filter((role) => role !== "none"),
    ...(code === "PERMISSION"
      ? { may: action === "maintainers" ? { owner: npub(node.owner) } : whoMay(snapshot, node) }
      : {}),
    ...(claim ? { claim: { id: claim.eventId, by: npub(claim.claimant), expiresAt: claim.expiresAt } } : {}),
  });
}

/**
 * What the next revision by `author` builds on: the head, or the tied revision that `expect` names. The right to settle
 * a tie is judged on the state in which nobody has chosen yet.
 */
function basis(snapshot: Snapshot, coordinate: string, author: string, expect: string | undefined): Basis {
  const { state } = snapshot;
  const node = state.problems.get(coordinate);
  if (!node || !isTied(node) || expect === undefined) {
    return { snapshot, node: settled(snapshot, coordinate), others: [] };
  }
  const wanted = expect.trim().toLowerCase();
  const chosen = /^[0-9a-f]{8,64}$/.test(wanted) ? node.candidates.filter(({ id }) => id.startsWith(wanted)) : [];
  if (chosen.length !== 1) throw unsettled(node, `--expect ${wanted} names none of the competing revisions`);
  const permission = settlePermission(state, node, author);
  if (!permission.allowed) {
    throw new CliError(permission.code, permission.reason, "Somebody of those in `details.may` has to settle it.", {
      problem: coordinate,
      key: npub(author),
      may: whoMay(snapshot, node),
    });
  }
  const [head] = chosen;
  const on = chooseRevision(snapshot, coordinate, head.id);
  return { snapshot: on, node: settled(on, coordinate), others: node.candidates.filter((it) => it !== head) };
}

/** The running claim that ends when `next` replaces the current revision. Work under review and closed goes on or is done. */
function claimEnded(node: Settled, next: ProblemRevision, { actions }: Snapshot) {
  const { head } = node;
  const now = unixNow();
  if (next.status === "patched" || next.status === "closed") return undefined;
  if (next.status === head.status && next.claim?.eventId === head.claim?.eventId) return undefined;
  const claim = interruptedClaims(node, actions, now)[0] ?? effectiveClaim(node, actions, now);
  return claim && !claim.expired && claim.eventId !== next.claim?.eventId ? claim : undefined;
}

/** How to go on from a recorded solution, and what becomes of the claim it interrupted. */
function reviewSteps({ problemId }: Settled, claims: readonly InterruptedClaim[]): string {
  const command = (rest: string) => `\`nostrocket problem ${rest}\``;
  return `To accept the solution use ${command(`accept ${problemId}`)}. ` +
    (claims.length
      ? `To decline it there are two ways. ${givesBack(problemId, claims)} ${
        command(`status ${problemId} open`)
      } ends that claim and lets anyone claim the problem.`
      : `To decline it use ${command(`status ${problemId} open`)}, which lets anyone claim the problem.`);
}

/**
 * Why a problem is not given back to a claim that no maintainer ever acknowledged unless it is named: after a solution
 * was recorded, anybody can publish a claim dated before it.
 */
function unnamed({ problemId }: Settled, claims: readonly EffectiveClaim[]): CliError {
  const command = ({ eventId, claimant, claimedAt }: EffectiveClaim) =>
    `\`nostrocket problem ack-claim ${problemId} --claim ${eventId}\` (${npub(claimant)}` +
    (claimedAt === undefined ? ")" : `, dated ${isoTime(claimedAt)})`);
  return new CliError(
    "CONFLICT",
    `No maintainer ever acknowledged ${
      claims.length === 1 ? "the claim" : `any of the ${claims.length} claims`
    } on this problem, and claimants date their claims themselves: say whose to keep`,
    `Nothing was published. If you know that the claim ran: ${claims.slice(0, 3).map(command).join(" or ")}` +
      (claims.length > 3 ? ", or another one of `details`." : "."),
    claims.slice(0, 20).map(claimDto),
  );
}

/** Prefer the dedicated work link, with a fallback for text-only proposals. */
function proofOf({ content, links }: { content: string; links: string[] }): string | undefined {
  const url = URL.parse(links[0] ?? content.trim().split(/\s/, 1)[0]);
  return url?.protocol === "https:" ? url.href.slice(0, 300) : undefined;
}

const idsOf = ({ node, others }: Basis): string => [node.head.id, ...others.map(({ id }) => id).sort()].join();

/** Asks whether the claim somebody chose was withdrawn. More than one match is refused later as ambiguous. */
function namedClaim({ state, actions }: Snapshot, coordinate: string, named: string | undefined) {
  if (named === undefined) {
    const node = state.problems.get(coordinate);
    const [claim] = node ? interruptedClaims(node, actions, unixNow()) : [];
    return claim?.type === "acknowledged" ? deletionQuestions([claim.claimant], [claim.eventId]) : [];
  }
  const start = named.trim().toLowerCase();
  const found = (actions.get(coordinate) ?? []).filter(({ type, id }) => type === "claim" && id.startsWith(start));
  return found.slice(0, 2).flatMap(({ author, id }) => deletionQuestions([author], [id]));
}

function childStatus(value: string | undefined): ChildStatus | null | undefined {
  if (value === undefined || value === "rfm" || value === "open") return value;
  if (value === "none") return null;
  throw bad(`"${value}" is not a child status`, "Use rfm, open or none.");
}

export function problemWriteHandlers(session: SessionAccess): Handlers {
  const rocketLink = async (write: Pick<Write, "reader">, ref: string | undefined): Promise<Reference | undefined> =>
    ref === undefined ? undefined : { coordinate: (await write.reader.rocket(ref)).coordinate };

  /**
   * Publish the next revision of a problem. `change` decides on fresh state what changes. `parents` are references to
   * new parents, which are refreshed too.
   */
  async function revise(
    params: OneProblem & ExpectOptions,
    ctx: HandlerContext,
    { action, change, claims, idle, parents, removing, verify }: {
      action: ProblemActionName;
      change: (
        node: Settled,
        on: Pick<Write, "reader" | "author" | "snapshot">,
        parents: string[],
      ) => ProblemChanges | Promise<ProblemChanges>;
      /** The change depends on whose claims count, above all on the one named. */
      claims?: { named?: string };
      /** What to say besides when nothing changes. */
      idle?: (node: Settled, snapshot: Snapshot) => string | undefined;
      parents?: string[];
      /** Maintainers the owner removes. The keys removed must not be able to prevent it. */
      removing?: string[];
      /** Looks at the revision that would result. */
      verify?: (next: Settled, after: Snapshot) => string | undefined;
    },
  ): Promise<WriteOutcome> {
    const write = await Write.begin(session, params, ctx);
    const { coordinate, root } = await write.reader.problem(params.ref);
    const above: string[] = [];
    for (const parent of parents ?? []) above.push((await write.reader.problem(parent)).coordinate);

    const run = async () => {
      const refresh = () =>
        write.refresh((snapshot) => [
          ...problemQuestions(snapshot, [coordinate, ...above]),
          ...claims ? namedClaim(snapshot, coordinate, claims.named) : [],
        ], {
          minor: (snapshot) => problemContext(snapshot, coordinate, { claims: claims !== undefined }),
          onlyOwn: removing !== undefined && removing.length > 0,
        });
      await refresh();
      const { author } = write;
      const on = basis(write.snapshot, coordinate, author, params.expect);
      const { snapshot, node, others } = on;
      const { head } = node;
      assertMay(snapshot, node, author, action);
      const changes = await change(node, { reader: write.reader, author, snapshot }, above);
      const template = buildRevision(
        snapshot.state,
        coordinate,
        author,
        changes,
        // Later than what it builds on, so that at least those two can never tie.
        nextCreatedAt(unixNow(), head.event),
        others,
      );
      const after = write.tryOut(template).snapshot;
      const next = after.state.problems.get(coordinate);
      if (next?.head?.id !== UNSIGNED) {
        throw new CliError(
          "CONFLICT",
          "Readers would not take this revision as the current one",
          `\`nostrocket problem history ${node.problemId}\` shows the revisions there are.`,
        );
      }
      const note = verify?.(next as Settled, after);
      const changed = changedIn(head, next.head);
      // A retry of a command that had worked meets its own revision as the head. That is not a conflict.
      const own = !changed.length && head.author === author && params.expect !== undefined &&
        head.previousIds.some((id) => id.startsWith(params.expect!.trim().toLowerCase()));
      if (!own) assertExpectedHead(params.expect, head, showCommand(coordinate));
      const { status } = next.head;
      if (status === "closed" && head.status !== "closed") {
        const open = openChildren(snapshot.state, node).blocking.length;
        if (open) ctx.warn(`it still has ${open} open ${open === 1 ? "child" : "children"}`);
      }
      const dropped = others.slice(0, 5).map(({ id, author }) => `${id} by ${npub(author)}`).join(", ") +
        (others.length > 5 ? ` and ${others.length - 5} more` : "");
      // Tied lists of the owner count only where they agree, or settling a tie could bring back a removed maintainer.
      const unsure = others.length
        ? [...new Set([head, ...others].flatMap((it) => it.author === node.owner ? it.maintainers : []))]
          .filter((key) => !next.maintainers.includes(key) && !removing?.includes(key)).map(npub)
        : [];
      const ended = claimEnded(node, next.head, snapshot);
      const interrupted = status === "patched" ? interruptedClaims(next, after.actions, unixNow()) : [];
      const steps = status === "patched" && action === "status" ? [reviewSteps(node, interrupted)] : [];
      const ends = ended ? `This ends the claim of ${npub(ended.claimant)}` : "";
      const recorded = status === "claimed" && (action === "acknowledge-claim" || head.status !== "claimed")
        ? next.head.claim
        : undefined;
      const given = recorded ? `Gives the problem to ${npub(recorded.claimant)} by claim ${recorded.eventId}` : "";
      const returned = head.status === "patched" && status === "claimed"
        ? ["The recorded solution counts as declined; the claim runs on until its own 24 hours are over."]
        : [];
      const notes = [
        ...ends
          ? [`${ends}${ended?.expiresAt ? `, which would have run until ${isoTime(ended.expiresAt)}` : ""}.`]
          : [],
        ...given ? [`${given}.`] : [],
        ...returned,
        ...steps,
        ...dropped ? [`Built on ${head.id}. What these say instead is not in it: ${dropped}.`] : [],
        ...unsure.length
          ? [
            `Not maintainers any more, because only some of the owner's tied revisions list them: ${
              unsure.join(", ")
            }. ` +
            `The owner can add them back with \`nostrocket problem maintainers add ${node.problemId} ${
              unsure.join(" ")
            }\`.`,
          ]
          : [],
        ...note ? [note] : [],
      ];
      const nothing = !changed.length && !others.length;
      return await write.commit({
        template,
        summary: `Revise ${titled(node)}: ${changed.join(", ") || "nothing changes"}` +
          (dropped ? `. Settles the tie in favour of ${head.id}, over ${dropped}` : "") +
          (given ? `. ${given}` : "") + (ends ? `. ${ends}` : ""),
        subject: {
          problem: coordinate,
          status,
          ...(changed.length ? { changed } : {}),
          ...(recorded ? { recordsClaim: { id: recorded.eventId, by: npub(recorded.claimant) } } : {}),
          ...(ended ? { endsClaim: claimDto(ended) } : {}),
          ...(steps.length ? { next: `nostrocket context ${node.problemId}` } : {}),
          ...(nothing
            ? {
              note: [
                "Nothing to change: the current revision already says this.",
                given && `${given}.`,
                idle?.(node, snapshot),
                ...steps,
              ]
                .filter(Boolean).join(" "),
            }
            : notes.length
            ? { note: notes.join(" ") }
            : {}),
        },
        checks: [
          `${head.id} by ${npub(head.author)} is ${
            others.length ? "one of the tied revisions" : "the current revision"
          }`,
          `${npub(author)} may revise it`,
          ...status === head.status ? [] : [`${head.status} to ${status} is a valid step`],
          "readers will take the new revision as the current one",
        ],
        ...(nothing ? { existing: head.id } : {}),
        retry: "safe",
        check: () => `nostrocket problem history ${node.problemId} --refresh`,
        still: (now) => {
          const current = basis(now, coordinate, author, others.length ? head.id : undefined);
          if (current.node.head.id !== head.id) {
            assertExpectedHead(head.id, current.node.head, showCommand(coordinate));
          }
          if (idsOf(current) !== idsOf(on)) {
            throw new CliError(
              "CONFLICT",
              "Other revisions compete for the problem than a moment ago",
              `Nothing was published. Read it again with \`${showCommand(coordinate)}\` and decide anew.`,
            );
          }
          assertMay(current.snapshot, current.node, author, action);
          const claim = next.head?.claim;
          if (
            claim && claim.eventId !== head.claim?.eventId &&
            !now.actions.get(coordinate)?.some(({ id }) => id === claim.eventId)
          ) {
            throw new CliError(
              "CONFLICT",
              `The claim ${claim.eventId} was withdrawn meanwhile`,
              `Nothing was published. See \`${showCommand(coordinate)}\`.`,
            );
          }
        },
        recheck: refresh,
        reask: refresh,
        landed: (now, id) => {
          const node = now.state.problems.get(coordinate);
          const current = node?.head;
          if (node && buildsOn(node, id)) return undefined;
          if (node && isTied(node)) return tied(id, node, `${showCommand(coordinate)} --refresh`);
          const lacks = !current || changedIn(current, next.head!).some((field) => changed.includes(field));
          return superseded("a revision", id, current, lacks, `${showCommand(coordinate)} --refresh`);
        },
      });
    };
    const own = () => write.lane(coordinate, run);
    // Two moves at once could each be fine and together make a loop, so a tree's moves wait for each other.
    return await (parents ? write.lane(`moves ${root ?? coordinate}`, own) : own());
  }

  /** The solutions named, else the only one there is. */
  function pickSolutions(
    node: Settled,
    { snapshot }: { snapshot: Snapshot },
    wanted: string[] | undefined,
    purpose: "review" | "accept",
  ) {
    const all = solutions(node, snapshot.actions);
    // One that was declined counts again only when it is named.
    const proposed = wanted?.length ? all : waitingSolutions(node, snapshot.actions);
    const see = `See \`${showCommand(node.coordinate)}\`.`;
    if (!wanted?.length && proposed.length > 1) {
      throw new CliError(
        "AMBIGUOUS",
        `${proposed.length} solutions are proposed`,
        purpose === "review"
          ? `Name the ones under review: \`nostrocket problem status ${node.problemId} patched --solution ID\`.`
          : `Name the accepted ones: \`nostrocket problem accept ${node.problemId} --solution ID\`.`,
        proposed.slice(0, 20).map((item) => {
          const proof = proofOf(item);
          return { id: item.eventId, by: npub(item.author), at: item.createdAt, ...(proof ? { proof } : {}) };
        }),
      );
    }
    if (!proposed.length) {
      throw new CliError(
        "NOT_FOUND",
        all.length ? "Every proposed solution was declined" : "No solution is proposed",
        all.length
          ? `Name one with --solution <id> to accept it all the same. ${see}`
          : `Propose one with \`nostrocket problem solve ${node.problemId} --proof URL\`, or close it without one: ` +
            `\`nostrocket problem status ${node.problemId} closed\`.`,
      );
    }
    const chosen = wanted?.length
      ? wanted.map((id) => byId(proposed, id, (it) => it.eventId, "solution", see))
      : proposed;
    return [...new Set(chosen)].map(({ eventId, author }) => ({ eventId, author }));
  }

  /** Publish a comment, claim or solution. */
  async function act(
    params: OneProblem,
    ctx: HandlerContext,
    input: WorkflowInput,
  ): Promise<WriteOutcome> {
    const write = await Write.begin(session, params, ctx);
    const { coordinate, owner, head: seen } = await write.reader.problem(params.ref);
    return await write.lane(coordinate, async () => {
      const questions = (snapshot: Snapshot) => [
        ...problemQuestions(snapshot, [coordinate]),
        ...deletionQuestions(
          [write.author],
          (snapshot.actions.get(coordinate) ?? []).flatMap((action) =>
            action.author === write.author && action.createdAt > unixNow() - CLAIM_SECONDS ? action.id : []
          ),
        ),
      ];
      const reply = input.type === "comment" ? input.reply : undefined;
      const target = reply &&
        write.snapshot.actions.get(coordinate)?.find(({ id }) => id.startsWith(reply.trim().toLowerCase()));
      const refresh = () =>
        write.refresh(questions, {
          minor: (snapshot) =>
            problemContext(snapshot, coordinate, { claims: input.type !== "comment", replies: reply !== undefined }),
          people: [owner, ...seen ? [seen.author] : [], ...target ? [target.author] : []],
        });
      await refresh();
      const { snapshot, author } = write;
      const node = settled(snapshot, coordinate);
      const { head, problemId } = node;
      const now = unixNow();
      const holder = effectiveClaim(node, snapshot.actions, now);
      const mine = (snapshot.actions.get(coordinate) ?? []).filter((action) =>
        action.author === author && action.type === input.type
      );
      const held = input.type === "claim" && holder && !holder.expired && holder.claimant === author
        ? holder.eventId
        : undefined;
      const parent = reply === undefined
        ? undefined
        : byId(snapshot.actions.get(coordinate) ?? [], reply, ({ id }) => id, "event", showCommand(coordinate));
      const note = held ? undefined : assertMay(
        snapshot,
        node,
        author,
        input.type === "patched" ? "solve" : input.type,
      );
      const createdAt = input.type === "claim" ? now : Math.max(now, head.createdAt);
      let template = held
        ? mine.find(({ id }) => id === held)?.event ?? { kind: CLAIM_KIND, created_at: now, content: "", tags: [] }
        : buildWorkflowEvent(snapshot.state, coordinate, author, input, createdAt, holder, parent);
      if (input.type === "comment") template = await setShortTextContent(template.content)(template);
      const links = template.tags.filter(([name]) => name === "r").map(([, value]) => value);
      // The same words again within the hour are a retry. A solution counts only against the revision it was made for.
      const existing = held ??
        (input.type === "claim"
          ? undefined
          : mine.find((action) =>
            action.event.content === template.content && action.createdAt > now - RECENT &&
            (input.type === "comment"
              ? sameCommentParent(action.event, template)
              : action.references.includes(head.id) && action.links.length === links.length &&
                action.links.every((value, i) => value === links[i]))
          )?.id);
      const claimed = mine.find(({ id }) => id === held)?.createdAt ?? createdAt;
      /** How this key's claim stands, and what follows from it. */
      const standingOf = (now: Snapshot, id: string): Landed => {
        const current = now.state.problems.get(coordinate) ?? node;
        const winner = effectiveClaim(current, now.actions, unixNow());
        const state = claimsBy(now.state, now.actions, author, unixNow()).find((it) => it.eventId === id)?.state;
        if (winner && !winner.expired && winner.claimant !== author) {
          const holder = npub(winner.claimant);
          return {
            warning: `an earlier claim by ${holder} wins; do not start on it`,
            subject: { claimState: state ?? "outcompeted", holder, expiresAt: undefined, next: "nostrocket next" },
          };
        }
        return { subject: state ? { claimState: state } : {} };
      };
      const plan: Plan = {
        template,
        summary: { comment: "Comment on", claim: "Claim", patched: "Propose a solution for" }[input.type] +
          ` ${titled(node)}`,
        subject: {
          problem: coordinate,
          status: head.status,
          ...(input.type === "claim" ? { expiresAt: claimed + CLAIM_SECONDS } : {}),
          ...(existing
            ? {
              note: input.type === "claim"
                ? "You had already claimed it."
                : `You had already said exactly this in the last hour${
                  input.type === "comment" ? "" : ", about this revision"
                }.`,
            }
            : note
            ? { note }
            : {}),
          ...(input.type === "claim"
            ? { next: `nostrocket problem solve ${problemId} --proof URL` }
            : input.type === "patched"
            ? { next: waitFor(problemId, (mine.find(({ id }) => id === existing)?.createdAt ?? createdAt) + 1) }
            : {}),
          ...(held ? standingOf(snapshot, held).subject : {}),
        },
        checks: [
          `${head.id} by ${npub(head.author)} is the current revision`,
          `${npub(author)} may do this while the problem is ${head.status}`,
        ],
        ...(existing ? { existing } : {}),
        retry: input.type === "claim" ? "safe" : "check-first",
        check: (id) => `nostrocket problem show ${id} --refresh`,
        still: (now) => {
          const current = settled(now, coordinate);
          if (input.type === "comment") return;
          if (current.head.id !== head.id) assertExpectedHead(head.id, current.head, showCommand(coordinate));
          assertMay(now, current, author, input.type === "patched" ? "solve" : "claim");
        },
        ...(input.type === "claim" ? { reask: refresh } : {}),
        landed: (now, id) => input.type === "claim" ? standingOf(now, id) : undefined,
      };
      return await write.commit(plan);
    });
  }

  return {
    "problem.create": async (params, ctx) => {
      const title = titleText(params.title);
      const summary = params.summary?.trim() ? titleText(params.summary, "Summary") : undefined;
      const description = paragraphs(params.description, "Description");
      const refs = params.parents ?? [];
      if (!refs.length === !params.root) {
        throw refs.length ? bad("A problem has either parents or its own new tree, not both") : bad(
          "Say where the problem belongs",
          "Use --parent <problem>, use the checkout's configured root with --project-root, or start a new tree with --as-root.",
        );
      }
      if (params.status !== undefined && !(GENESIS_STATUSES as readonly string[]).includes(params.status)) {
        throw bad(`A new problem cannot start as "${params.status}"`, `Use one of: ${GENESIS_STATUSES.join(", ")}.`);
      }
      const write = await Write.begin(session, params, ctx);
      const parents: string[] = [];
      for (const ref of refs) parents.push((await write.reader.problem(ref)).coordinate);
      const rocket = await rocketLink(write, params.rocket);
      const { author } = write;
      return await write.lane(`create ${author}`, async () => {
        // Rounded to the hour's tenth, so the question stays the same between rounds.
        const since = Math.floor((unixNow() - RECENT) / 360) * 360;
        const recent = ({ state }: Snapshot) =>
          [...state.problems.values()].filter((node) =>
            node.owner === author && node.revisions.some((old) => old.author === author && old.createdAt >= since)
          );
        await write.refresh((snapshot) => [
          ...parents.length ? problemQuestions(snapshot, parents) : [],
          { kinds: [PROBLEM_KIND], authors: [author], since },
          ...crossed([author], "#a", recent(snapshot).map((node) => node.coordinate), DELETION_KIND),
          ...deletionQuestions(
            [author],
            recent(snapshot).flatMap((node) => node.revisions.flatMap((old) => old.author === author ? old.id : [])),
          ),
        ]);
        const { snapshot } = write;
        const children = childStatus(params.childStatus);
        const draft = {
          pubkey: author,
          problemId: createProblemId(crypto.getRandomValues(new Uint8Array(32))),
          title,
          summary,
          description,
          status: params.status as GenesisStatus | undefined,
          childStatus: children ?? undefined,
          maintainers: params.maintainers?.map(parseKey),
          rocket,
          repositories: params.repositories?.map(repository),
          bitcoin: bitcoinBlock(params.bitcoin),
          createdAt: unixNow(),
        };
        for (const parent of parents) {
          const node = settled(snapshot, parent);
          assertMay(snapshot, node, author, "create-child");
          if (node.head.status === "closed") ctx.warn(`the parent ${titled(node)} is closed`);
        }
        const template = parents.length ? buildChildProblem(snapshot.state, parents, draft) : buildRootProblem(draft);
        const coordinate = `${PROBLEM_KIND}:${author}:${draft.problemId}`;
        const { event, snapshot: after } = write.tryOut(template);
        const next = after.state.problems.get(coordinate);
        if (next?.head?.id !== UNSIGNED) throw new CliError("INTERNAL", "Readers would not accept the new problem");
        const revision = parseProblem(event)!;
        const wanted = meaning(event, draft.problemId);
        // The same in every respect, from the same key and hour, and still there: a retry.
        const same = recent(snapshot).find((node) =>
          !node.deletion && node.head &&
          node.revisions.some((old) =>
            old.author === author && !old.previousIds.length && old.createdAt > unixNow() - RECENT &&
            meaning(old.event, node.problemId) === wanted
          )
        );
        const unvouched = parents.filter((parent) =>
          openChildren(after.state, after.state.problems.get(parent)!).unvouched.some((it) =>
            it.coordinate === coordinate
          )
        );
        const problem = same?.coordinate ?? coordinate;
        const id = problem.slice(-64);
        return await write.commit({
          template,
          summary: `Create the problem ${inQuotes(title, 140)} ${
            parents.length
              ? `under ${parents.map((parent) => titled(settled(snapshot, parent))).join(" and ")}`
              : "as the top of a new tree"
          }`,
          subject: {
            problem,
            status: same?.head?.status ?? revision.status,
            ...(same
              ? { note: "You had already created this problem in the last hour." }
              : unvouched.length
              ? { note: "This key has no say over the parent, so the parent does not count as split by it." }
              : {}),
            next: parents.length ? `nostrocket context ${id}` : `nostrocket problem create TITLE --parent ${id}`,
          },
          checks: [
            ...parents.map((parent) => `parent ${parent} is settled and not deleted`),
            "readers will accept the new problem",
          ],
          ...(same ? { existing: same.genesisId ?? same.revisions.at(-1)!.id } : {}),
          retry: "check-first",
          check: () => `${showCommand(coordinate)} --refresh`,
          still: (now) => {
            for (const parent of parents) settled(now, parent);
          },
        });
      });
    },

    "problem.edit": async (params, ctx) => {
      const { title, summary, description, repositories, rocket } = params;
      const given = [title, summary, description, repositories, rocket, params.childStatus, params.bitcoin];
      // With --expect alone it settles tied revisions, or finds that somebody has.
      if (given.every((value) => value === undefined) && params.expect === undefined) {
        throw bad(
          "Nothing to change",
          "Give --title, --summary, --description, --file, --child-status, --rocket, --repo or --bitcoin.",
        );
      }
      const changes: ProblemChanges = {
        title: title === undefined ? undefined : titleText(title),
        summary: summary?.trim() ? titleText(summary, "Summary") : summary,
        description: paragraphs(description, "Description"),
        childStatus: childStatus(params.childStatus),
        repositories: repositories?.map(repository),
        bitcoin: bitcoinBlock(params.bitcoin),
      };
      return await revise(params, ctx, {
        action: "edit",
        change: async (_, write) => ({
          ...changes,
          rocket: rocket === "none" ? null : await rocketLink(write, rocket),
        }),
      });
    },

    "problem.status": async (params, ctx) => {
      const { status } = params;
      if (!isProblemStatus(status)) {
        throw bad(`Unknown status "${status}"`, `Statuses: ${PROBLEM_STATUSES.join(", ")}`);
      }
      if (params.solutions?.length && status !== "patched") {
        throw bad(
          "Solutions go with status patched",
          "To close a problem with a solution use `nostrocket problem accept PROBLEM`.",
        );
      }
      return await revise(params, ctx, {
        action: "status",
        claims: {},
        // Setting an open problem to open again looks like a way to turn a solution down, but says nothing.
        idle: (node, { actions }) => {
          const { problemId, head } = node;
          const waiting = waitingSolutions(node, actions);
          if (!waiting.length || !STATUS_TRANSITIONS[head.status].includes("patched")) return undefined;
          const [{ eventId }] = waiting;
          const holder = effectiveClaim(node, actions, unixNow());
          return `${
            waiting.length === 1 ? "A solution still waits" : `${waiting.length} solutions still wait`
          } for a decision. To decline ${waiting.length === 1 ? "it" : "one"}, record it and return the problem: ` +
            `\`nostrocket problem status ${problemId} patched --solution ${eventId}\`, then ` +
            (holder && !holder.expired
              ? `\`nostrocket problem ack-claim ${problemId} --claim ${holder.eventId}\`, which keeps the claim of ${
                npub(holder.claimant)
              }, or ` +
                `\`nostrocket problem status ${problemId} open\`, which ends it.`
              : `\`nostrocket problem status ${problemId} open\`.`) +
            " Say why in a comment.";
        },
        change: (node, write) => {
          const from = node.head.status;
          const valid = settable(write.snapshot, node, STATUS_TRANSITIONS[from], unixNow());
          if (status !== from && !STATUS_TRANSITIONS[from].includes(status)) {
            throw new CliError(
              "INVALID_TRANSITION",
              `A ${from} problem cannot become ${status}`,
              `Valid next statuses: ${valid.join(", ")}.`,
              { from, to: status, valid },
            );
          }
          if (status === "claimed" && from !== "claimed") {
            const claims = interruptedClaims(node, write.snapshot.actions, unixNow());
            const [claim] = claims;
            if (claim?.type === "acknowledged") {
              return { status, claim: { eventId: claim.eventId, claimant: claim.claimant } };
            }
            if (claim) throw unnamed(node, claims);
            throw bad(
              "Status claimed records whose claim it is",
              `Use \`nostrocket problem ack-claim ${node.problemId}\`.`,
            );
          }
          const record = status === "patched" && (from !== "patched" || params.solutions?.length);
          return {
            status: status as ProblemStatus,
            ...(record ? { patches: pickSolutions(node, write, params.solutions, "review") } : {}),
          };
        },
      });
    },

    "problem.move": async (params, ctx) => {
      if (!params.parents?.length) throw bad("Name at least one new parent", "Use --parent <problem>, repeatable.");
      return await revise(params, ctx, {
        action: "move",
        parents: params.parents,
        change: (_, write, parents) => {
          for (const parent of parents) settled(write.snapshot, parent);
          return { parents: [...new Set(parents)] };
        },
      });
    },

    "problem.maintainers": async (params, ctx) => {
      const add = (params.add ?? []).map(parseKey);
      const remove = (params.remove ?? []).map(parseKey);
      if (!add.length && !remove.length) throw bad("Name a key to add or remove");
      const both = add.find((key) => remove.includes(key));
      if (both) throw bad(`${npub(both)} is both added and removed`);
      return await revise(params, ctx, {
        action: "maintainers",
        removing: remove,
        change: (node) => ({
          maintainers: [...node.maintainers.filter((key) => !remove.includes(key)), ...add],
        }),
        verify: (next, after) => {
          const kept = remove.filter((key) => next.maintainers.includes(key));
          if (kept.length) {
            throw bad(
              `${kept.map(npub).join(", ")} cannot be removed`,
              "The problem's owner and the owners of the problems above it are always maintainers.",
            );
          }
          if (next.authority.kind === "editors" && !next.isRoot) {
            ctx.warn(`the rocket's editor list decides who may revise this problem, not its maintainers`);
          }
          const below = descendants(after.state, next.coordinate).length;
          return below
            ? `This covers this problem only. The ${below} below it keep their own maintainers.`
            : "This covers this problem only.";
        },
      });
    },

    "problem.claim": (params, ctx) => act(params, ctx, { type: "claim", text: markdown(params.text, "Text") }),

    "problem.solve": (params, ctx) => {
      const proof = params.proof;
      if (
        proof !== undefined && typeof proof !== "string" &&
        (!Array.isArray(proof) || !proof.every((link) => typeof link === "string"))
      ) throw bad("Proof must be an HTTPS link or a list of links");
      return act(params, ctx, { type: "patched", proof, text: markdown(params.text, "Text") });
    },

    "problem.comment": (params, ctx) =>
      act(params, ctx, { type: "comment", reply: params.reply, text: requiredText(params.text, "Comment") }),

    "problem.ackClaim": (params, ctx) =>
      revise(params, ctx, {
        action: "acknowledge-claim",
        claims: { named: params.claim },
        change: (node, { snapshot }) => {
          const now = unixNow();
          const interrupted = interruptedClaims(node, snapshot.actions, now);
          const live = effectiveClaim(node, snapshot.actions, now);
          const holder = live && !live.expired ? live : interrupted[0];
          const claims = [
            ...(live && !live.expired ? [live] : interrupted)
              .map(({ eventId, claimant }) => ({ eventId, claimant })),
            ...pendingClaims(node, snapshot.actions, now).map((it) => ({ eventId: it.id, claimant: it.author })),
          ];
          const see = `See \`nostrocket context ${node.problemId}\`.`;
          if (params.claim !== undefined && !claims.some(({ eventId }) => eventId.startsWith(params.claim!.trim()))) {
            // Say what is wrong with a claim that is there but does not count.
            const known = (snapshot.actions.get(node.coordinate) ?? []).filter(({ type }) => type === "claim");
            const claim = byId(known, params.claim, ({ id }) => id, "claim", see);
            const report = claimsBy(snapshot.state, snapshot.actions, claim.author, now).find((it) =>
              it.eventId === claim.id
            );
            throw new CliError(
              "CONFLICT",
              `That claim cannot be acknowledged: it is ${report?.state ?? "not valid"}` +
                (holder ? `; ${npub(holder.claimant)} holds the problem` : ""),
              node.head.status === "claimed"
                ? `Reopen it first: \`nostrocket problem status ${node.problemId} open\`.`
                : see,
            );
          }
          if (!claims.length) {
            throw new CliError(
              "NOT_FOUND",
              node.head.status === "patched"
                ? "No claim is left to return to: none ran when the solution was recorded, or it has ended since"
                : "Nobody has a running claim on this problem",
              see,
            );
          }
          if (
            node.head.status === "patched" && !live && params.claim === undefined &&
            interrupted[0]?.type !== "acknowledged"
          ) {
            throw unnamed(node, interrupted.length ? interrupted : holder ? [holder] : []);
          }
          // The first one wins; acknowledging needs a choice only when the maintainer wants another.
          const claim = params.claim === undefined
            ? claims[0]
            : byId(claims, params.claim, ({ eventId }) => eventId, "claim", see);
          return { status: "claimed", claim };
        },
      }),

    "problem.accept": async (params, ctx) => {
      return await revise(params, ctx, {
        action: "edit",
        change: (node, write) => {
          const patches = () => pickSolutions(node, write, params.solutions, "accept");
          if (node.head.status !== "closed") {
            assertMay(write.snapshot, node, write.author, "accept-solution");
            return { status: "closed", patches: patches() };
          }
          // Accepting again what was accepted is a retry; anything else needs the problem reopened.
          const recorded = new Set(node.head.patches.map((patch) => patch.eventId));
          const wanted = params.solutions?.length ? patches() : node.head.patches;
          if (recorded.size && wanted.every((patch) => recorded.has(patch.eventId))) return {};
          throw new CliError(
            "INVALID_TRANSITION",
            "The problem is already closed, without this solution",
            `Reopen it first: \`nostrocket problem status ${node.problemId} open\`.`,
          );
        },
      });
    },
  };
}
