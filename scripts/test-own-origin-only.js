#!/usr/bin/env node
// Own-origin-only tools (src/own-origin-only.js): a tool that mints on this
// server's own key answers no page on another site on any surface (its
// route, a pack that runs it, a connector tool call, the router and plan
// dispatch), while a server or agent (no Origin, no Sec-Fetch-Site) is served
// exactly as before. Every refusal case has a control beside it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";

const { browserCrossSite, ownOriginOnlyPaths, ownOriginOnlyKey } = await import("../src/own-origin-only.js");
const { inheritedDefFields } = await import("../src/pack-step-guards.js");
const { dispatchable } = await import("../src/tools/route-execute.js");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// --- units ---------------------------------------------------------------------------
const OWN = "https://agent402.example";
const h = (headers) => ({ headers });
ok(!browserCrossSite(h({}), OWN), "CONTROL: no Origin and no Sec-Fetch-Site (a server, an agent) is not cross-site");
ok(!browserCrossSite(h({ origin: OWN, "sec-fetch-site": "same-origin" }), OWN), "CONTROL: this site's own page is not cross-site");
ok(!browserCrossSite(h({ "sec-fetch-site": "none" }), OWN), "CONTROL: a typed address (Sec-Fetch-Site none) is not cross-site");
for (const [hd, why] of [[{ origin: "https://other.example" }, "another Origin"], [{ origin: "null" }, "Origin null"], [{ "sec-fetch-site": "cross-site" }, "Sec-Fetch-Site cross-site"], [{ "sec-fetch-site": "same-site" }, "Sec-Fetch-Site same-site"], [{ origin: OWN, "sec-fetch-site": "cross-site" }, "own Origin with cross-site fetch"]])
  ok(browserCrossSite(h(hd), OWN), `cross-site: ${why}`);
ok(browserCrossSite(h({ "x-agent402-relay": "1" }), OWN), "this server's relay of a caller-chosen URL is refused like another site");
ok(inheritedDefFields([{ slug: "a" }, { slug: "b", ownOriginOnly: true }]).ownOriginOnly === true, "a pack with an own-origin-only step inherits the mark");
ok(inheritedDefFields([{ slug: "a" }, { slug: "b" }]).ownOriginOnly === undefined, "CONTROL: a pack without one does not");
ok(dispatchable({ slug: "x", handler: () => ({}), ownOriginOnly: true }).ok === false, "the router and plans never dispatch an own-origin-only tool");
{
  const { ownOriginOnlyRequestRefusal } = await import("../src/own-origin-only.js");
  const get = { method: "GET", headers: {} };
  ok(ownOriginOnlyRequestRefusal(get, OWN)?.status === 405, "with no payment gate, a GET is refused");
  ok(ownOriginOnlyRequestRefusal(get, OWN, { requireJsonPost: false }) === null, "CONTROL: with payments on, an unpaid probe with no body still reaches the 402");
  ok(ownOriginOnlyRequestRefusal({ method: "GET", headers: { origin: "https://other.example" } }, OWN, { requireJsonPost: false })?.status === 403, "with payments on, another site is still refused");
}
ok(ownOriginOnlyKey("/API/Onramp-Link/") === "/api/onramp-link", "a path is judged lower-cased without its trailing slash");

// --- booted --------------------------------------------------------------------------
const srv = await bootServer({ stores: "own-origin-only", env: { FREE_MODE: "true", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" } });
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const slugs = new Set((pricing.endpoints || []).map((t) => t?.slug).filter(Boolean));
  ok(slugs.has("onramp-link") && slugs.has("skill-wallet-readiness"), "the Onramp link tool and the pack that runs it are served on this build");
  const XS = { origin: "https://other.example", "sec-fetch-site": "cross-site", "content-type": "application/json" };
  const body = JSON.stringify({ address: "nope", network: "base" });
  for (const path of ["/api/onramp-link", "/API/ONRAMP-LINK/", "/api/skill/wallet-readiness"]) {
    const r = await fetch(`${srv.url}${path}`, { method: "POST", headers: XS, body });
    ok(r.status === 403 && r.headers.get("access-control-allow-origin") === null, `a page on another site is refused: ${path} (${r.status})`);
    const pre = await fetch(`${srv.url}${path}`, { method: "OPTIONS", headers: { origin: "https://other.example", "access-control-request-method": "POST" } });
    ok(pre.headers.get("access-control-allow-origin") === null, `its preflight is not granted: ${path} (${pre.status})`);
    const own = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body });
    ok(own.status !== 403, `CONTROL: a server-side call still reaches it: ${path} (${own.status})`);
  }
  // A relay of a caller-chosen URL: seller-payability pointed at this
  // server's own minting route gets the refusal, never a minted answer.
  {
    const viaRouter = await fetch(`${srv.url}/api/onramp-link`, { method: "POST", headers: { "content-type": "application/json", "x-agent402-relay": "1" }, body });
    ok(viaRouter.status === 403, `the route refuses a request marked as our relay (${viaRouter.status})`);
  }
  // A redirect a URL-reading tool follows arrives as a GET with no mark: only
  // a JSON POST reaches a minting handler.
  for (const path of ["/api/onramp-link?address=nope&network=base", "/api/skill/wallet-readiness?address=nope"]) {
    const g = await fetch(`${srv.url}${path}`);
    ok(g.status === 405, `a GET is refused before the handler: ${path} (${g.status})`);
    const t = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "text/plain" }, body });
    ok(t.status === 415, `a text body is refused before the handler: ${path} (${t.status})`);
  }
  const ctl = await fetch(`${srv.url}/api/hash`, { method: "POST", headers: XS, body: JSON.stringify({ text: "a" }) });
  ok(ctl.status !== 403 && ctl.headers.get("access-control-allow-origin") === "*", `CONTROL: another tool still answers every origin (${ctl.status})`);
  const call = (slug, headers) => fetch(`${srv.url}/mcp`, { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "catalog.call", arguments: { slug, params: { address: "nope", network: "base" } } } }) });
  for (const slug of ["onramp-link", "skill-wallet-readiness"]) {
    const r = await call(slug, { origin: "https://other.example", "sec-fetch-site": "cross-site" });
    const j = await r.json().catch(() => null);
    ok(r.status === 403 && j?.id === 7 && /other sites/.test(j?.error?.message || ""), `connector: catalog.call ${slug} from another site is refused (${r.status})`);
    const own = await call(slug, {});
    ok(own.status !== 403, `CONTROL: connector: catalog.call ${slug} from a server is not refused (${own.status})`);
  }
  const other = await call("hash", { origin: "https://other.example", "sec-fetch-site": "cross-site" });
  ok(other.status !== 403, `CONTROL: connector: another tool from another site is not refused (${other.status})`);
  ok([...ownOriginOnlyPaths({ "POST /api/onramp-link": { route: "POST /api/onramp-link", slug: "onramp-link", ownOriginOnly: true }, "POST /api/hash": { slug: "hash" } })].sort().join(",") === "/api/onramp-link,/ref/onramp-link", "the refused paths are each marked route and its /ref copy, nothing else");
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
