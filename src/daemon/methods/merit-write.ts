import {
  ADDRESS_KIND,
  AUCTION_KIND,
  buildAuction,
  buildMeritRequest,
  buildMeritVote,
  buildPaymentAddress,
  buildProduct,
  MERIT_REQUEST_KIND,
  MERIT_VOTE_KIND,
  type MeritRequest,
  nextCreatedAt,
  parseMeritVote,
  PRODUCT_KIND,
  type UnsignedTemplate,
  votepower,
} from "../../protocol/mod.ts";
import { unixNow } from "../../reactive.ts";
import { CliError } from "../../rpc/errors.ts";
import { isoTime, npub, totalVotepower } from "../dto.ts";
import type { Handlers } from "../main.ts";
import type { SessionAccess } from "../session.ts";
import type { Snapshot } from "../view.ts";
import { RECENT, Write } from "./write.ts";
import {
  bitcoinBlock,
  cautions,
  deletionQuestions,
  inQuotes,
  meritContext,
  meritDoubts,
  named,
  problemQuestions,
  quoted,
  requiredText,
  rocketQuestions,
  rocketTip,
  settled,
  text,
  titled,
} from "./write-input.ts";

const bad = (message: string, hint?: string) => new CliError("BAD_REQUEST", message, hint);
const NO_VOTEPOWER = "Votepower is merits times leadtime, and all merits here have leadtime 0, as in every new rocket.";
const REPEATED = "You had already published exactly this in the last hour.";

/** An event of the same key from the last hour that says the same: the command is being retried. */
function repeated(
  items: readonly { event: { tags: string[][]; content: string }; id: string; author: string; createdAt: number }[],
  author: string,
  { tags, content }: UnsignedTemplate,
): string | undefined {
  const said = JSON.stringify([tags, content]);
  return items.find((item) =>
    item.author === author && item.createdAt > unixNow() - RECENT &&
    JSON.stringify([item.event.tags, item.event.content]) === said
  )?.id;
}

/** Asks whether the author has deleted what `repeated` could find. */
const recentDeletions = (items: readonly { id: string; author: string; createdAt: number }[], author: string) =>
  deletionQuestions(
    [author],
    items.filter((item) => item.author === author && item.createdAt > unixNow() - RECENT).map(({ id }) => id),
  );

/** The request as the relays now have it. */
function requestIn(snapshot: Snapshot, id: string): MeritRequest {
  const request = snapshot.requests.find((item) => item.id === id);
  if (request) return request;
  throw new CliError("CONFLICT", `Merit request ${id} was deleted by its author`, "See `nostrocket merit list`.");
}

export function meritWriteHandlers(session: SessionAccess): Handlers {
  return {
    "merit.request": async (params, ctx) => {
      const problemText = text(params.problemText, "Problem text");
      if ((params.problem === undefined) === !problemText) {
        throw bad(
          "Say what was solved: a tracked problem or a description, not both",
          "Use --problem <problem>, or --problem-text for work that is not tracked.",
        );
      }
      const bitcoin = bitcoinBlock(params.bitcoin);
      const write = await Write.begin(session, params, ctx);
      const { author, reader } = write;
      const { coordinate } = await reader.rocket(params.rocket);
      const problem = params.problem === undefined ? undefined : (await reader.problem(params.problem)).coordinate;
      return await write.lane(`merit ${author}`, async () => {
        await write.refresh((snapshot) => [
          ...rocketQuestions(snapshot, coordinate),
          ...problem ? problemQuestions(snapshot, [problem]) : [],
          { kinds: [MERIT_REQUEST_KIND], authors: [author] },
          ...recentDeletions(snapshot.requests, author),
        ], { minor: (snapshot) => meritContext(snapshot, coordinate, problem) });
        const { snapshot } = write;
        const rocket = rocketTip(snapshot, coordinate);
        const node = problem === undefined ? undefined : settled(snapshot, problem);
        const template = buildMeritRequest({
          rocket: coordinate,
          problem: problem === undefined ? undefined : { coordinate: problem },
          problemText,
          solutionUrl: params.solutionUrl,
          solutionText: text(params.solutionText, "Solution text"),
          merits: params.merits,
          sats: params.sats,
          bitcoin,
          createdAt: unixNow(),
        });
        const existing = repeated(snapshot.requests, author, template);
        const earlier = problem === undefined
          ? undefined
          : snapshot.requests.find((item) =>
            item.author === author && item.rocket === coordinate && item.problem?.coordinate === problem
          );
        if (earlier && !existing) {
          ctx.warn(`you already requested ${earlier.merits} merits for this problem: ${earlier.id}`);
        }
        if (node && rocket.problem && node.root !== rocket.problem.coordinate) {
          ctx.warn(`the problem is not in the tree of ${named(rocket)}`);
        }
        const doubts = meritDoubts(snapshot, { id: existing, author, rocket: coordinate, problem });
        for (const doubt of doubts) ctx.warn(doubt);
        return await write.commit({
          template,
          summary: `Request ${params.merits} merits from ${named(rocket)} for ${
            node ? titled(node) : inQuotes(problemText!)
          }${cautions(doubts)}`,
          subject: {
            rocket: coordinate,
            ...(problem ? { problem } : {}),
            ...(node ? { problemStatus: node.head.status } : {}),
            ...(existing ? { note: REPEATED } : {}),
            next: `nostrocket merit list --rocket ${quoted(coordinate)} --mine`,
          },
          ...(existing ? { existing } : {}),
          retry: "check-first",
          check: (id) => `nostrocket merit show ${id} --refresh`,
        });
      });
    },

    "merit.vote": async (params, ctx) => {
      const { direction } = params;
      if (direction !== "ratify" && direction !== "blackball") throw bad("A vote is either ratify or blackball");
      const bitcoin = bitcoinBlock(params.bitcoin);
      const write = await Write.begin(session, params, ctx);
      const { author } = write;
      const { id, rocket: coordinate } = await write.reader.meritRequest(params.ref);
      return await write.lane(`vote ${author} ${id}`, async () => {
        await write.refresh((snapshot) => [
          ...rocketQuestions(snapshot, coordinate),
          { ids: [id] },
          { kinds: [MERIT_VOTE_KIND], authors: [author], "#e": [id] },
          ...snapshot.requests.filter((item) => item.id === id).flatMap((item) =>
            deletionQuestions([item.author], [id])
          ),
          ...deletionQuestions(
            [author],
            (snapshot.votes.get(id) ?? []).flatMap((vote) => vote.pubkey === author ? vote.id : []),
          ),
        ], {
          minor: (snapshot) =>
            meritContext(
              snapshot,
              coordinate,
              snapshot.requests.find((item) => item.id === id)?.problem?.coordinate,
            ),
        });
        const { snapshot } = write;
        const rocket = rocketTip(snapshot, coordinate);
        const request = requestIn(snapshot, id);
        if (rocket.merits.some((lot) => lot.requestId === id)) {
          throw new CliError(
            "CONFLICT",
            `The request is already in the ledger of ${named(rocket)}, so a vote changes nothing`,
            `See \`nostrocket merit show ${id}\`.`,
          );
        }
        // Newest first.
        const last = (snapshot.votes.get(id) ?? []).flatMap((event) => parseMeritVote(event) ?? [])
          .find((vote) => vote.author === author && vote.rocket === coordinate);
        const power = votepower(rocket).get(author) ?? 0n;
        const total = totalVotepower(rocket);
        const same = last?.direction === direction;
        const who = npub(author);
        const template = buildMeritVote(request, direction, nextCreatedAt(unixNow(), last?.event), bitcoin);
        const effect = `Your votepower is ${power} of ${total}`;
        const doubts = meritDoubts(snapshot, { ...request, problem: request.problem?.coordinate });
        for (const doubt of doubts) ctx.warn(doubt);
        return await write.commit({
          template,
          summary: `${direction === "ratify" ? "Ratify" : "Blackball"} the request by ${npub(request.author)} for ` +
            `${request.merits} merits of ${named(rocket)}${
              last && !same ? `, replacing your vote to ${last.direction}` : ""
            }. ` +
            effect + cautions(doubts),
          subject: {
            rocket: coordinate,
            request: id,
            note: same
              ? `You had already voted to ${direction}.`
              : power === 0n
              ? `${effect}, so this vote counts for nothing.${total === 0n ? ` ${NO_VOTEPOWER}` : ""}`
              : `${effect}.`,
            next: `nostrocket merit show ${id}`,
          },
          checks: ["the request is not in the ledger yet", `${who} holds ${power} of ${total} votepower`],
          ...(same ? { existing: last.id } : {}),
          confirm: true,
          retry: "safe",
          check: () => `nostrocket merit show ${id} --refresh`,
          still: (now) => void requestIn(now, id),
        });
      });
    },

    "product.create": async (params, ctx) => {
      const write = await Write.begin(session, params, ctx);
      const { author } = write;
      const { coordinate } = await write.reader.rocket(params.rocket);
      return await write.lane(`product ${author}`, async () => {
        await write.refresh((
          snapshot,
        ) => [
          ...rocketQuestions(snapshot, coordinate),
          { kinds: [PRODUCT_KIND], authors: [author] },
          ...recentDeletions(snapshot.products, author),
        ]);
        const { snapshot } = write;
        const rocket = rocketTip(snapshot, coordinate);
        const name = requiredText(params.name, "Name");
        const template = buildProduct({
          name,
          description: text(params.description, "Description"),
          cover: params.cover,
          rocket: coordinate,
          createdAt: unixNow(),
        });
        const existing = repeated(snapshot.products, author, template);
        return await write.commit({
          template,
          summary: `Publish the product ${inQuotes(name)} for ${named(rocket)}`,
          subject: {
            rocket: coordinate,
            note: existing ? REPEATED : "It is not for sale until the rocket's state lists it with a price.",
          },
          ...(existing ? { existing } : {}),
          retry: "check-first",
          check: () => `nostrocket product list --rocket ${quoted(coordinate)} --refresh`,
        });
      });
    },

    "auction.create": async (params, ctx) => {
      const bitcoin = bitcoinBlock(params.bitcoin);
      if (!bitcoin) throw bad("An auction needs the current Bitcoin block", "Pass --bitcoin height:hash.");
      if (!params.requests?.length) throw bad("Name the merits to sell", "Use --request <merit request>, repeatable.");
      const write = await Write.begin(session, params, ctx);
      const { author, reader } = write;
      const { coordinate } = await reader.rocket(params.rocket);
      const requestIds: string[] = [];
      for (const ref of params.requests) requestIds.push((await reader.meritRequest(ref)).id);
      return await write.lane(`auction ${author}`, async () => {
        await write.refresh((
          snapshot,
        ) => [
          ...rocketQuestions(snapshot, coordinate),
          { kinds: [AUCTION_KIND], authors: [author] },
          ...recentDeletions(snapshot.auctions, author),
        ]);
        const { snapshot } = write;
        const { startPrice, endPrice } = params;
        const address = params.address.trim();
        const plan = (rocket: ReturnType<typeof rocketTip>, createdAt: number) =>
          buildAuction({ rocket, pubkey: author, requestIds, startPrice, endPrice, address, bitcoin, createdAt });
        const rocket = rocketTip(snapshot, coordinate);
        const template = plan(rocket, unixNow());
        const existing = repeated(snapshot.auctions, author, template);
        const earlier = snapshot.auctions.find((auction) =>
          auction.author === author && auction.rocket === coordinate &&
          auction.requestIds.some((id) => requestIds.includes(id))
        );
        if (earlier && !existing) ctx.warn(`you already offered some of these merits in auction ${earlier.id}`);
        const merits = template.tags.find(([name]) => name === "merits")![1];
        return await write.commit({
          template,
          summary:
            `Offer ${merits} merits of ${named(rocket)} for ${startPrice} sats, falling to ${endPrice}, paid to ` +
            `${address}. Check the address: whoever holds its key is paid`,
          subject: { rocket: coordinate, ...(existing ? { note: REPEATED } : {}) },
          checks: [`${npub(author)} owns every lot for sale, all with leadtime 0`],
          ...(existing ? { existing } : {}),
          confirm: true,
          retry: "check-first",
          check: () => `nostrocket auction list --rocket ${quoted(coordinate)} --refresh`,
          // Throws when the lots changed hands meanwhile.
          still: (now) => void plan(rocketTip(now, coordinate), template.created_at),
        });
      });
    },

    "address.create": async (params, ctx) => {
      const address = params.address.trim();
      const write = await Write.begin(session, params, ctx);
      const { author, reader } = write;
      const rocket = params.rocket === undefined ? undefined : await reader.rocket(params.rocket);
      return await write.lane(`address ${author}`, async () => {
        await write.refresh((snapshot) => [
          ...rocket ? rocketQuestions(snapshot, rocket.coordinate) : [],
          { kinds: [ADDRESS_KIND], authors: [author] },
          ...deletionQuestions(
            [author],
            snapshot.addresses.filter((it) => it.author === author).slice(0, 50).map(({ id }) => id),
          ),
        ]);
        const { snapshot } = write;
        if (rocket) rocketTip(snapshot, rocket.coordinate);
        // Newest first: only the last one for this rocket is in force.
        const last = snapshot.addresses.find((it) => it.author === author && it.rocket === rocket?.coordinate);
        const same = last?.address === address;
        const template = buildPaymentAddress(address, rocket?.coordinate, nextCreatedAt(unixNow(), last?.event));
        return await write.commit({
          template,
          summary: `Receive merit payments ${rocket ? `from ${named(rocket)}` : "from every rocket"} at ${address}`,
          subject: {
            ...(rocket ? { rocket: rocket.coordinate } : {}),
            ...(same
              ? { note: "This is your address already." }
              : last
              ? { note: `Replaces ${last.address} from ${isoTime(last.createdAt)}.` }
              : {}),
          },
          ...(same ? { existing: last.id } : {}),
          retry: "safe",
          check: () => "nostrocket address list --all-trees --refresh",
        });
      });
    },
  };
}
