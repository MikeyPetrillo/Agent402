#!/usr/bin/env node
// The referral copies (/ref/<slug>, src/referral-gate.js), checked from
// outside once a day: every part of a referred purchase this server controls,
// read unpaid and read-only against production (.github/workflows/ref-check.yml).
//
//   1. The slugs the server copies under /ref (GET
//      /__operator/referral-routes.json, the server's own list, read with the
//      operator token: which tools are sold through the marketplace is never
//      public) and, for each one, GET /ref/<slug> with no input
//      (the gate runs the tool's published example and quotes it): a 402 with
//      one exact accept on Base in USDC to the split contract, its amount the
//      public route's list price for the same call (/api/pricing; a quoted or
//      model-priced route is compared with the public route's own 402 for the
//      same input), the facilitator and setup addresses present and the same
//      on every slug, the attribution token sent in X-Referrer-Token echoed
//      byte for byte, and no pointer to this server's own surfaces.
//   2. The network's facilitator (read from the offer, never named here):
//      /supported lists a kind for our accept (scheme, network, x402Version)
//      and /health answers ok. Its setup document (setup_url) names the split
//      contract our payTo must equal on Base, and the attribution token
//      version it states is recorded: a version other than KNOWN_TOKEN_VERSION
//      is a finding for the log, never a page, unless the document states a
//      token bound our gate would cut (REFERRAL_TOKEN_MAX_CHARS).
//   3. /api/gateway-status: the referral word (referralSettlement) reads ok.
//
// At most MAX_READS requests a run, one at a time with PAUSE_MS between them.
// When the slugs need more than that, a window that moves each UTC day reads
// the rest on the next run. Our own reads carry the signed X-Heartbeat-Token
// when POW_SECRET is set (counted as our own traffic); the operator token
// goes on the list read alone, to the target and nowhere else; the network's
// hosts never receive either. Nothing is paid and nothing is written.
//
// Paging is two failing runs in a row (decide): the state file keeps the
// previous run's result; a failure after a pass waits, a failure after a
// failure pages, and a failure with no readable previous result pages (fail
// closed). A pass closes. The repository and its run logs are public, so what
// a run prints (and the job summary, and the files under --out) is the result,
// the failure classes, the setup document's findings and the decision: never a
// slug, a slug count, a read count (it would count the slugs), a host of the
// network or the payTo address. --detail (a local run by the operator, never
// the workflow) also prints each failure's detail, slugs included.
//
//   node scripts/ref-check.js [--state .ref-check-state.json] [--out dir] [--detail]
//   REF_CHECK_TARGET (default https://agent402.tools), AGENT402_OPERATOR_TOKEN
//   (required: the list is operator-only), REF_CHECK_PAY_TO (optional: the payTo
//   every accept must also equal), POW_SECRET (optional)
//
// Imports nothing outside node: the workflow runs it with no install.
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CHECK_NAME = "referral-copies";
export const MAX_READS = 80;
// Reads that are not /ref copies: the slug list, the price list and the status
// words before them, the facilitator's /supported and /health and the setup
// document after them.
export const READS_BEFORE = 3;
export const READS_AFTER = 3;
export const PAUSE_MS = 400;
export const READ_TIMEOUT_MS = 20_000;
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
export const REFERRAL_NETWORK = "eip155:8453";
export const REFERRAL_CHAIN_ID = 8453;
export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
// The gate's bound on an echoed or forwarded attribution token
// (src/referral-gate.js REFERRAL_TOKEN_MAX_CHARS; scripts/test-ref-check.js holds the two equal).
export const REFERRAL_TOKEN_MAX_CHARS = 8192;
export const KNOWN_TOKEN_VERSION = 4;
export const STATE_MAX_AGE_MS = 60 * 3600_000;
export const LIST_PATH = "/__operator/referral-routes.json";
export const STATUS_WORDS = Object.freeze(["referralSettlement"]);

// Each class pages (after two failing runs in a row); a finding never does.
export const FAILURE_CLASSES = Object.freeze({
  "slug-list": "the server's /ref slug list could not be read (no operator token, or refused), or is empty",
  "price-list": "the public price list could not be read",
  "status-word": "a referral status word does not read ok",
  "ref-5xx": "a /ref read answered 5xx or did not answer",
  "ref-status": "a /ref read answered something other than its 402",
  "offer-shape": "a /ref 402 is not the referral offer (one exact Base USDC accept, its endpoint, the facilitator and setup addresses, the same on every slug)",
  "wrong-payto": "a /ref accept pays another address than the split contract the setup document names",
  "price-drift": "a /ref amount differs from the public route's price for the same call",
  "token-dropped": "the attribution token sent was not echoed byte for byte",
  "points-home": "a /ref 402 points at this server's own surfaces",
  "facilitator-down": "the facilitator's /supported or /health did not answer ok",
  "facilitator-kind": "the facilitator's /supported lists no kind for our accept",
  "setup-doc": "the setup document could not be read or names no split contract on Base",
  "token-bound": "the setup document states a token bound our gate would cut",
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lower = (v) => String(v ?? "").toLowerCase();

/** The signed marker our own probes carry (src/pow.js issueHeartbeatToken). */
export function heartbeatToken(secret, nowMs = Date.now()) {
  return createHmac("sha256", secret).update(`heartbeat:${Math.floor(nowMs / 60_000)}`).digest("base64url").slice(0, 32);
}

/** A token of the network's shape (base64url of a JSON payload and a 64-byte
 *  signature): printable ASCII, well under the gate's bound. */
export function sampleToken(rand = randomBytes) {
  const payload = JSON.stringify({ v: KNOWN_TOKEN_VERSION, kid: 0, chainId: REFERRAL_CHAIN_ID, splitRouter: `0x${"0".repeat(40)}`, merchantEndpoint: "https://merchant.example/ref/check", reviewerAgentId: "0", cashbackOfCommissionBps: 0, nonce: rand(16).toString("hex") });
  return Buffer.concat([Buffer.from(payload, "utf8"), rand(64)]).toString("base64url");
}

/** "$0.0015" -> 1500n (USDC base units), or null. */
export function usdUnits(text) {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] || "").padEnd(6, "0"));
}
const usdNumberUnits = (n) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? BigInt(Math.round(n * 1e6)) : 0n);

/** The Base amount a fixed-price row's 402 quotes: list, plus Base's premium,
 *  at least Base's floor (/api/pricing payment.premiumUsdByNetwork and
 *  minPriceUsdByNetwork, as the gate prices through priceForNetwork). */
export function expectedBaseUnits(row, payment = {}) {
  const list = usdUnits(row?.price);
  if (list === null) return null;
  const withPremium = list + usdNumberUnits(payment?.premiumUsdByNetwork?.base);
  const floor = usdNumberUnits(payment?.minPriceUsdByNetwork?.base);
  return withPremium > floor ? withPremium : floor;
}

/** A price that follows the request: compared with the public route's own 402. */
export const priceFollowsInput = (row) => row?.quoted === true || row?.pricedByModel === true;

/** Only an https URL with no credentials, or http on loopback (tests). */
export function usableUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.username || u.password) return null;
  const loop = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loop)) return null;
  return u;
}
const joinPath = (base, path) => `${String(base).replace(/\/+$/, "")}${path}`;

/** The Base exact USDC accept in a public 402 (its PAYMENT-REQUIRED header, else the body). */
export function baseAcceptOf(headers, json) {
  let offer = null;
  const h = headers?.get?.("payment-required");
  if (h) { try { offer = JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch { offer = null; } }
  const accepts = Array.isArray(offer?.accepts) ? offer.accepts : Array.isArray(json?.accepts) ? json.accepts : [];
  return accepts.find((a) => a && a.scheme === "exact" && a.network === REFERRAL_NETWORK && lower(a.asset) === BASE_USDC) || null;
}

const OWN_PATH = /(?:^|[\s"'(])\/(?:api\/[a-z0-9-]+|v1\/[a-z0-9/-]+|openapi\.json|llms[a-z-]*\.txt|\.well-known\/x402)\b/i;
/** A pointer home in a /ref 402: the body less its own address (resource.url). */
export function pointsHome(json, ownHost) {
  const { resource, ...rest } = json || {};
  const text = JSON.stringify({ ...rest, resource: resource && typeof resource === "object" ? { ...resource, url: undefined } : resource });
  return (ownHost && lower(text).includes(lower(ownHost))) || OWN_PATH.test(text);
}

/** Which slugs a run reads: all of them when they fit, else a window that
 *  moves by its own size each UTC day. `cost(slug)` is its reads. */
export function slugWindow(slugs, budget, cost = () => 1, nowMs = Date.now()) {
  const n = slugs.length;
  if (!n) return [];
  const total = slugs.reduce((s, x) => s + cost(x), 0);
  const day = Math.floor(nowMs / 86_400_000);
  const start = total <= budget ? 0 : (day * Math.max(1, Math.floor(budget))) % n;
  const out = [];
  let used = 0;
  for (let i = 0; i < n; i++) {
    const slug = slugs[(start + i) % n];
    if (used + cost(slug) > budget) break;
    used += cost(slug);
    out.push(slug);
  }
  return out;
}

/** close | wait | page, from this run's result and the previous one's. */
export function decide(result, prev, nowMs = Date.now()) {
  if (result === "pass") return "close";
  const fresh = prev && typeof prev.at === "number" && nowMs - prev.at >= 0 && nowMs - prev.at <= STATE_MAX_AGE_MS && (prev.result === "pass" || prev.result === "fail");
  if (!fresh) return "page";
  return prev.result === "fail" ? "page" : "wait";
}

/** One read: counted, paced, bounded in time and size. */
function reader({ fetchImpl, maxReads, pauseMs, sleepImpl }) {
  let count = 0;
  const read = async (url, { method = "GET", headers = {}, body } = {}) => {
    if (count >= maxReads) return { status: 0, error: "read budget spent", json: null, text: "", headers: new Headers() };
    if (count > 0 && pauseMs > 0) await sleepImpl(pauseMs);
    count++;
    try {
      const r = await fetchImpl(url, { method, headers: { accept: "application/json", ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: "manual", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_BODY_BYTES) return { status: r.status, error: "answer too large", json: null, text: "", headers: r.headers };
      const text = buf.toString("utf8");
      let json = null; try { json = JSON.parse(text); } catch { json = null; }
      return { status: r.status, json, text, headers: r.headers };
    } catch (e) {
      return { status: 0, error: e?.name === "TimeoutError" ? "timed out" : "no answer", json: null, text: "", headers: new Headers() };
    }
  };
  return { read, count: () => count };
}

/** Run the check once. Returns { result, failures, findings, reads, slugsTotal, slugsRead, tokenVersion }. */
export async function runCheck({ target = "https://agent402.tools", fetchImpl = fetch, maxReads = MAX_READS, pauseMs = PAUSE_MS, sleepImpl = sleep, nowMs = Date.now(), powSecret = "", operatorToken = "", payTo = "", rand = randomBytes } = {}) {
  const failures = [];
  const findings = [];
  const fail = (cls, detail) => failures.push({ class: cls, detail });
  const cap = Math.min(MAX_READS, Math.max(READS_BEFORE + READS_AFTER + 1, Number(maxReads) || MAX_READS));
  const { read, count } = reader({ fetchImpl, maxReads: cap, pauseMs, sleepImpl });
  const origin = usableUrl(target);
  if (!origin) throw new Error("REF_CHECK_TARGET is not a usable URL");
  const base = origin.origin;
  const ownHost = origin.host;
  const own = () => (powSecret ? { "x-heartbeat-token": heartbeatToken(powSecret, Date.now()) } : {});
  const describe = (r) => (r.status ? `HTTP ${r.status}` : r.error);
  let tokenVersion = null;

  // 1. The slug list (operator-only: the token goes to the target alone, on
  // this one read), the price list and the status words.
  const opToken = String(operatorToken || "").trim();
  const list = opToken ? await read(`${base}${LIST_PATH}`, { headers: { ...own(), "x-operator-token": opToken } }) : { status: 0, error: "no operator token", json: null };
  const slugs = list.status === 200 && Array.isArray(list.json?.slugs) ? [...new Set(list.json.slugs.filter((s) => typeof s === "string" && /^[a-z0-9][a-z0-9-]{0,80}$/.test(s)))].sort() : [];
  if (!slugs.length) fail("slug-list", list.status === 200 ? "no slug listed" : describe(list));
  const pricing = await read(`${base}/api/pricing`, { headers: own() });
  const rows = new Map((Array.isArray(pricing.json?.endpoints) ? pricing.json.endpoints : []).filter((r) => r && typeof r.slug === "string").map((r) => [r.slug, r]));
  if (pricing.status !== 200 || !rows.size) fail("price-list", describe(pricing));
  const status = await read(`${base}/api/gateway-status`, { headers: own() });
  for (const word of STATUS_WORDS) {
    const w = status.status === 200 ? status.json?.[word]?.status : null;
    if (w !== "ok") fail("status-word", `${word}: ${status.status === 200 ? (w ?? "absent") : describe(status)}`);
  }

  // 2. Each slug's /ref 402 (inside the window this run reads).
  const budget = cap - READS_BEFORE - READS_AFTER;
  const window = slugWindow(slugs, budget, (s) => (priceFollowsInput(rows.get(s)) ? 2 : 1), nowMs);
  const seen = { facilitatorUrl: new Set(), setupUrl: new Set(), payTo: new Set() };
  for (const slug of window) {
    const token = sampleToken(rand);
    const r = await read(`${base}/ref/${slug}`, { headers: { ...own(), "x-referrer-token": token } });
    if (r.status === 0 || r.status >= 500) { fail("ref-5xx", `${slug}: ${describe(r)}`); continue; }
    if (r.status !== 402 || !r.json) { fail("ref-status", `${slug}: HTTP ${r.status}`); continue; }
    const j = r.json;
    const a = Array.isArray(j.accepts) && j.accepts.length === 1 ? j.accepts[0] : null;
    const shape = [];
    if (j.x402Version !== 2) shape.push("x402Version");
    if (!a) shape.push("accepts");
    else {
      if (a.scheme !== "exact") shape.push("scheme");
      if (a.network !== REFERRAL_NETWORK) shape.push("network");
      if (lower(a.asset) !== BASE_USDC) shape.push("asset");
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(a.payTo || ""))) shape.push("payTo");
      if (!/^\d+$/.test(String(a.amount || ""))) shape.push("amount");
      if (a.extra?.endpoint !== `/ref/${slug}`) shape.push("endpoint");
      if (!usableUrl(a.extra?.facilitatorUrl)) shape.push("facilitatorUrl");
    }
    const setupUrl = j.extensions?.setup_url;
    if (!usableUrl(setupUrl)) shape.push("setup_url");
    if (!String(j.resource?.url || "").endsWith(`/ref/${slug}`)) shape.push("resource");
    if (shape.length) { fail("offer-shape", `${slug}: ${shape.join(", ")}`); continue; }
    seen.facilitatorUrl.add(a.extra.facilitatorUrl);
    seen.setupUrl.add(setupUrl);
    seen.payTo.add(lower(a.payTo));
    if (payTo && lower(a.payTo) !== lower(payTo)) fail("wrong-payto", `${slug}: not the configured referral payTo`);
    if (j.extensions?.attributionToken !== token) fail("token-dropped", `${slug}: the token sent (${token.length} characters) came back ${typeof j.extensions?.attributionToken === "string" ? `as ${j.extensions.attributionToken.length} characters` : "absent"}`);
    if (pointsHome(j, ownHost)) fail("points-home", slug);
    // Parity with the public route.
    const row = rows.get(slug);
    if (!row) { fail("price-drift", `${slug}: not on the public price list`); continue; }
    let want = null;
    if (priceFollowsInput(row)) {
      const input = j.emptyRequest?.input && typeof j.emptyRequest.input === "object" ? j.emptyRequest.input : {};
      const method = row.method === "GET" ? "GET" : "POST";
      const qs = method === "GET" && Object.keys(input).length ? `?${new URLSearchParams(Object.entries(input).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]))}` : "";
      const d = await read(`${base}${row.path}${qs}`, { method, headers: own(), ...(method === "POST" ? { body: input } : {}) });
      const da = d.status === 402 ? baseAcceptOf(d.headers, d.json) : null;
      if (!da) { fail("price-drift", `${slug}: the public route's 402 could not be read (${describe(d)})`); continue; }
      want = String(da.amount);
    } else {
      const units = expectedBaseUnits(row, pricing.json?.payment);
      want = units === null ? null : units.toString();
    }
    if (want === null) fail("price-drift", `${slug}: the list price could not be read`);
    else if (String(a.amount) !== want) fail("price-drift", `${slug}: /ref asks ${a.amount} base units, the public route ${want}`);
  }
  if (seen.facilitatorUrl.size > 1 || seen.setupUrl.size > 1 || seen.payTo.size > 1) fail("offer-shape", "the slugs do not all name one facilitator, one setup document and one payTo");

  // 3. The facilitator and the setup document, as the offer names them.
  const facilitatorUrl = [...seen.facilitatorUrl][0];
  const setupUrl = [...seen.setupUrl][0];
  if (facilitatorUrl) {
    const sup = await read(joinPath(facilitatorUrl, "/supported"));
    if (sup.status !== 200 || !Array.isArray(sup.json?.kinds)) fail("facilitator-down", `/supported: ${sup.status === 200 ? "no kinds" : describe(sup)}`);
    else if (!sup.json.kinds.some((k) => k && k.scheme === "exact" && k.network === REFERRAL_NETWORK && Number(k.x402Version) === 2)) fail("facilitator-kind", `no exact ${REFERRAL_NETWORK} kind at x402Version 2`);
    const health = await read(joinPath(facilitatorUrl, "/health"));
    if (health.status !== 200 || !(health.json?.status === "ok" || health.json?.ok === true)) fail("facilitator-down", `/health: ${health.status === 200 ? "not ok" : describe(health)}`);
  }
  if (setupUrl) {
    const doc = await read(setupUrl);
    const chain = Array.isArray(doc.json?.chains) ? doc.json.chains.find((c) => Number(c?.chainId) === REFERRAL_CHAIN_ID) : null;
    const router = /^0x[0-9a-fA-F]{40}$/.test(String(chain?.splitRouter || "")) ? lower(chain.splitRouter) : null;
    if (doc.status !== 200 || !router) fail("setup-doc", doc.status === 200 ? "no split contract on Base" : describe(doc));
    else if (seen.payTo.size && ![...seen.payTo].every((p) => p === router)) fail("wrong-payto", "the accepts pay another address than the setup document's split contract on Base");
    const attribution = doc.json?.attribution && typeof doc.json.attribution === "object" ? doc.json.attribution : null;
    if (attribution) {
      tokenVersion = attribution.tokenVersion ?? null;
      if (tokenVersion !== KNOWN_TOKEN_VERSION) findings.push(`the setup document states attribution token version ${JSON.stringify(tokenVersion)}; this check knows version ${KNOWN_TOKEN_VERSION}: read the network's notes and confirm the gate still passes such a token through`);
      for (const [k, v] of Object.entries(attribution)) {
        if (/^max.*(token|length|chars|bytes)/i.test(k) && typeof v === "number" && v > REFERRAL_TOKEN_MAX_CHARS) fail("token-bound", `${k} ${v} is over the gate's ${REFERRAL_TOKEN_MAX_CHARS}`);
      }
      if (typeof attribution.howTo === "string" && !/base64url/i.test(attribution.howTo)) findings.push("the setup document's token instructions no longer say base64url");
    } else if (doc.status === 200) findings.push("the setup document carries no attribution section");
  }

  return {
    result: failures.length ? "fail" : "pass",
    failures, findings, reads: count(),
    slugsTotal: slugs.length, slugsRead: window.length, tokenVersion,
  };
}

/** The lines a run prints (and the job summary), for a public log: the result,
 *  each failure class once (its fixed name, no detail), the setup document's
 *  findings and the decision. No slug, no slug or read count, no host, no
 *  address. `detail` (a local operator run only) adds each failure's detail. */
export function reportLines(out, decision, { detail = false } = {}) {
  const lines = [`referral copies: ${out.result}`];
  if (out.tokenVersion !== null && out.tokenVersion !== undefined) lines.push(`attribution token version stated: ${JSON.stringify(out.tokenVersion)}`);
  for (const cls of [...new Set(out.failures.map((f) => f.class))].sort()) lines.push(`FAIL ${cls}: ${FAILURE_CLASSES[cls] || "unnamed class"}`);
  for (const f of out.findings) lines.push(`finding: ${f}`);
  if (detail) {
    lines.push(`detail (local only): ${out.reads} reads; ${out.slugsRead} of ${out.slugsTotal} slugs read this run`);
    for (const f of out.failures) lines.push(`detail ${f.class}: ${f.detail}`);
  }
  if (decision) lines.push(`decision: ${decision}`);
  return lines;
}

/** What --out keeps (the run's temp directory on a public runner): the
 *  printed facts only, never the failures' detail or the slug counts. */
export function publicResult(out, decision) {
  return { result: out.result, failureClasses: [...new Set(out.failures.map((f) => f.class))].sort(), findings: out.findings, tokenVersion: out.tokenVersion ?? null, decision };
}

function argOf(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

async function main() {
  const statePath = argOf("--state");
  const outDir = argOf("--out");
  const detail = process.argv.includes("--detail");
  const out = await runCheck({
    target: process.env.REF_CHECK_TARGET || "https://agent402.tools",
    powSecret: String(process.env.POW_SECRET || "").trim(),
    operatorToken: String(process.env.AGENT402_OPERATOR_TOKEN || "").trim(),
    payTo: String(process.env.REF_CHECK_PAY_TO || "").trim(),
  });
  let prev = null;
  if (statePath) { try { prev = JSON.parse(readFileSync(statePath, "utf8")); } catch { prev = null; } }
  const now = Date.now();
  const decision = decide(out.result, prev, now);
  if (statePath) writeFileSync(statePath, JSON.stringify({ result: out.result, at: now }));
  for (const l of reportLines(out, decision, { detail })) console.log(l);
  if (outDir) {
    const lines = reportLines(out, decision);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "result.json"), JSON.stringify(publicResult(out, decision), null, 2));
    writeFileSync(join(outDir, "decision.txt"), decision);
    writeFileSync(join(outDir, "summary.md"), `${lines.map((l) => `- ${l}`).join("\n")}\n`);
  }
  process.exit(out.result === "pass" ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.log(`referral copies: the check could not run (${String(e?.message || e).slice(0, 160)})`); process.exit(2); });
}
