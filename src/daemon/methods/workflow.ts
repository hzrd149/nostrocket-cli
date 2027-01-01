import { sameCommentParent } from "../../protocol/comments.ts";
import { setShortTextContent } from "applesauce-core/operations/content";
import { buildWorkflowEvent, CLAIM_SECONDS, claimsBy, effectiveClaim, type WorkflowInput } from "../../protocol/mod.ts";
import { unixNow } from "../../reactive.ts";
import { CliError } from "../../rpc/errors.ts";
import type { WriteOptions, WriteOutcome } from "../../rpc/types.ts";
import { npub } from "../dto.ts";
import type { Handlers } from "../main.ts";
import type { HandlerContext } from "../server.ts";
import type { SessionAccess } from "../session.ts";
import type { Snapshot } from "../view.ts";
import { type Landed, type Plan, RECENT, Write } from "./write.ts";
import {
  assertExpectedHead,
  assertMay,
  byId,
  deletionQuestions,
  markdown,
  problemContext,
  problemQuestions,
  requiredText,
  settled,
  showCommand,
  titled,
} from "./write-input.ts";

/** Include activity since the solution was posted, even if the watch starts later. */
const waitFor = (id: string, since: number) =>
  `nostrocket watch --problem ${id} --cursor problem-${id.slice(0, 12)} --since ${since} --once --timeout 10m --json`;

/** Participant events leave the problem revision unchanged. */
export function workflowHandlers(session: SessionAccess): Handlers {
  /** Publish a comment, claim or solution. */
  async function act(
    params: WriteOptions & { ref: string },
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
      const recorded = held ? mine.find(({ id }) => id === held) : undefined;
      if (held && !recorded) {
        throw new CliError(
          "CONFLICT",
          "A maintainer recorded your claim, but its event is unavailable",
          "Refresh the problem to check when the claim expires.",
        );
      }
      let template = recorded?.event ??
        buildWorkflowEvent(snapshot.state, coordinate, author, input, createdAt, holder, parent);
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
      const claimed = recorded?.createdAt ?? createdAt;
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
    "problem.claim": (params, ctx) => act(params, ctx, { type: "claim", text: markdown(params.text, "Text") }),

    "problem.solve": (params, ctx) => {
      const proof = params.proof;
      if (
        proof !== undefined && typeof proof !== "string" &&
        (!Array.isArray(proof) || !proof.every((link) => typeof link === "string"))
      ) throw new CliError("BAD_REQUEST", "Proof must be an HTTPS link or a list of links");
      return act(params, ctx, { type: "patched", proof, text: markdown(params.text, "Text") });
    },

    "problem.comment": (params, ctx) =>
      act(params, ctx, { type: "comment", reply: params.reply, text: requiredText(params.text, "Comment") }),
  };
}
