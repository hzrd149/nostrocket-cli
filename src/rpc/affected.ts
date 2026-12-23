import type { Affected } from "./types.ts";

/** What becomes of a problem that gets another current revision, in a few words. */
export function affectedChange({ status, newStatus, newTitle, changed = [] }: Affected["problems"][number]): string {
  const others = changed.filter((field) => field !== "status" && (field !== "title" || newTitle === undefined));
  return [
    status === newStatus ? `stays ${status}` : `${status} -> ${newStatus}`,
    ...newTitle === undefined ? [] : [`titled "${newTitle.replaceAll('"', "'")}"`],
    ...others.length ? [`changes ${others.join(", ")}`] : [],
    ...status === newStatus && newTitle === undefined && !others.length ? ["says the same"] : [],
  ].join(", ");
}
