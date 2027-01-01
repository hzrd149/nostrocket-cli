import type {
  AddressList,
  AuctionList,
  CacheStatus,
  Checkout,
  ClaimList,
  CommentList,
  ConfigDto,
  ConfirmOptions,
  DaemonStatus,
  Discovery,
  ExpectOptions,
  Freshness,
  MeritList,
  MeritShow,
  NextList,
  ProblemContext,
  ProblemHistory,
  ProblemList,
  ProblemShow,
  ProblemTree,
  ProductList,
  ReadOptions,
  RocketHistory,
  RocketList,
  RocketMerits,
  RocketShow,
  ScopeParams,
  SignerStatus,
  SourceStatus,
  WatchParams,
  WorkFilters,
  WriteOptions,
  WriteOutcome,
} from "./types.ts";

/** Params of a method that takes none. */
export type NoParams = Record<never, never>;

// One interface per command group, intersected in `Methods`. To add a group: declare its interface here, add it to
// `Methods`, and contribute its handlers from `src/daemon/methods/<group>.ts` in `src/daemon/methods/index.ts`.

/** Served by the daemon core, whatever its session. */
export interface DaemonMethods {
  "daemon.status": { params: NoParams; result: DaemonStatus };
  /** Streams a `DaemonStatus`, now and whenever it changes, until the caller disconnects. */
  "daemon.watch": { params: NoParams; result: null };
  "daemon.stop": { params: NoParams; result: { stopping: true } };
  /** Whether the daemon runs the current code (see `SourceStatus`). */
  "daemon.source": { params: NoParams; result: SourceStatus };
}

export interface SignerMethods {
  "signer.status": { params: NoParams; result: SignerStatus };
  /** Signer changes fail `SIGNER_EXISTS` when the data directory already has a different identity, unless `force`. */
  "signer.setKey": { params: { key?: string; generate?: boolean; force?: boolean }; result: SignerStatus };
  /** Streams `{ auth }` events when the remote signer asks the user to approve in a browser. */
  "signer.connect": { params: { uri: string; force?: boolean }; result: SignerStatus };
  /** Streams `{ uri }` then `{ auth }` events while waiting for the remote signer. */
  "signer.nostrconnect": {
    params: { relays: string[]; name?: string; timeout?: number; force?: boolean };
    result: SignerStatus;
  };
  /** Forgetting a local key needs `force`; the credential is kept as a backup. */
  "signer.logout": { params: { force?: boolean }; result: SignerStatus };
}

export interface ConfigMethods {
  "config.get": { params: NoParams; result: ConfigDto };
  "config.set": { params: { key: string; values: string[] }; result: ConfigDto };
  "config.unset": { params: { key: string }; result: ConfigDto };
}

export interface CacheMethods {
  "cache.status": { params: NoParams; result: CacheStatus };
  "cache.refresh": { params: NoParams; result: CacheStatus };
  "cache.checkpoint": { params: NoParams; result: CacheStatus };
  "cache.backup": { params: NoParams; result: { backup: string } };
}

export interface ProfileMethods {
  /**
   * The names that people (npubs, at most 500) gave themselves, for text that people read. Anybody can take any name, so
   * it proves nothing. Who has none, or is not known in time, is left out: this waits for relays only briefly and never
   * fails or warns because of them. It says nothing about freshness, and is no read in that sense.
   */
  "profile.names": {
    params: {
      keys: string[];
      /** `never`: only the cache. `again`: also those asked for recently. Otherwise what is missing or old. */
      ask?: "never" | "again";
    };
    result: { names: Record<string, string> };
  };
}

/** Params of a list. */
interface ListParams extends ReadOptions {
  /** Most rows to return; 0 for all. */
  limit?: number;
}
/** Params of a read that lists problems. */
interface ProblemRowParams extends ListParams {
  /** Add each problem's coordinate. */
  coordinates?: boolean;
}
/** Params of a list of problems. */
interface ProblemListParams extends ProblemRowParams, ScopeParams {
  /** Statuses to keep, `unresolved` included. */
  status?: string[];
  /** Only problems the current key owns, may revise or holds a claim on. */
  mine?: boolean;
  /** Only problems with something for a maintainer to decide: a claim to acknowledge or a proposed solution. */
  review?: boolean;
}
/** Params of a read about one thing. */
interface OneParams extends ReadOptions {
  ref: string;
  /** Do not cut long text. */
  full?: boolean;
}

export interface ProblemReadMethods {
  "problem.list": { params: ProblemListParams & { parent?: string }; result: ProblemList };
  "problem.search": { params: ProblemListParams & { query: string }; result: ProblemList };
  "problem.tree": {
    params: ProblemRowParams & ScopeParams & { ref?: string; status?: string[]; depth?: number; summaries?: boolean };
    result: ProblemTree;
  };
  "problem.show": { params: OneParams & Pick<ScopeParams, "rocket">; result: ProblemShow };
  "problem.history": { params: OneParams; result: ProblemHistory };
  "problem.comments": { params: OneParams & { limit?: number }; result: CommentList };
  /** Problems that could be started now, best first. `here` takes the place of a rocket; `root` is a part of it then. */
  "problem.next": {
    params: ProblemRowParams & ScopeParams & WorkFilters & {
      here?: Checkout;
      /** Say why each problem ranks where it does, and what to know before choosing it. */
      explain?: boolean;
      /** Add what is around each problem, in short. */
      withContext?: boolean;
    };
    result: NextList;
  };
  /** Everything needed to start on one problem. */
  "problem.context": {
    /** `here` takes the place of a rocket. */
    params: OneParams & Pick<ScopeParams, "rocket" | "setBy"> & { here?: Checkout };
    result: ProblemContext;
  };
  /** Claims of the current key, or of `key`. */
  "problem.claims": { params: ProblemRowParams & { key?: string; all?: boolean }; result: ClaimList };
}

export interface RocketReadMethods {
  /** Projects that a checkout may belong to. */
  "rocket.discover": { params: ReadOptions & { here: Checkout }; result: Discovery };
  /** `stats` adds what each rocket has to work on; `active` keeps those with something to start. */
  "rocket.list": { params: ListParams & { stats?: boolean; active?: boolean }; result: RocketList };
  "rocket.show": { params: OneParams; result: RocketShow };
  "rocket.history": { params: OneParams; result: RocketHistory };
  "rocket.merits": { params: OneParams & { limit?: number }; result: RocketMerits };
  "merit.list": { params: ListParams & { rocket?: string; state?: string[]; mine?: boolean }; result: MeritList };
  "merit.show": { params: OneParams; result: MeritShow };
  "product.list": { params: ListParams & { rocket?: string; full?: boolean }; result: ProductList };
  "auction.list": { params: ListParams & { rocket?: string }; result: AuctionList };
  "address.list": { params: ListParams & { rocket?: string }; result: AddressList };
}

/** Params of a write about one existing thing. */
interface WriteOneParams extends WriteOptions {
  ref: string;
}
/** Params of a problem revision. */
interface ReviseParams extends WriteOneParams, ExpectOptions {}

/** The text and links of a problem. References are typed as people type them; `bitcoin` is `height:hash`. */
interface ProblemText {
  /** One line, at most 140 characters. */
  summary?: string;
  /** Paragraphs of at most 560 characters, separated by blank lines. */
  description?: string;
  rocket?: string;
  /** NIP-34 repositories: `30617:<pubkey>:<name>` or an naddr. */
  repositories?: string[];
  bitcoin?: string;
}

export interface ProblemWriteMethods {
  /** Needs `parents`, or `root: true` to start a new tree. */
  "problem.create": {
    params: WriteOptions & ProblemText & {
      title: string;
      parents?: string[];
      root?: boolean;
      status?: string;
      childStatus?: string;
      maintainers?: string[];
    };
    result: WriteOutcome;
  };
  /** Only the given fields change. An empty text removes it; `none` removes the rocket or child status. */
  "problem.edit": {
    params: ReviseParams & ProblemText & { title?: string; childStatus?: string };
    result: WriteOutcome;
  };
  /** `patched` records solutions: the given ones, else the only one there is. */
  "problem.status": { params: ReviseParams & { status: string; solutions?: string[] }; result: WriteOutcome };
  /** `parents` is the whole new list. */
  "problem.move": { params: ReviseParams & { parents: string[] }; result: WriteOutcome };
  "problem.maintainers": { params: ReviseParams & { add?: string[]; remove?: string[] }; result: WriteOutcome };
  "problem.claim": { params: WriteOneParams & { text?: string }; result: WriteOutcome };
  "problem.unclaim": { params: WriteOneParams & { claim?: string }; result: WriteOutcome };
  "problem.withdraw": { params: WriteOptions & { solution: string }; result: WriteOutcome };
  "problem.solve": { params: WriteOneParams & { proof?: string | string[]; text?: string }; result: WriteOutcome };
  "problem.comment": { params: WriteOneParams & { reply?: string; text: string }; result: WriteOutcome };
  /** Acknowledges `claim`, else the one that wins. */
  "problem.ackClaim": { params: ReviseParams & { claim?: string }; result: WriteOutcome };
  /** Closes the problem with the given solutions, else with the only one there is. */
  "problem.accept": { params: ReviseParams & { solutions?: string[] }; result: WriteOutcome };
}

/** What a rocket's creator may set. Lists replace the whole list. */
interface RocketText {
  mission?: string;
  problem?: string;
  /** An https URL. */
  image?: string;
  imageSha256?: string;
  repositories?: string[];
  links?: { url: string; label?: string }[];
  bitcoin?: string;
}

/** Params of a rocket edit that leaves the ledger alone. */
interface RocketEditParams extends WriteOneParams, ConfirmOptions, ExpectOptions {
  /** Go on although a configured relay did not answer. A newer state only it has would be overwritten, merits and all. */
  allowMissingRelays?: boolean;
}

export interface RocketWriteMethods {
  "rocket.create": {
    params: WriteOptions & ConfirmOptions & RocketText & {
      name: string;
      mission: string;
      /** Rocket this one is a part of. */
      carrier?: string;
      editors?: string[];
    };
    result: WriteOutcome;
  };
  /** Only the given fields change; `none` removes the problem or image. */
  "rocket.edit": { params: RocketEditParams & RocketText; result: WriteOutcome };
  "rocket.editors": { params: RocketEditParams & { add?: string[]; remove?: string[] }; result: WriteOutcome };
  /** Adds an approved merit request (`ref`) to its rocket's ledger. `reason` is published with an override. */
  "rocket.applyMerit": {
    params: WriteOneParams & ConfirmOptions & ExpectOptions & {
      overrideVotes?: boolean;
      reason?: string;
      bitcoin?: string;
    };
    result: WriteOutcome;
  };
  "merit.request": {
    params: WriteOptions & {
      rocket: string;
      problem?: string;
      /** What was solved, when it is not a tracked problem. */
      problemText?: string;
      solutionUrl?: string;
      solutionText?: string;
      merits: number;
      sats?: number;
      bitcoin?: string;
    };
    result: WriteOutcome;
  };
  "merit.vote": {
    params: WriteOneParams & ConfirmOptions & { direction: "ratify" | "blackball"; bitcoin?: string };
    result: WriteOutcome;
  };
  "product.create": {
    params: WriteOptions & { rocket: string; name: string; description?: string; cover?: string };
    result: WriteOutcome;
  };
  /** Prices in sats. The price falls from `startPrice` to `endPrice`. */
  "auction.create": {
    params: WriteOptions & ConfirmOptions & {
      rocket: string;
      requests: string[];
      startPrice: number;
      endPrice: number;
      address: string;
      bitcoin: string;
    };
    result: WriteOutcome;
  };
  /** Without a rocket the address is for all of them. */
  "address.create": { params: WriteOptions & { address: string; rocket?: string }; result: WriteOutcome };
}

export interface WatchMethods {
  /** Streams `WatchEvent`s until the caller disconnects. */
  "watch": { params: WatchParams; result: null };
}

/** Every method as its group declares it. */
export type Declared =
  & DaemonMethods
  & SignerMethods
  & ConfigMethods
  & CacheMethods
  & ProfileMethods
  & ProblemReadMethods
  & RocketReadMethods
  & ProblemWriteMethods
  & RocketWriteMethods
  & WatchMethods;

/** The methods that take `ReadOptions` and answer with an object. */
export type ReadName =
  | "cache.refresh"
  | {
    [M in keyof Declared]: "offline" extends keyof Declared[M]["params"]
      ? Declared[M]["result"] extends object ? M : never
      : never;
  }[keyof Declared];

/**
 * Every daemon method: its params and result. The CLI, daemon and MCP server compile against this map. What reads says
 * how fresh it is, without its group having to declare that.
 */
export type Methods = {
  [M in keyof Declared]: M extends ReadName
    ? { params: Declared[M]["params"]; result: { freshness: Freshness } & Declared[M]["result"] }
    : Declared[M];
};

/** A daemon method name. */
export type MethodName = keyof Methods;
/** Params of method `M`. */
export type Params<M extends MethodName> = Methods[M]["params"];
/** Result of method `M`. */
export type Result<M extends MethodName> = Methods[M]["result"];
