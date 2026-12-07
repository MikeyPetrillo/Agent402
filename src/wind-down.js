// The wind-down switch: the code path behind the /terms promise "If the
// service stops". While it is on:
//   - no new prepaid credit pack or top-up is sold (creditsSalesEnabled reads
//     it, so every surface that offers credits stops offering them);
//   - no new monitor subscription starts and no new monitor period is billed
//     (monitorSalesEnabled; an MPP subscription is not pulled again);
//   - a key already issued keeps paying for calls, and its holder keeps the
//     balance page, the spend view and the refund request;
//   - the operator's wind-down run (src/credits-winddown.js, driven by
//     scripts/credits-winddown-refund.js) refunds each unspent balance and
//     each unused monitor period.
//
// Read order: SERVICE_WIND_DOWN=on or off (the environment override), then
// the persisted runtime state (POST /__operator/wind-down), then off. The
// persisted state lives in the state database when one is configured, the
// file otherwise (src/json-document.js), and is read again every
// WIND_DOWN_REFRESH_MS so a change reaches every replica. The read is
// synchronous: an unread store reads off until its first load lands, and the
// environment override is the switch that holds from the first request.
// The store is imported on first use, so the page modules that read the
// switch (through src/credits-sales.js) load no database code.
import { parseSwitch } from "./feature-flags.js";
import { existsSync } from "node:fs";

export const WIND_DOWN_DOC = "wind-down";
export const WIND_DOWN_REFRESH_MS = 30_000;
// The store is durable or absent, never a shared temp path: WIND_DOWN_FILE
// when set (ownStoreEnv gives every suite its own), else the /data volume when
// the host has one; with neither, and no state database, there is no store and
// the switch is the environment's alone (scripts/test-wind-down-store.js).
const durableFile = () => String(process.env.WIND_DOWN_FILE || "").trim() || (existsSync("/data") ? "/data/wind-down.json" : null);
/** Where the wind-down run's book lives without a state database: the same rule. */
export const windDownBookFile = () => String(process.env.WIND_DOWN_BOOK_FILE || "").trim() || (existsSync("/data") ? "/data/wind-down-book.json" : null);
const stateDbSet = () => Boolean(String(process.env.STATE_DATABASE_URL || "").trim());
/** Whether the stored switch has a durable home (the state database or a file). */
export const windDownStoreConfigured = () => stateDbSet() || durableFile() !== null;

let doc = null;
async function docOf() {
  if (!windDownStoreConfigured()) return null;
  if (!doc) { const { createJsonDocument } = await import("./json-document.js"); const file = durableFile(); doc ||= createJsonDocument({ name: WIND_DOWN_DOC, file, writeThroughFiles: file !== null, log: () => {} }); }
  return doc;
}
let state = { on: false, at: null, note: null, loaded: false };
const bodyOf = (b) => (b && typeof b === "object" && !Array.isArray(b) ? b : {});

/** The environment override: true, false, or null when unset. */
export const windDownEnv = () => parseSwitch(process.env.SERVICE_WIND_DOWN);

/** Whether the service is winding down (synchronous, at call time). */
export function windDownOn() {
  const env = windDownEnv();
  if (env !== null) return env;
  return state.on === true;
}

/** What the operator view shows: the switch, where it came from, and when it was set. */
export function windDownState() {
  const env = windDownEnv();
  return { on: windDownOn(), source: env !== null ? "env" : !windDownStoreConfigured() ? "env-only" : state.loaded ? "stored" : "unread", storedOn: state.on === true, at: state.at, note: state.note };
}

/** Read the persisted state (boot and the refresh timer). Never throws. */
export async function loadWindDown() {
  try {
    const d = await docOf();
    if (!d) { state = { on: false, at: null, note: null, loaded: true, store: false }; return windDownState(); }
    const b = bodyOf(d.backend === "pg" ? await d.load(null) : d.loadSync(null));
    state = { on: b.on === true, at: typeof b.at === "string" ? b.at : null, note: typeof b.note === "string" ? b.note : null, loaded: true };
  } catch { /* the last state read stands */ }
  return windDownState();
}

/** Set the persisted switch (the operator route). Resolves the new state, or
 *  throws when the store did not take the write (nothing changed then). */
export async function setWindDown(on, { note = "" } = {}) {
  const next = { on: on === true, at: new Date().toISOString(), note: String(note || "").slice(0, 300) || null };
  const d = await docOf();
  if (!d) { const e = new Error("no durable store for the wind-down switch (no state database, WIND_DOWN_FILE or /data volume): set SERVICE_WIND_DOWN=on instead; nothing changed"); e.statusCode = 503; throw e; }
  const r = await d.update((b) => ({ ...bodyOf(b), ...next }), { fallback: null }).catch(() => null);
  if (!r?.ok) { const e = new Error("the wind-down state could not be stored; nothing changed"); e.statusCode = 503; throw e; }
  state = { ...next, loaded: true };
  return windDownState();
}

let timer = null;
/** Load now and keep the state fresh across replicas. Unref'd. */
export function startWindDownRefresh(ms = WIND_DOWN_REFRESH_MS) {
  if (timer) return;
  loadWindDown();
  timer = setInterval(() => { loadWindDown(); }, ms);
  timer.unref?.();
}

/** New monitor subscriptions and periods are sold: false while winding down. */
export const monitorSalesEnabled = () => !windDownOn();

/** What a refused monitor subscription answers while winding down. */
export const MONITORS_CLOSED = "New monitor subscriptions are closed: the service is winding down. A subscription already running is not renewed, and the unused part of a paid period is refunded.";
/** What a refused credits purchase answers while winding down. */
export const CREDITS_CLOSED = "Prepaid credits are closed: the service is winding down. A key already issued keeps paying for calls, and its unspent balance is refunded to the payment method that bought it.";

/** Test hook: forget the cached state and the document. */
export function __resetWindDownForTests() { state = { on: false, at: null, note: null, loaded: false }; doc = null; if (timer) { clearInterval(timer); timer = null; } }
