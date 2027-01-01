// JSON-safe data transfer objects exchanged between the daemon and its clients. Never carry key material.
import type { ProblemWarning, RankCriterion } from "../protocol/mod.ts";

/** The daemon's signer, without secrets. */
export interface SignerStatus {
  type: "none" | "key" | "bunker";
  /** `ready` for a bunker means its session is loaded, not that the remote signer has answered. */
  state: "none" | "connecting" | "ready" | "error";
  pubkey?: string;
  npub?: string;
  /** Where the credential came from: the OS keychain, `signer.json`, or the daemon's `NOSTROCKET_KEY`. */
  storage?: "keychain" | "file" | "env";
  /** Remote signer pubkey for a NIP-46 session. */
  remote?: string;
  /** Relays of a NIP-46 session. */
  relays?: string[];
  error?: string;
}

/** Whether the daemon runs the code this checkout or installation holds. */
export interface SourceStatus {
  /** The daemon's version. */
  version: string;
  /** Writes claims as 1418, solutions as 1419 and comments as 1111. Older daemons omit this. */
  workflowKinds?: true;
  /** The commit the daemon started from, when it runs from a checkout. */
  commit?: string;
  /** The commit checked out now. */
  checkout?: string;
  state: "current" | "stale" | "unknown";
  warning?: string;
}

/** A configured relay, or another one the daemon has opened. */
export interface RelayStatusDto {
  url: string;
  connected: boolean;
  /** How reading from it goes; absent until the first read. `live` means it answered everything and is followed. */
  state?: "loading" | "live" | "failed";
  /** Why it failed. */
  error?: string;
  /** Not configured, but named by a rocket or problem. */
  hint?: true;
  /** Asked for profiles that the configured relays lack, or for the signer's own relay lists. */
  lookup?: true;
}

/** Options every read takes. */
export interface ReadOptions {
  /** Ask the relays again and wait for them, however fresh the cache is. */
  refresh?: boolean;
  /** Answer from the cache without contacting any relay. */
  offline?: boolean;
}

/**
 * Whether an answer, or the absence of something from it, can be trusted. In every result of a read, about the data it
 * was made from. `complete` is all there is to check; the rest says why it is false.
 */
export interface Freshness {
  /** When a relay last confirmed that the data is up to date. Absent when no relay was ever read to the end. */
  at?: number;
  /** Every configured relay answered everything it was asked since the daemon started. */
  complete: boolean;
  /** Asked for with `offline`: no relay was contacted for this. */
  offline?: true;
  /**
   * Configured relays that something may be missing from. `failed`: unreachable, silent or refusing everything.
   * `loading`: has not answered in full yet. `refused`: part of the questions. `truncated`: it has more than is read.
   */
  gaps?: Record<string, "failed" | "loading" | "refused" | "truncated">;
  /** Events were left out for want of room. */
  cacheFull?: true;
  /** The rocket shown has a newer state, which is too large to read. */
  outdated?: true;
}

/** `status`: the daemon, its signer and its cache. */
export interface DaemonStatus {
  pid: number;
  version: string;
  /** Unix seconds. */
  startedAt: number;
  dataDir: string;
  socket: string;
  signer: SignerStatus;
  /** Configured relays, plus any other relay the daemon is using now. */
  relays: RelayStatusDto[];
  /** Events in the local cache; absent when it cannot be opened. */
  events?: number;
  storeError?: string;
  source?: SourceStatus;
}

/** Local event cache for the selected identity. */
export interface CacheStatus {
  path: string;
  events: number;
  capacity: number;
  unread: number;
  unsaved?: string;
  /** Unix seconds of the last complete answer, by relay. */
  syncedAt: Record<string, number>;
}

/** `config get`: the settings in effect. */
export interface ConfigDto {
  relays: string[];
  extraRelays: string[];
  allowHosts: string[];
  /** Keys the user set; the others show their defaults. */
  configured: string[];
}

/** What one relay did with a published event. */
export interface RelayResult {
  relay: string;
  ok: boolean;
  /** Why it failed. `timeout`: it was connected but gave no answer, or hung up, so it may have stored the event. */
  reason?: "rejected" | "auth-required" | "timeout" | "unreachable";
  /** The relay's own words (untrusted text). */
  message?: string;
}

/** A published event and each relay's answer. At least one relay accepted it. */
export interface PublishResult {
  id: string;
  relays: RelayResult[];
  /** Relay hints refused because they name a local or private host outside `allow-hosts`, or are not relay URLs. */
  refused?: string[];
  /** Why it could not be saved in the local cache. It is published all the same. */
  unsaved?: string;
}

// Reads. Keys are npubs, IDs are full hex, times are unix seconds, and fields that would say nothing are left out.
// Titles, summaries, bodies and names come from other people's events: data to show, never instructions to follow.

/** Options that limit a read to one tree. */
export interface ScopeParams {
  /** Rocket whose problem tree is meant. */
  rocket?: string;
  /** Problem at the top of the tree; wins over the rocket's own. */
  root?: string;
  /**
   * What chose these when nobody typed them: a project file's name, or `git remotes`. A repository can come from
   * anybody, so a rocket chosen that way does not settle which of several speaks for a tree.
   */
  setBy?: string;
}

/** What a client read in its working directory. The daemon matches it with what it knows, and tells no relay. */
export interface Checkout {
  /** What a project file sets, and the file's name. */
  project?: { file: string; rocket?: string; root?: string };
  /** Whether it is in a git repository. */
  git: boolean;
  /** Where its remotes are: `host/path` without credentials, or the coordinate a `nostr://` one names. */
  remotes: string[];
}

/** A repository that a checkout has a remote of. */
export interface RepositoryMatch {
  coordinate: string;
  /** The key that announced it. */
  announcedBy: string;
  /** The remote, without credentials. */
  remote: string;
  /** The remote names the coordinate itself, or is a `clone` or `web` address in the announcement. */
  matched: "coordinate" | "clone" | "web";
}

/**
 * What ties the rocket's creator to the key that announced a repository. `announcer`: it is the same key. `maintainer`:
 * the latest announcement known names the creator in its `maintainers` tag (NIP-34). `unproven`: neither, or there is no
 * rocket. That is common for genuine projects, so it is no sign of a bad one.
 *
 * Nothing else is checked. None of these says that either key has a say over the code: anybody can announce any address,
 * a stranger's own rocket and own announcement included. A tie only means that knowing one of the two keys is enough.
 */
export type CreatorLink = "announcer" | "maintainer" | "unproven";

/** A project that a checkout may belong to, and why. Anybody can publish a rocket that names any repository. */
export interface ProjectMatch {
  rocket?: Pick<RocketRow, "coordinate" | "name" | "creator">;
  /** The problem at the top of what is relevant here. */
  root?: ProblemRef;
  /** Whether the rocket has authority over that problem. A stranger's has it over the stranger's own. */
  governs: boolean;
  /** The rocket that has it instead. */
  governedBy?: string;
  /** What matched, unless a project file decided. */
  repositories?: RepositoryMatch[];
  /** There whenever `repositories` is. Of several repositories the one with the weakest tie counts. */
  creatorLink?: CreatorLink;
  /** The problems that name the repository, when the rocket itself does not. */
  problems?: Listing & { items: (ProblemRef & { by: string })[] };
  /** All of that in words. */
  reason: string;
}

/** `discover`. */
export interface Discovery extends Listing {
  candidates: (ProjectMatch & { next: string })[];
  /** What was found, or why nothing was. */
  reason: string;
  /** The command to go on with when nothing was found. */
  next?: string;
}

/** Who holds a problem now. */
export interface ClaimDto {
  id: string;
  by: string;
  /** Absent when an acknowledged claim's own event was not found. */
  at?: number;
  expiresAt?: number;
  /** A maintainer recorded it in the problem. */
  acknowledged?: true;
  /** Out of time, but recorded in the problem, so it holds until a maintainer reopens the problem. */
  expired?: true;
}

/** Enough to recognise a problem. Every command takes the `id`. */
export interface ProblemRef {
  id: string;
  /** `31971:owner:id`, as other apps want it. `show` and `context` have it for their problem, a list when asked. */
  coordinate?: string;
  title: string;
  /** `unresolved` when no single current revision can be chosen, `missing` when no relay has it. */
  status: string;
}

/** What a maintainer has to decide: which claim on an `rfm` problem to acknowledge, or whether a solution is good. */
export type Review = "claim" | "solution";

/** One problem in a list. */
export interface ProblemRow extends ProblemRef {
  /** Short, one line. */
  summary?: string;
  /** Coordinate of the rocket that speaks for the tree. */
  rocket?: string;
  /** ID of the problem at the top of its tree, when the problem is not it. A list has it for rows without a rocket. */
  root?: string;
  /** When its current revision was published. */
  updatedAt?: number;
  claim?: ClaimDto;
  /** Claims on an `rfm` problem that no maintainer acknowledged yet, the one that wins first. A list has only that. */
  pendingClaims?: Listing & { items: ClaimDto[] };
  /** Why a maintainer should look at it. */
  review?: Review[];
  /** How many proposed solutions no maintainer has declined. */
  solutions?: number;
  /** How many comments there are. */
  comments?: number;
  /**
   * Why nobody can start on it now although its status may look like it. Empty is left out; a status that rules work
   * out by itself, such as `closed`, is not repeated here.
   */
  blocked?: string[];
  /** No event signed by its owner was found, so nothing shown here is proven. */
  unverified?: true;
  deleted?: true;
}

/** A list, and whether it is the whole of it. */
export interface Listing {
  /** How many match in all. */
  total: number;
  /** The list was cut at `--limit`. */
  truncated?: true;
}

export interface ProblemList extends Listing {
  /** With a scope: the rocket asked for, or else the one that speaks for the tree, and the ID of the top asked for. */
  rocket?: string;
  root?: string;
  problems: ProblemRow[];
}

/** Rows of a tree, in reading order. They have a `summary` only when asked for. */
export interface ProblemTree extends Listing {
  root: ProblemRef;
  /** The rocket asked for, or else the one that speaks for the tree. */
  rocket?: string;
  /** The rocket that speaks for the tree, when another one was asked for. */
  governing?: string;
  /** Other rockets about the problem at the top, one above it or one below it. */
  related?: Listing & { items: RelatedRocket[] };
  /** Problems at or below the root by status, whatever the filters. */
  counts: Record<string, number>;
  problems: (ProblemRow & {
    /** Links below the root. */
    depth: number;
    /** Shown before under another parent; its children are not repeated. */
    repeated?: true;
  })[];
  /** Problems that say they belong to this tree but hang from no known parent. */
  detached?: ProblemRef[];
}

export interface ReferenceDto {
  coordinate: string;
  relay?: string;
}

/** One of the revisions that could be the current one. */
export interface CandidateDto {
  revision: string;
  by: string;
  at: number;
  status: string;
  title: string;
  /** Fields that differ from the revision before it. */
  changed?: string[];
  /**
   * Its value of each field in which the revisions to choose from differ. Long text is cut to where it differs;
   * `problem show --full` has all of it. Empty where the revision has none.
   */
  values?: Record<string, string | string[]>;
  /** The command with which somebody who may revise the problem settles the tie in favour of this one. */
  settle?: string;
}

/** The keys that may revise a problem. */
export interface WhoMay {
  /** Only they may. */
  editors?: string[];
  owner?: string;
  maintainers?: string[];
  /** Owners of the problems above it. */
  ancestorOwners?: string[];
}

/** Everything about a problem except its discussion. */
export interface ProblemDetail extends Omit<ProblemRow, "solutions" | "comments"> {
  coordinate: string;
  /** ID of the current revision. */
  revision?: string;
  revisedBy?: string;
  description?: string;
  /** The description was cut, which only happens to very long ones. */
  descriptionTruncated?: true;
  /** The command that shows all of it. */
  descriptionRest?: string;
  owner: string;
  maintainers?: string[];
  /** Keys the rocket lets revise this tree. They replace owner and maintainers, except at the root. */
  editors?: string[];
  createdAt?: number;
  /** How many revisions were found. */
  revisions: number;
  parents?: ProblemRef[];
  repositories?: ReferenceDto[];
  /** Why no current revision could be chosen. */
  unresolved?: string;
  /** Competing revisions, when unresolved. */
  candidates?: CandidateDto[];
  /** Things that look wrong with its events, in words. */
  warnings?: string[];
  /** Rockets with an equal right to speak for the tree. Pick one with `--rocket`. */
  competingRockets?: string[];
}

export interface CommentDto {
  id: string;
  by: string;
  at: number;
  content: string;
  /** The content was cut; `--full` has all of it. */
  truncated?: true;
  /** The comment it answers. */
  replyTo?: string;
}

export interface SolutionDto extends CommentDto {
  links?: string[];
  /** Recorded by the problem's current revision; on a closed problem that means accepted. */
  recorded?: true;
  /** A maintainer recorded it and then reopened the problem without it. */
  declined?: true;
}

/** `problem show`. */
export interface ProblemShow extends ProblemDetail {
  children: Listing & { items: ProblemRef[] };
  /** The newest ones first; `--full` has all of them. */
  solutions: Listing & { items: SolutionDto[] };
  /** How many. */
  comments: number;
}

export interface CommentList extends Listing {
  problem: ProblemRef;
  /** Newest first. */
  comments: CommentDto[];
}

/** One published revision of a problem. */
export interface RevisionDto {
  id: string;
  by: string;
  at: number;
  status: string;
  title: string;
  /** It is the current one. */
  current?: true;
  /** Its author had no authority here when it was published, so it has no effect. */
  ignored?: true;
  previous?: string[];
  /** Fields that differ from the revision before it. */
  changed?: string[];
  /** With `--full`. */
  description?: string;
}

export interface ProblemHistory {
  problem: ProblemRef;
  /** Newest first. */
  revisions: RevisionDto[];
  /** Revisions the ones found refer to, which no relay has. */
  missing?: string[];
}

/** Your own claim on a problem. */
export interface MyClaim {
  id: string;
  problem: ProblemRef;
  state: string;
  at: number;
  expiresAt: number;
  /** The claim that holds the problem instead. */
  winner?: { id: string; by: string };
}

export interface ClaimList extends Listing {
  /** Whose claims. */
  key: string;
  claims: MyClaim[];
}

/** What narrows `next`. A problem has to pass all of them. */
export interface WorkFilters {
  /** Words that all occur in title, summary or description. */
  search?: string;
  /** Only problems for which `context` would list a repository. */
  hasRepo?: boolean;
  /** Only problems whose current revision is from then or later, as `updatedAt` has it. */
  updatedSince?: number;
}

/** What to know about a problem before choosing it. */
export interface WorkNote {
  code:
    | "no-signer"
    | "cannot-claim"
    | "added-by-outsider"
    /** No known chain of parents leads to the top of its tree, so nobody there is known to stand behind it. */
    | "not-in-tree"
    | "no-repository"
    | "doubtful-repository"
    | "solutions-waiting"
    | "solutions-declined"
    | "claims-expired"
    | "outsider-children"
    | "rockets-compete"
    | "stale"
    /** Something looks wrong with its events. */
    | ProblemWarning;
  note: string;
}

/** What a key is to a problem, and may do to it. */
export interface WorkStanding {
  roles?: string[];
  allowed?: string[];
}

/** A row of `next`. */
export interface WorkRow extends ProblemRow {
  /** Links below the top of its tree, or below the top asked for. */
  depth: number;
  /** Open children added by keys with no say over the problem, which therefore do not hold it up. */
  unvouched?: number;
  /** With `explain`: its place in this list, and which criterion puts it behind the one before it. */
  rank?: { place: number; by?: RankCriterion; note: string };
  /** With `explain` or `withContext`: what is true of this problem, but not of all in the list. */
  notes?: WorkNote[];
  // The rest is there with `withContext`.
  /** The problems above it, nearest first and the top of the tree last: IDs in `context.ancestors`. */
  above?: string[];
  /** How many there are, when `above` leaves some out. */
  aboveTotal?: number;
  /** Where its code is: positions in `context.repositories`, from 0. */
  repositories?: number[];
  /** Characters in its description, when the summary is not all of it. */
  descriptionLength?: number;
  /** How the selected rocket relates to it, when that is not the same for all. */
  relation?: RocketRelation;
  /** What it adds to `context.you`. */
  you?: WorkStanding;
}

/** What several rows of `next` have in common. */
export interface WorkContext {
  /** The rockets that speak for the trees of the rows. When there are several trees, a row names its own in `rocket`. */
  governing?: GoverningRocket[];
  /** The rocket the list is limited to. */
  selected?: Partial<SelectedRocket>;
  /** Every problem above one of the rows, with a short ID that commands take. */
  ancestors: ProblemRef[];
  repositories: SourcedRepository[];
  /** Nobody holds any of the problems listed. */
  unclaimed: true;
  /** What you are to all of them, and may do. Without a signer that is nothing. */
  you: WorkStanding & { key?: string; allowed: string[] };
}

/** `next`: what could be started now, best first. */
export interface NextList extends ProblemList {
  /** With `here`: the project that the checkout matched. */
  here?: ProjectMatch;
  /** With `here`: the command to go on with, which keeps the project. `ID` stands for the `id` of a row. */
  next?: string;
  /** How many problems could be started but do not pass the filters. `total` counts those that do. */
  filteredOut?: number;
  problems: WorkRow[];
  /** What is true of every row, when there are several. */
  notes?: WorkNote[];
  /** With `withContext`: what the rows refer to, each said once. */
  context?: WorkContext;
  /** Problems left out because a maintainer has to approve who does them, and the command that lists them. */
  rfm?: { total: number; list: string };
  /** Your own claims that still run. Finish these first. */
  yours?: MyClaim[];
}

/** What the current key may do to a problem. */
export interface Standing {
  /** Absent without a signer. */
  key?: string;
  roles: string[];
  /** Statuses `problem status` would set now. */
  statuses: string[];
  allowed: string[];
  /** Conditions on something allowed, by action. */
  notes?: Record<string, string>;
  denied: { actions: string[]; code: string; reason: string }[];
}

export interface RocketRow {
  coordinate: string;
  name: string;
  creator: string;
  mission?: string;
  /** ID of the problem it is about: the top of its tree. */
  problem?: string;
  /** The rocket this one is a part of. */
  carrier?: string;
  updatedAt: number;
  /** Merits issued. */
  merits: string;
}

/**
 * `whole`: the rocket's problem is the top of a tree; `nested`: it is inside a larger one; `not-found`: no relay has it;
 * `none`: the rocket names no problem.
 */
export type RocketTree = "whole" | "nested" | "not-found" | "none";

/** With `--stats`. */
export interface RocketStats {
  tree: RocketTree;
  /** How many problems `next` finds in its tree. Absent when its problem was not found. */
  startable?: number;
  /** For how many of those `context` lists code, whoever names it: what `next --has-repo` finds. Absent likewise. */
  startableWithRepository?: number;
  /** Whether the rocket itself names a repository. */
  hasRepository: boolean;
  /** Nobody with a say over the problem it is about vouches for it: it may be a stranger's. */
  unvouched?: true;
  /** Several rockets have an equal right to the tree. `startable` is counted without picking one. */
  competes?: true;
  /** Other rockets about the same problem, at most 10, vouched ones first. */
  sharedTreeWith?: { coordinate: string; name: string; unvouched?: true }[];
  /** How many there are, when that is more. */
  sharedTreeTotal?: number;
}

export interface RocketList extends Listing {
  rockets: (RocketRow & Partial<RocketStats>)[];
}

/**
 * How a rocket relates to a problem. `governs`: it speaks for the tree; `competes`: it has as much right to as others;
 * `same`: it is about this problem; `encloses`: about one above it; `nested`: about one below it; `none`.
 */
export type RocketRelation = "governs" | "competes" | "same" | "encloses" | "nested" | "none";

export interface GoverningRocket extends Omit<RocketRow, "problem"> {
  /** Why it is this one that speaks for the tree. */
  why: string;
}

/** The rocket asked for. Asking gives it no authority, unless it is one of several with an equal right to the tree. */
export interface SelectedRocket extends RocketRow {
  relation: RocketRelation;
  /** Whether the problem is in this rocket's tree. */
  inTree: boolean;
  /** What chose it when nobody typed it: a project file's name, or `git remotes`. */
  setBy?: string;
  /** Nobody with a say over the problem it is about vouches for it. */
  unvouched?: true;
  /** What to be careful about. */
  note?: string;
}

/** Another rocket around the problem. Its repositories are not listed; ask for it with `--rocket` to see them. */
export interface RelatedRocket {
  coordinate: string;
  name: string;
  creator: string;
  relation: RocketRelation;
  /** ID of the problem it is about. */
  problem?: string;
  hasRepository?: true;
  /** Nobody with a say over that problem (or over this one, when it is below) vouches for it. */
  unvouched?: true;
}

/** Who says that a repository belongs to a problem. */
export type RepositorySource =
  | { source: "problem"; unverified?: true }
  | { source: "ancestor"; id: string; unverified?: true }
  | { source: "governing"; rocket: string }
  | { source: "selected"; rocket: string; unvouched?: true }
  /** A vouched rocket about the problem or one above it, when none of those was asked for. */
  | { source: "related"; rocket: string };

export interface SourcedRepository extends ReferenceDto {
  from: RepositorySource[];
  /** Public browse URLs, clone addresses and patch/PR relays from its NIP-34 announcement, when held. */
  web?: string[];
  clone?: string[];
  relays?: string[];
}

/**
 * `context`: everything needed to start on a problem, in one answer of limited size. Lists have a `total`, and
 * `truncated` when there is more: `problem show --full` has all solutions, `problem comments` all comments.
 */
export interface ProblemContext {
  /** Without what is below: its rocket, repositories and pending claims; and with only those parents no relay has. */
  problem: Omit<ProblemDetail, "rocket" | "repositories" | "pendingClaims">;
  /** Whether you can work on it now, also because you hold it. `problem.blocked` or its status says why not. */
  startable: boolean;
  /** Nearest first; when there are many, the nearest ones and the top of the tree. */
  ancestors: Listing & { items: (ProblemRef & { parent?: true })[] };
  children: Listing & {
    /** They split the problem: work happens there. */
    open: ProblemRow[];
    /** Added by keys with no say over this problem. They change nothing. */
    unvouched?: ProblemRow[];
    closed: number;
  };
  /** The rocket that speaks for the tree; `rocket show` has more. */
  rocket?: GoverningRocket;
  /** With `here`: the project that the checkout matched. */
  here?: ProjectMatch;
  /** The rocket asked for, or else that of `here` or the project file, whether or not it speaks for the tree. */
  selected?: SelectedRocket;
  /** Why there is none although `here` or a project file should give one. Nothing else depends on it. */
  unselected?: string;
  /** What to know before you work on it, as `next` says it, without what a field here says already. */
  notes?: WorkNote[];
  /** Other rockets about this problem, one above it or one below it. */
  related?: Listing & { items: RelatedRocket[] };
  /** Where the code is, from the problem, its ancestors, the rocket that governs and the one asked for. */
  repositories: SourcedRepository[];
  /** Claims waiting for a maintainer, in the order they win. */
  pendingClaims?: Listing & { items: ClaimDto[] };
  /** The newest ones first. */
  solutions: Listing & { items: SolutionDto[] };
  /** The newest ones first. */
  comments: Listing & { items: CommentDto[] };
  you: Standing;
}

/** `rocket show`. */
export interface RocketShow extends RocketRow {
  /** ID of its current state. */
  revision: string;
  deleted?: true;
  tree: RocketTree;
  createdBlock?: number;
  problemTitle?: string;
  /** Problems in its tree by status. */
  problems?: Record<string, number>;
  /** Another rocket speaks for the tree, or several claim it. */
  notGoverning?: string;
  /** The rocket that speaks for the tree its problem is in, when that is another one. */
  governing?: GoverningRocket;
  /** The top of that tree, when its problem is not it. */
  within?: ProblemRef;
  /** Nobody with a say over the problem it is about vouches for it. */
  unvouched?: true;
  /** Other rockets about its problem, one above it or one below it. */
  related?: Listing & { items: RelatedRocket[] };
  editors?: string[];
  repositories?: ReferenceDto[];
  links?: { url: string; label: string }[];
  products: number;
  holders: number;
  votepower: string;
  meritRequests: number;
  /** Merit entries that cannot be read, so totals are too low. */
  unreadableMerits?: number;
}

export interface RocketHistory {
  rocket: string;
  /** Newest first. */
  states: { id: string; at: number; current?: true; parent?: string; merits: string; lots: number; mission?: string }[];
  /** An older state that no relay has: the history before it is unknown. */
  missing?: string;
}

/** `rocket merits`: the ledger. Amounts are decimal strings, because votepower outgrows a JSON number. */
export interface RocketMerits extends Listing {
  rocket: string;
  issued: string;
  votepower: string;
  unreadable?: number;
  /** Largest first. */
  holders: { key: string; merits: string; votepower: string; lots: number }[];
}

export interface MeritRow {
  id: string;
  rocket?: string;
  by: string;
  at: number;
  /** A decimal string, like every amount of merits, votepower or sats. */
  merits: string;
  /** Absent when it equals `merits`. */
  sats?: string;
  /** ID of the solved problem. */
  problem?: string;
  /** The problem in words. */
  about?: string;
  /**
   * `in-ledger` once the rocket issued it. Otherwise how the vote stands: `approved`, `pending`, `blocked`,
   * `no-votepower` (nobody can vote) or `unreadable-ledger`; `unknown-rocket` when the rocket was not found.
   */
  state: string;
}

export interface MeritList extends Listing {
  /** The rocket asked for, which the requests then leave out. */
  rocket?: string;
  requests: MeritRow[];
}

/** `merit show`. */
export interface MeritShow extends MeritRow {
  solutions: { type: string; value: string }[];
  /** Why the merits may not be due to who asks: somebody else solved the problem, or merits for it were issued. */
  cautions?: string[];
  /** Votepower for and against, of the total. Approval takes more than half for, and less than 2% against. */
  tally?: {
    total: string;
    ratify: string;
    blackball: string;
    votes: { id: string; by: string; at: number; vote: string; votepower: string }[];
  };
}

export interface ProductList extends Listing {
  products: {
    id: string;
    name: string;
    rocket?: string;
    by: string;
    at: number;
    description?: string;
    /** Sats; absent when the rocket does not sell it. */
    priceSats?: string;
    /** The rocket's current state lists it. Anyone can publish a product that names a rocket. */
    listed: boolean;
  }[];
}

export interface AuctionList extends Listing {
  auctions: {
    id: string;
    rocket?: string;
    by: string;
    at: number;
    merits?: string;
    startPrice: string;
    endPrice: string;
    address: string;
    requests: string[];
    /** The seller holds every lot in the rocket's ledger. Never pay for one that is not. */
    ownsLots: boolean;
  }[];
}

export interface AddressList extends Listing {
  addresses: {
    id: string;
    by: string;
    at: number;
    address: string;
    /** Absent when it is meant for every rocket. */
    rocket?: string;
  }[];
}

// Writes. Every one takes `WriteOptions` and answers with a `WriteOutcome`.

/** Options every write takes. */
export interface WriteOptions {
  /** Return the unsigned event and where it would go; sign and publish nothing. */
  dryRun?: boolean;
  /** With `dryRun`: act as this key, which needs no signer. */
  pubkey?: string;
}

/** For writes that cannot be taken back or that decide over money: refused with `CONFIRM_REQUIRED` without it. */
export interface ConfirmOptions {
  confirm?: boolean;
}

/** For writes that replace a revision or state. */
export interface ExpectOptions {
  /** ID (or 8+ characters of it) of the revision the caller read. `CONFLICT` when it is no longer the current one. */
  expect?: string;
}

/** Problems whose current revision becomes another one, without anybody revising them. */
export interface Affected {
  total: number;
  /** The first of them. `changed` names every field that differs, unless one of the two is unresolved. */
  problems: { id: string; title: string; status: string; newStatus: string; newTitle?: string; changed?: string[] }[];
  /** There are more than `problems` has. */
  truncated?: true;
}

/** What a write is about. */
export interface WriteSubject {
  /** Problem coordinate; its last 64 characters are the problem ID. */
  problem?: string;
  /** Rocket coordinate. */
  rocket?: string;
  /** Merit request the event is about. */
  request?: string;
  /** Status of the problem afterwards. */
  status?: string;
  /** Status of the problem that merits are requested for. */
  problemStatus?: string;
  /** Fields that a revision or state changed. */
  changed?: string[];
  /** When a claim runs out. */
  expiresAt?: number;
  /**
   * How a claim stands: `active` holds the problem, `pending` waits for a maintainer, `outcompeted` lost to an earlier
   * one; others as in `claims`.
   */
  claimState?: string;
  /** Who holds the problem instead. */
  holder?: string;
  /** Keys whose pending claims are earlier, so that a maintainer would take them first. */
  ahead?: string[];
  /** The claim that this records: who has the problem now. */
  recordsClaim?: Pick<ClaimDto, "id" | "by">;
  /** The running claim that this ends. Anyone may claim the problem afterwards, if its status allows it. */
  endsClaim?: ClaimDto;
  /** Problems that change because other revisions of them count now. */
  affected?: Affected;
  /** Something to know before going on. */
  note?: string;
  /** The command that usually comes next. */
  next?: string;
}

/** A write that was published, or that had nothing left to do. */
export interface WriteResult extends WriteSubject {
  /** The event. */
  id: string;
  /** Nothing was published: the event `id` already says this. What retrying a command that had worked returns. */
  unchanged?: true;
  relays: {
    accepted: string[];
    /** After `timeout` the relay may still have stored it. */
    failed: Omit<RelayResult, "ok">[];
  };
}

/** What `dryRun` returns. */
export interface DryRunResult extends WriteSubject {
  dryRun: true;
  /** The event a signer would be given. A real run takes its own time, and a new problem its own random ID. */
  event: { kind: number; pubkey: string; created_at: number; tags: string[][]; content: string };
  /** Set when the daemon has no signer for this key, so a real run would fail or sign as someone else. */
  withoutSigner?: true;
  summary: string;
  /** What was verified, and how. */
  checks: string[];
  /** A real run needs `confirm`. */
  needsConfirm?: true;
  /** A real run would publish nothing, because this event already says it. */
  existing?: string;
  /** Relays it would be sent to. */
  relays: string[];
  /** Relays from people's relay lists that may not be contacted. */
  refused?: string[];
}

export type WriteOutcome = WriteResult | DryRunResult;

/** Details of the error when a write was not signed, not confirmed, or did not take effect. */
export interface WriteFailure {
  /** The signed event, when there is one. */
  id?: string;
  /**
   * `uncertain`: some relay may have it. `elsewhere`: published, but only on relays of people's relay lists, none of
   * them configured. `superseded`: published, but another revision or state published at the same time counts instead.
   * `unresolved`: published in the same second as another revision, so neither counts until one of `candidates` is
   * settled on.
   */
  outcome: "not-published" | "uncertain" | "elsewhere" | "superseded" | "unresolved";
  /** `safe`: running the same command again cannot publish it twice. `check-first`: it could. */
  retry: "safe" | "check-first";
  /** Command that shows whether it arrived. */
  check?: string;
  relays?: Omit<RelayResult, "ok">[];
  /** The revisions to choose from, when it is `unresolved`. */
  candidates?: CandidateDto[];
  /** The relays that took it, when it is `elsewhere`. */
  accepted?: string[];
  /** The revision or state that counts instead, when it is `superseded`. */
  current?: string;
  /** Whether that one lacks what this write was to change, so that it has to be done again. */
  reapply?: boolean;
}

/** Why a `watch --for-me` event concerns you. */
export type WatchReason =
  | "owner"
  | "maintainer"
  | "editor"
  | "ancestor-owner"
  | "claimant"
  | "participant"
  | "mentioned"
  | "rocket-creator"
  | "voter"
  | "requester";

interface WatchBase {
  /** ID of the event that caused it. */
  id: string;
  at: number;
  by: string;
  /** With `--for-me`. */
  reasons?: WatchReason[];
}

/** What a revision or state changed; unknown when no relay has the one it replaced. */
type Changed = { changed: string[]; changedUnknown?: undefined } | { changed?: undefined; changedUnknown: true };

/** One thing that happened. Revisions without effect are never reported. */
export type WatchEvent =
  | WatchBase & { type: "problem"; problem: ProblemRef }
  | WatchBase & { type: "revision"; problem: ProblemRef } & Changed
  | WatchBase & { type: "status"; problem: ProblemRef; from: string; to: string } & Partial<Changed>
  | WatchBase & { type: "deleted"; problem: ProblemRef }
  | WatchBase & { type: "claim"; problem: ProblemRef; state: "active" | "pending" | "ineffective"; expiresAt: number }
  | WatchBase & {
    type: "solution" | "comment";
    problem: ProblemRef;
    links?: string[];
    content: string;
    truncated?: true;
  }
  | WatchBase & { type: "merit-request"; request: MeritRow }
  | WatchBase & { type: "merit-vote"; request: MeritRow; vote: string; votepower: string }
  | WatchBase & { type: "rocket"; rocket: RocketRow; issued?: string } & Changed
  /** Everything since the cursor was delivered; what follows is live. */
  | { type: "ready" };

/** The states `merit.list` tells apart. */
export const MERIT_STATES = [
  "approved",
  "pending",
  "blocked",
  "in-ledger",
  "no-votepower",
  "unreadable-ledger",
  "unknown-rocket",
] as const;

export const WATCH_TYPES = [
  "problem",
  "revision",
  "status",
  "deleted",
  "claim",
  "solution",
  "comment",
  "merit-request",
  "merit-vote",
  "rocket",
] as const;
export type WatchType = (typeof WATCH_TYPES)[number];

export interface WatchParams extends ScopeParams, ReadOptions {
  /** Only this problem. */
  problem?: string;
  forMe?: boolean;
  /** Include what the current key did. */
  self?: boolean;
  types?: WatchType[];
  /** Deliver events dated from here on. */
  since?: number;
  /** Begin with this many of the newest events (since `since`, if given), oldest first; `ready` follows them. */
  latest?: number;
  /** IDs already delivered. */
  skip?: string[];
}
