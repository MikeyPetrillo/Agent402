#!/usr/bin/env node
// The AWS Marketplace listing, read unpaid as AWS and its buyers read it.
//
//   TARGET_URL=https://agent402.tools node scripts/aws-listing-check.js
//
// Never pays and never sends a payment header: every request is an unpaid
// read. It checks:
//   - /aws/.well-known/jwks.json answers a key set;
//   - /aws/openapi.json answers, its one server is the issuer (BASE_URL/aws),
//     and the tools it lists are exactly the listing's tools
//     (AWS_LISTING_GROUPS in src/aws-listing.js);
//   - /aws/start answers a page, and /aws opened in a browser answers no error
//     (it sends the browser to /aws/start);
//   - every listed tool, called unpaid with its documented method and no input,
//     answers 402 with exactly one offer: x402 exact on aws:base in
//     iso4217:USD, whose quote is an ES256 JWS that verifies against a key in
//     the published JWKS, issued by BASE_URL/aws, for that tool, at the
//     offer's price, not expired.
// Paced: one request every PACE_MS (under the gate's unpaid quote limit per
// client), at most MAX_REQUESTS in all; a 429 waits its Retry-After once. An
// address that gives no answer or a 5xx is asked again after RETRY_MS, at most
// MAX_RETRIES in the run: one read during a restart is not the listing's state.
// One that still fails is a failure, with what it answered.
// The key set and the document are what the tools are judged by. While either
// is unread the run fails on that address alone: a tool is not called with a
// guessed method, nor its quote read against no keys.
// Prints one line per failure and one summary line; exit 1 on any failure.
import { createPublicKey, createVerify } from "node:crypto";
import { pathToFileURL } from "node:url";
import { AWS_LISTING_GROUPS } from "../src/aws-listing.js";

export const LISTING_SLUGS = Object.freeze(AWS_LISTING_GROUPS.flatMap((g) => g.slugs));
export const PACE_MS = 1500;
export const MAX_REQUESTS = LISTING_SLUGS.length + 20;
export const RETRY_MS = 20_000;
export const MAX_RETRIES = 6;
const UA = "agent402-aws-listing-check";

const b64json = (s) => { try { return JSON.parse(Buffer.from(String(s), "base64url").toString("utf8")); } catch { return null; } };
const parseJson = (t) => { try { return JSON.parse(t); } catch { return null; } };

/** Verify an ES256 compact JWS against a JWK set. Returns { ok, header, claims, reason }. */
export function verifyQuote(jws, jwks) {
  const parts = String(jws || "").split(".");
  if (parts.length !== 3) return { ok: false, reason: "the quote is not a compact JWS" };
  const header = b64json(parts[0]), claims = b64json(parts[1]);
  if (!header || !claims) return { ok: false, reason: "the quote's header or claims do not decode" };
  if (header.alg !== "ES256") return { ok: false, header, claims, reason: `the quote is signed ${header.alg}, not ES256` };
  const jwk = (jwks?.keys || []).find((k) => k && k.kid === header.kid);
  if (!jwk) return { ok: false, header, claims, reason: "the quote's key id is not in the published JWKS" };
  let ok = false;
  try {
    const v = createVerify("SHA256");
    v.update(`${parts[0]}.${parts[1]}`);
    ok = v.verify({ key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2], "base64url"));
  } catch { ok = false; }
  return ok ? { ok, header, claims } : { ok: false, header, claims, reason: "the quote's signature does not verify against the published key" };
}

/**
 * Read the listing. Returns { failures: [{ what, reason }], counts }.
 * `paceMs` below PACE_MS is honored only against a loopback target.
 */
export async function checkAwsListing({ base, issuer, slugs = LISTING_SLUGS, paceMs = PACE_MS, retryMs = RETRY_MS, fetchFn = fetch, now = () => Date.now() } = {}) {
  base = String(base).replace(/\/+$/, "");
  issuer = issuer || `${base}/aws`;
  const loopback = /^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?$/i.test(new URL(base).host);
  const pace = loopback ? Math.max(0, paceMs) : Math.max(PACE_MS, paceMs);
  const again = loopback ? Math.max(0, retryMs) : Math.max(RETRY_MS, retryMs);
  const failures = [], retried = [];
  const fail = (what, reason) => failures.push({ what, reason });
  let used = 0, last = 0;
  const ask = async (path, { method = "GET", accept = "application/json", redirect = "manual" } = {}) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (used >= MAX_REQUESTS) throw new Error(`request budget (${MAX_REQUESTS}) spent`);
      const wait = last + pace - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      used++; last = Date.now();
      let r;
      try { r = await fetchFn(`${base}${path}`, { method, headers: { accept, "user-agent": UA }, redirect, signal: AbortSignal.timeout(30_000) }); }
      catch (e) { return { status: `ERR:${String(e?.cause?.code || e?.message || e).slice(0, 60)}`, headers: new Headers(), text: "" }; }
      const text = await r.text().catch(() => "");
      if (r.status === 429 && attempt === 0) { await new Promise((res) => setTimeout(res, Math.min(65, Number(r.headers.get("retry-after")) || 30) * 1000)); continue; }
      return { status: r.status, headers: r.headers, text };
    }
    return { status: 429, headers: new Headers(), text: "" };
  };
  const req = async (path, opts) => {
    const first = await ask(path, opts);
    if ((typeof first.status === "number" && first.status < 500) || retried.length >= MAX_RETRIES) return first;
    retried.push({ path, status: first.status });
    await new Promise((r) => setTimeout(r, again));
    return ask(path, opts);
  };
  // What an address that should have answered said instead: its status and the start of its body.
  const said = (r) => `${r.status}${r.text ? `: ${r.text.replace(/\s+/g, " ").slice(0, 120)}` : ""}`;

  let jwks = null, served = new Map();
  const counts = { listed: slugs.length, served: 0, quoted: 0, verified: 0 };
  try {
    const jw = await req("/aws/.well-known/jwks.json");
    jwks = jw.status === 200 ? parseJson(jw.text) : null;
    if (!Array.isArray(jwks?.keys) || jwks.keys.length === 0) fail("/aws/.well-known/jwks.json", `no key set (${said(jw)})`);

    const oa = await req("/aws/openapi.json");
    const doc = oa.status === 200 ? parseJson(oa.text) : null;
    if (!doc?.paths) fail("/aws/openapi.json", `no OpenAPI document (${said(oa)})`);
    else {
      const servers = (doc.servers || []).map((s) => s?.url);
      if (servers.length !== 1 || servers[0] !== issuer) fail("/aws/openapi.json", `its server is not the issuer (${servers.join(", ") || "none"})`);
      for (const [p, item] of Object.entries(doc.paths)) served.set(p.replace(/^\//, ""), String(Object.keys(item || {})[0] || "post").toUpperCase());
      counts.served = served.size;
      for (const s of slugs) if (!served.has(s)) fail(s, "a listed tool is not in /aws/openapi.json");
      for (const s of served.keys()) if (!slugs.includes(s)) fail(s, "/aws/openapi.json lists a tool the listing does not");
    }

    const start = await req("/aws/start", { accept: "text/html" });
    if (start.status !== 200 || !/text\/html/.test(start.headers.get("content-type") || "")) fail("/aws/start", `the setup page does not answer (${start.status})`);
    const door = await req("/aws", { accept: "text/html" });
    if (typeof door.status !== "number" || door.status >= 400) fail("/aws", `a browser opening the endpoint gets ${door.status}`);

    const t = Math.floor(now() / 1000);
    const judged = Array.isArray(jwks?.keys) && jwks.keys.length > 0 && Boolean(doc?.paths);
    for (const slug of judged ? slugs : []) {
      const method = served.get(slug) || "POST";
      const r = await req(`/aws/${slug}`, { method });
      if (r.status !== 402) { fail(slug, `an unpaid ${method} answered ${r.status}, not 402`); continue; }
      const pr = parseJson(Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8"));
      const accepts = Array.isArray(pr?.accepts) ? pr.accepts : [];
      if (accepts.length !== 1) { fail(slug, `the 402 carries ${accepts.length} offers, not one`); continue; }
      counts.quoted++;
      const a = accepts[0];
      if (a.scheme !== "exact" || a.network !== "aws:base" || a.asset !== "iso4217:USD") { fail(slug, `the offer is ${a.scheme} on ${a.network} in ${a.asset}`); continue; }
      const v = verifyQuote(a?.extra?.quoteToken, jwks);
      if (!v.ok) { fail(slug, v.reason); continue; }
      const c = v.claims;
      if (c.iss !== issuer) { fail(slug, `the quote's issuer is ${c.iss}`); continue; }
      if (c.reference !== slug) { fail(slug, `the quote is for ${c.reference}`); continue; }
      if (String(c.price?.amount) !== String(a.amount) || c.price?.currency !== "USD") { fail(slug, "the quote's price is not the offer's"); continue; }
      if (!(Number(c.exp) > t)) { fail(slug, "the quote is expired"); continue; }
      counts.verified++;
    }
  } catch (e) { fail("(run)", String(e?.message || e).slice(0, 160)); }
  return { failures, retried, counts: { ...counts, requests: used } };
}

export function summaryLine({ failures, counts }) {
  return `aws listing: ${failures.length ? "FAIL" : "ok"} - ${counts.listed} listed, ${counts.served} served, ${counts.verified} quotes verified, ${failures.length} failed; ${counts.requests} requests, unpaid`;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const base = process.env.TARGET_URL || "https://agent402.tools";
  const res = await checkAwsListing({ base, issuer: process.env.AWS_CHECK_ISSUER || undefined });
  for (const r of res.retried) console.log(`note - ${r.path} answered ${r.status} and was asked again`);
  for (const f of res.failures) console.error(`FAIL - ${f.what}: ${f.reason}`);
  console.log(summaryLine(res));
  process.exit(res.failures.length ? 1 : 0);
}
