/**
 * The MCP tools. A client's model reads every name, description and schema here at the start of each conversation, so
 * they are few and short, and related daemon methods share one tool. What the daemon enforces is not repeated.
 */
// @ts-types="@modelcontextprotocol/sdk/types"
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { checkoutHere, createParents, rocketParam, scopeParams, selectedParams } from "../commands/shared.ts";
import { globals } from "../context.ts";
import { PROBLEM_STATUSES } from "../protocol/problem.ts";
import { type Effect, EFFECTS } from "../rpc/effects.ts";
import { CliError } from "../rpc/errors.ts";
import type { MethodName, Params, Result } from "../rpc/methods.ts";
import { MERIT_STATES, WATCH_TYPES } from "../rpc/types.ts";
import { parseSince } from "../watch-cursor.ts";
import { assertConfirmed } from "./confirm.ts";
import { call, type CallContext } from "./session.ts";
import { type Cursors, now, waitForEvents } from "./wait.ts";

export interface ToolContext extends CallContext {
  cursors: Cursors;
  /** Whether the tools that publish are on. */
  writes: boolean;
}

/** A context whose `call` knows only the methods the tool named, so that what is derived from them holds. */
interface Caller<M extends MethodName> extends ToolContext {
  call<K extends M>(method: K, params: Params<K>): Promise<Result<K>>;
}

export interface Tool {
  name: string;
  description: string;
  input: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether it can publish: then it exists only with `--allow-writes`. */
  writes: boolean;
  run(input: unknown, ctx: ToolContext): Promise<unknown>;
}

/** `src/rpc/effects.ts` decides whether a tool writes, and whether calling it again could publish twice. */
function tool<S extends z.ZodRawShape, M extends MethodName>(
  { name, description, methods, replaces = false, input, run }: {
    name: string;
    description: string;
    /** Every daemon method it may call. */
    methods: readonly M[];
    /** It replaces or decides something, rather than adding to it. */
    replaces?: boolean;
    input: S;
    run(input: z.infer<z.ZodObject<S, z.core.$strict>>, ctx: Caller<M>): Promise<unknown>;
  },
): Tool {
  const effects: Effect[] = methods.map((method) => EFFECTS[method]);
  if (effects.includes("settings")) throw new Error(`${name}: signer and settings are not for agents to change`);
  const signs = effects.flatMap((effect) => typeof effect === "object" ? [effect] : []);
  const schema = z.strictObject(input);
  return {
    name,
    description,
    input: schema,
    writes: signs.length > 0,
    annotations: signs.length
      ? { readOnlyHint: false, destructiveHint: replaces, idempotentHint: signs.every(({ retry }) => retry === "safe") }
      : { readOnlyHint: true },
    run: (given, ctx) => {
      const parsed = schema.safeParse(given ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map(({ path, message }) =>
          path.length ? `${path.join(".")}: ${message}` : message
        );
        throw new CliError("BAD_REQUEST", issues.join("; "));
      }
      return run(parsed.data, { ...ctx, call: (method, params) => call(ctx, method, params) });
    },
  };
}

const problem = z.string().describe("ID prefix (4+ hex), coordinate, naddr or exact title");
const rocket = z.string().describe("Name, coordinate or naddr").optional();
const root = z.string().describe("Only at or below this problem").optional();
const everywhere = z.boolean().describe("Ignore the project's default rocket").optional();
const refresh = z.boolean().describe("Ask relays again").optional();
const full = z.boolean().describe("Do not cut long text").optional();
const limit = (fallback: number) => z.int().min(0).describe(`Default ${fallback}; 0 for all`).optional();
const summaries = z.boolean().describe("Add each problem's summary").optional();
const coordinates = z.boolean().describe("Add each problem's full coordinate (31971:owner:id)").optional();
const status = z.array(z.enum([...PROBLEM_STATUSES, "unresolved"])).optional();
const dry_run = z.boolean().describe("Preview without signing").optional();
const expect = z.string().describe("Revision ID you read; CONFLICT if no longer current").optional();
const text = z.string();
const description = z.string().describe("Paragraphs of up to 560 characters, split by blank lines").optional();
const title = z.string().describe("Up to 140 characters");

/** Longest solution shown without `full`. */
const ENTRY = 1_000;
const shorten = (content: string) =>
  content.length > ENTRY ? { content: `${content.slice(0, ENTRY).trimEnd()}…`, truncated: true } : { content };

/** The rocket and root asked for, else those of the project file. */
const scope = (
  input: { rocket?: string; root?: string; everywhere?: boolean },
  { options }: CallContext,
): ReturnType<typeof scopeParams> => scopeParams({ ...globals(options), ...input, allTrees: input.everywhere });

const defaultRocket = (input: { rocket?: string; everywhere?: boolean }, { options }: CallContext) =>
  input.everywhere ? input.rocket : rocketParam({ ...globals(options), rocket: input.rocket });

const TOOLS: Tool[] = [
  tool({
    name: "status",
    description: "Whose key signs, whether writing is possible, and how the relays are doing.",
    methods: ["daemon.status"],
    input: {},
    run: async (_, ctx) => {
      const { version, signer, relays, events, storeError } = await ctx.call("daemon.status", {});
      const { type, state, npub, storage, error } = signer;
      return {
        version,
        writeTools: ctx.writes,
        signer: { type, state, npub, storage, error },
        relays,
        events,
        storeError,
      };
    },
  }),
  tool({
    name: "list_claims",
    description: "Running claims for you or another key. Use all for history.",
    methods: ["problem.claims"],
    input: { key: z.string().optional(), all: z.boolean().optional(), coordinates, limit: limit(50), refresh },
    run: (input, ctx) => ctx.call("problem.claims", input),
  }),
  tool({
    name: "next_problems",
    description:
      "Problems that can be started now, best first: no solution proposed, then deepest in the tree, then oldest. Finish " +
      "your own running claims (`yours`) first. `rfm` counts those left out: comment until open.",
    methods: ["problem.next"],
    input: {
      rocket,
      root,
      everywhere,
      here: z.boolean().describe("Only this repository's project").optional(),
      search: z.string().describe("Words that must all occur").optional(),
      has_repo: z.boolean().describe("Only those whose code is known").optional(),
      updated_since: z.string().describe("Revised since: 30d ago or an ISO date").optional(),
      context: z.boolean().describe("Add rank, ancestors, code, your rights, what to know").optional(),
      coordinates,
      limit: limit(10),
      refresh,
    },
    run: async (input, ctx) => {
      const { here, search, has_repo: hasRepo, updated_since: since, context, coordinates, limit, refresh } = input;
      const updatedSince = since === undefined ? undefined : parseSince(since);
      const params = {
        search,
        hasRepo,
        updatedSince,
        explain: context,
        withContext: context,
        coordinates,
        limit,
        refresh,
      };
      if (!here) return ctx.call("problem.next", { ...scope(input, ctx), ...params });
      if (input.rocket !== undefined || input.everywhere) {
        throw new CliError("BAD_REQUEST", "Give here, or rocket or everywhere, not both");
      }
      return ctx.call("problem.next", { here: await checkoutHere(globals(ctx.options)), root: input.root, ...params });
    },
  }),
  tool({
    name: "list_problems",
    description: "List problems, latest update first, or search them. Search before you create one.",
    methods: ["problem.list", "problem.search"],
    input: {
      query: z.string().describe("Words that must all occur in title, summary or description").optional(),
      status,
      parent: z.string().describe("Only direct children of this problem").optional(),
      mine: z.boolean().describe("Only those you own, may revise or claimed").optional(),
      review: z.boolean().describe("Only what a maintainer has to decide: rfm claims, proposed solutions")
        .optional(),
      rocket,
      root,
      everywhere,
      limit: limit(20),
      coordinates,
      refresh,
    },
    run: (input, ctx) => {
      const { query, status, parent, mine, review, coordinates, limit = 20, refresh } = input;
      const params = { ...scope(input, ctx), status, mine, review, coordinates, limit, refresh };
      if (query === undefined) return ctx.call("problem.list", { ...params, parent });
      if (parent !== undefined) throw new CliError("BAD_REQUEST", "Give query or parent, not both", "Use root.");
      return ctx.call("problem.search", { ...params, query });
    },
  }),
  tool({
    name: "problem_tree",
    description: "A problem tree in reading order, with counts by status. Needs a rocket or a root.",
    methods: ["problem.tree"],
    input: { rocket, root, status, depth: z.int().min(0).optional(), summaries, limit: limit(100), refresh },
    run: (input, ctx) => {
      const { status, depth, summaries, limit = 100, refresh } = input;
      return ctx.call("problem.tree", { ...scope(input, ctx), status, depth, summaries, limit, refresh });
    },
  }),
  tool({
    name: "get_problem",
    description:
      "All you need to start on a problem: text, ancestors, children, rockets, repositories, claim, the latest " +
      "solutions and comments (problem_log has the rest), and what you may do (`you`).",
    methods: ["problem.context"],
    input: { problem, rocket, here: z.boolean().describe("As in next_problems").optional(), full, refresh },
    run: async ({ problem: ref, rocket, here, full, refresh }, ctx) => {
      if (here && rocket !== undefined) throw new CliError("BAD_REQUEST", "Give here or rocket, not both");
      const options = globals(ctx.options);
      const selected = here ? { here: await checkoutHere(options) } : selectedParams({ ...options, rocket });
      return ctx.call("problem.context", { ref, ...selected, full, refresh });
    },
  }),
  tool({
    name: "problem_log",
    description: "The comments, solutions or revisions of a problem, newest first.",
    methods: ["problem.comments", "problem.show", "problem.history"],
    input: { problem, what: z.enum(["comments", "solutions", "revisions"]), limit: limit(10), full, refresh },
    run: async ({ problem: ref, what, limit = 10, ...rest }, ctx) => {
      if (what === "comments") return ctx.call("problem.comments", { ref, limit, ...rest });
      if (what === "solutions") {
        const { freshness, id, title, status, solutions } = await ctx.call("problem.show", {
          ref,
          ...rest,
          full: true,
        });
        const items = (limit ? solutions.items.slice(0, limit) : solutions.items)
          .map((item) => rest.full ? item : { ...item, ...shorten(item.content) });
        return {
          freshness,
          problem: { id, title, status },
          total: solutions.total,
          ...(items.length < solutions.total ? { truncated: true } : {}),
          solutions: items,
        };
      }
      return ctx.call("problem.history", { ref, ...rest }).then(({ revisions, ...history }) => ({
        total: revisions.length,
        ...(limit && revisions.length > limit ? { truncated: true } : {}),
        ...history,
        revisions: limit ? revisions.slice(0, limit) : revisions,
      }));
    },
  }),
  tool({
    name: "rockets",
    description: "List rockets (projects), or look at one: its summary, past states, merit holders or trade.",
    methods: [
      "rocket.list",
      "rocket.show",
      "product.list",
      "auction.list",
      "address.list",
      "rocket.history",
      "rocket.merits",
    ],
    input: {
      rocket,
      view: z.enum(["summary", "history", "holders", "products", "auctions", "addresses"])
        .describe("Default summary, which without a rocket lists all").optional(),
      active: z.boolean().describe("List those with startable problems, and how many").optional(),
      everywhere,
      limit: limit(20),
      full,
      refresh,
    },
    run: (input, ctx) => {
      const { view = "summary", limit = 20, full, refresh, active } = input;
      const list = { limit, refresh };
      if (view === "summary") {
        return input.rocket === undefined
          ? ctx.call("rocket.list", { ...list, active, stats: active })
          : ctx.call("rocket.show", { ref: input.rocket, full, refresh });
      }
      const rocket = defaultRocket(input, ctx);
      if (view === "products") return ctx.call("product.list", { rocket, full, ...list });
      if (view === "auctions") return ctx.call("auction.list", { rocket, ...list });
      if (view === "addresses") return ctx.call("address.list", { rocket, ...list });
      if (rocket === undefined) {
        throw new CliError("BAD_REQUEST", `View ${view} needs a rocket`, "The rockets tool lists them.");
      }
      return view === "history"
        ? ctx.call("rocket.history", { ref: rocket, full, refresh })
        : ctx.call("rocket.merits", { ref: rocket, ...list });
    },
  }),
  tool({
    name: "merit_requests",
    description: "List requests for merits (shares in a rocket), or show one with its solutions and vote tally.",
    methods: ["merit.list", "merit.show"],
    input: {
      request: z.string().describe("ID prefix; shows this one").optional(),
      rocket,
      state: z.array(z.enum(MERIT_STATES)).describe("pending includes no-votepower: nobody there can vote").optional(),
      mine: z.boolean().optional(),
      everywhere,
      limit: limit(20),
      full,
      refresh,
    },
    run: (input, ctx) => {
      const { request, state, mine, limit = 20, full, refresh } = input;
      return request === undefined
        ? ctx.call("merit.list", { rocket: defaultRocket(input, ctx), state, mine, limit, refresh })
        : ctx.call("merit.show", { ref: request, full, refresh });
    },
  }),
  tool({
    name: "wait_for_events",
    description: "Wait until something happens, such as a claim being acknowledged or a new comment. Returns at once " +
      "when there is something since the cursor, or empty after the timeout; incomplete: relays or the daemon could not be " +
      "reached, so something may have happened. Pass the returned cursor to go on without gaps; after a restart of this " +
      "server events may repeat: go by their id. With latest: recent changes, without waiting. Nothing from " +
      "before the start is reported: check get_problem first. Your own actions are left out.",
    methods: ["watch"],
    input: {
      cursor: z.string().optional(),
      since: z.string().describe("Without a cursor: 30m, 2h, 1d ago or an ISO date (default now)").optional(),
      latest: z.int().min(1).max(200).describe("The newest events, oldest first").optional(),
      timeout_seconds: z.int().min(1).max(50).describe("Default 30").optional(),
      problem: problem.optional(),
      rocket,
      root,
      everywhere,
      for_me: z.boolean().describe("Only what concerns your key, with reasons").optional(),
      types: z.array(z.enum(WATCH_TYPES)).optional(),
      limit: z.int().min(1).max(200).describe("Default 20").optional(),
    },
    run: (input, ctx) => {
      const { cursor, since, latest, problem, for_me: forMe, types, limit = 20 } = input;
      const { timeout_seconds: seconds = 30 } = input;
      if (cursor !== undefined && (since !== undefined || latest !== undefined)) {
        throw new CliError("BAD_REQUEST", "Give a cursor, or since or latest, not both");
      }
      const start = cursor !== undefined
        ? ctx.cursors.open(cursor)
        : since === undefined || latest !== undefined
        ? now()
        : { since: parseSince(since), delivered: [] };
      const within = problem === undefined ? scope(input, ctx) : { rocket: input.rocket, root: input.root };
      return waitForEvents(ctx, ctx.cursors, { ...within, problem, forMe, types }, {
        start,
        limit,
        latest: latest === undefined ? undefined : { count: latest, since: since && parseSince(since) || undefined },
        timeout: seconds * 1000,
      });
    },
  }),
  tool({
    name: "claim_problem",
    description: "Claim available work for 24 hours. For rfm, comment and wait for open.",
    methods: ["problem.claim"],
    input: { problem, text: text.describe("What you plan to do").optional(), dry_run },
    run: ({ problem: ref, text, dry_run: dryRun }, ctx) => ctx.call("problem.claim", { ref, text, dryRun }),
  }),
  tool({
    name: "release_claim",
    description: "Request deletion of your claim. Specify its ID if ambiguous.",
    methods: ["problem.unclaim"],
    replaces: true,
    input: { problem, claim: z.string().optional(), dry_run },
    run: ({ problem: ref, claim, dry_run: dryRun }, ctx) => ctx.call("problem.unclaim", { ref, claim, dryRun }),
  }),
  tool({
    name: "withdraw_solution",
    description: "Request deletion of your solution by event ID or prefix.",
    methods: ["problem.withdraw"],
    replaces: true,
    input: { solution: z.string(), dry_run },
    run: ({ solution, dry_run: dryRun }, ctx) => ctx.call("problem.withdraw", { solution, dryRun }),
  }),
  tool({
    name: "propose_solution",
    description: "Describe the solution in Markdown or link finished work. Include each work URL in proof.",
    methods: ["problem.solve"],
    input: {
      problem,
      proof: z.union([z.string(), z.array(z.string())]).describe("HTTPS link(s)").optional(),
      text: text.optional(),
      dry_run,
    },
    run: ({ problem: ref, dry_run: dryRun, ...rest }, ctx) => ctx.call("problem.solve", { ref, dryRun, ...rest }),
  }),
  tool({
    name: "comment_on_problem",
    description: "Public plain text with image URLs and nostr: mentions. Reply by event ID or prefix.",
    methods: ["problem.comment"],
    input: { problem, text, reply: z.string().optional(), dry_run },
    run: ({ problem: ref, text, reply, dry_run: dryRun }, ctx) =>
      ctx.call("problem.comment", { ref, text, reply, dryRun }),
  }),
  tool({
    name: "create_problem",
    description: "Choose parents, the checkout's project_root, or new_tree.",
    methods: ["problem.create"],
    input: {
      title,
      parents: z.array(problem).optional(),
      project_root: z.boolean().optional(),
      new_tree: z.boolean().optional(),
      summary: title.optional(),
      description,
      status: z.enum(["draft", "rfm", "big", "children", "open", "closed"]).describe(
        "Default: open, or what the parent asks",
      ).optional(),
      child_status: z.enum(["open", "rfm"]).optional(),
      maintainers: z.array(z.string()).describe("npubs that may revise it").optional(),
      rocket,
      repositories: z.array(z.string()).describe("30617:<pubkey>:<name> or naddr").optional(),
      dry_run,
    },
    run: ({ parents, project_root, new_tree: root, child_status: childStatus, dry_run: dryRun, ...rest }, ctx) =>
      ctx.call("problem.create", {
        parents: createParents(ctx.options, project_root, parents, root),
        root,
        childStatus,
        dryRun,
        ...rest,
      }),
  }),
  tool({
    name: "edit_problem",
    description:
      "Revise a problem you may revise. Only what you give changes; empty text removes it. Text and links, " +
      "parents, and maintainers are separate revisions: change one of these per call.",
    methods: ["problem.move", "problem.maintainers", "problem.edit"],
    input: {
      problem,
      title: title.optional(),
      summary: title.optional(),
      description,
      child_status: z.enum(["open", "rfm", "none"]).optional(),
      rocket: z.string().describe("Or none").optional(),
      repositories: z.array(z.string()).describe("The whole new list").optional(),
      parents: z.array(problem).min(1).describe("The whole new list").optional(),
      add_maintainers: z.array(z.string()).describe("npubs").optional(),
      remove_maintainers: z.array(z.string()).optional(),
      expect,
      dry_run,
    },
    replaces: true,
    run: (input, ctx) => {
      const { problem: ref, parents, add_maintainers: add, remove_maintainers: remove, expect, ...rest } = input;
      const { child_status: childStatus, dry_run: dryRun, ...fields } = rest;
      const common = { ref, expect, dryRun };
      const text = { ...fields, childStatus };
      const groups = [Object.values(text), [parents], [add, remove]]
        .filter((group) => group.some((value) => value !== undefined));
      if (groups.length > 1) {
        throw new CliError("BAD_REQUEST", "Change text and links, parents, or maintainers: one of these per call");
      }
      if (parents) return ctx.call("problem.move", { ...common, parents });
      if (add || remove) return ctx.call("problem.maintainers", { ...common, add, remove });
      return ctx.call("problem.edit", { ...common, ...text });
    },
  }),
  tool({
    name: "set_problem_status",
    description: "Set a problem's status, one of `you.statuses` in get_problem. review_problem acknowledges " +
      "claims and accepts solutions. To decline a solution, set patched with it; then acknowledge_claim of review_problem " +
      "keeps the claim it interrupted, while open ends that claim and lets anyone claim. Comment why.",
    methods: ["problem.status"],
    input: {
      problem,
      status: z.enum(["draft", "rfm", "big", "children", "open", "claimed", "patched", "closed"])
        .describe("claimed: only from patched, to give it back to who held it"),
      solution: z.string().describe("With patched: ID of the solution (default: the only one)").optional(),
      expect,
      dry_run,
    },
    replaces: true,
    run: ({ problem: ref, dry_run: dryRun, solution, ...rest }, ctx) =>
      ctx.call("problem.status", { ref, dryRun, ...rest, solutions: solution === undefined ? undefined : [solution] }),
  }),
  tool({
    name: "review_problem",
    description:
      "As a maintainer: acknowledge a claim, so the claimant may start, or accept a solution, which closes the problem: " +
      "check the proof first. On a patched problem acknowledging declines the recorded solution and gives the problem back " +
      "to its claimant; name the claim in `event`.",
    methods: ["problem.ackClaim", "problem.accept"],
    input: {
      problem,
      action: z.enum(["acknowledge_claim", "accept_solution"]),
      event: z.string().describe("ID of the claim or solution (default: the earliest claim, the only solution)")
        .optional(),
      expect,
      dry_run,
    },
    replaces: true,
    run: ({ problem: ref, action, event, expect, dry_run: dryRun }, ctx) =>
      action === "acknowledge_claim"
        ? ctx.call("problem.ackClaim", { ref, claim: event, expect, dryRun })
        : ctx.call("problem.accept", { ref, solutions: event === undefined ? undefined : [event], expect, dryRun }),
  }),
  tool({
    name: "request_merits",
    description:
      "Ask a rocket for merits for finished work. Its members vote on it. Agree on the amount with the user.",
    methods: ["merit.request"],
    input: {
      rocket,
      merits: z.int().min(1),
      sats: z.int().min(0).describe("Default: one per merit").optional(),
      problem: problem.optional(),
      problem_text: z.string().describe("What was solved, when it is not a tracked problem").optional(),
      solution_url: z.string().optional(),
      solution_text: z.string().optional(),
      dry_run,
    },
    run: (input, ctx) => {
      const rocket = defaultRocket(input, ctx);
      if (rocket === undefined) throw new CliError("BAD_REQUEST", "Name a rocket", "The rockets tool lists them.");
      const { merits, sats, problem, problem_text: problemText, solution_url: solutionUrl } = input;
      const { solution_text: solutionText, dry_run: dryRun } = input;
      const params = { rocket, merits, sats, problem, problemText, solutionUrl, solutionText, dryRun };
      return ctx.call("merit.request", params);
    },
  }),
  tool({
    name: "decide_merits",
    description:
      "Vote on a merit request (ratify, blackball), or as the rocket's creator issue an approved one, which " +
      "cannot be undone. The first call publishes nothing: it fails with CONFIRM_REQUIRED, a summary and a code for " +
      "exactly this action. Show the user the summary, and pass the code only after they agreed to it. Never on your " +
      "own.",
    methods: ["rocket.applyMerit", "merit.vote"],
    input: {
      request: z.string(),
      action: z.enum(["ratify", "blackball", "issue"]),
      confirm: z.string().describe("The code, once the user agreed").optional(),
      dry_run,
    },
    replaces: true,
    run: async ({ request: ref, action, confirm: code, dry_run: dryRun }, ctx) => {
      const decide = (params: { dryRun?: boolean; confirm?: boolean; expect?: string }) =>
        action === "issue"
          ? ctx.call("rocket.applyMerit", { ref, ...params })
          : ctx.call("merit.vote", { ref, direction: action, confirm: params.confirm, dryRun: params.dryRun });
      const plan = await decide({ dryRun: true });
      if (dryRun || !("dryRun" in plan)) return plan;
      // Nothing left to do, or nobody to sign it: the daemon says so itself.
      if (plan.existing || plan.withoutSigner) return await decide({});
      assertConfirmed(plan, code);
      // What was agreed to builds on this state of the rocket and no other.
      const parent = plan.event.tags.find(([name]) => name === "parent")?.[1];
      return await decide({ confirm: true, expect: parent && /^[0-9a-f]{64}$/.test(parent) ? parent : undefined });
    },
  }),
];

/** The tools a server offers. */
export const tools = (writes: boolean): Tool[] => TOOLS.filter((tool) => writes || !tool.writes);

/** Whether a tool exists only with `--allow-writes`. */
export const isWriteTool = (name: string): boolean => TOOLS.some((tool) => tool.name === name && tool.writes);
