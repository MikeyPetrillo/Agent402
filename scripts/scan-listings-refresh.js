#!/usr/bin/env node
// Refreshes our own entries on x402scan and MPPScan after a deploy
// (.github/workflows/scan-listings-refresh.yml). Neither site re-reads a
// seller by itself, so a price, tool or network change of ours left its copy
// stale until someone registered us again by hand.
//
// Both publish a free, documented call for it (their /openapi.json), which
// reads our /openapi.json again and replaces the origin's entries:
//   x402scan  POST /api/x402/registry/register-origin { origin }
//   mppscan   POST /api/mpp/registry/register { url }
// Each asks only for a signed sign-in message (Sign-In-With-X) from some
// wallet. The wallet is made for the run and forgotten: it holds nothing, no
// secret is read, and only that message is signed, never a payment. A 402
// that asks for anything else is refused.
//
// One run writes at most once per site, never twice, and only when:
//   - the live catalog, discovery manifest and /openapi.json all read, and
//     /openapi.json covers the catalog (x402scan drops each resource it
//     cannot read, so a half-started server must not be read);
//   - our entry is already there (this refreshes, it never registers anew);
//   - the catalog changed since the last refresh, or the copy shows a
//     difference (scripts/outside-listings-check.js) that was not still there
//     after the last refresh.
// The copy is read back after a write. A site that refuses, errors or times
// out stops that site's refresh; the daily outside listings check is what
// pages on a copy that stays wrong.
//
// Exit 0: nothing to do, or every refresh taken. Exit 4: a site refused or did
// not answer, or our own catalog did not read whole (the workflow leaves a
// warning; the next deploy asks again). Exit 2: after our write a site lists
// clearly fewer of our resources than it did and than we sell, which opens the
// one issue; that refresh is not recorded, so the next deploy asks again.
// Writes <out>/clean.txt when neither copy lacks a share of our resources.
//
//   DRY_RUN=1 node scripts/scan-listings-refresh.js   (reads only)
//   SCAN_REFRESH_STATE: { x402scan: { catalog, left }, mppscan: {…} }, kept between runs
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { createSIWxPayload, encodeSIWxHeader, SIGN_IN_WITH_X } from "@x402/extensions/sign-in-with-x";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { budgetedFetch, compareMppscan, compareX402scan, countFinding, liveView, TARGET_DEFAULT } from "./outside-listings-check.js";
import { readState, writeState } from "./lib/weekly-read.js";

export const SITES = Object.freeze({
  x402scan: Object.freeze({ url: "https://www.x402scan.com/api/x402/registry/register-origin", body: (origin) => ({ origin }) }),
  mppscan: Object.freeze({ url: "https://www.mppscan.com/api/mpp/registry/register", body: (origin) => ({ url: origin }) }),
});
const READS = Object.freeze({
  x402scan: (host) => `https://www.x402scan.com/api/trpc/public.origins.search?input=${encodeURIComponent(JSON.stringify({ json: { search: host, limit: 5 } }))}`,
  mppscan: () => `https://www.mppscan.com/api/trpc/servers.list?input=${encodeURIComponent(JSON.stringify({ json: { pageSize: 500 } }))}`,
});
const COMPARE = { x402scan: compareX402scan, mppscan: compareMppscan };
/** x402scan probes every resource before it answers. */
export const WRITE_TIMEOUT_MS = 280_000;
/** /openapi.json must hold at least this share of the catalog's paths. */
export const OPENAPI_MIN_SHARE = 0.9;
const UA = "agent402-listing-refresh";
// No line break and no workflow command (`##[`, `::`) from an outside answer.
export const plain = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+|##(?=\[)|::/g, " ").slice(0, 200);

/** What a copy would show of us, as one hash: routes, prices, names, descriptions, networks. */
export function catalogHash(pricing, live) {
  const rows = (pricing?.endpoints || []).map((e) => [e.method, e.path, e.price, e.name, e.description].join("\t")).sort();
  return createHash("sha256").update(JSON.stringify([rows, [...live.networks].sort()])).digest("hex");
}

/** Why a site needs a refresh now, or null. `last` is its saved { catalog, left }. */
export function reasonToRefresh(last, hash, findings) {
  if (last?.catalog !== hash) return "the catalog changed since the last refresh";
  const left = new Set(Array.isArray(last.left) ? last.left : []);
  const fresh = findings.filter((f) => !left.has(f.key));
  return fresh.length ? `${fresh.length} difference(s) the last refresh did not leave` : null;
}

/** The signed sign-in header for one 402 answer; throws when the answer asks
 *  for a payment or for a sign-in that is not bound to the site asked. */
export async function signInHeader(res, url, signer) {
  const raw = res.headers.get("payment-required");
  const asked = raw ? decodePaymentRequiredHeader(raw) : null;
  if (!asked) throw new Error("the 402 carries no sign-in challenge");
  if (Array.isArray(asked.accepts) && asked.accepts.length) throw new Error("the 402 asks for a payment: refused");
  const ext = asked.extensions?.[SIGN_IN_WITH_X];
  const chain = (ext?.supportedChains || []).find((c) => /^eip155:\d+$/.test(String(c?.chainId)) && c.type === "eip191");
  if (!chain) throw new Error("the 402 offers no EVM sign-in");
  return encodeSIWxHeader(await createSIWxPayload({ ...ext.info, chainId: chain.chainId, type: chain.type }, signer, url));
}

/** One write: the challenge, then the signed request, once each. Returns the parsed answer; throws on anything else. */
export async function refreshSite(site, origin, { fetchImpl = fetch, signer = privateKeyToAccount(generatePrivateKey()), timeoutMs = WRITE_TIMEOUT_MS } = {}) {
  const { url, body } = SITES[site];
  const ask = (headers = {}) => fetchImpl(url, { method: "POST", redirect: "error", headers: { "content-type": "application/json", accept: "application/json", "user-agent": UA, ...headers }, body: JSON.stringify(body(origin)), signal: AbortSignal.timeout(timeoutMs) });
  let res = await ask();
  if (res.status === 402) res = await ask({ [SIGN_IN_WITH_X]: await signInHeader(res, url, signer) });
  const text = (await res.text()).slice(0, 4_000_000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let out = null;
  try { out = JSON.parse(text); } catch { /* refused below */ }
  if (out?.success !== true) throw new Error("the answer does not say success");
  return out;
}

/** How many of our resources a site lists, or null when its answer does not say. */
function listedCount(site, answer, host) {
  const json = answer?.result?.data?.json;
  const ours = (u) => { try { return new URL(u).host === host; } catch { return false; } };
  if (site === "mppscan") { const n = Number(json?.origins?.find((x) => ours(x?.url))?.resourceCount); return Number.isFinite(n) ? n : null; }
  const o = (Array.isArray(json) ? json : []).find((x) => ours(x?.origin));
  return Array.isArray(o?.resources) ? o.resources.filter((r) => !r?.deprecatedAt).length : null;
}

export async function run({ fetchImpl = fetch, target = TARGET_DEFAULT, dry = false, previous = null, log = console.log, signer } = {}) {
  const origin = target.replace(/\/+$/, "");
  const host = new URL(origin).host.toLowerCase();
  const state = { ...(previous && typeof previous === "object" ? previous : {}) };
  const done = (code, extra = {}) => ({ code, state, refreshed: [], clean: false, ...extra });
  let pricing, live;
  try {
    const f = budgetedFetch({ max: 3, fetchImpl });
    pricing = await f.get(`${origin}/api/pricing`);
    const manifest = await f.get(`${origin}/.well-known/x402`);
    const openapi = await f.get(`${origin}/openapi.json`);
    live = liveView({ pricing, manifest });
    const paths = Object.keys(openapi?.paths || {}).length;
    if (!live.count || !live.networks.size || paths < live.byPath.size * OPENAPI_MIN_SHARE) throw new Error(`catalog ${live.count}, networks ${live.networks.size}, openapi paths ${paths}`);
  } catch (e) {
    log(`Our own catalog did not read whole, so nothing is refreshed: ${plain(e.message)}`);
    return done(4);
  }
  const hash = catalogHash(pricing, live);
  const refreshed = [];
  let code = 0, clean = true;
  for (const site of Object.keys(SITES)) {
    const read = async () => {
      const answer = await budgetedFetch({ max: 1, fetchImpl }).get(READS[site](host));
      return { findings: COMPARE[site](answer, live, host), count: listedCount(site, answer, host) };
    };
    let before;
    try { before = await read(); } catch (e) { log(`${site}: our entry could not be read (${plain(e.reason || e.message)}); not refreshed`); code ||= 4; clean = false; continue; }
    if (before.findings.some((f) => /:(origin|server)-absent$/.test(f.key))) { log(`${site}: we have no entry there; registering one is a person's step`); continue; }
    const short = (r) => r.count !== null && r.count < live.count && countFinding(site, r.count, live).length > 0;
    const why = reasonToRefresh(state[site], hash, before.findings);
    if (!why) { log(`${site}: up to date`); if (short(before)) clean = false; continue; }
    log(`${site}: ${why}${before.findings.length ? ` (${before.findings.slice(0, 10).map((f) => plain(f.key)).join(", ")}${before.findings.length > 10 ? ", …" : ""})` : ""}`);
    if (dry) { log(`${site}: dry run, nothing sent`); continue; }
    try {
      await refreshSite(site, origin, { fetchImpl, ...(signer ? { signer } : {}) });
    } catch (e) {
      // Not recorded, so the next deploy asks again.
      log(`${site}: not refreshed (${plain(e?.name === "TimeoutError" ? "no answer in time" : e.message)})`);
      code ||= 4; clean = false; continue;
    }
    refreshed.push(site);
    try {
      const after = await read();
      log(`${site}: refreshed; ${after.findings.length} difference(s) left`);
      if (short(after)) clean = false;
      if (short(after) && before.count !== null && after.count < before.count) {
        log(`${site}: lists ${after.count} of our resources, ${before.count} before the refresh`);
        code = 2;
      } else state[site] = { catalog: hash, left: after.findings.map((f) => f.key).sort() };
    } catch (e) { state[site] = { catalog: hash, left: before.findings.map((f) => f.key).sort() }; clean = false; log(`${site}: refreshed; the entry could not be read back (${plain(e.reason || e.message)})`); }
  }
  return { code, state, refreshed, clean };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const dry = process.env.DRY_RUN === "1";
  const file = process.env.SCAN_REFRESH_STATE || "";
  const out = process.env.SCAN_REFRESH_OUT || "out";
  const lines = [];
  const r = await run({ dry, previous: file ? readState(file) : null, log: (l) => { lines.push(l); console.log(l); } });
  if (file && !dry) writeState(file, r.state);
  mkdirSync(out, { recursive: true });
  if (r.clean && !dry) writeFileSync(join(out, "clean.txt"), "1\n");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((l) => `- ${l}`).join("\n")}\n`);
  process.exit(r.code);
}
