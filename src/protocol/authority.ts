/** Which keys have standing over a problem. */
import { isAncestorOwner, type ProblemNode, type ProblemState } from "./state.ts";
import { coordinateOwner } from "./types.ts";

export type ProblemRole = "owner" | "editor" | "maintainer" | "ancestor-owner" | "none";

/** Coordinates that some problem names as a parent, by owner. Built once per state. */
const parentIndexes = new WeakMap<ProblemState, Map<string, Set<string>>>();

function parentsOwnedBy(state: ProblemState, key: string): ReadonlySet<string> | undefined {
  let index = parentIndexes.get(state);
  if (!index) {
    parentIndexes.set(state, index = new Map());
    for (const { parents } of state.problems.values()) {
      for (const parent of parents) {
        const owner = coordinateOwner(parent);
        const owned = index.get(owner);
        if (owned) owned.add(parent);
        else index.set(owner, new Set([parent]));
      }
    }
  }
  return index.get(key);
}

/** Whether a key owns an ancestor, skipping the walk when it owns no parent at all, or only `except`. */
function ownsAncestor(state: ProblemState, node: ProblemNode, key: string, except?: string): boolean {
  if (node.isRoot) return false;
  const { resolution, candidates } = node;
  if (resolution.state === "unresolved" && resolution.reason === "tied-heads") {
    // Tied heads may hang from different places. One of them alone must not give anybody a say.
    return node.proven && candidates.every(({ parents }) =>
      parents.some((parent) => {
        const above = state.problems.get(parent);
        // As in `buildProblemState`, only the parent's own owner can say that it is in another tree.
        if (above?.proven && above.root !== node.root) return false;
        return coordinateOwner(parent) === key || isAncestorOwner(state, parent, key);
      })
    );
  }
  const owned = parentsOwnedBy(state, key);
  if (!owned || (owned.size === 1 && except !== undefined && owned.has(except))) return false;
  return isAncestorOwner(state, node.coordinate, key);
}

export function rolesOf(state: ProblemState, node: ProblemNode, pubkey: string): ProblemRole[] {
  const roles: ProblemRole[] = [];
  if (pubkey === node.owner) roles.push("owner");
  if (!node.isRoot && node.authority.editors.has(pubkey)) roles.push("editor");
  if (node.maintainers.includes(pubkey)) roles.push("maintainer");
  if (ownsAncestor(state, node, pubkey)) roles.push("ancestor-owner");
  return roles.length ? roles : ["none"];
}

/**
 * Whether a key has authority to revise a problem, whatever state its head is in. `except` names a coordinate known not
 * to be an ancestor, such as a child, which lets most checks skip the walk up the tree.
 */
export function mayRevise(state: ProblemState, node: ProblemNode, key: string, except?: string): boolean {
  if (node.authority.kind === "editors" && !node.isRoot) return node.authority.editors.has(key);
  return key === node.owner || node.maintainers.includes(key) || ownsAncestor(state, node, key, except);
}
