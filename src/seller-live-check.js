// The seller's live check (POST /api/index/check): the documents an origin
// serves now, and one of its routes' 402, read once and answered with the
// private check's own words (src/seller-validate.js). Nothing is listed,
// stored or logged as a listing, and nothing is paid.
//
// What it may send, and no more: the manifest; the OpenAPI document when no
// manifest is read, or when the manifest prices no route it could ask (a list
// of bare addresses); robots.txt before anything but the manifest; and one
// unpaid request to one route that the origin's own documents price, with the
// verb they give it and the example input they publish for it, if any. Two
// documents are merged as a crawl merges them (mergeManifestIntoTools). The caller names an origin and never a route, a
// verb or a body, so this cannot be pointed at an address its owner does not
// sell. Every request goes through a registration's own reads (`reads`,
// sellerCheckReads in src/x402-index.js): the public-address guard, its
// redirect rules, and the per-caller, per-host hourly allowance.
import { validateSellerDocuments } from "./seller-validate.js";
import { VALIDATE_BODY_MAX_BYTES } from "./seller-validate-path.js";
import { mergeManifestIntoTools, normaliseManifestTools, normaliseOpenapiTools, openapiHasPaymentSignal, openapiProbeExamples, paywallProbeRequest, sellerRouteUrl } from "./x402-index.js";
import { testnetOnlyRow } from "./testnet-networks.js";
import { readTextCapped } from "./capped-body.js";

/** Calls an hour, per caller and across callers. */
export const LIVE_CHECK_PER_HOUR = 10;
export const LIVE_CHECK_GLOBAL_PER_HOUR = 300;
/** The whole check's time, and one request's. */
export const LIVE_CHECK_DEADLINE_MS = 25_000;
const READ_TIMEOUT_MS = 8_000;
const BODY_402_MAX_BYTES = 64 * 1024;

const priced = (t) => t && t.paid !== false && Number(String(t.price ?? "").replace(/^\$/, "")) > 0;
/** The one route asked for its 402: priced by the origin's own document, on a
 *  mainnet or with no network named, GET or POST, no placeholder. */
export function routeToAsk(rows) {
  return (Array.isArray(rows) ? rows : []).find((t) => priced(t) && !testnetOnlyRow(t) && (t.method === "GET" || t.method === "POST") && typeof t.route === "string" && !/[{}*]|\/:/.test(t.route)) || null;
}

/** What a failed read reads as, in one sentence. */
function readFailure(e) {
  const st = Number(e?.upstreamStatus);
  if (st) return `answered HTTP ${st}`;
  const text = String(e?.message || "");
  if (/resolve|private|public/i.test(text)) return "could not be reached at a public address";
  if (e?.statusCode === 413 || /too large|exceeds/i.test(text)) return `is larger than ${Math.round(VALIDATE_BODY_MAX_BYTES / 1024)} KB`;
  return /timed? ?out|abort/i.test(text) ? "did not answer in time" : "could not be read";
}
const held = (e) => (e?.landingHeld || e?.sellerLoadSkip ? Math.max(60, Number(e.retryAfterSeconds) || 0) : 0);

/**
 * @param {string} key  the https origin (or path seller), already validated
 * @param {{ reads: { document: Function, probe: Function, robotsForbids: Function }, deadlineMs?: number }} ctx
 * @returns {Promise<{ status: number, body: object, retryAfterSeconds?: number }>}
 */
export async function checkSellerLive(key, { reads, deadlineMs = LIVE_CHECK_DEADLINE_MS }) {
  const run = { over: false };
  let timer;
  const deadline = new Promise((r) => { timer = setTimeout(() => { run.over = true; r({ status: 504, body: { ok: false, origin: key, listed: false, error: "the origin did not answer in time; nothing was listed" } }); }, deadlineMs); });
  try { return await Promise.race([checkNow(key, reads, run), deadline]); } finally { clearTimeout(timer); }
}

async function checkNow(key, reads, run) {
  const read = [], input = { origin: key };
  const over = { status: 504, body: {} };
  const wait = (e) => ({ status: 429, retryAfterSeconds: held(e), body: { ok: false, origin: key, listed: false, error: "this origin has had its reads for now, or asked us to wait; nothing was listed", retryAfterSeconds: held(e) } });
  let rows = [];
  // The seller's published examples, manifest first: for the one request below
  // only, never in the answer (src/probe-example.js).
  const examples = new Map();
  const readers = {
    manifest: (doc) => normaliseManifestTools(doc, key, { examples }) || [],
    openapi: (doc) => {
      const own = normaliseOpenapiTools(doc, key) || [];
      openapiProbeExamples(doc, key, examples);
      return mergeManifestIntoTools(rows, own);
    },
  };
  for (const [name, path] of [["manifest", "/.well-known/x402"], ["openapi", "/openapi.json"]]) {
    if (run.over) return over;
    const url = `${key}${path}`;
    try {
      if (name === "openapi" && await reads.robotsForbids(key, path)) { read.push({ url, result: "not read: robots.txt asks us not to" }); continue; }
      if (run.over) return over;
      const res = await reads.document(url, { headers: { accept: "application/json" }, maxBytes: VALIDATE_BODY_MAX_BYTES, timeoutMs: READ_TIMEOUT_MS });
      const text = String(res.html ?? "");
      read.push({ url, result: "read" });
      let doc = null;
      try { doc = JSON.parse(text); } catch { /* the check below names the cause */ }
      // Beside a manifest, an OpenAPI document that prices nothing is no fault.
      if (name === "openapi" && input.manifest !== undefined && !(doc && openapiHasPaymentSignal(doc))) continue;
      input[name] = text;
      try { rows = readers[name](doc); } catch { /* the rows read so far stand */ }
      if (routeToAsk(rows)) break;
    } catch (e) {
      if (held(e)) return wait(e);
      read.push({ url, result: readFailure(e) });
    }
  }
  if (input.manifest === undefined && input.openapi === undefined) {
    return { status: 422, body: { ok: false, origin: key, listed: false, read, error: `no document could be read: ${read.map((r) => `${r.url} ${r.result}`).join("; ")}. Serve a manifest at /.well-known/x402` } };
  }
  const row = routeToAsk(rows), target = row ? sellerRouteUrl(key, row.route) : null;
  if (run.over) return over;
  if (target) {
    try {
      if (await reads.robotsForbids(key, row.route)) read.push({ url: target, method: row.method, result: "not asked: robots.txt asks us not to" });
      else {
        if (run.over) return over;
        const ask = paywallProbeRequest(row, target, examples);
        const { res } = await reads.probe(ask.target, { method: row.method, timeoutMs: READ_TIMEOUT_MS, ...(row.method === "POST" ? { headers: { "content-type": "application/json" }, body: ask.body } : {}) });
        read.push({ url: target, method: row.method, result: `answered HTTP ${res.status}`, ...(ask.shape === "example" ? { sent: "your published example" } : {}) });
        if (res.status === 402) {
          const header = res.headers.get("payment-required");
          input.paymentRequired = { status: 402, url: target, method: row.method, headers: { "content-type": String(res.headers.get("content-type") || "none"), ...(header ? { "PAYMENT-REQUIRED": header } : {}) }, body: await readTextCapped(res, BODY_402_MAX_BYTES).catch(() => "") };
        } else await res.body?.cancel?.().catch?.(() => {});
      }
    } catch (e) {
      if (held(e)) return wait(e);
      read.push({ url: target, method: row.method, result: readFailure(e) });
    }
  }
  if (run.over) return over;
  const out = validateSellerDocuments(input).body;
  const asked = input.paymentRequired ? null
    : target ? `no 402 was read from ${row.method} ${target}, so this rests on your document alone` : "your document names no route we could ask for its 402 (one with a price, GET or POST, and no placeholder)";
  const answered402 = out.checks.paymentRequired;
  const { note: _note, notChecked: _notChecked, ...rest } = out;
  return { status: 200, body: {
    ...rest, fetched: true, read,
    ...(asked ? { not402: asked } : {}),
    // One route's 402 was read here: the note names it, and never asks for it again.
    ...(out.buyersCanPayNote && answered402?.ok && !answered402.warnings?.some((w) => w.stops) ? { buyersCanPayNote: `the 402 of ${row.method} ${target} was read and nothing in it stops a buyer. Your other routes' payment terms rest on their own 402s, which this check does not ask for` } : {}),
    // A price in a document is not a payment taken: without the 402, unknown.
    ...(asked && out.buyersCanPay === true ? { buyersCanPay: null } : {}),
    note: "Read from your live origin once, as a registration reads it. Nothing was paid, listed or stored.",
  } };
}
