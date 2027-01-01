/** What a key may do to a problem, and why not. Builders use the same checks, so advice and enforcement agree. */
import { mayRevise, type ProblemRole, rolesOf } from "./authority.ts";
import { claimableStatus, type EffectiveClaim, openChildren } from "./claims.ts";
import { type ProblemStatus, STATUS_TRANSITIONS } from "./problem.ts";
import type { ProblemNode, ProblemState } from "./state.ts";
import { isHex64, ProtocolError, type ProtocolErrorCode } from "./types.ts";

export const PROBLEM_ACTIONS = [
  "comment",
  "claim",
  "solve",
  "create-child",
  "edit",
  "status",
  "move",
  "maintainers",
  "acknowledge-claim",
  "accept-solution",
] as const;
export type ProblemActionName = (typeof PROBLEM_ACTIONS)[number];

export type Permission = { allowed: true; note?: string } | { allowed: false; code: ProtocolErrorCode; reason: string };

export interface Permissions {
  /** Every standing this key has here. Under an editor list only `editor` lets a key revise. */
  roles: ProblemRole[];
  /** Whether this key may publish a revision. */
  canRevise: boolean;
  actions: Record<ProblemActionName, Permission>;
  /** Statuses this key could set now. */
  nextStatuses: ProblemStatus[];
}

const deny = (code: ProtocolErrorCode, reason: string): Permission => ({ allowed: false, code, reason });
const ALLOW: Permission = { allowed: true };
const DELETED = deny("CONFLICT", "The problem was deleted.");

/** Why nothing may be written on top of a problem's head, or `undefined` when it is safe. */
export function headProblem(node: ProblemNode): Permission & { allowed: false } | undefined {
  const { resolution } = node;
  const conflict = (reason: string) => ({ allowed: false as const, code: "CONFLICT" as const, reason });
  if (resolution.state === "resolved") {
    return resolution.verified
      ? undefined
      : conflict("No event signed by the problem's owner is held, so its current revision cannot be verified.");
  }
  switch (resolution.reason) {
    case "tied-heads":
      return conflict(
        "Competing revisions share the newest timestamp. Someone who may revise the problem has to settle it.",
      );
    case "no-trusted-revision":
      return conflict("No held revision is signed by anyone with authority over this problem.");
    case "deleted":
      return conflict("Every revision of this problem was deleted by its author.");
  }
}

/** Whether a key may publish a revision on top of the current head. `permissions` and `buildRevision` both ask this. */
export function revisePermission(state: ProblemState, node: ProblemNode, pubkey: string): Permission {
  return headProblem(node) ?? standing(state, node, pubkey);
}

/** Whether tied heads are all that is wrong with a problem. */
export const isTied = ({ resolution, proven }: ProblemNode): boolean =>
  proven && resolution.state === "unresolved" && resolution.reason === "tied-heads";

/**
 * Whether a key may settle tied heads, by building on one of them and citing all. What decides is what every one of
 * them agrees on: the owner, the editors, maintainers on each of the owner's lists, and owners above each.
 */
export function settlePermission(state: ProblemState, node: ProblemNode, pubkey: string): Permission {
  return isTied(node) ? standing(state, node, pubkey) : headProblem(node) ??
    deny("CONFLICT", "The problem has a single current revision, so there is nothing to settle.");
}

function standing(state: ProblemState, node: ProblemNode, pubkey: string): Permission {
  if (!mayRevise(state, node, pubkey)) {
    if (node.authority.kind !== "editors" || node.isRoot) {
      return deny("PERMISSION", "Only the problem's owner, a maintainer or an ancestor's owner may revise it.");
    }
    const [role] = rolesOf(state, node, pubkey);
    return deny(
      "PERMISSION",
      `Only editors listed by ${node.authority.rocket} may revise this problem` +
        (role === "none" ? "." : `; its list suspends your ${role} role.`),
    );
  }
  return node.deletion ? DELETED : ALLOW;
}

/** Work out every action for one key. Omit `pubkey` for a reader without a signer. */
export function permissions(
  state: ProblemState,
  node: ProblemNode,
  pubkey: string | undefined,
  claim?: EffectiveClaim,
): Permissions {
  const all = (permission: Permission) =>
    Object.fromEntries(PROBLEM_ACTIONS.map((action) => [action, permission])) as Permissions["actions"];
  const nothing = (roles: ProblemRole[], permission: Permission): Permissions => ({
    roles,
    canRevise: false,
    actions: all(permission),
    nextStatuses: [],
  });
  if (!isHex64(pubkey)) return nothing(["none"], deny("PERMISSION", "No signer is connected."));
  const roles = rolesOf(state, node, pubkey);
  const blocked = headProblem(node);
  if (blocked) {
    const refused = nothing(roles, blocked);
    if (!isTied(node) || !settlePermission(state, node, pubkey).allowed) return refused;
    const edit: Permission = { allowed: true, note: "Name the competing revision to build on. That settles the tie." };
    return { ...refused, actions: { ...refused.actions, edit } };
  }

  const status = node.head!.status;
  const revise = revisePermission(state, node, pubkey);
  const actions = all(revise);
  const gone = node.deletion && DELETED;
  const reach = (to: ProblemStatus, label: string): Permission => {
    if (!revise.allowed) return revise;
    return status === to || STATUS_TRANSITIONS[status].includes(to)
      ? ALLOW
      : deny("INVALID_TRANSITION", `${label} is not possible while the problem is ${status}.`);
  };
  actions.comment = gone ?? ALLOW;
  actions["create-child"] = gone ?? ALLOW;
  actions.claim = gone ?? claimPermission(state, node, pubkey, claim);
  actions.solve = gone ?? solvePermission(status, pubkey, claim);
  actions["acknowledge-claim"] = reach("claimed", "Acknowledging a claim");
  actions["accept-solution"] = status === "closed" && revise.allowed
    ? deny("INVALID_TRANSITION", "The problem is already closed.")
    : reach("closed", "Accepting a solution");
  if (node.isRoot && revise.allowed) actions.move = deny("BAD_REQUEST", "A graph root has no parents.");
  if (pubkey !== node.owner) {
    actions.maintainers = deny("PERMISSION", "Only the problem's owner may change its maintainers.");
  }
  return {
    roles,
    canRevise: revise.allowed,
    actions,
    nextStatuses: revise.allowed ? [...STATUS_TRANSITIONS[status]] : [],
  };
}

function claimPermission(
  state: ProblemState,
  node: ProblemNode,
  pubkey: string,
  claim: EffectiveClaim | undefined,
): Permission {
  const status = node.head!.status;
  if (claim && !claim.expired) {
    return deny(
      "CONFLICT",
      claim.claimant === pubkey ? "You already hold this problem." : "Someone else holds this problem.",
    );
  }
  if (status === "rfm") {
    return deny(
      "INVALID_TRANSITION",
      "An rfm problem is not ready to claim. Comment on it and wait for a maintainer to open it.",
    );
  }
  if (!claimableStatus(status)) {
    return deny("INVALID_TRANSITION", `A ${status} problem cannot be claimed.`);
  }
  if (openChildren(state, node).blocking.length) {
    return deny("CONFLICT", "The problem is split into children. Claim one of those.");
  }
  return ALLOW;
}

function solvePermission(status: ProblemStatus, pubkey: string, claim: EffectiveClaim | undefined): Permission {
  if (status !== "patched" && !STATUS_TRANSITIONS[status].includes("patched")) {
    return deny("INVALID_TRANSITION", `A solution cannot be proposed while the problem is ${status}.`);
  }
  return claim && !claim.expired && claim.claimant !== pubkey
    ? { allowed: true, note: "Someone else holds this problem." }
    : ALLOW;
}

/** Throw a denied permission as an error. */
export function assertAllowed(permission: Permission): void {
  if (!permission.allowed) throw new ProtocolError(permission.code, permission.reason);
}
