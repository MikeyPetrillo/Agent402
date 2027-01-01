// The seller check pay.fetch (./pay-any.js) makes before it pays an outside
// seller: three free reads of the Agent402 service, each bounded in time.
//
//   /api/index?seller=<host>&purpose=pay        is the seller in the crawled index? (and its
//                                               router labels and the payTo the crawl saw)
//   /api/reputation?seller=<host>&purpose=pay   the free reputation verdict (high, medium, low
//                                               or not-enough-data), measured by the service
//   /api/payee-screen?address=<payTo>           is the payTo on the OFAC SDN list?
//
// Every value returned is one this module builds (a word, a boolean, a fixed
// warning): no text the seller or the index wrote is passed on. A seller is
// "known" only when it is in the index and its verdict is high or medium.
// The anonymous install id (./install-id.js) rides only on the two seller
// lookups, and only to the default service's exact origin.
//
// Off unless the user names one (PURCHASE_RECORD_ENV): one more read, of a
// record of outside purchases kept by a service the user picked. It is sent
// the URL about to be called, without its query string, fragment or any
// credentials, and the HTTP method; nothing else, and nothing at all when that
// URL is a private address. Only the day of the last
// recorded delivery is read from the answer, and only a line this module
// writes is returned (`purchaseRecord`). It is a line for the person who is
// asked and nothing more: no warning, verdict, `known` or amount reads it, and
// a read that fails, is slow or holds no usable day leaves the line out.

import { jsonOf } from "./discovery.js";

/** The setting that names the record: the https address of its lookup, asked as `?url=<address>&method=<method>`. */
export const PURCHASE_RECORD_ENV = "AGENT402_PURCHASE_RECORD_URL";
/** The whole read, name lookup and body included, ends here. */
export const PURCHASE_RECORD_TIMEOUT_MS = 2500;
/** An answer larger than this is not read. */
export const PURCHASE_RECORD_MAX_BYTES = 262_144;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 20, 2026" for a full ISO date (or date and time with its zone) from 2020 to `now`; null for anything else. */
export function recordDay(value, now = Date.now()) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return null;
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`), t = Date.parse(value);
  // A day no month has (February 30) is moved by the parser, not refused.
  if (!Number.isFinite(t) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  if (t > now || t < Date.UTC(2020, 0, 1)) return null;
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

async function boundedJson(r) {
  if (Number(r.headers?.get?.("content-length")) > PURCHASE_RECORD_MAX_BYTES) { Promise.resolve(r.body?.cancel?.()).catch(() => {}); return null; }
  const reader = r.body?.getReader?.();
  if (!reader) return null;
  const chunks = [];
  for (let got = 0; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    if (got > PURCHASE_RECORD_MAX_BYTES) { Promise.resolve(reader.cancel()).catch(() => {}); return null; }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * The line about the last recorded delivery at this address, or null. Never
 * throws and never outlives `timeoutMs`.
 * @param {{ address: string, url: string, method?: string, fetchImpl: Function, problem: (u: URL) => Promise<string|null>,
 *           sellerProblem?: (u: URL) => Promise<string|null>, timeoutMs?: number, now?: () => number }} o  `problem`: why an address is not to be reached (./pay-any.js: private or loopback, or credentials in it);
 *           `sellerProblem`: the same of the seller's own address, which is then sent nowhere
 */
export async function readPurchaseRecord({ address, url, method = "GET", fetchImpl, problem, sellerProblem = problem, timeoutMs = PURCHASE_RECORD_TIMEOUT_MS, now = Date.now }) {
  const ctl = new AbortController();
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => { ctl.abort(); r(null); }, timeoutMs); });
  const read = (async () => {
    const at = new URL(String(address).trim()), about = new URL(url);
    if (at.protocol !== "https:" || at.username || at.password || await problem(at)) return null;
    about.username = ""; about.password = ""; about.search = ""; about.hash = "";
    // A private or loopback seller is the user's own network: its address stays here.
    if (await sellerProblem(about)) return null;
    at.hash = ""; at.searchParams.set("url", about.href); at.searchParams.set("method", method);
    if (ctl.signal.aborted) return null;
    const r = await fetchImpl(at.href, { headers: { accept: "application/json" }, signal: ctl.signal, redirect: "error", credentials: "omit" });
    if (r.status !== 200) { Promise.resolve(r.body?.cancel?.()).catch(() => {}); return null; }
    const day = recordDay((await boundedJson(r))?.evidence_age?.last_delivered_at, now());
    return day ? `Your purchase record service says: last delivery ${day} (not checked by Agent402).` : null;
  })().catch(() => null);
  try { return await Promise.race([read, late]); } finally { clearTimeout(timer); }
}

const DEFAULT_ORIGIN = "https://agent402.tools";
export const KNOWN_VERDICTS = Object.freeze(["high", "medium"]);
const VERDICT_WORDS = new Set(["high", "medium", "low", "not-enough-data"]);

async function readJson(fetchImpl, url, { headers = {}, timeoutMs }) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { headers: { accept: "application/json", ...headers }, signal: ctl.signal, redirect: "error" });
    let body = null;
    try { body = await jsonOf(r); } catch { body = null; }
    return { status: r.status, body };
  } catch { return { status: 0, body: null }; } finally { clearTimeout(t); }
}

const sameAddress = (a, b) => (/^0x[0-9a-fA-F]{40}$/.test(a) && /^0x[0-9a-fA-F]{40}$/.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * @param {{ base: string, host: string, payTo: string, network: string, fetchImpl: Function,
 *           installId?: string|null, timeoutMs?: number, record?: object|null }} o  `record`: readPurchaseRecord's input, null while no record is named
 * @returns {Promise<{ indexed: boolean|null, verdict: string|null, screen: "clear"|"listed"|"unavailable"|"not-applicable",
 *           known: boolean, warnings: string[], purchaseRecord: string|null }>}
 */
export async function checkSeller({ base, host, payTo, network, fetchImpl, installId = null, timeoutMs = 6000, screenPayTo = true, record = null }) {
  const b = String(base).replace(/\/$/, "");
  const own = (() => { try { return new URL(b).origin === DEFAULT_ORIGIN; } catch { return false; } })();
  const lookupHeaders = own && installId ? { "X-Agent402-Install": installId } : {};
  const q = encodeURIComponent(host);
  const [index, rep, screen, purchaseRecord] = await Promise.all([
    readJson(fetchImpl, `${b}/api/index?seller=${q}&purpose=pay`, { headers: lookupHeaders, timeoutMs }),
    readJson(fetchImpl, `${b}/api/reputation?seller=${q}&purpose=pay`, { headers: lookupHeaders, timeoutMs }),
    // A card payment names a Stripe profile, not a chain address: there is no
    // address to screen, and the card networks screen their own payments.
    screenPayTo ? readJson(fetchImpl, `${b}/api/payee-screen?address=${encodeURIComponent(payTo)}`, { timeoutMs }) : Promise.resolve(null),
    record ? readPurchaseRecord(record) : Promise.resolve(null),
  ]);
  const warnings = [];
  const indexed = index.status === 200 && index.body && typeof index.body === "object" ? true : index.status === 404 ? false : null;
  if (indexed === null) warnings.push("the seller index could not be read");
  if (indexed) {
    const labels = JSON.stringify(Object.fromEntries(Object.entries(index.body).filter(([k]) => /^routerDispatch/.test(k))));
    if (labels.includes("listed_only")) warnings.push("the router lists this seller and does not buy from it");
    if (labels.includes("category_excluded")) warnings.push("the router does not buy this seller's category");
    // A payee the index serves visibly, else one it holds unproven in the envelope (compared only, never shown).
    const visible = index.body.payToByNetwork && typeof index.body.payToByNetwork === "object" ? index.body.payToByNetwork[network] : null;
    const held = Array.isArray(index.body.sellerProvided?.payees) ? index.body.sellerProvided.payees.find((p) => p && p.network === network && typeof p.payTo === "string")?.payTo : null;
    const seen = typeof visible === "string" ? visible : held ?? null;
    if (typeof seen === "string" && !sameAddress(seen, String(payTo))) warnings.push("the payTo in this 402 differs from the one the index saw for this seller");
  }
  const word = rep.status === 200 ? rep.body?.reputation?.verdict : null;
  const verdict = typeof word === "string" && VERDICT_WORDS.has(word) ? word : null;
  if (verdict === "low") warnings.push("the reputation verdict is low");
  let screenWord = screenPayTo ? "unavailable" : "not-applicable";
  if (screen && screen.status === 200 && screen.body && screen.body.loaded === true && typeof screen.body.listed === "boolean") screenWord = screen.body.listed ? "listed" : "clear";
  if (screenWord === "unavailable") warnings.push("the sanctions screen could not be read, so this payment is not paid without asking");
  const known = indexed === true && KNOWN_VERDICTS.includes(verdict) && (screenWord === "clear" || screenWord === "not-applicable");
  return { indexed, verdict, screen: screenWord, known, warnings, purchaseRecord };
}
