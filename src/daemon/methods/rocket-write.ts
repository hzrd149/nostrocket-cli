import {
  buildLedgerAdd,
  buildRocketCreate,
  buildRocketEdit,
  MERIT_REQUEST_KIND,
  MERIT_VOTE_KIND,
  nextCreatedAt,
  parseRocket,
  ProtocolError,
  type Rocket,
  ROCKET_KIND,
  type RocketDetails,
  rocketHistory,
  type UnsignedTemplate,
  votepower,
} from "../../protocol/mod.ts";
import { unixNow } from "../../reactive.ts";
import { CliError } from "../../rpc/errors.ts";
import type { ConfirmOptions, ExpectOptions, WriteOptions, WriteOutcome } from "../../rpc/types.ts";
import { affected, affectedText, npub } from "../dto.ts";
import type { Handlers } from "../main.ts";
import { parseKey } from "../resolve.ts";
import type { HandlerContext } from "../server.ts";
import type { SessionAccess } from "../session.ts";
import type { Snapshot } from "../view.ts";
import { type Plan, superseded, UNSIGNED, Write } from "./write.ts";
import {
  assertExpectedHead,
  bitcoinBlock,
  cautions,
  crossed,
  deletionQuestions,
  inQuotes,
  meritContext,
  meritDoubts,
  named,
  problemQuestions,
  quoted,
  repository,
  requiredText,
  rocketQuestions,
  rocketTip,
  settled,
  text,
} from "./write-input.ts";

type RocketWrite = WriteOptions & ConfirmOptions & ExpectOptions;
type RocketInput = {
  mission?: string;
  problem?: string;
  image?: string;
  imageSha256?: string;
  repositories?: string[];
  links?: { url: string; label?: string }[];
  bitcoin?: string;
};

const bad = (message: string, hint?: string) => new CliError("BAD_REQUEST", message, hint);
const show = (coordinate: string) => `nostrocket rocket show ${quoted(coordinate)}`;

const FIELDS: [string, (rocket: Rocket) => unknown][] = [
  ["mission", (it) => it.mission],
  ["problem", (it) => it.problem],
  ["image", (it) => it.image],
  ["repositories", (it) => it.repositories],
  ["links", (it) => it.links],
  ["editors", (it) => it.editors],
  ["bitcoin", (it) => it.bitcoin],
  ["merits", (it) => it.merits],
];
const changedFields = (before: Rocket, after: Rocket): string[] =>
  FIELDS.filter(([, read]) => JSON.stringify(read(before)) !== JSON.stringify(read(after))).map(([name]) => name);

/** Read what was typed; references are looked up in `write`. */
async function details(write: Write, input: RocketInput): Promise<RocketDetails> {
  const { image, imageSha256: sha256, problem } = input;
  if (sha256 !== undefined && (image === undefined || image === "none")) throw bad("An image digest needs an image");
  return {
    mission: input.mission,
    problem: problem === undefined
      ? undefined
      : problem === "none"
      ? null
      : { coordinate: (await write.reader.problem(problem)).coordinate },
    image: image === undefined ? undefined : image === "none" ? null : { url: image.trim(), sha256 },
    repositories: input.repositories?.map(repository),
    links: input.links?.map(({ url, label }) => ({ url: url.trim(), label: label?.trim() || url.trim() })),
    bitcoin: bitcoinBlock(input.bitcoin),
  };
}

/** A state and those it was built on, as far as they are held. */
function builtOn(states: ReadonlyMap<string, Rocket>, id: string | undefined): Set<string> {
  const chain = new Set<string>();
  for (let at = id; at !== undefined && !chain.has(at); at = states.get(at)?.parentId) chain.add(at);
  return chain;
}

/**
 * What became of a published state: an error when another one counts instead, and a warning when it replaced one that
 * was built on the same state elsewhere, whose changes are lost with it.
 */
function outcome(now: Snapshot, coordinate: string, id: string, lacks: (current: Rocket) => boolean, tip?: Rocket) {
  const states = new Map(rocketHistory(now.rocketEvents, coordinate).map((state) => [state.id, state]));
  const current = now.state.rockets.get(coordinate);
  const chain = builtOn(states, current?.id);
  // Built on a state that no relay keeps any more, which may have been built on this one: what counts is what it says.
  const gap = tip && !chain.has(tip.id) && [...chain].some((state) => !states.has(state));
  if (gap && current && !chain.has(id) && !lacks(current)) return undefined;
  if (!current || !chain.has(id)) {
    return superseded(
      "a state of this rocket",
      id,
      current,
      !current || lacks(current),
      `${show(coordinate)} --refresh`,
    );
  }
  const issued = new Set(current.merits.map((lot) => lot.requestId));
  const lost = [...states.values()].filter((state) => state.createdAt > (tip?.createdAt ?? 0) && !chain.has(state.id));
  if (!lost.length) return undefined;
  const merits = lost.flatMap((state) => state.merits).filter((lot) => !issued.has(lot.requestId));
  return `this replaced ${
    lost.map((state) => state.id).join(", ")
  }, published at the same time, whose changes are now ` +
    `lost${
      merits.length ? `, merits for these requests among them: ${merits.map((lot) => lot.requestId).join(", ")}` : ""
    }. Look at \`nostrocket rocket history ${quoted(coordinate)}\` and make them again`;
}

/** Warn when the rocket would not speak for the problem tree it names. */
function checkProblem(write: Write, after: Snapshot, coordinate: string): void {
  const rocket = after.state.rockets.get(coordinate);
  const root = rocket?.problem?.coordinate;
  if (!root || rocket.carrier) return;
  settled(write.snapshot, root);
  const authority = after.state.authorities.get(root);
  if (authority?.rocket === coordinate) return;
  write.ctx.warn(
    authority?.competing.includes(coordinate)
      ? `${authority.competing.length} rockets would claim the tree of ${root} equally, so none speaks for it`
      : `the rocket will not speak for the tree of ${root}: ` +
        (authority?.rocket ? `${authority.rocket} does` : "its creator has no authority there"),
  );
}

export function rocketWriteHandlers(session: SessionAccess): Handlers {
  /**
   * Publish the next state of an existing rocket. Every configured relay has to answer, each time: before the change is
   * worked out, right before signing and right after. A state built on an old one would erase the merits added since.
   */
  async function advance(
    write: Write,
    params: RocketWrite & { allowMissingRelays?: boolean },
    coordinate: string,
    { questions = () => [], minor, build, summary, still }: {
      questions?: Parameters<Write["refresh"]>[0];
      /** Questions whose answers only inform. */
      minor?: Parameters<Write["refresh"]>[0];
      build: (tip: Rocket, createdAt: number) => { template: UnsignedTemplate; summary?: string[]; checks?: string[] };
      summary: (tip: Rocket, next: Rocket, changed: string[]) => string;
      still?: (snapshot: Snapshot, tip: Rocket) => void;
    },
  ): Promise<WriteOutcome> {
    const { author } = write;
    const refresh = () =>
      write.refresh((snapshot) => [...rocketQuestions(snapshot, coordinate), ...questions(snapshot)], {
        all: true,
        allowMissing: params.allowMissingRelays,
        minor,
      });
    return await write.lane(coordinate, async () => {
      await refresh();
      const tip = rocketTip(write.snapshot, coordinate);
      if (tip.author !== author) {
        throw new CliError(
          "PERMISSION",
          `Only the creator can publish a state of ${named(tip)}`,
          `You sign as ${npub(author)}. \`nostrocket signer status\` shows the signer; --profile picks another.`,
          { rocket: coordinate, key: npub(author), may: { owner: npub(tip.author) } },
        );
      }
      const { template, checks = [] } = build(tip, nextCreatedAt(unixNow(), tip.event));
      const { event, snapshot: after } = write.tryOut(template);
      const next = parseRocket(event)!;
      if (after.state.rockets.get(coordinate)?.id !== UNSIGNED) {
        throw new CliError("INTERNAL", "Readers would not take the new state as the current one");
      }
      const changed = changedFields(tip, next);
      const own = !changed.length && tip.parentId !== undefined && params.expect !== undefined &&
        tip.parentId.startsWith(params.expect.trim().toLowerCase());
      if (!own) assertExpectedHead(params.expect, tip, show(coordinate));
      if (changed.includes("problem")) checkProblem(write, after, coordinate);
      const others = affected(write.snapshot, after);
      const same = (snapshot: Snapshot) => {
        const current = rocketTip(snapshot, coordinate);
        if (current.id !== tip.id) assertExpectedHead(tip.id, current, show(coordinate));
        still?.(snapshot, current);
      };
      return await write.commit({
        template,
        summary: summary(tip, next, changed) + (others ? `. ${affectedText(others)}` : ""),
        subject: {
          rocket: coordinate,
          ...(changed.length ? { changed } : { note: "Nothing to change: the current state already says this." }),
          ...(others ? { affected: others } : {}),
          next: show(coordinate),
        },
        checks: [
          `${tip.id} is the current state`,
          `all ${tip.merits.length} merit entries and every tag this command does not change are carried over`,
          ...checks,
        ],
        ...(changed.length ? {} : { existing: tip.id }),
        confirm: true,
        retry: "safe",
        check: (id) => `nostrocket rocket history ${quoted(coordinate)} --refresh --json | grep ${id}`,
        recheck: refresh,
        still: same,
        reask: () =>
          write.refresh((snapshot) => rocketQuestions(snapshot, coordinate), { all: true, allowMissing: true }),
        settle: true,
        landed: (now, id) =>
          outcome(now, coordinate, id, (current) => {
            const other = changedFields(current, next).filter((field) => changed.includes(field));
            const held = new Set(current.merits.map((lot) => lot.requestId));
            // Another state may have issued other merits besides.
            return other.some((field) => field !== "merits" || next.merits.some((lot) => !held.has(lot.requestId)));
          }, tip),
      });
    });
  }

  const open = async (params: RocketWrite & { ref: string }, ctx: HandlerContext) => {
    const write = await Write.begin(session, params, ctx);
    return { write, coordinate: (await write.reader.rocket(params.ref)).coordinate };
  };

  const carried = (tip: Rocket) =>
    `Its ${tip.merits.length} merit entries (${tip.issuedMerits} merits) are carried over`;

  return {
    "rocket.create": async (params, ctx) => {
      const name = text(params.name, "Name");
      if (!name) throw bad("A rocket needs a name");
      const mission = requiredText(params.mission, "Mission");
      const write = await Write.begin(session, params, ctx);
      const { author } = write;
      const input = await details(write, params);
      const editors = params.editors?.map(parseKey);
      const carrier = params.carrier === undefined
        ? undefined
        : { coordinate: (await write.reader.rocket(params.carrier)).coordinate };
      const coordinate = `${ROCKET_KIND}:${author}:${name}`;
      const problem = input.problem?.coordinate;
      const refresh = () =>
        write.refresh((snapshot) => [
          ...rocketQuestions(snapshot, coordinate),
          ...problem ? problemQuestions(snapshot, [problem]) : [],
        ], { all: true });
      return await write.lane(coordinate, async () => {
        await refresh();
        const held = write.snapshot.state.rockets.get(coordinate);
        const build = (existing?: Rocket) =>
          buildRocketCreate({
            ...input,
            mission,
            pubkey: author,
            name,
            carrier,
            editors,
            createdAt: unixNow(),
            existing,
          });
        const template = build();
        // The very same first state is a retry. Anything else at this name has a ledger that must not be erased.
        const retried = held && JSON.stringify(held.event.tags) === JSON.stringify(template.tags);
        if (held && !retried) {
          throw new CliError(
            "CONFLICT",
            `You already have a rocket named ${inQuotes(name)}; creating it again would erase its ledger`,
            `Change it with \`nostrocket rocket edit ${quoted(coordinate)}\`.`,
            { rocket: coordinate, current: held.id },
          );
        }
        const after = write.tryOut(template).snapshot;
        checkProblem(write, after, coordinate);
        const others = retried ? undefined : affected(write.snapshot, after);
        const plan: Plan = {
          template,
          summary:
            `Create the rocket ${inQuotes(name)}: ${inQuotes(mission, 140)}${
              problem ? ` about problem ${problem}` : ""
            }` +
            `${editors?.length ? `, with ${editors.length} editors` : ""}. Its name cannot be changed later` +
            (others ? `. ${affectedText(others)}` : ""),
          subject: {
            rocket: coordinate,
            ...(retried ? { note: "You had already created this rocket." } : {}),
            ...(others ? { affected: others } : {}),
            next: show(coordinate),
          },
          checks: ["no relay has a rocket of yours with this name"],
          ...(retried ? { existing: held.id } : {}),
          confirm: true,
          retry: "safe",
          check: () => `${show(coordinate)} --refresh`,
          recheck: refresh,
          still: ({ state }) => {
            if (state.rockets.has(coordinate)) {
              throw new CliError(
                "CONFLICT",
                `A rocket named ${inQuotes(name)} appeared meanwhile`,
                `See \`${show(coordinate)}\`.`,
              );
            }
          },
          reask: refresh,
          landed: (now, id) => outcome(now, coordinate, id, () => false),
        };
        return await write.commit(plan);
      });
    },

    "rocket.edit": async (params, ctx) => {
      const { mission, problem, image, repositories, links, bitcoin } = params;
      if ([mission, problem, image, repositories, links, bitcoin].every((value) => value === undefined)) {
        throw bad("Nothing to change", "Give --mission, --problem, --image, --repo, --link or --bitcoin.");
      }
      const { write, coordinate } = await open(params, ctx);
      const changes = await details(write, params);
      const about = changes.problem?.coordinate;
      return await advance(write, params, coordinate, {
        questions: (snapshot) => about ? problemQuestions(snapshot, [about]) : [],
        build: (tip, createdAt) => ({ template: buildRocketEdit(tip, write.author, changes, createdAt) }),
        summary: (tip, _, changed) =>
          `Publish a new state of ${named(tip)} with another ${changed.join(", ") || "nothing"}. ${carried(tip)}`,
      });
    },

    "rocket.editors": async (params, ctx) => {
      const add = (params.add ?? []).map(parseKey);
      const remove = (params.remove ?? []).map(parseKey);
      if (!add.length && !remove.length) throw bad("Name a key to add or remove");
      const both = add.find((key) => remove.includes(key));
      if (both) throw bad(`${npub(both)} is both added and removed`);
      const { write, coordinate } = await open(params, ctx);
      return await advance(write, params, coordinate, {
        build: (tip, createdAt) => {
          const editors = [...new Set([...tip.editors, ...add])].filter((key) => !remove.includes(key));
          return { template: buildRocketEdit(tip, write.author, { editors }, createdAt) };
        },
        summary: (tip, next) => {
          const effect = !tip.editors.length && next.editors.length
            ? ". From now on only editors may revise the problems below its top; owners and maintainers no longer can"
            : tip.editors.length && !next.editors.length
            ? ". Without editors, each problem's owner and maintainers may revise it again"
            : "";
          return `Set the editors of ${named(tip)} to ${next.editors.map(npub).join(", ") || "nobody"}${effect}. ${
            carried(tip)
          }`;
        },
      });
    },

    "rocket.applyMerit": async (params, ctx) => {
      if (Object.hasOwn(params, "allowMissingRelays")) {
        throw bad("The ledger is never changed unless every relay answers");
      }
      const reason = text(params.reason, "Reason");
      if (params.overrideVotes && !reason) {
        throw bad("Overriding the vote needs a reason, which is published", "Add --reason <text>.");
      }
      if (reason && !params.overrideVotes) {
        throw bad("A reason is only for overriding the vote", "Add --override-votes.");
      }
      const bitcoin = bitcoinBlock(params.bitcoin);
      const write = await Write.begin(session, params, ctx);
      const { id, rocket: coordinate } = await write.reader.meritRequest(params.ref);
      const find = ({ requests }: Snapshot) => {
        const request = requests.find((item) => item.id === id);
        if (request) return request;
        throw new CliError("CONFLICT", `Merit request ${id} was deleted by its author`, "See `nostrocket merit list`.");
      };
      /** Keys whose votes count. Anybody can vote, so the others are neither asked for nor allowed to hold this up. */
      const holders = ({ state }: Snapshot) => {
        const tip = state.rockets.get(coordinate);
        return new Set(tip ? [...votepower(tip)].flatMap(([key, power]) => power > 0n ? key : []) : []);
      };
      const votesOf = (snapshot: Snapshot) => {
        const keys = holders(snapshot);
        return (snapshot.votes.get(id) ?? []).filter((vote) => keys.has(vote.pubkey));
      };
      const ids = (snapshot: Snapshot) => votesOf(snapshot).map((vote) => vote.id).sort().join();
      let counted = "";
      let outcome = "";
      return await advance(write, params, coordinate, {
        questions: (snapshot) => {
          const author = snapshot.requests.find((item) => item.id === id)?.author;
          const keys = [...holders(snapshot)];
          return [
            { kinds: [MERIT_REQUEST_KIND], ids: [id] },
            ...crossed(keys, "#e", [id], MERIT_VOTE_KIND),
            // Votes that name the request only in a tag that relays do not index.
            ...crossed(keys, "#a", [coordinate], MERIT_VOTE_KIND),
            // The request or a vote may have been withdrawn.
            ...deletionQuestions(author ? [author] : [], [id]),
            ...deletionQuestions(keys, votesOf(snapshot).map((vote) => vote.id)),
          ];
        },
        minor: (snapshot) =>
          meritContext(
            snapshot,
            coordinate,
            snapshot.requests.find((item) => item.id === id)?.problem?.coordinate,
          ),
        build: (tip, createdAt) => {
          const request = find(write.snapshot);
          const votes = votesOf(write.snapshot);
          const override = params.overrideVotes ? { override: { reason: reason! } } : {};
          const add = () =>
            buildLedgerAdd({ rocket: tip, request, votes, pubkey: write.author, createdAt, bitcoin, ...override });
          let added: ReturnType<typeof add>;
          try {
            added = add();
          } catch (error) {
            // The library does not know what the option is called.
            if (!(error instanceof ProtocolError) || error.code !== "REFUSED" || !error.hint) throw error;
            throw new CliError(
              error.code,
              error.message +
                ([...votepower(tip).values()].some((power) => power > 0n)
                  ? ""
                  : " Votepower is merits times leadtime, and all merits here have leadtime 0, as in every new rocket. " +
                    "This command cannot change a leadtime."),
              `Nothing was published. \`nostrocket merit show ${id}\` shows the votes. The rocket's creator can ` +
                "override them with --override-votes --reason <text>.",
            );
          }
          const { template, tally } = added;
          counted = ids(write.snapshot);
          outcome = tally.approved
            ? `approved by ${tally.ratify} of ${tally.total} votepower`
            : `NOT approved by vote (${tally.outcome}: ${tally.ratify} for, ${tally.blackball} against, of ` +
              `${tally.total}); overridden because: ${reason}`;
          return { template, checks: [`the request is ${outcome}`, "the request is not in the ledger yet"] };
        },
        summary: (tip, next) => {
          const request = find(write.snapshot);
          const { author, merits } = request;
          const doubts = meritDoubts(write.snapshot, { ...request, problem: request.problem?.coordinate });
          for (const doubt of doubts) write.warn(doubt);
          return `Issue ${merits} merits of ${named(tip)} to ${npub(author)} for request ${id}, ${outcome}. ` +
            `The ledger goes from ${tip.issuedMerits} to ${next.issuedMerits} merits. This cannot be undone` +
            cautions(doubts);
        },
        still: (snapshot) => {
          find(snapshot);
          if (ids(snapshot) !== counted) {
            throw new CliError(
              "CONFLICT",
              "The votes on this request changed meanwhile",
              `Nothing was published. See \`nostrocket merit show ${id}\` and decide anew.`,
            );
          }
        },
      });
    },
  };
}
