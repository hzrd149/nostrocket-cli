import { PROBLEM_KIND, type Rocket, ROCKET_KIND, rocketHistory, statusCounts, votepower } from "../../protocol/mod.ts";
import { CliError } from "../../rpc/errors.ts";
import { MERIT_STATES } from "../../rpc/types.ts";
import { meritRow, npub, oneLine, page, problemRef, references, rocketRow, tallyOf, totalVotepower } from "../dto.ts";
import type { ReadHandlers } from "../main.ts";
import { discover } from "../here.ts";
import {
  indexRockets,
  isVouched,
  problemRockets,
  rocketStats,
  rocketTree,
  startableFinder,
  surroundings,
} from "../ownership.ts";
import { Reader, requireIdentity } from "../resolve.ts";
import type { SessionAccess } from "../session.ts";
import { checkLimit } from "./problem.ts";
import { ledgerQuestions, meritDoubts } from "./write-input.ts";

const LIMIT = 50;
/** How long to follow the chain of old rocket states, in ms. */
const HISTORY_TIME = 15_000;

export function rocketHandlers(session: SessionAccess): ReadHandlers {
  return {
    "rocket.discover": async (params, ctx) => await discover(session.feed, params, params.here, ctx),

    "rocket.list": async (params, ctx) => {
      const limit = checkLimit(params.limit, LIMIT);
      const { snapshot, now } = await Reader.open(session.feed, params, ctx);
      const startable = startableFinder(snapshot, now);
      const active = (rocket: Rocket) => rocket.problem !== undefined && !!startable(rocket.problem.coordinate)?.length;
      const alive = [...snapshot.state.rockets.values()].filter((it) => !snapshot.deletedRockets.has(it.coordinate))
        .filter((it) => !params.active || active(it))
        .sort((a, b) => b.createdAt - a.createdAt || (a.coordinate < b.coordinate ? -1 : 1));
      const { items, ...counts } = page(alive, limit);
      if (!params.stats) return { ...counts, rockets: items.map(rocketRow) };
      const index = indexRockets(snapshot);
      const around = surroundings(snapshot);
      return {
        ...counts,
        rockets: items.map((it) => ({ ...rocketRow(it), ...rocketStats(snapshot, it, index, startable, around) })),
      };
    },

    "rocket.show": async (params, ctx) => {
      const reader = await Reader.open(session.feed, params, ctx);
      const rocket = await reader.rocket(params.ref);
      session.feed.warnUnread(rocket, ctx);
      const { snapshot } = reader;
      const { state } = snapshot;
      const root = rocket.problem?.coordinate;
      const node = root === undefined ? undefined : state.problems.get(root);
      const { competing = [] } = (root && state.authorities.get(root)) || {};
      const { governing, related } = node ? problemRockets(snapshot, node, indexRockets(snapshot), rocket) : {};
      const speaks = governing?.coordinate === rocket.coordinate;
      return {
        ...rocketRow(rocket),
        ...(params.full && rocket.mission ? { mission: rocket.mission } : {}),
        revision: rocket.id,
        ...(snapshot.deletedRockets.has(rocket.coordinate) ? { deleted: true as const } : {}),
        tree: rocketTree(state, rocket),
        ...(rocket.bitcoin ? { createdBlock: rocket.bitcoin.height } : {}),
        ...(root
          ? { problemTitle: problemRef(snapshot, root).title || `(problem not found; kind ${PROBLEM_KIND})` }
          : {}),
        ...(node
          ? {
            problems: Object.fromEntries(
              Object.entries(statusCounts(state, node.coordinate)).filter(([, count]) => count > 0),
            ),
          }
          : {}),
        ...(root && !rocket.carrier && !speaks
          ? {
            notGoverning: competing.includes(rocket.coordinate)
              ? `${competing.length} rockets claim this tree equally; pass --rocket to pick one`
              : governing
              ? `${governing.coordinate} speaks for this tree`
              : "its creator has no authority over this tree",
          }
          : {}),
        ...(governing && !speaks ? { governing } : {}),
        ...(node?.root && !node.isRoot ? { within: problemRef(snapshot, node.root) } : {}),
        ...(root && !isVouched(state, root, rocket) ? { unvouched: true as const } : {}),
        ...(related ? { related } : {}),
        ...(rocket.editors.length ? { editors: rocket.editors.map(npub) } : {}),
        ...(rocket.repositories.length ? { repositories: references(rocket.repositories) } : {}),
        ...(rocket.links.length ? { links: rocket.links } : {}),
        products: rocket.products.length,
        holders: votepower(rocket).size,
        votepower: String(totalVotepower(rocket)),
        meritRequests: snapshot.requests.filter((request) => request.rocket === rocket.coordinate).length,
        ...(rocket.malformedMerits ? { unreadableMerits: rocket.malformedMerits } : {}),
      };
    },

    "rocket.history": async (params, ctx) => {
      const reader = await Reader.open(session.feed, params, ctx);
      const rocket = await reader.rocket(params.ref);
      session.feed.warnUnread(rocket, ctx);
      const states = async () => rocketHistory((await session.feed.current()).rocketEvents, rocket.coordinate);
      /** The oldest link that leads nowhere. */
      const gap = (held: Rocket[]) => {
        const ids = new Set(held.map((state) => state.id));
        return held.findLast((state) => state.parentId && !ids.has(state.parentId))?.parentId ??
          held.find((state) => state.ignitionId && !ids.has(state.ignitionId))?.ignitionId;
      };
      let held = await states();
      const asked = new Set<string>();
      const deadline = Date.now() + HISTORY_TIME;
      // Relays drop replaced states, but some still give them out by ID. Each one names the one before it.
      for (let id = gap(held); id && !asked.has(id) && !params.offline && Date.now() < deadline; id = gap(held)) {
        if (!asked.size) ctx.progress("asking relays for older states");
        asked.add(id);
        await session.feed.find(
          { ids: [id], kinds: [ROCKET_KIND] },
          rocket.problem?.relay ? [rocket.problem.relay] : [],
        );
        held = await states();
      }
      const missing = gap(held);
      return {
        rocket: rocket.coordinate,
        states: held.map((state) => ({
          id: state.id,
          at: state.createdAt,
          ...(state.id === rocket.id ? { current: true as const } : {}),
          ...(state.parentId ? { parent: state.parentId } : {}),
          merits: String(state.issuedMerits),
          lots: state.merits.length,
          ...(state.mission ? { mission: params.full ? state.mission : oneLine(state.mission, 100) } : {}),
        })),
        ...(missing ? { missing } : {}),
      };
    },

    "rocket.merits": async (params, ctx) => {
      const limit = checkLimit(params.limit, LIMIT);
      const reader = await Reader.open(session.feed, params, ctx);
      const rocket = await reader.rocket(params.ref);
      session.feed.warnUnread(rocket, ctx);
      const power = votepower(rocket);
      const holders = new Map<string, { merits: bigint; lots: number }>();
      for (const lot of rocket.merits) {
        const holder = holders.get(lot.owner) ?? { merits: 0n, lots: 0 };
        holders.set(lot.owner, { merits: holder.merits + BigInt(lot.merits), lots: holder.lots + 1 });
      }
      const sorted = [...holders].sort(([a, x], [b, y]) =>
        x.merits === y.merits ? (a < b ? -1 : 1) : x.merits > y.merits ? -1 : 1
      );
      const { items, ...counts } = page(sorted, limit);
      return {
        rocket: rocket.coordinate,
        issued: String(rocket.issuedMerits),
        votepower: String(totalVotepower(rocket)),
        ...(rocket.malformedMerits ? { unreadable: rocket.malformedMerits } : {}),
        ...counts,
        holders: items.map(([key, { merits, lots }]) => ({
          key: npub(key),
          merits: String(merits),
          votepower: String(power.get(key) ?? 0n),
          lots,
        })),
      };
    },

    "merit.list": async (params, ctx) => {
      const limit = checkLimit(params.limit, LIMIT);
      const unknown = params.state?.find((state) => !MERIT_STATES.some((known) => known === state));
      if (unknown !== undefined) {
        throw new CliError("BAD_REQUEST", `Unknown merit state "${unknown}"`, `States: ${MERIT_STATES.join(", ")}`);
      }
      const key = params.mine ? requireIdentity(session.signerStatus().pubkey, "--mine") : undefined;
      const reader = await Reader.open(session.feed, params, ctx);
      const rocket = params.rocket === undefined ? undefined : await reader.rocket(params.rocket);
      const { snapshot } = reader;
      // Asking what is undecided must not hide the requests nobody is able to vote on.
      const states = new Set(params.state?.flatMap((state) => state === "pending" ? [state, "no-votepower"] : state));
      const rows = snapshot.requests.filter((request) =>
        (!rocket || request.rocket === rocket.coordinate) && (!key || request.author === key)
      ).map((request) => meritRow(snapshot, request))
        .filter((row) => !states.size || states.has(row.state));
      const { items, ...counts } = page(rows, limit);
      if (!rocket) return { ...counts, requests: items };
      return {
        ...counts,
        rocket: rocket.coordinate,
        requests: items.map(({ rocket: _, ...row }) => row),
      };
    },

    "merit.show": async (params, ctx) => {
      const reader = await Reader.open(session.feed, params, ctx);
      const request = await reader.meritRequest(params.ref);
      const problem = request.problem?.coordinate;
      // Only to say who solved it, so a problem that cannot be found is no reason to fail.
      if (problem !== undefined) await reader.problem(problem).catch(() => undefined);
      const [lots] = ledgerQuestions(reader.snapshot, request.rocket);
      if (lots && !params.offline) {
        await session.feed.find(lots);
        reader.snapshot = await session.feed.current();
      }
      const { snapshot } = reader;
      const tally = tallyOf(snapshot, request);
      const cautions = meritDoubts(snapshot, { ...request, problem });
      return {
        ...meritRow(snapshot, request),
        ...(params.full && request.problemText ? { about: request.problemText } : {}),
        solutions: request.solutions,
        ...(cautions.length ? { cautions } : {}),
        ...(tally
          ? {
            tally: {
              total: String(tally.total),
              ratify: String(tally.ratify),
              blackball: String(tally.blackball),
              votes: tally.votes.map((vote) => ({
                id: vote.id,
                by: npub(vote.author),
                at: vote.createdAt,
                vote: vote.direction,
                votepower: String(vote.votepower),
              })),
            },
          }
          : {}),
      };
    },

    "product.list": async (params, ctx) => {
      const limit = checkLimit(params.limit, LIMIT);
      const reader = await Reader.open(session.feed, params, ctx);
      const rocket = params.rocket === undefined ? undefined : await reader.rocket(params.rocket);
      const { snapshot } = reader;
      const { items, ...counts } = page(
        snapshot.products.filter((product) => !rocket || product.rocket === rocket.coordinate),
        limit,
      );
      return {
        ...counts,
        products: items.map((product) => {
          const seller = product.rocket ? snapshot.state.rockets.get(product.rocket) : undefined;
          const offer = seller?.products.find((item) => item.productId === product.id);
          return {
            id: product.id,
            name: oneLine(product.name, 200),
            ...(product.rocket ? { rocket: product.rocket } : {}),
            by: npub(product.author),
            at: product.createdAt,
            ...(product.description
              ? { description: params.full ? product.description : oneLine(product.description, 160) }
              : {}),
            ...(offer ? { priceSats: sats(offer.priceMillisats) } : {}),
            listed: offer !== undefined,
          };
        }),
      };
    },

    "auction.list": async (params, ctx) => {
      const limit = checkLimit(params.limit, LIMIT);
      const reader = await Reader.open(session.feed, params, ctx);
      const rocket = params.rocket === undefined ? undefined : await reader.rocket(params.rocket);
      const { snapshot } = reader;
      const { items, ...counts } = page(
        snapshot.auctions.filter((auction) => !rocket || auction.rocket === rocket.coordinate),
        limit,
      );
      return {
        ...counts,
        auctions: items.map((auction) => {
          const lots = (auction.rocket && snapshot.state.rockets.get(auction.rocket)?.merits) || [];
          return {
            id: auction.id,
            ...(auction.rocket ? { rocket: auction.rocket } : {}),
            by: npub(auction.author),
            at: auction.createdAt,
            ...(auction.merits === undefined ? {} : { merits: String(auction.merits) }),
            startPrice: String(auction.startPrice),
            endPrice: String(auction.endPrice),
            address: auction.address,
            requests: auction.requestIds,
            ownsLots: auction.requestIds.every((id) => {
              const found = lots.filter((lot) => lot.requestId === id);
              return found.length > 0 && found.every((lot) => lot.owner === auction.author);
            }),
          };
        }),
      };
    },

    "address.list": async (params, ctx) => {
      const limit = checkLimit(params.limit, LIMIT);
      const reader = await Reader.open(session.feed, params, ctx);
      const rocket = params.rocket === undefined ? undefined : await reader.rocket(params.rocket);
      const { items, ...counts } = page(
        reader.snapshot.addresses.filter((item) => !rocket || !item.rocket || item.rocket === rocket.coordinate),
        limit,
      );
      return {
        ...counts,
        addresses: items.map((item) => ({
          id: item.id,
          by: npub(item.author),
          at: item.createdAt,
          address: item.address,
          ...(item.rocket ? { rocket: item.rocket } : {}),
        })),
      };
    },
  };
}

/** Millisats as a decimal number of sats. */
function sats(millisats: number): string {
  const whole = Math.floor(millisats / 1000);
  const part = String(millisats % 1000).padStart(3, "0").replace(/0+$/, "");
  return part ? `${whole}.${part}` : String(whole);
}
