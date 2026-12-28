// How long request text is kept, and what is said where a request is sent.
// Apart from the board (src/wish.js) and the check (src/demand-text.js), so a
// page that prints a notice loads neither.
import { demandBoardNotice } from "./demand-text-notice.js";

/** WISH_RETENTION_DAYS, or its default. */
export const WISH_RETENTION_DEFAULT_DAYS = 180;
export function wishRetentionDays(env = process.env) {
  const n = Number(String(env.WISH_RETENTION_DAYS ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : WISH_RETENTION_DEFAULT_DAYS;
}

// --- the one date --------------------------------------------------------------
let notice = demandBoardNotice;
/** Test-only: act as if /privacy printed a notice (null: none). */
export function __setNoticeForTest(v) { notice = v; }
/** No request sent before this can have been covered by a published notice, whatever the setting says. */
const TEXT_SINCE_FLOOR = Date.parse("2026-12-28T00:00:00Z");
/** DEMAND_TEXT_SHOWN_SINCE as a time: a full UTC time such as
 *  2027-01-31T14:05:00Z, or null when unset, unreadable or before the floor.
 *  /privacy prints it, so set it a little ahead: the page then says it first. */
export function textDateRecorded(env = process.env) {
  const v = String(env.DEMAND_TEXT_SHOWN_SINCE ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(v)) return null;
  const at = Date.parse(v);
  // To the minute, rounded up, as /privacy prints it.
  return Number.isFinite(at) && at >= TEXT_SINCE_FLOOR ? Math.ceil(at / 60_000) * 60_000 : null;
}
/** That moment in words, to the minute. */
export function textDateInWords(at) {
  const d = new Date(at);
  return `${d.getUTCDate()} ${d.toLocaleString("en-US", { month: "long", timeZone: "UTC" })} ${d.getUTCFullYear()}, ${d.toISOString().slice(11, 16)} UTC`;
}
/** A rendered /privacy dated no earlier than the day the notice began to print. */
export function withDemandTextDate(html, { env = process.env, now = Date.now() } = {}) {
  const at = notice ? textDateRecorded(env) : null;
  const day = at === null ? "" : new Date(Math.min(at, now)).toISOString().slice(0, 10);
  return String(html).replace(/last updated (\d{4}-\d{2}-\d{2})\./, (m, own) => `last updated ${day > own ? day : own}.`);
}
/** The time from which request text may be shown, or null (none is) while the
 *  date is missing or still ahead, or /privacy has no notice. */
export function textShownSince(env = process.env, now = Date.now()) {
  const at = notice ? textDateRecorded(env) : null;
  return at !== null && at <= now ? at : null;
}

// --- the notices ---------------------------------------------------------------
// The paid report is named only once a date is recorded, as on /privacy: until
// then no wording can appear in it.
const reportNamed = () => notice !== null && textDateRecorded() !== null;
/** Where a search is sent. The npm package cannot know the date, so its copy (mcp/output-schemas.js) links /privacy instead. */
export const searchNotice = () => `If nothing matches, we keep your search text for ${wishRetentionDays()} days${reportNamed() ? " and may show it in a paid report" : ""}. Leave out personal or confidential details, or send \`record=false\`.`;
/** Where a tool is asked for. */
export const requestNotice = () => `We keep this request for ${wishRetentionDays()} days${reportNamed() ? " and may show its wording in a paid report" : ""}. Leave out personal or confidential details.`;
/** Did this caller ask for its search not to be kept? Anything sent as
 *  `record` that is not a plain yes means no. */
export function recordOptOut(v) {
  if (v === undefined || v === null || v === true) return false;
  return !(typeof v === "string" && ["", "true", "1", "yes", "on"].includes(v.trim().toLowerCase()));
}
/** The fields an answer carries once its search or request was kept. */
export const recordedFields = (baseUrl) => ({ recorded: true, privacy: `${baseUrl}/privacy` });
