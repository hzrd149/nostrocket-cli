/**
 * The daemon speaks to people at a shell: what comes next, and what would help, it says as `nostrocket` commands. This
 * puts them as tool calls. Only the daemon's own words are touched, never text that came from relays.
 */

/** A call for the model to make. Placeholders such as `URL` stay for it to fill in. */
export interface ToolCall {
  tool: string;
  arguments: Record<string, unknown>;
}

interface Command {
  /** Its operands, the subcommand's name not included. */
  operands: string[];
  options: Record<string, string>;
  /** Its options without a value. */
  given: ReadonlySet<string>;
  /** What the options every read has mean to a tool. */
  common: Record<string, unknown>;
}

const SWITCHES = [
  "all",
  "coordinates",
  "refresh",
  "json",
  "all-trees",
  "mine",
  "review",
  "once",
  "self",
  "full",
  "here",
  "active",
  "stats",
  "has-repo",
  "explain",
  "with-context",
  "offline",
];

/** An argument that is there only when it is true. */
const yes = (value: boolean) => value || undefined;

const one = (tool: string, more: Record<string, unknown> = {}) => ({ operands: [problem], common }: Command) => ({
  tool,
  arguments: { problem, ...more, ...common },
});
const review = (action: string) => ({ operands: [problem], options: { claim, solution } }: Command) => ({
  tool: "review_problem",
  arguments: { problem, action, event: claim ?? solution },
});
const trade = (view: string) => ({ options: { rocket }, common }: Command) => ({
  tool: "rockets",
  arguments: { view, rocket, ...common },
});
const rocket = (view?: string) => ({ operands: [rocket], common }: Command) => ({
  tool: "rockets",
  arguments: { rocket, view, ...common },
});

/** Commands that a tool can do. */
const TOOLS: Record<string, (command: Command) => ToolCall> = {
  "status": () => ({ tool: "status", arguments: {} }),
  "signer status": () => ({ tool: "status", arguments: {} }),
  "next": ({ options: { rocket, root, search, limit, "updated-since": since }, given, common }) => ({
    tool: "next_problems",
    arguments: {
      rocket,
      root,
      search,
      has_repo: yes(given.has("has-repo")),
      updated_since: since,
      context: yes(given.has("explain") || given.has("with-context")),
      limit: limit === undefined ? undefined : Number(limit),
      ...common,
    },
  }),
  // It lists the projects when there are several, and goes on when there is one.
  "discover": () => ({ tool: "next_problems", arguments: { here: true } }),
  "claims": ({ common, given, options: { key, limit } }) => ({
    tool: "list_claims",
    arguments: {
      ...common,
      key,
      all: yes(given.has("all")),
      coordinates: yes(given.has("coordinates")),
      limit: limit === undefined ? undefined : Number(limit),
    },
  }),
  "problem unclaim": ({ operands: [problem], options: { claim } }) => ({
    tool: "release_claim",
    arguments: { problem, claim },
  }),
  "problem withdraw": ({ operands: [solution] }) => ({ tool: "withdraw_solution", arguments: { solution } }),
  "context": ({ operands: [problem], options: { rocket }, given, common }) => ({
    tool: "get_problem",
    arguments: { problem, rocket, here: yes(given.has("here")), ...common },
  }),
  "problem show": one("get_problem"),
  "problem history": one("problem_log", { what: "revisions" }),
  "problem comments": one("problem_log", { what: "comments" }),
  "problem search": ({ operands, common }) => ({
    tool: "list_problems",
    arguments: { query: operands.join(" ") || "WORDS", ...common },
  }),
  "problem list": ({ options: { status, root, rocket }, common }) => ({
    tool: "list_problems",
    arguments: { status: status?.split(","), root, rocket, ...common },
  }),
  "problem create": ({ options: { parent } }) => ({
    tool: "create_problem",
    arguments: { title: "TITLE", parents: parent === undefined ? undefined : [parent] },
  }),
  "problem edit": ({ operands: [problem], options: { expect } }) => ({
    tool: "edit_problem",
    arguments: { problem, expect },
  }),
  "problem status": ({ operands: [problem, status], options: { solution } }) => ({
    tool: "set_problem_status",
    arguments: { problem, status, solution },
  }),
  "problem solve": ({ operands: [problem], options: { proof } }) => ({
    tool: "propose_solution",
    arguments: { problem, proof },
  }),
  "problem ack-claim": review("acknowledge_claim"),
  "problem accept": review("accept_solution"),
  "merit list": ({ options: { rocket }, common }) => ({ tool: "merit_requests", arguments: { rocket, ...common } }),
  "merit show": ({ operands: [request], common }) => ({ tool: "merit_requests", arguments: { request, ...common } }),
  "rocket list": ({ options: { limit }, given, common }) => ({
    tool: "rockets",
    arguments: { active: yes(given.has("active")), limit: limit === undefined ? undefined : Number(limit), ...common },
  }),
  "rocket show": rocket(),
  "rocket history": rocket("history"),
  "product list": trade("products"),
  "auction list": trade("auctions"),
  "address list": trade("addresses"),
  "watch": ({ options: { problem, type, since } }) => ({
    tool: "wait_for_events",
    arguments: { problem, types: type?.split(","), since },
  }),
};

/** The words of a command line, unquoted, up to a pipe. */
function split(line: string): string[] {
  const words: string[] = line.match(/(?:'[^']*'|\\.|[^\s'\\])+/g) ?? [];
  const end = words.indexOf("|");
  return (end < 0 ? words : words.slice(0, end))
    .map((word) => word.replace(/'([^']*)'|\\(.)/g, (_, quoted, escaped) => quoted ?? escaped));
}

/** The tool call that does what a `nostrocket …` command does, if there is one. */
export function toolCall(line: string): ToolCall | undefined {
  const [, ...words] = split(line);
  const [first, second] = words;
  const name = Object.hasOwn(TOOLS, `${first} ${second}`) ? `${first} ${second}` : first;
  if (!Object.hasOwn(TOOLS, name)) return undefined;
  const operands: string[] = [];
  const options: Record<string, string> = {};
  const given = new Set<string>();
  const rest = words.slice(name.split(" ").length);
  for (let word = rest.shift(); word !== undefined; word = rest.shift()) {
    if (!word.startsWith("--")) operands.push(word);
    else if (SWITCHES.includes(word.slice(2))) given.add(word.slice(2));
    else options[word.slice(2)] = rest.shift() ?? "";
  }
  const common = {
    ...(given.has("mine") ? { mine: true } : {}),
    ...(given.has("all-trees") ? { everywhere: true } : {}),
    ...(given.has("review") ? { review: true } : {}),
    ...(given.has("full") ? { full: true } : {}),
    ...(given.has("refresh") ? { refresh: true } : {}),
  };
  const { tool, arguments: all } = TOOLS[name]({ operands, options, given, common });
  return { tool, arguments: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)) };
}

/** Options whose arguments are not called the same. */
const ARGUMENTS: Record<string, string> = {
  "all-trees": "everywhere",
  "as-root": "new_tree",
  "claim": "event",
  "file": "description",
  "parent": "parents",
  "repo": "repositories",
  "solution": "event",
};
/** Options of the command that starts the server. */
const SERVER = ["profile", "data-dir", "no-autostart", "allow-writes"];

/** A sentence for people at a shell, for a model with tools. */
export function inToolTerms(text: string): string {
  return text
    // Setting a vote aside is the rocket creator's own affair, and nothing to suggest.
    .replace("; --help shows examples", "")
    .split(/(?<=[.!?]) (?=[A-Z`])/).filter((sentence) => !/\boverrid\w+ (them|the vote)|--override/i.test(sentence))
    .join(" ")
    .replace(/`(nostrocket [^`]+)`/g, (whole, line) => {
      const call = toolCall(line);
      return call ? `${call.tool} ${JSON.stringify(call.arguments)}` : `${whole} (the user, in a terminal)`;
    })
    .replace(
      /(?<![\w`-])--([a-z][a-z-]*)(?![^`]*` \(the user)/g,
      (whole, name) => SERVER.includes(name) ? whole : ARGUMENTS[name] ?? name.replaceAll("-", "_"),
    )
    .replace(/\bthe (same )?command\b/gi, (whole, same) => `${whole[0]}he ${same ?? ""}call`);
}

/** Fields that hold one command. */
const COMMANDS = ["next", "check", "settle", "list", "descriptionRest"];
/** Fields that hold a sentence of the daemon's. */
const PROSE = ["note", "reason", "unselected"];

/** A result or an error's details, with every command in it as a tool call. */
export function translate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(translate);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      if (typeof item !== "string") return [[key, translate(item)]];
      if (COMMANDS.includes(key) && item.startsWith("nostrocket ")) {
        const call = toolCall(item);
        return call ? [[key, call]] : [];
      }
      return [[key, PROSE.includes(key) ? inToolTerms(item) : item]];
    }),
  );
}
