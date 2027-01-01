/**
 * Unsigned templates for problems and workflow events.
 *
 * A revision is a complete snapshot, so it starts from the head's own tags and replaces only what changed. Tags this
 * library does not know are carried over as they are. Every builder checks permission itself.
 */
import type { ProblemAction } from "./actions.ts";
import { problemCommentTags, replyTags } from "./comments.ts";
import type { EffectiveClaim } from "./claims.ts";
import { assertAllowed, headProblem, permissions, type ProblemActionName, revisePermission } from "./permissions.ts";
import {
  canTransition,
  type ChildStatus,
  GENESIS_STATUSES,
  type GenesisStatus,
  isParentTag,
  isProblemStatus,
  isRepositoryTag,
  isRocketTag,
  type ProblemStatus,
  STATUS_TRANSITIONS,
} from "./problem.ts";
import { ancestorOwners, descendants, type ProblemNode, type ProblemState } from "./state.ts";
import {
  assertBitcoin,
  assertPubkey,
  assertRocketCoordinate,
  assertTimestamp,
  type BitcoinBlock,
  CLAIM_KIND,
  COMMENT_KIND,
  coordinateOwner,
  isHex64,
  PROBLEM_KIND,
  ProtocolError,
  type Reference,
  relayHint,
  replaceTags,
  REPOSITORY_COORDINATE,
  SOLUTION_KIND,
  type UnsignedTemplate,
} from "./types.ts";

const KIND = String(PROBLEM_KIND);
const bad = (message: string, hint?: string) => new ProtocolError("BAD_REQUEST", message, hint);
const named = (name: string) => (tag: string[]): boolean => tag[0] === name;
const isMaintainerTag = (tag: string[]): boolean => tag[0] === "p" && tag[3] === "maintainer";
const originRelay = (node: ProblemNode): string =>
  relayHint(node.head?.event.tags.find((tag) => tag[0] === "a" && tag[3] === "origin")?.[2]) ?? "";

/** Turn 32 random bytes into a problem ID. */
export function createProblemId(random: Uint8Array): string {
  if (random.length !== 32) throw bad("A problem ID needs 32 random bytes.");
  return Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface ProblemDraft {
  /** The signer, who becomes the owner. */
  pubkey: string;
  /** From `createProblemId`. */
  problemId: string;
  title: string;
  summary?: string;
  description?: string;
  /** Defaults to `open` for a root, or to what the parent asks of its children. */
  status?: GenesisStatus;
  childStatus?: ChildStatus;
  /** Extra maintainers. The owner and every ancestor's owner are always included. */
  maintainers?: string[];
  rocket?: Reference;
  repositories?: Reference[];
  bitcoin?: BitcoinBlock;
  /** Hint for where this problem will be published. */
  relay?: string;
  createdAt: number;
}

function repositoryTags(repositories: Reference[]): string[][] {
  for (const { coordinate } of repositories) {
    if (!REPOSITORY_COORDINATE.test(coordinate)) throw bad(`Not a 30617 repository coordinate: ${coordinate}`);
  }
  const unique = new Map(repositories.map((item) => [item.coordinate, item]));
  return [...unique.values()].map((item) => ["a", item.coordinate, item.relay ?? "", "repository"]);
}

function rocketTag(rocket: Reference): string[] {
  assertRocketCoordinate(rocket.coordinate);
  return ["a", rocket.coordinate, rocket.relay ?? "", "rocket"];
}

function problemBitcoinTag(block: BitcoinBlock): string[] {
  assertBitcoin(block);
  return ["bitcoin", String(block.height), block.hash]; // NIP-1971 splits the pair; every other kind joins it.
}

function checkedTitle(title: string): string {
  const text = title.trim();
  if (!text) throw bad("A problem needs a title.");
  return text;
}

function draftTags(draft: ProblemDraft, status: ProblemStatus, graph: string[][], ancestors: string[]): string[][] {
  assertPubkey(draft.pubkey);
  assertTimestamp(draft.createdAt);
  if (!isHex64(draft.problemId)) throw bad("Problem ID must be 64 lowercase hex characters.");
  if (!(GENESIS_STATUSES as readonly string[]).includes(status)) {
    throw new ProtocolError("INVALID_TRANSITION", `A new problem cannot start as ${status}.`);
  }
  const maintainers = new Set([draft.pubkey, ...ancestors, ...draft.maintainers ?? []]);
  for (const key of maintainers) assertPubkey(key, "Maintainer");
  return [
    ["d", draft.problemId],
    ["title", checkedTitle(draft.title)],
    ...(draft.summary?.trim() ? [["para", draft.summary.trim()]] : []),
    ["status", status],
    ["a", `${KIND}:${draft.pubkey}:${draft.problemId}`, draft.relay ?? "", "origin"],
    ...graph,
    ...[...maintainers].map((key) => ["p", key, "", "maintainer"]),
    ...(draft.childStatus ? [["child_status", draft.childStatus]] : []),
    ...(draft.rocket ? [rocketTag(draft.rocket)] : []),
    ...repositoryTags(draft.repositories ?? []),
    ...(draft.bitcoin ? [problemBitcoinTag(draft.bitcoin)] : []),
  ];
}

const template = (draft: ProblemDraft, tags: string[][]): UnsignedTemplate => ({
  kind: PROBLEM_KIND,
  created_at: draft.createdAt,
  content: draft.description ?? "",
  tags,
});

/** A new graph root. */
export function buildRootProblem(draft: ProblemDraft): UnsignedTemplate {
  const relay = draft.relay ?? "";
  const graph = [["A", `${KIND}:${draft.pubkey}:${draft.problemId}`, relay], ["K", KIND], ["P", draft.pubkey, relay]];
  return template(draft, draftTags(draft, draft.status ?? "open", graph, []));
}

interface ParentGroup {
  root: string;
  tags: string[][];
  owners: string[];
}

/** Direct-parent tags for one or more parents, which must all be settled problems of one tree. */
function parentGroup(state: ProblemState, coordinates: string[]): ParentGroup {
  if (!coordinates.length) throw bad("At least one parent is needed.");
  if (new Set(coordinates).size !== coordinates.length) throw bad("The same parent is named twice.");
  const tags: string[][] = [];
  const owners = new Set<string>();
  const direct = new Map<string, string>();
  let root: string | undefined;
  for (const coordinate of coordinates) {
    const parent = state.problems.get(coordinate);
    if (!parent) throw new ProtocolError("NOT_FOUND", `Parent ${coordinate} is not held.`);
    const blocked = headProblem(parent);
    if (blocked) throw new ProtocolError(blocked.code, `Parent ${coordinate}: ${blocked.reason}`);
    if (parent.deletion) throw new ProtocolError("CONFLICT", `Parent ${coordinate} was deleted.`);
    if (!parent.root) throw new ProtocolError("CONFLICT", `Parent ${coordinate} does not name its tree.`);
    if (root && parent.root !== root) throw bad("Parents belong to different trees.");
    if (!parent.genesisId) throw new ProtocolError("CONFLICT", `The first event of ${coordinate} is not known.`);
    root = parent.root;
    const relay = originRelay(parent);
    tags.push(["a", coordinate, relay], ["e", parent.genesisId, relay, parent.owner]);
    if (!direct.has(parent.owner)) direct.set(parent.owner, relay);
    for (const owner of [parent.owner, ...ancestorOwners(state, coordinate)]) owners.add(owner);
  }
  tags.push(["k", KIND], ...[...direct].map(([owner, relay]) => ["p", owner, relay]));
  return { root: root!, tags, owners: [...owners] };
}

/** The graph root's first event: as the root itself establishes it, or as this problem's owner recorded it. */
function rootGenesis(state: ProblemState, node: ProblemNode): string | undefined {
  const root = node.root === undefined ? undefined : state.problems.get(node.root);
  const proven = root?.resolution.state === "resolved" && root.resolution.verified ? root.genesisId : undefined;
  return proven ?? node.rootGenesisId;
}

/** A new problem below one or more parents. */
export function buildChildProblem(state: ProblemState, parents: string[], draft: ProblemDraft): UnsignedTemplate {
  const group = parentGroup(state, parents);
  const first = state.problems.get(parents[0]!)!;
  const genesis = rootGenesis(state, first);
  if (!genesis) throw new ProtocolError("CONFLICT", "The first event of the tree's root is not known.");
  const rootOwner = coordinateOwner(group.root);
  const rootNode = state.problems.get(group.root);
  const relay = relayHint(first.head?.event.tags.find(named("A"))?.[2]) ?? (rootNode ? originRelay(rootNode) : "");
  const graph = [
    ["A", group.root, relay],
    ["E", genesis, relay, rootOwner],
    ["K", KIND],
    ["P", rootOwner, relay],
    ...group.tags,
  ];
  const status = draft.status ?? first.head?.childStatus ?? "open";
  return template(draft, draftTags(draft, status, graph, group.owners));
}

export interface ProblemChanges {
  title?: string;
  /** Empty removes it. */
  summary?: string;
  description?: string;
  status?: ProblemStatus;
  childStatus?: ChildStatus | null;
  /** Full new list of direct parents. */
  parents?: string[];
  /** Full new list of maintainers. Owner only; required maintainers are always kept. */
  maintainers?: string[];
  rocket?: Reference | null;
  repositories?: Reference[];
  bitcoin?: BitcoinBlock;
  /** Claim to acknowledge. Needed when the status becomes `claimed`. */
  claim?: { eventId: string; claimant: string };
  /** Solutions to record. Needed when the status becomes `patched`; on `closed` they are the accepted ones. */
  patches?: { eventId: string; author: string }[];
}

/**
 * Match the tags that describe a problem's current parents. Parent `e` tags carry no marker, only the parent owner's
 * key, so one counts when it names a known event of that parent. If a parent's first event is not known, a tag with
 * the right key is taken only when there are no more such tags than such parents.
 */
function oldParentTags(state: ProblemState, node: ProblemNode, tags: string[][]): (tag: string[]) => boolean {
  const owners = new Set(node.parents.map(coordinateOwner));
  const matched = new Set<string[]>();
  for (const owner of owners) {
    const left = new Set(tags.filter((tag) => tag[0] === "e" && tag[3] === owner));
    let unmatched = 0;
    for (const parent of node.parents.filter((item) => coordinateOwner(item) === owner)) {
      const above = state.problems.get(parent);
      const found = [...left].filter(([, id]) =>
        above && (id === above.genesisId || above.revisions.some((revision) => revision.id === id))
      );
      if (!found.length && !above?.genesisId) unmatched++;
      for (const tag of found) {
        matched.add(tag);
        left.delete(tag);
      }
    }
    if (left.size <= unmatched) { for (const tag of left) matched.add(tag); }
  }
  return (tag) =>
    isParentTag(tag) || matched.has(tag) || (tag[0] === "k" && tag[1] === KIND) ||
    (tag[0] === "e" && tag[3] === "parent") || (tag[0] === "p" && !tag[3] && owners.has(tag[1] ?? ""));
}

/** Most tied heads a revision cites besides the one it builds on. */
const TIED_CITED = 50;

/**
 * The next revision of a problem. Refuses unverified or tied heads, and invalid status changes. To settle a tie, pass a
 * state built with the `choices` option and the heads not chosen as `tied`; check `settlePermission` on the real state.
 * Of very many tied heads only some are cited, the owner's first: the rest are settled by the later date alone.
 */
export function buildRevision(
  state: ProblemState,
  coordinate: string,
  pubkey: string,
  changes: ProblemChanges,
  createdAt: number,
  tied: readonly { id: string; author: string }[] = [],
): UnsignedTemplate {
  const node = state.problems.get(coordinate);
  if (!node) throw new ProtocolError("NOT_FOUND", `Problem ${coordinate} is not held.`);
  assertPubkey(pubkey);
  assertTimestamp(createdAt);
  assertAllowed(revisePermission(state, node, pubkey));
  const head = node.head!;
  if (createdAt <= head.createdAt) {
    throw new ProtocolError("CONFLICT", "created_at must be later than the revision it replaces.");
  }
  if (!node.genesisId) {
    throw new ProtocolError("CONFLICT", "The problem's first event is not known, so a revision cannot refer to it.");
  }
  const isOwner = pubkey === node.owner;
  if (changes.maintainers && !isOwner) {
    throw new ProtocolError("PERMISSION", "Only the problem's owner may change its maintainers.");
  }

  let tags = head.event.tags.map((tag) => [...tag]);
  const set = (name: string, next: string[][]) => tags = replaceTags(tags, named(name), next);
  const relay = originRelay(node);

  // Identity comes from what the owner established, never from the head, which another key may have signed. A tag that
  // already says the right thing keeps its relay hint and place.
  const identity = (match: (tag: string[]) => boolean, value: string, next: string[], after?: string) => {
    const right = tags.find((tag) => match(tag) && tag[1] === value);
    if (!right && after && !tags.some(match)) {
      const at = tags.findIndex(named(after)) + 1;
      tags = [...tags.slice(0, at), next, ...tags.slice(at)];
    } else tags = replaceTags(tags, match, [right ?? next]);
  };
  identity((tag) => tag[0] === "a" && tag[3] === "origin", coordinate, ["a", coordinate, relay, "origin"]);
  if (node.root) {
    const rootOwner = coordinateOwner(node.root);
    const genesis = node.isRoot ? node.genesisId : rootGenesis(state, node);
    identity(named("A"), node.root, ["A", node.root, relay]);
    if (genesis) identity(named("E"), genesis, ["E", genesis, relay, rootOwner], "A");
    else set("E", []);
    identity(named("K"), KIND, ["K", KIND]);
    identity(named("P"), rootOwner, ["P", rootOwner, relay]);
  }

  if (changes.title !== undefined) set("title", [["title", checkedTitle(changes.title)]]);
  else if (!tags.some((tag) => tag[0] === "title" && tag[1]?.trim())) set("title", [["title", head.title]]);
  if (changes.summary !== undefined) {
    const text = changes.summary.trim();
    // Several `para` tags without content are the body of an older problem, which a new summary must not replace.
    const body = !head.event.content.trim() && tags.filter(named("para")).length > 1;
    const name = body || tags.some(named("tldr")) ? "tldr" : "para";
    set(name, text ? [[name, text]] : []);
  }

  // Parents
  let owners: string[] | undefined;
  if (changes.parents) {
    if (node.isRoot) throw bad("A graph root cannot have parents.");
    const below = new Set(descendants(state, coordinate).map((item) => item.coordinate));
    for (const parent of changes.parents) {
      if (parent === coordinate) throw bad("A problem cannot be its own parent.");
      if (below.has(parent)) throw bad(`Moving under ${parent} would create a cycle.`);
    }
    const group = parentGroup(state, changes.parents);
    if (group.root !== node.root) throw bad("A problem cannot move to a different tree.");
    const isOldParent = oldParentTags(state, node, tags);
    tags = replaceTags(tags, isOldParent, group.tags);
    owners = group.owners;
  }

  // Maintainers
  const listed = isOwner ? changes.maintainers ?? node.maintainers : node.maintainers;
  const wanted = new Set(isOwner ? [node.owner, ...(owners ?? ancestorOwners(state, coordinate)), ...listed] : listed);
  for (const key of wanted) assertPubkey(key, "Maintainer");
  const present = new Map(tags.filter(isMaintainerTag).map((tag) => [tag[1], tag]));
  if (present.size !== wanted.size || [...wanted].some((key) => !present.has(key))) {
    const next = [...wanted].map((key) => present.get(key) ?? ["p", key, "", "maintainer"]);
    tags = replaceTags(tags, isMaintainerTag, next);
  }

  // Status, with the claim and patch tags that go with it. Those record how the work was done, so a patched or closed
  // problem keeps them; they are dropped only when the problem goes back to a status where they no longer hold.
  const status = changes.status ?? head.status;
  if (!isProblemStatus(status)) throw bad(`Unknown status: ${status}`);
  if (!canTransition(head.status, status)) {
    throw new ProtocolError(
      "INVALID_TRANSITION",
      `A ${head.status} problem cannot become ${status}.`,
      `Valid next statuses: ${STATUS_TRANSITIONS[head.status].join(", ")}.`,
    );
  }
  set("status", [["status", status]]);
  const settled = status === head.status || status === "patched" || status === "closed";
  const claim = changes.claim ?? head.claim;
  if (changes.claim && status !== "claimed") throw bad("A claim can only be recorded with status claimed.");
  if (status === "claimed") {
    // An existing revision may lack the reference; editing something else must not be blocked by that.
    if (!claim && head.status !== "claimed") throw bad("Status claimed needs the claim it acknowledges.");
    if (claim) {
      if (!isHex64(claim.eventId) || !isHex64(claim.claimant)) throw bad("The claim reference is malformed.");
      set("claim", [["claim", claim.eventId, claim.claimant]]);
    }
  } else if (!settled) set("claim", []);
  if (changes.patches && status !== "patched" && status !== "closed") {
    throw bad("Solutions can only be recorded with status patched or closed.");
  }
  if (status === "patched" || status === "closed") {
    const patches = changes.patches ?? head.patches;
    if (status === "patched" && !patches.length && (changes.patches || head.status !== "patched")) {
      throw bad("Status patched needs at least one solution.");
    }
    if (patches.some((patch) => !isHex64(patch.eventId) || !isHex64(patch.author))) {
      throw bad("A solution reference is malformed.");
    }
    if (changes.patches) set("patch", patches.map((patch) => ["patch", patch.eventId, patch.author]));
  } else if (!settled) set("patch", []);

  if (changes.childStatus !== undefined) {
    set("child_status", changes.childStatus ? [["child_status", changes.childStatus]] : []);
  }
  if (changes.rocket !== undefined) {
    tags = replaceTags(tags, isRocketTag, changes.rocket ? [rocketTag(changes.rocket)] : []);
  }
  if (changes.repositories) tags = replaceTags(tags, isRepositoryTag, repositoryTags(changes.repositories));
  if (changes.bitcoin) set("bitcoin", [problemBitcoinTag(changes.bitcoin)]);

  const cited = [...tied].sort((a, b) => Number(b.author === node.owner) - Number(a.author === node.owner))
    .slice(0, TIED_CITED);
  tags = replaceTags(tags, (tag) => tag[0] === "e" && (tag[3] === "genesis" || tag[3] === "previous"), [
    ["e", node.genesisId, relay, "genesis", node.owner],
    ...[head, ...cited].map(({ id, author }) => ["e", id, relay, "previous", author]),
  ]);
  return {
    kind: PROBLEM_KIND,
    created_at: createdAt,
    content: changes.description === undefined ? head.event.content : changes.description,
    tags,
  };
}

export type WorkflowInput =
  | { type: "comment"; text: string; reply?: string }
  | { type: "claim"; text?: string }
  | { type: "patched"; proof?: string | string[]; text?: string };

const WORKFLOW_ACTION = { comment: "comment", claim: "claim", patched: "solve" } as const satisfies Record<
  WorkflowInput["type"],
  ProblemActionName
>;

/** Normalize work links once for both the event and retry comparisons. */
export function solutionLinks(proof?: string | string[]): string[] {
  const links = new Set<string>();
  for (const raw of proof === undefined ? [] : Array.isArray(proof) ? proof : [proof]) {
    const link = raw.trim();
    const url = URL.parse(link);
    if (url?.protocol !== "https:" || /\s/.test(link)) throw bad("Proof must be an https URL.");
    if (url.username || url.password) throw bad("Proof must not contain a username or password.");
    links.add(link);
  }
  return [...links];
}

/** A comment, claim or proposed solution on the current revision. Pass the effective claim so a claim can be refused. */
export function buildWorkflowEvent(
  state: ProblemState,
  coordinate: string,
  pubkey: string,
  input: WorkflowInput,
  createdAt: number,
  claim?: EffectiveClaim,
  parent?: ProblemAction,
): UnsignedTemplate {
  const node = state.problems.get(coordinate);
  if (!node) throw new ProtocolError("NOT_FOUND", `Problem ${coordinate} is not held.`);
  assertPubkey(pubkey);
  assertTimestamp(createdAt);
  assertAllowed(permissions(state, node, pubkey, claim).actions[WORKFLOW_ACTION[input.type]]);
  const head = node.head!;
  if (createdAt < head.createdAt) {
    throw new ProtocolError("CONFLICT", "created_at must not be earlier than the revision it refers to.");
  }
  let content = input.text ?? "";
  if (input.type === "comment" && !content.trim()) throw bad("A comment needs text.");
  if (input.type === "claim" && !content) content = "Claiming this problem.";
  const links = input.type === "patched" ? solutionLinks(input.proof) : [];
  if (input.type === "patched" && !links.length && !content.trim()) {
    throw bad("Describe the solution or provide a proof link.");
  }
  const relay = originRelay(node);
  if (input.type !== "comment") {
    return {
      kind: input.type === "claim" ? CLAIM_KIND : SOLUTION_KIND,
      created_at: createdAt,
      content,
      tags: [
        ["a", coordinate, relay],
        ["e", head.id, relay, head.author],
        ["p", node.owner, relay],
        ...(head.author === node.owner ? [] : [["p", head.author, relay]]),
        ...links.map((link) => ["r", link]),
      ],
    };
  }
  return {
    kind: COMMENT_KIND,
    created_at: createdAt,
    content,
    tags: input.reply === undefined
      ? problemCommentTags(node.owner, node.problemId, head.event, relay)
      : replyTags(coordinate, input.reply, parent, relay),
  };
}
