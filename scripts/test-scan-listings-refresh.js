#!/usr/bin/env node
// The refresh of our x402scan and MPPScan entries (scripts/scan-listings-refresh.js
// and .github/workflows/scan-listings-refresh.yml), offline on a stubbed fetch
// that checks the sign-in signature as the sites do: when it writes, that it
// never writes twice, what it refuses to sign, and the workflow's guards.
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { declareSIWxExtension, parseSIWxHeader, validateSIWxMessage, verifySIWxSignature } from "@x402/extensions/sign-in-with-x";
import { run, plain, refreshSite, SITES, WRITE_TIMEOUT_MS } from "./scan-listings-refresh.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const T = "https://agent402.tools";
const X = SITES.x402scan.url, M = SITES.mppscan.url;

/** The two sites and our server. `o` holds our prices and what each site lists; a write copies ours over. */
function world(over = {}) {
  const w = {
    price: { "/api/a": "$0.010", ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/api/t${i}`, "$0.001"])) },
    listed: null, mppCount: null, mppDesc: "x", openapiShare: 1, hosts: true, posts: [], signed: [], x402Drop: 0, status: {}, challenge: null, ...over,
  };
  w.listed ??= { ...w.price };
  const json = (b, status = 200, headers = {}) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", ...headers } });
  w.fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if ((init.method || "GET") === "GET") {
      if (url === `${T}/api/pricing`) return w.down ? json({}, 502) : json({ endpoints: Object.entries(w.price).map(([path, price]) => ({ method: "POST", path, price, name: path, description: "d" })) });
      if (url === `${T}/.well-known/x402`) return json({ payment: { x402: { networks: ["base"] } } });
      if (url === `${T}/openapi.json`) return json({ paths: Object.fromEntries(Object.keys(w.price).slice(0, Math.floor(Object.keys(w.price).length * w.openapiShare)).map((p) => [p, {}])) });
      if (u.host === "www.x402scan.com") return json({ result: { data: { json: w.hosts ? [{ origin: T, description: "x", resources: Object.entries(w.listed).map(([p, price]) => ({ resource: `${T}${p}`, method: "POST", metadata: { pricingMode: "fixed", price: price.slice(1) } })) }] : [] } } });
      if (u.host === "www.mppscan.com") return json({ result: { data: { json: { total: w.hosts ? 1 : 0, origins: w.hosts ? [{ url: T, name: "Agent402", description: w.mppDesc, resourceCount: w.mppCount ?? Object.keys(w.price).length }] : [] } } } });
      return json({}, 404);
    }
    const site = url === X ? "x402scan" : url === M ? "mppscan" : "other";
    const header = init.headers?.["sign-in-with-x"];
    w.posts.push({ site, signed: !!header, body: JSON.parse(init.body), headers: init.headers, redirect: init.redirect });
    if (w.status[site]) return json({ error: "x" }, w.status[site]);
    if (!header) {
      const now = new Date();
      const info = { domain: u.hostname, uri: url, version: "1", chainId: "eip155:8453", type: "eip191", nonce: "abcdef0123456789", issuedAt: now.toISOString(), expirationTime: new Date(now.getTime() + 300_000).toISOString(), statement: "Sign in to verify your wallet identity" };
      const asked = { x402Version: 2, error: "SIWX authentication required", resource: { url, description: "d", mimeType: "application/json" }, accepts: [], extensions: { "sign-in-with-x": { info, supportedChains: [{ chainId: "eip155:8453", type: "eip191" }], ...(declareSIWxExtension()["sign-in-with-x"]?.schema ? { schema: declareSIWxExtension()["sign-in-with-x"].schema } : {}) } } };
      w.challenge?.(asked);
      return json(asked, 402, { "payment-required": encodePaymentRequiredHeader(asked) });
    }
    const payload = parseSIWxHeader(header);
    const valid = await validateSIWxMessage(payload, new URL(url));
    const sig = await verifySIWxSignature(payload);
    w.signed.push({ site, ok: valid.isValid && sig.isValid, address: payload.address });
    if (!valid.isValid || !sig.isValid) return json({ error: "siwx" }, 402);
    if (site === "x402scan") w.listed = Object.fromEntries(Object.entries(w.price).slice(0, Object.keys(w.price).length - w.x402Drop));
    else w.mppDesc = "x";
    return json({ success: true });
  };
  return w;
}
const go = async (w, previous = null, extra = {}) => { const lines = []; const r = await run({ fetchImpl: w.fetchImpl, previous, log: (l) => lines.push(l), ...extra }); return { ...r, lines }; };
const writes = (w, site) => w.posts.filter((p) => p.signed && (!site || p.site === site)).length;

// ---- a refresh, end to end ---------------------------------------------------
let saved;
{
  const w = world({ listed: { "/api/a": "$0.005" } });
  const r = await go(w);
  ok(r.code === 0 && writes(w, "x402scan") === 1 && writes(w, "mppscan") === 1 && w.posts.length === 4, `each site is asked once and written once (${w.posts.map((p) => `${p.site}:${p.signed}`).join(", ")}; ${r.lines.join(" | ")})`);
  ok(w.signed.length === 2 && w.signed.every((s) => s.ok), "the sign-in verifies by the rules the sites use, though the challenge lists no payment option");
  ok(JSON.stringify(w.posts.find((p) => p.site === "x402scan").body) === JSON.stringify({ origin: T }) && JSON.stringify(w.posts.find((p) => p.site === "mppscan").body) === JSON.stringify({ url: T }), "each body is the documented one");
  ok(w.posts.every((p) => !Object.keys(p.headers).some((h) => /payment|authorization|x-payment/i.test(h)) && p.redirect === "error"), "no payment or credential header is sent and no redirect is followed");
  ok(w.listed["/api/a"] === "$0.010" && r.clean && r.state.x402scan.left.length === 0, "the stale copy is read back as corrected");
  saved = r.state;
  const w2 = world();
  const r2 = await go(w2, saved);
  ok(r2.code === 0 && w2.posts.length === 0 && r2.clean, "the next deploy with the same catalog and a right copy writes nothing");
  w2.price["/api/a"] = "$0.020"; w2.listed["/api/a"] = "$0.020";
  ok((await go(w2, saved)).refreshed.join() === "x402scan,mppscan", "a changed price refreshes both, MPPScan too, whose list shows no price");
  const w3 = world({ listed: { ...world().price, "/api/a": "$0.005" } });
  ok((await go(w3, saved)).refreshed.join() === "x402scan", "a copy that went wrong since the last refresh is refreshed alone");
  const before = { ...(await go(world())).state };
  ok(writes(world()) === 0 && before.x402scan.catalog === saved.x402scan.catalog, "control: the catalog's hash is stable");
}

// ---- a difference a refresh cannot settle is not written again on each deploy ----
{
  const w = world({ mppCount: 900 });
  const r = await go(w);
  ok(r.state.mppscan.left.join() === "mppscan:count", "what a refresh leaves is recorded");
  const n = w.posts.length;
  await go(w, r.state);
  ok(w.posts.length === n, "and is no reason to write again");
}

// ---- when it must not write --------------------------------------------------------
{
  const dry = world({ listed: {} });
  const d = await go(dry, null, { dry: true });
  ok(d.code === 0 && dry.posts.length === 0 && d.lines.some((l) => /dry run, nothing sent/.test(l)), "a dry run plans and sends nothing");
  const down = world({ down: true });
  ok((await go(down)).code === 4 && down.posts.length === 0, "our own catalog unreadable: nothing is sent");
  const half = world({ openapiShare: 0.5 });
  ok((await go(half)).code === 4 && half.posts.length === 0, "an /openapi.json that covers half the catalog: nothing is sent, since a site drops what it cannot read");
  const absent = world({ hosts: false });
  const a = await go(absent);
  ok(absent.posts.length === 0 && a.lines.filter((l) => /a person's step/.test(l)).length === 2, "where we have no entry it does not register one");
  for (const [name, challenge] of [
    ["a payment", (c) => { c.accepts = [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x0000000000000000000000000000000000000001", maxTimeoutSeconds: 60, extra: {} }]; }],
    ["a sign-in for another site", (c) => { c.extensions["sign-in-with-x"].info.domain = "evil.example"; }],
    ["no sign-in", (c) => { c.extensions = {}; }],
  ]) {
    const w = world({ challenge });
    const r = await go(w);
    ok(r.code === 4 && writes(w) === 0 && w.posts.length === 2 && !r.state.x402scan, `a 402 that asks for ${name} is not signed`);
  }
}

// ---- errors stop that site, unrecorded, and are never retried in the run ----------
{
  const w = world({ status: { x402scan: 500 } });
  const r = await go(w);
  ok(r.code === 4 && w.posts.filter((p) => p.site === "x402scan").length === 1 && !r.state.x402scan && r.refreshed.join() === "mppscan", "a 500 is asked once; the other site is still refreshed");
  const hang = async (_u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)));
  let name = null;
  const hold = setInterval(() => {}, 1000); // AbortSignal.timeout does not hold the loop open on its own
  try { await refreshSite("mppscan", T, { fetchImpl: hang, timeoutMs: 20 }); } catch (e) { name = e.name; }
  clearInterval(hold);
  ok(name === "TimeoutError", "a site that never answers is given up on");
  let msg = null;
  try { await refreshSite("mppscan", T, { fetchImpl: async () => new Response("<html>", { status: 200 }) }); } catch (e) { msg = e.message; }
  ok(/does not say success/.test(msg || ""), "a 200 that does not say success is not taken for one");
}

// ---- a refresh that loses listings pages, and is asked again ------------------------
{
  const w = world({ x402Drop: 20 });
  const r = await go(w);
  ok(r.code === 2 && !r.clean && !r.state.x402scan, `a refresh that leaves x402scan with clearly fewer resources exits 2 and is not recorded (${r.code})`);
  w.x402Drop = 0;
  const again = await go(w, r.state);
  ok(again.code === 0 && again.clean && writes(w, "x402scan") === 2 && writes(w, "mppscan") === 1, "the next deploy asks that site again, and the issue may close");
}

// ---- the workflow -------------------------------------------------------------------
{
  const text = readFileSync(new URL("../.github/workflows/scan-listings-refresh.yml", import.meta.url), "utf8");
  const wf = load(text);
  ok(Object.keys(wf.on).sort().join() === "workflow_dispatch,workflow_run" && wf.on.workflow_run.workflows.join() === "Deploy to Railway" && wf.on.workflow_dispatch.inputs.dry_run.type === "boolean", "it runs after a deploy or by hand, with a dry run");
  const job = wf.jobs.refresh;
  ok(/workflow_run\.conclusion == 'success'/.test(job.if) && /head_branch == 'main'/.test(job.if) && /workflow_run\.event == 'push'/.test(job.if) && /head_repository\.full_name == github\.repository/.test(job.if) && /github\.ref == 'refs\/heads\/main'/.test(job.if), "only a successful push of this repository's main, or main by hand");
  ok(job.concurrency.group === "scan-listings-refresh" && job.concurrency["cancel-in-progress"] === false && !wf.concurrency, "one at a time, the group on the job");
  ok(!/secrets\./.test(text) && JSON.stringify(wf.permissions) === '{"contents":"read"}' && !job.permissions && !/GH_TOKEN|github\.token/.test(JSON.stringify(job)), "it holds no secret, and the job that installs may write nothing");
  const page = wf.jobs.page;
  ok(page.permissions.issues === "write" && page.needs === "refresh" && /needs\.refresh\.result != 'skipped' && !inputs\.dry_run/.test(page.if) && !/npm /.test(JSON.stringify(page.steps)), "the page job installs nothing and does not run on a skipped or dry run");
  ok(job["timeout-minutes"] * 60_000 > 4 * WRITE_TIMEOUT_MS + 5 * 60_000, "the job outlasts the slowest run");
  ok(/npm ci --ignore-scripts/.test(text) && (text.match(/node scripts\/check-issue\.js --title "\$TITLE"/g) || []).length === 1 && page.env.TITLE === "Scheduled check needs review: explorer-refresh", "installs run no scripts; one issue, one opener, a neutral title");
  ok(/if \[ "\$CODE" = "2" \]; then node scripts\/check-issue\.js/.test(text) && /\[ "\$CLEAN" = "1" \] \|\| exit 0/.test(text) && /\[ -f out\/clean\.txt \]; then echo "clean=1"/.test(text), "the issue opens only on lost listings and closes only on a clean read");
}

{
  const t = plain("a\n##[error]x ::set-output name=y::z");
  ok(!/##\[|::|\n/.test(t) && t.startsWith("a "), `an outside answer puts no workflow command in the log (${t})`);
}

console.log(`\ntest-scan-listings-refresh: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
