// The day a switch that adds text to the legal pages was turned on (or off),
// so the pages' "last updated" date follows the switch by itself.
//
// X_REPLY_WATCH adds an item to /privacy, and FORM_INBOX adds text to /privacy,
// /terms and /dpa, each the moment the variable is set. Their text carries the
// day it was written (X_REPLY_WATCH_PRIVACY_DATE, FORM_INBOX_TERMS_DATE), which
// is older than a page that changed since, so switching one on changed the page
// under a date that stayed. A variable takes effect at a boot, so each boot
// compares the switches with the state kept in one document and records today
// (UTC) for a switch that moved. A page then prints the latest of its own date,
// the text's date and that day, never a date after today.
//
// Stored through src/json-document.js: the state database, else a file under
// the data root. The first boot that sees a switch off records no day: nothing
// changed. A store that cannot be read leaves the pages on their own dates and
// is tried again.
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";

export const LEGAL_SWITCH_DAYS_DOC = "legal-switch-days";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const RETRY_MS = 60_000;
let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: LEGAL_SWITCH_DAYS_DOC, file: join(dataRoot(), "legal-switch-days.json"), log: () => {} }));
let days = {}; // switch name -> { on, day, at? }

/**
 * Record today for each switch whose state differs from the one kept.
 * `switches` is { name: boolean }. Never throws; resolves false when the store
 * did not take it.
 */
export async function recordLegalSwitches(switches, { now = Date.now() } = {}) {
  const today = new Date(now).toISOString().slice(0, 10);
  try {
    const r = await docOf().update((b) => {
      const kept = b && typeof b === "object" && b.switches && typeof b.switches === "object" ? b.switches : {};
      let moved = false;
      const next = { ...kept };
      for (const [name, on] of Object.entries(switches)) {
        if (kept[name]?.on === on) continue;
        moved = true;
        // `at` is the moment this boot saw the switch go on: a day is too
        // coarse for a reader that must tell "before it went on" from
        // "after" on that same day (legalSwitchMoment).
        next[name] = { on, day: kept[name] || on ? today : null, ...(on ? { at: now } : {}) };
      }
      return moved ? { switches: next } : SKIP_UPDATE;
    }, { fallback: null });
    if (!r?.ok) return false;
    days = r.body?.switches || {};
    return true;
  } catch { return false; }
}

/** recordLegalSwitches at boot, tried again until the store takes it. */
export async function startLegalSwitchDays(switches, { retryMs = RETRY_MS } = {}) {
  if (await recordLegalSwitches(switches)) return;
  const t = setTimeout(() => { void startLegalSwitchDays(switches, { retryMs }); }, retryMs);
  t.unref?.();
}

/** The date a legal page prints: the latest of its own, `textDate` while `on`, and the day `name` last moved; never after `today`. */
export function legalSwitchDate(own, name, { on, textDate, today = new Date().toISOString().slice(0, 10) }) {
  let latest = own;
  for (const d of [on ? textDate : "", days[name]?.day]) if (DAY_RE.test(String(d || "")) && d > latest && d <= today) latest = d;
  return latest;
}

/** The day `name` was last turned on, while it is on; null when it is off or no day is recorded. */
export function legalSwitchDay(name) {
  const d = days[name];
  return d && d.on === true && DAY_RE.test(String(d.day || "")) ? d.day : null;
}

/** The moment (ms) `name` was last turned on, while it is on; null when it is off or no moment is recorded. */
export function legalSwitchMoment(name) {
  const d = days[name];
  return d && d.on === true && Number.isFinite(d.at) && d.at > 0 ? d.at : null;
}

/** Test seam. */
export function __resetLegalSwitchDaysForTest() { days = {}; doc = null; }
/** Test seam: the kept state as a boot would have read it. */
export function __setLegalSwitchDaysForTest(next) { days = next && typeof next === "object" ? { ...next } : {}; }
