/** NIP-09 requests for the signer's own workflow events. They do not revise the problem. */
import { setDeleteEvents } from "applesauce-core/operations/delete";
import {
  CLAIM_KIND,
  CLAIM_SECONDS,
  coordinateOwner,
  DELETION_KIND,
  isHex64,
  type ProblemAction,
  SOLUTION_KIND,
} from "../../protocol/mod.ts";
import { unixNow } from "../../reactive.ts";
import { CliError } from "../../rpc/errors.ts";
import type { Handlers } from "../main.ts";
import type { SessionAccess } from "../session.ts";
import { Write } from "./write.ts";
import { byId, deletionQuestions, showCommand } from "./write-input.ts";

const ownClaims = "See `nostrocket claims --refresh` for your claims.";
const proposals = "Use the solution event ID shown by `nostrocket problem show PROBLEM --full`.";

/** An author can retract an event even if the problem later closed or its revisions are tied. */
async function retract(write: Write, target: ProblemAction) {
  const { coordinate, event, id } = target;
  if (event.pubkey !== write.author) throw new CliError("PERMISSION", "Only the author can withdraw this event.");
  const claim = event.kind === CLAIM_KIND;
  const check = () => claim ? "nostrocket claims --refresh" : `${showCommand(coordinate)} --refresh --full`;
  return await write.commit({
    template: await setDeleteEvents([event])({ kind: DELETION_KIND, created_at: unixNow(), content: "", tags: [] }),
    summary: `Withdraw your ${claim ? "claim" : "solution"} ${id}`,
    subject: { problem: coordinate, note: `Deletion request for ${id}. The problem revision is unchanged.` },
    checks: [`You signed ${id} (kind ${event.kind})`],
    retry: "check-first",
    check,
    still: ({ held }) => {
      if (!held.actions.has(id)) throw new CliError("CONFLICT", "That event has already been withdrawn.");
    },
  });
}

export function withdrawalHandlers(session: SessionAccess): Handlers {
  return {
    "problem.unclaim": async (params, ctx) => {
      const write = await Write.begin(session, params, ctx);
      const { coordinate, owner } = await write.reader.problem(params.ref);
      return await write.lane(coordinate, async () => {
        const authors = [write.author];
        const since = unixNow() - CLAIM_SECONDS + 1;
        await write.refresh(({ actions }) => [
          { kinds: [CLAIM_KIND], authors, "#a": [coordinate], since },
          ...deletionQuestions(
            authors,
            (actions.get(coordinate) ?? []).filter((a) =>
              a.type === "claim" && a.author === write.author && a.createdAt >= since
            ).map((a) => a.id),
          ),
        ], { people: [owner] });
        const now = unixNow();
        const claims = (write.snapshot.actions.get(coordinate) ?? []).filter((a) =>
          a.type === "claim" && a.createdAt <= now && now < a.createdAt + CLAIM_SECONDS
        );
        if (params.claim !== undefined) {
          return await retract(write, byId(claims, params.claim, (a) => a.id, "claim", ownClaims));
        }
        const mine = claims.filter((a) => a.author === write.author);
        if (!mine.length) throw new CliError("NOT_FOUND", "You have no unexpired claim here.", ownClaims);
        if (mine.length > 1) {
          throw new CliError(
            "AMBIGUOUS",
            "You have several claims here.",
            "Choose one with --claim ID.",
            mine.map((a) => a.id),
          );
        }
        return await retract(write, mine[0]);
      });
    },

    "problem.withdraw": async (params, ctx) => {
      const write = await Write.begin(session, params, ctx);
      const id = params.solution?.trim().toLowerCase();
      if (!id || !/^[0-9a-f]{4,64}$/.test(id)) {
        throw new CliError("BAD_REQUEST", "Expected a solution ID or prefix (4+ hex characters).", proposals);
      }
      // Relays accept full IDs. For prefixes, resolve among the author's proposals locally.
      await write.refresh(() => [
        { kinds: [SOLUTION_KIND], ...(isHex64(id) ? { ids: [id] } : { authors: [write.author] }) },
      ]);
      const solutions = [...write.snapshot.actions.values()].flatMap((list) =>
        list.filter((a) => a.type === "patched" && (isHex64(id) || a.author === write.author))
      );
      const target = byId(solutions, id, (a) => a.id, "solution", proposals);
      return await write.lane(target.coordinate, async () => {
        await write.refresh(() => deletionQuestions([write.author], [target.id]), {
          people: [coordinateOwner(target.coordinate)],
        });
        if (!write.snapshot.held.actions.has(target.id)) {
          throw new CliError("NOT_FOUND", "That solution has already been withdrawn.", proposals);
        }
        return await retract(write, target);
      });
    },
  };
}
