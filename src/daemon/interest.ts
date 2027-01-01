import type { Filter } from "applesauce-core/helpers/filter";
import {
  ADDRESS_KIND,
  AUCTION_KIND,
  CLAIM_KIND,
  COMMENT_KIND,
  coordinateOwner,
  DELETION_KIND,
  isRocketCoordinate,
  MERIT_REQUEST_KIND,
  MERIT_VOTE_KIND,
  PROBLEM_KIND,
  type ProblemNode,
  PRODUCT_KIND,
  type Reference,
  REPOSITORY_KIND,
  ROCKET_KIND,
  SOLUTION_KIND,
} from "../protocol/mod.ts";
import type { Snapshot } from "./view.ts";

// Bounds on what is asked by name. Trees that a rocket speaks for come first, so junk can only crowd out junk.
const MAX_PROBLEMS = 2_000;
const MAX_AUTHORS = 500;
const MAX_ROCKETS = 500;
const MAX_IDS = 2_000;
const MAX_HINTS = 5;
const MAX_MISSING = 500;
const MAX_ROOT_OWNERS = 50;
const MAX_REPOSITORIES = 500;

/** What the known problems and rockets make worth asking for, by topic. Best first, bounded. */
export type Interest = Record<Topic, readonly string[]>;

/** Values per filter. Some relays refuse longer lists. */
const CHUNK = 200;

/** How each topic is asked for. `live` topics are also followed as they happen. */
const TOPICS = {
  /** `d` tags of problems: every revision by anyone, for relays that do not list the kind as a whole. */
  problems: { filter: (values: string[]): Filter => ({ kinds: [PROBLEM_KIND], "#d": values }), live: false },
  /** Whose root problems rockets speak for. One key per question, so nobody else's flood can use up the answer. */
  rootOwners: {
    filter: (values: string[]): Filter => ({ kinds: [PROBLEM_KIND], authors: values }),
    live: false,
    size: 1,
  },
  /** Other keys with standing in some problem. */
  problemAuthors: { filter: (values: string[]): Filter => ({ kinds: [PROBLEM_KIND], authors: values }), live: false },
  /** Keys whose rockets are known, or are named by a root. */
  rocketAuthors: { filter: (values: string[]): Filter => ({ kinds: [ROCKET_KIND], authors: values }), live: false },
  /** Problem coordinates: claims, solutions and comments. */
  workflow: {
    filter: (values: string[]): Filter => ({ kinds: [CLAIM_KIND, SOLUTION_KIND], "#a": values }),
    live: true,
  },
  actions: { filter: (values: string[]): Filter => ({ kinds: [COMMENT_KIND], "#A": values }), live: true },
  replies: { filter: (values: string[]): Filter => ({ kinds: [COMMENT_KIND], "#E": values }), live: true },
  /** Rocket coordinates: merit requests, votes, auctions, addresses and products. */
  commerce: {
    filter: (values: string[]): Filter => ({
      kinds: [MERIT_REQUEST_KIND, MERIT_VOTE_KIND, AUCTION_KIND, ADDRESS_KIND, PRODUCT_KIND],
      "#a": values,
    }),
    live: true,
  },
  /** Coordinates of repositories that rockets and problems name. */
  repositories: {
    filter: (values: string[]): Filter => ({
      kinds: [REPOSITORY_KIND],
      authors: [...new Set(values.map(coordinateOwner))],
      "#d": [...new Set(values.map((value) => value.split(":").slice(2).join(":")))],
    }),
    live: false,
  },
  /** Problem, rocket and repository coordinates that may have been deleted. */
  deletedAddresses: { filter: (values: string[]): Filter => ({ kinds: [DELETION_KIND], "#a": values }), live: true },
  /** Held events that may have been deleted. */
  deletedEvents: { filter: (values: string[]): Filter => ({ kinds: [DELETION_KIND], "#e": values }), live: true },
  /** Events that held ones refer to and that are missing. */
  events: { filter: (values: string[]): Filter => ({ ids: values }), live: false },
} satisfies Record<string, { filter: (values: string[]) => Filter; live: boolean; size?: number }>;

export type Topic = keyof typeof TOPICS;
const TOPIC_NAMES = Object.keys(TOPICS) as Topic[];

/** The kinds asked for as a whole. */
export const SCAN: readonly Filter[] = [
  { kinds: [ROCKET_KIND] },
  { kinds: [PROBLEM_KIND] },
  { kinds: [DELETION_KIND], "#k": [String(PROBLEM_KIND), String(ROCKET_KIND)] },
];

function chunks(topic: Topic, values: readonly string[]): string[][] {
  const spec: { live: boolean; size?: number } = TOPICS[topic];
  const size = spec.size ?? CHUNK;
  const result: string[][] = [];
  for (let at = 0; at < values.length; at += size) result.push(values.slice(at, at + size));
  return result;
}

/** One question for a relay, and the values it settles. */
export interface Question {
  topic: Topic;
  values: string[];
  filter: Filter;
}

/** What `interest` has that was not asked before. */
export function questions(interest: Interest, asked: Asked): Question[] {
  return TOPIC_NAMES.flatMap((topic) =>
    chunks(topic, interest[topic].filter((value) => !asked[topic].has(value)))
      .map((values) => ({ topic, values, filter: TOPICS[topic].filter(values) }))
  );
}

/** What a relay was asked so far, by topic. */
export type Asked = Readonly<Record<Topic, ReadonlySet<string>>>;

export const NONE_ASKED = Object.fromEntries(TOPIC_NAMES.map((topic) => [topic, new Set()])) as unknown as Asked;

/** `asked` with these questions added. */
export function withAsked(asked: Asked, list: readonly Question[]): Asked {
  const topics = [...new Set(list.map((question) => question.topic))];
  const added = topics.map((topic) => {
    const values = list.flatMap((question) => question.topic === topic ? question.values : []);
    return [topic, new Set([...asked[topic], ...values])];
  });
  return { ...asked, ...Object.fromEntries(added) };
}

export function sameInterest(a: Interest, b: Interest): boolean {
  return TOPIC_NAMES.every((topic) =>
    a[topic].length === b[topic].length && a[topic].every((value, at) => value === b[topic][at])
  );
}

/** Filters that follow what an interest names. Those for whole kinds are {@link SCAN}. */
export function liveFilters(interest: Interest, hint: boolean): Filter[] {
  return TOPIC_NAMES.filter((topic) => topic !== "events" && (TOPICS[topic].live || hint))
    .flatMap((topic) => chunks(topic, interest[topic]).map(TOPICS[topic].filter));
}

const take = (values: Iterable<string>, limit: number): string[] => [...new Set(values)].slice(0, limit);

/** Work out what to ask for from what is known. */
export function interestOf({ state, actions, requests, votes, auctions }: Snapshot): Interest {
  const governed = (node: ProblemNode) => node.authority.rocket !== undefined;
  const all = [...state.problems.values()];
  const nodes = [...all.filter(governed), ...all.filter((node) => !governed(node))].slice(0, MAX_PROBLEMS);
  // What holds trees together goes first: a relay may have too many problems to come upon it by reading them all.
  const roots = [...state.rockets.values()].flatMap((rocket) => rocket.problem?.coordinate ?? []);
  const rootOwners = take(roots.map(coordinateOwner), MAX_ROOT_OWNERS);
  const absent = nodes.flatMap((node) => [node.root, ...node.parents])
    .filter((coordinate): coordinate is string => coordinate !== undefined && !state.problems.has(coordinate));
  const problems = take([
    ...take(roots, MAX_ROCKETS),
    ...take(absent, MAX_MISSING),
    ...nodes.flatMap((node) => [node.coordinate, ...node.parents]),
  ], MAX_PROBLEMS);
  const missing = [...state.authorities.values()].flatMap((authority) => authority.missing);
  const rockets = take([...state.rockets.keys(), ...missing].filter(isRocketCoordinate), MAX_ROCKETS);
  // An event a trusted revision builds on, an acknowledged claim, a recorded solution.
  const referred = nodes.flatMap((node) => {
    const known = new Set(node.revisions.map((revision) => revision.id));
    const wanted = [node.genesisId, node.rootGenesisId, ...node.head?.previousIds ?? []]
      .filter((id): id is string => id !== undefined && !known.has(id) && id !== genesisOf(state, node.root));
    const held = new Set((actions.get(node.coordinate) ?? []).map((action) => action.id));
    const cited = [node.head?.claim?.eventId, ...(node.head?.patches ?? []).map((patch) => patch.eventId)];
    return [...wanted, ...cited.filter((id): id is string => id !== undefined && !held.has(id))];
  });
  const repositories = take(
    [
      ...[...state.rockets.values()].map((rocket) => rocket.repositories),
      ...nodes.map((node) => node.head?.repositories),
    ]
      .flatMap((named) => named?.map((repository) => repository.coordinate) ?? []),
    MAX_REPOSITORIES,
  );
  return {
    problems: problems.map((coordinate) => coordinate.slice(-64)),
    rootOwners,
    problemAuthors: take(
      nodes.flatMap((node) => [node.owner, ...node.maintainers, ...node.authority.editors])
        .filter((key) => !rootOwners.includes(key)),
      MAX_AUTHORS,
    ),
    rocketAuthors: take(rockets.map(coordinateOwner), MAX_AUTHORS),
    actions: problems,
    workflow: problems,
    replies: take(
      problems.flatMap((coordinate) =>
        (actions.get(coordinate) ?? []).flatMap((action) => action.type === "comment" ? [] : [action.id]).reverse()
      ),
      MAX_IDS,
    ),
    commerce: rockets,
    repositories,
    deletedAddresses: [...problems, ...rockets, ...repositories],
    deletedEvents: take([
      ...nodes.flatMap((node) => (node.head ? [node.head] : node.candidates).map((revision) => revision.id)),
      ...[...actions.values()].flat().map((action) => action.id),
      ...[...requests, ...auctions].map((item) => item.id),
      ...[...votes.values()].flat().map((vote) => vote.id),
    ], MAX_IDS),
    events: take(referred, MAX_IDS),
  };
}

const genesisOf = (state: Snapshot["state"], root: string | undefined) =>
  root === undefined ? undefined : state.problems.get(root)?.genesisId;

/**
 * Relays that rockets and trusted problem heads say carry what they refer to, most often named first. Each key counts
 * once per relay, so one author cannot fill the list by publishing a lot.
 */
export function hintsOf({ state }: Snapshot): string[] {
  const named = new Map<string, Set<string>>();
  const add = (author: string, references: readonly (Reference | undefined)[]) => {
    for (const relay of references.flatMap((item) => item?.relay ?? [])) {
      const url = URL.parse(relay)?.href;
      if (!url) continue;
      const keys = named.get(url);
      if (keys) keys.add(author);
      else named.set(url, new Set([author]));
    }
  };
  for (const rocket of state.rockets.values()) add(rocket.author, [rocket.problem, rocket.carrier]);
  for (const { authority, head, resolution } of state.problems.values()) {
    if (authority.rocket && head && resolution.state === "resolved" && resolution.verified) {
      add(head.author, head.rockets);
    }
  }
  return [...named].sort(([a, x], [b, y]) => y.size - x.size || (a < b ? -1 : 1)).map(([url]) => url);
}

/** How many hinted relays are used at once. */
export const HINT_LIMIT = MAX_HINTS;
