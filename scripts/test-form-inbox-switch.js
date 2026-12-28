// Form inboxes on real boots (src/form-inbox-switch.js, FORM_INBOX):
//
//   1. FREE_MODE, switch off (the default): no listing surface names the
//      tool, its route, the form post route and the owner routes answer 503
//      not-offered, and catalog.call names it not offered.
//   2. FREE_MODE, switch on (with credits on sale): listed at the kit's price;
//      its published example is answered in full and stores nothing; a real
//      inbox is refused (no payment is verified in FREE_MODE).
//   3. Paid mode, switch on, credits on sale: an unpaid call and an x402
//      payment are answered with a 402 that offers no x402, MPP or Lightning
//      payment (credits only), the route is absent from the x402 offer, and a
//      credits key with a signed-in email makes an inbox that is debited once,
//      takes a form post and reads it back with its key.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stripScripts } from "./lib/html-text.js";
import { looseCreditsChecks } from "./lib/credits-loose-checks.js";
import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { ownStoreEnv } from "./lib/own-stores.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SLUG = "form-inbox";
const ROUTE = `/api/${SLUG}`;
const KEY = "3c".repeat(32);
const { FORM_INBOX_TOOLS_ALL } = await import("../src/tools/form-inbox-kit.js");
const DEF = FORM_INBOX_TOOLS_ALL[0];
const EXAMPLE = DEF.discovery.example;
const REAL = { ...EXAMPLE, allowedOrigins: ["https://shop.test"], redirect: undefined };
looseCreditsChecks();

const BASE_ENV = { X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", POSTHOG_API_KEY: "",
  AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999", FORM_INBOX: "", FORM_INBOX_KEY: "", LEADERBOARD_FIRST_REFRESH_DELAY_MS: "600000" };
const servers = [];
let facilitator = null;
process.on("exit", () => { for (const s of servers) s.child.kill("SIGKILL"); facilitator?.close(); });
const boot = async (label, env, stores = label) => { const s = await bootServer({ env: { ...BASE_ENV, ...env }, stores, timeoutMs: 180_000 }); servers.push(s); return s; };
const postJson = (base, path, body, headers = {}) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const mcp = async (base, method, params = {}) => (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).text();
const NAMES_RE = /form-inbox|form inbox/i;
const SURFACES = ["/api/pricing", "/openapi.json", "/llms.txt", "/llms-full.txt", "/.well-known/x402", "/sitemap.xml", "/tools", "/", "/pricing", "/changelog", "/privacy", "/terms", "/dpa"];

try {
  // --- 1. FREE_MODE, switch off -----------------------------------------------
  {
    const srv = await boot("form-inbox-off", { FREE_MODE: "true", CREDITS_SALES: "on" });
    const leaks = [];
    for (const p of SURFACES) {
      const r = await fetch(`${srv.url}${p}`);
      const m = (await r.text()).match(NAMES_RE);
      if (r.status !== 200) leaks.push(`${p} answered ${r.status}`);
      else if (m) leaks.push(`${p}: ${m[0]}`);
    }
    if (NAMES_RE.test(await mcp(srv.url, "tools/list"))) leaks.push("mcp tools/list");
    ok(leaks.length === 0, `switch off: no listing, legal or changelog surface names it (${leaks.join("; ") || `${SURFACES.length + 1} surfaces read`})`);
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    ok((pricing.endpoints || []).length > 300 && !(pricing.endpoints || []).some((e) => e.slug === SLUG), "control: the catalog is read, without the tool");
    const r = await postJson(srv.url, ROUTE, EXAMPLE);
    const b = await r.json().catch(() => ({}));
    ok(r.status === 503 && b.error === "not-offered" && b.slug === SLUG, `switch off: the route answers 503 not-offered (${r.status})`);
    const f = await postJson(srv.url, `/forms/fi_${"0".repeat(24)}`, { name: "x" }, { origin: "https://shop.test" });
    const o = await fetch(`${srv.url}/api/form-inbox/fi_${"0".repeat(24)}`, { headers: { authorization: `Bearer fir_${"A".repeat(43)}` } });
    ok(f.status === 503 && o.status === 503, `switch off: the form post and owner routes answer 503 (${f.status}, ${o.status})`);
    const viaMcp = await mcp(srv.url, "tools/call", { name: "catalog.call", arguments: { slug: SLUG, input: EXAMPLE } });
    ok(/not currently offered on this server\. \(form-inbox\)/.test(viaMcp), "switch off: catalog.call names it not offered");
    await srv.stop();
  }

  // --- 2. FREE_MODE, switch on -------------------------------------------------
  {
    const srv = await boot("form-inbox-free-on", { FREE_MODE: "true", FORM_INBOX: "on", FORM_INBOX_KEY: KEY, CREDITS_SALES: "on" });
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const row = (pricing.endpoints || []).find((e) => e.slug === SLUG);
    ok(row && row.price === DEF.price, `switch on: listed at the kit's price (${row?.price})`);
    const page = await fetch(`${srv.url}/tools/${SLUG}`);
    ok(page.status === 200, `switch on: the tool page is served (${page.status})`);
    ok(/Form inboxes/.test(await (await fetch(`${srv.url}/privacy`)).text()) && /Form inboxes/.test(await (await fetch(`${srv.url}/terms`)).text()), "switch on: /privacy and /terms describe it");
    const r = await postJson(srv.url, ROUTE, EXAMPLE);
    const b = await r.json().catch(() => ({}));
    ok(r.status === 200 && b.registered === false && /^https?:\/\/.+\/forms\/fi_[0-9a-f]{24}$/.test(b.postUrl || "") && /^fir_/.test(b.readKey || "") && b.untrustedContent === true, `the published example is answered in full and stores nothing (${r.status} registered ${b.registered})`);
    const unknown = await fetch(`${srv.url}/api/form-inbox/${b.id}`, { headers: { authorization: `Bearer ${b.readKey}` } });
    ok(unknown.status === 404, `the example's inbox does not exist (${unknown.status})`);
    const real = await postJson(srv.url, ROUTE, REAL);
    ok(real.status === 403, `FREE_MODE: a real inbox is refused, since no payment is verified (${real.status})`);
    await srv.stop();
  }

  // --- 3. paid mode, switch on, credits on sale ---------------------------------
  {
    const STORES = ownStoreEnv("form-inbox-paid");
    process.env.CREDITS_SALES = "on";
    const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");
    const sessions = {}, charges = {};
    const stripe = {
      checkout: { sessions: { create: async () => ({ id: "cs_x", url: "https://checkout.stripe.com/c/cs_x" }), retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
      paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
      refunds: { create: async () => ({ id: "re_1", status: "succeeded" }), retrieve: async () => ({}), list: async () => ({ data: [] }) },
    };
    const minter = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: STORES.CREDITS_DIR, log: () => {} });
    sessions.cs_1 = { id: "cs_1", mode: "payment", payment_status: "paid", payment_intent: "pi_1", customer_details: { email: "owner@shop.test" }, metadata: { credits_pack: "credits-20" } };
    charges.pi_1 = { amount: CREDIT_PACKS["credits-20"].cents, amount_refunded: 0 };
    const minted = await minter.claim("cs_1");
    const record = () => { for (const f of readdirSync(STORES.CREDITS_DIR)) { if (!/^k_.*\.json$/.test(f)) continue; const r = JSON.parse(readFileSync(join(STORES.CREDITS_DIR, f), "utf8")); if (r.keyId === minted.keyId) return r; } return null; };
    ok(typeof minted.key === "string" && minted.key.startsWith("a402_") && record()?.email === "owner@shop.test", "a credits key bought with an email is minted into the server's store");

    facilitator = createServer((req, res) => {
      let b = ""; req.on("data", (c) => { b += c; });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/rpc") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }));
        res.end(JSON.stringify(req.url === "/supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} } : { isValid: false, success: false }));
      });
    });
    await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
    const FAC = `http://127.0.0.1:${facilitator.address().port}`;
    const srv = await boot("form-inbox-paid", { ...STORES, FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base", X402_SYNC_ON_START: "",
      FACILITATOR_URL: FAC, AGENT402_BASE_RPC: `${FAC}/rpc`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "",
      STRIPE_SECRET_KEY: "sk_test_x", CREDITS_SALES: "on", CREDITS_BALANCE_MAX_USD: "50", TRUST_PROXY_HOPS: "", FORM_INBOX: "on", FORM_INBOX_KEY: KEY, OPENROUTER_API_KEY: "" }, false);
    try {
      const priced = await fetch(`${srv.url}/api/crypto-price?coins=bitcoin`);
      ok(priced.status === 402 && !!priced.headers.get("payment-required"), `control: a priced route on the same boot offers x402 (${priced.status})`);
      const r = await postJson(srv.url, ROUTE, REAL);
      const b = await r.json().catch(() => ({}));
      ok(r.status === 402 && b.error === "credits_key_required" && b.charged === false && !r.headers.get("payment-required") && !r.headers.get("www-authenticate"), `unpaid: a 402 that offers only a credits key, no x402, MPP or Lightning challenge (${r.status} ${b.error})`);
      // Every method and spelling the catalog serves the route on meets the
      // same gate: a GET or HEAD is rewritten to POST after the gate, so the
      // gate looks the route up for both (catalogDefForRefusal).
      const q = `?fields=${encodeURIComponent(JSON.stringify(REAL.fields))}&allowedOrigins=https://shop.test`;
      for (const [label, path, method] of [["GET", ROUTE, "GET"], ["GET with a query", `${ROUTE}${q}`, "GET"], ["HEAD", ROUTE, "HEAD"], ["POST trailing slash", `${ROUTE}/`, "POST"], ["POST upper case", ROUTE.toUpperCase(), "POST"], ["GET upper case, trailing slash", `${ROUTE.toUpperCase()}/`, "GET"]]) {
        const v = method === "POST" ? await postJson(srv.url, path, REAL) : await fetch(`${srv.url}${path}`, { method });
        const vb = method === "HEAD" ? null : await v.json().catch(() => ({}));
        ok(v.status === 402 && !v.headers.get("payment-required") && (vb === null || vb.error === "credits_key_required"), `${label}: the credits-only 402, never the handler (${v.status} ${vb?.error || ""})`);
      }
      const otherGet = await fetch(`${srv.url}/api/crypto-price?coins=bitcoin`, { method: "HEAD" });
      ok(otherGet.status === 402 && !!otherGet.headers.get("payment-required"), `control: another route's HEAD still gets its own x402 offer (${otherGet.status})`);
      const fake = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { signature: "0x00", authorization: { from: "0x0000000000000000000000000000000000000001" } } })).toString("base64");
      const x = await postJson(srv.url, ROUTE, REAL, { "payment-signature": fake });
      const xb = await x.json().catch(() => ({}));
      ok(x.status === 402 && xb.paymentRefused === true && !x.headers.get("payment-required") && !x.headers.get("payment-response"), `an x402 payment is not taken: refused before any gate, nothing settled (${x.status})`);
      const wk = await (await fetch(`${srv.url}/.well-known/x402`)).text();
      ok(!wk.includes(ROUTE) && wk.includes("/api/crypto-price"), "the route is not in the x402 offer (control: a priced route is)");
      for (const doc of ["/openapi.json", "/openapi-full.json"]) {
        const j = await (await fetch(`${srv.url}${doc}`)).json(), op = j.paths[ROUTE].post, other = j.paths["/api/crypto-price"].get;
        ok(!op["x-payment-info"] && !op["x-payment-protocol"] && !/x402 \(|via x402|over x402|or MPP/.test(`${op.summary} ${op.description}`) && op["x-agent402-payment-methods"].join() === "credits" && op.security[0].creditsKey && op["x-price"] && /credits key only/.test(op.responses[402].description), `${doc}: the route is priced from a credits key alone`);
        ok(other["x-payment-info"].protocols.some((p) => p.x402), `control: ${doc} still offers x402 on another route`);
      }
      // No page or connector answer offers a wallet for it.
      const WALLET = /x402|\bMPP\b|from a wallet|a wallet \(|AGENT_KEY|funded wallet/;
      const html = await (await fetch(`${srv.url}/tools/form-inbox`)).text(), main = stripScripts(html.slice(html.indexOf('<h1 class="tp-h1"'), html.indexOf("<footer"))).split(/class="tp-links"/)[0];
      const meta = /<meta name="description" content="([^"]*)"/.exec(html)[1], md = await (await fetch(`${srv.url}/tools/form-inbox.md`)).text();
      ok(!WALLET.test(main) && !WALLET.test(meta) && /prepaid credits/.test(meta), `its page offers no wallet payment (${WALLET.exec(main)?.[0] || meta})`);
      ok(!WALLET.test(md) && /credits key only/.test(md), `nor does its markdown copy (${WALLET.exec(md)?.[0] || "ok"})`);
      const said = await mcp(srv.url, "tools/call", { name: "catalog.call", arguments: { slug: SLUG, params: REAL } }), listed = await mcp(srv.url, "tools/call", { name: "catalog.find", arguments: { task: "form inbox for a static site" } });
      ok(/prepaid credits only; it takes no wallet payment/.test(said) && !WALLET.test(said), `nor does the connector's answer (${said.slice(0, 200)})`);
      const access = JSON.parse(JSON.parse(listed.slice(listed.indexOf("{"))).result.content[0].text).results.find((x) => x.slug === SLUG)?.access;
      ok(/only/.test(access) && !WALLET.test(access), `nor its search row (${access})`);
      const row = (await (await fetch(`${srv.url}/api/pricing`)).json()).endpoints?.find((e) => e.slug === "form-inbox");
      ok(row?.paymentMethods?.join() === "credits", "/api/pricing marks it too");
      const before = record();
      const made = await postJson(srv.url, ROUTE, REAL, { authorization: `Bearer ${minted.key}` });
      const mb = await made.json().catch(() => ({}));
      await sleep(500);
      const after = record();
      ok(made.status === 200 && mb.registered === true && mb.ownerEmail === "o***@shop.test", `a credits key with a signed-in email makes an inbox (${made.status} ${mb.error || ""})`);
      ok(before.balanceMicro - after.balanceMicro === 250_000, `the key is debited the list price once (${before.balanceMicro} -> ${after.balanceMicro})`);
      const p = await postJson(srv.url, `/forms/${mb.id}`, { name: "Ada", email: "ada@x.co", message: "hello" }, { origin: "https://shop.test" });
      ok(p.status === 200, `the inbox takes a post from its origin (${p.status})`);
      const read = await fetch(`${srv.url}/api/form-inbox/${mb.id}/submissions`, { headers: { authorization: `Bearer ${mb.readKey}` } });
      const rb = await read.json().catch(() => ({}));
      ok(read.status === 200 && rb.submissions?.[0]?.fields?.name === "Ada", `the read key reads it back (${read.status})`);
      // A card number is masked, never refused: the post is stored and its
      // answer says a number was removed; an SSN is masked the same way.
      const card = await postJson(srv.url, `/forms/${mb.id}`, { name: "Cy", email: "x@y.co", message: "4111 1111 1111 1111" }, { origin: "https://shop.test" });
      const cb = await card.json().catch(() => ({}));
      const back = await (await fetch(`${srv.url}/api/form-inbox/${mb.id}/submissions`, { headers: { authorization: `Bearer ${mb.readKey}` } })).json().catch(() => ({}));
      const kept = (back.submissions || []).find((x) => x.fields?.name === "Cy");
      ok(card.status === 200 && cb.masked === true && /card number was removed/.test(cb.note || "") && kept?.fields?.message === "[removed: looked like a card number]" && !JSON.stringify(back).includes("4111"), `a card number in a post is masked and the post stored (${card.status})`);
      const cred = await postJson(srv.url, `/forms/${mb.id}`, { name: "x", email: "x@y.co", message: "my ssn is 123-45-6789" }, { origin: "https://shop.test" });
      const credBody = await cred.json().catch(() => ({}));
      ok(cred.status === 200 && credBody.masked === true && JSON.stringify(credBody.removed) === '["ssn"]' && /Social Security number was removed/.test(credBody.note || ""), `an SSN in a post is masked and the post stored, never refused (${cred.status})`);
    } catch (e) {
      fail++; console.error(`FAIL - ${e?.stack || e}`); console.error(srv.log().split("\n").slice(-30).join("\n"));
    } finally { await srv.stop(); }
  }
} catch (e) {
  fail++; console.error(`FAIL - ${e?.stack || e}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
