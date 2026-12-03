// Every dated row the code carries, read from the constant that holds its
// date (never typed here): data that runs out, a path that switches itself
// off, a renewal. scripts/test-dated-rows.js grades each against the clock.
//
//   kind "data-ends": published data ends that day. Warned WARN_DAYS before,
//                     failed FAIL_DAYS before, so the refresh lands in time.
//   kind "gate":      a code path that switches itself off on that day. Never
//                     failed; from the day on it is reported as code to remove.
//   kind "renewal":   an account step due that day. Warned WARN_DAYS before
//                     and until the row's date moves; never failed.
export const DAY_MS = 24 * 3600_000;
export const WARN_DAYS = 90;
export const FAIL_DAYS = 30;

/** The first instant after a row's date: an ISO day ends at the next UTC midnight. */
export function endOf(date) {
  const s = String(date);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(s + "T00:00:00Z") + DAY_MS : Date.parse(s);
}

/** "ok", "warn" or "fail" for `row` at `now`, with the words to print. */
export function verdictOf(row, now) {
  const end = endOf(row.date);
  if (!Number.isFinite(end)) return { verdict: "fail", text: `${row.id}: unreadable date ${row.date}` };
  const daysLeft = Math.floor((end - now) / DAY_MS);
  if (row.kind === "gate") {
    return now >= end
      ? { verdict: "warn", text: `${row.id}: off since ${row.date}. ${row.action}` }
      : { verdict: "ok", text: `${row.id}: switches off ${row.date} (${daysLeft} days)` };
  }
  if (row.kind === "data-ends" && end - now <= FAIL_DAYS * DAY_MS) return { verdict: "fail", text: `${row.id}: ends ${row.date} (${daysLeft} days). ${row.action}` };
  if (end - now <= WARN_DAYS * DAY_MS) return { verdict: "warn", text: `${row.id}: ${row.kind === "renewal" ? "due" : "ends"} ${row.date} (${daysLeft} days). ${row.action}` };
  return { verdict: "ok", text: `${row.id}: ${row.kind === "renewal" ? "due" : "ends"} ${row.date} (${daysLeft} days)` };
}

/** The rows, each date read from its source. */
export async function datedRows() {
  const rows = [];
  const { EXCHANGES } = await import("../../src/tools/exchange-calendars.js");
  for (const ex of Object.values(EXCHANGES)) {
    rows.push({ id: `exchange calendar ${ex.id}`, kind: "data-ends", date: ex.coverage[1], action: `Add the next year's published calendar for ${ex.id} (src/tools/market-calendar-data.js, src/tools/exchange-calendars.js).` });
    if (ex.provisionalAfter && ex.provisionalAfter < ex.coverage[1]) rows.push({ id: `exchange calendar ${ex.id} (confirmed years)`, kind: "renewal", date: ex.provisionalAfter, action: `Read ${ex.id}'s published calendar for the next year and move provisionalAfter.` });
  }
  const claims = await import("../../src/settlement-claims.js");
  rows.push({ id: "settlement claim, earlier name", kind: "gate", date: claims.LEGACY_CLAIM_ENDS, action: "Remove legacyNonceClaimKey, LEGACY_TAG and the second claim write (src/settlement-claims.js)." });
  const replay = await import("../../src/replay-guard.js");
  rows.push({ id: "replay guard, nonce twin writes", kind: "gate", date: replay.LEGACY_NONCE_TWIN_ENDS, action: "Remove the nonce key's earlier-name writes (src/replay-guard.js)." });
  rows.push({ id: "replay guard, untagged entries", kind: "gate", date: replay.LEGACY_BARE_ENTRY_ENDS, action: "Remove the nonce key's earlier name and the untagged-entry branch (src/replay-guard.js)." });
  const gw = await import("../../src/tools/llm-gateway-kit.js");
  for (const [id, e] of Object.entries(gw.RETIRING_MODELS)) {
    if (e.asItself) rows.push({ id: `model ${id}, served-as-itself rows`, kind: "gate", date: e.until, action: `Read one live substituted call, then drop the entry's asItself rows (RETIRING_MODELS, src/tools/llm-gateway-kit.js).` });
  }
  const holidays = await import("../../src/tools/holiday-source.js");
  rows.push({ id: "public-holidays, earlier API version", kind: "gate", date: holidays.V3_END_OF_LIFE, action: "Remove V3_API, normalizeV3 and the v3 cache, and the wording that names the date (src/tools/holiday-source.js, src/tools/data-kit.js)." });
  const img = await import("../../src/tools/image-gen-kit.js");
  for (const until of new Set(Object.values(img.RETIRED_IMAGE_MODELS).map((e) => e.until))) {
    rows.push({ id: `image models retired ${until}`, kind: "gate", date: until, action: "Drop the rows of RETIRED_IMAGE_MODELS that carry this date (src/tools/image-gen-kit.js)." });
  }
  rows.push(...ACCOUNT_ROWS);
  return rows;
}

// Account steps with no constant in the code. The date is the day the step is due.
export const ACCOUNT_ROWS = Object.freeze([
  { id: "BLS Public Data API keys (server and CI)", kind: "renewal", date: "2027-11-23", action: "Renew both registrations, then move this date a year on." },
]);
