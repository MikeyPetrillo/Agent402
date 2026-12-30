// A sealed day's repository entry: the exact text of the file the daily job
// writes for it (scripts/receipt-log-publish-job.js). Pure: the same day and
// root always give the same bytes, so the job can tell a file that is already
// right from one that would change.
import { commitmentText } from "./receipt-log-tree.js";
import { repoEntryPath } from "./receipt-log-switch.js";

export const ENTRY_FORMAT = "agent402-receipt-log-entry/1";

/** A sealed day's entry: its path and its exact file text. `day` is { day, root } (and `count` only where the count is published). */
export function repositoryEntry(day) {
  const body = { format: ENTRY_FORMAT, day: day.day, ...(Number.isSafeInteger(day.count) ? { count: day.count } : {}), root: day.root, commitment: commitmentText(day.day, day.root) };
  return { path: repoEntryPath(day.day), text: `${JSON.stringify(body, null, 2)}\n`, body };
}
