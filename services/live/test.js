// Offline tests for agent402-live: pure ingest helpers, the directory, the
// store, and the HTTP surface booted with no network ingest.
import { pairSettlements, attributeRouted } from "./lib/base.js";
import { tempoEvents } from "./lib/tempo.js";
import { bazaarDirectory } from "./lib/directory.js";
import { isPrivateIp, makeLogoCache } from "./lib/logos.js";
import { makeStore } from "./lib/store.js";
import { AUTH_USED_TOPIC, TRANSFER_TOPIC } from "./lib/chains.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const T = (a) => "0x" + "0".repeat(24) + a.slice(2);
const amt = (usd) => "0x" + BigInt(Math.round(usd * 1e6)).toString(16);
const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40), C = "0x" + "c".repeat(40);

// --- Base: only a transfer FROM the authorizer of a signed authorization in the same tx
{
  const auth = [{ transactionHash: "0x1", topics: [AUTH_USED_TOPIC, T(A), "0xn"] }];
  const tr = [
    { transactionHash: "0x1", logIndex: "0x2", blockNumber: "0x10", topics: [TRANSFER_TOPIC, T(A), T(B)], data: amt(0.01) },
    { transactionHash: "0x1", logIndex: "0x3", blockNumber: "0x10", topics: [TRANSFER_TOPIC, T(C), T(B)], data: amt(0.01) },
    { transactionHash: "0x2", logIndex: "0x1", blockNumber: "0x10", topics: [TRANSFER_TOPIC, T(A), T(B)], data: amt(0.01) },
    { transactionHash: "0x1", logIndex: "0x4", blockNumber: "0x10", topics: [TRANSFER_TOPIC, T(A), T(B)], data: amt(0) },
    { transactionHash: "0x1", logIndex: "0x5", blockNumber: "0x10", topics: [TRANSFER_TOPIC, T(A), T(B)], data: amt(500) },
  ];
  const ev = pairSettlements(auth, tr);
  ok(ev.length === 1 && ev[0].payer === A && ev[0].payTo === B && ev[0].amountUsd === 0.01, "Base: one settlement, from the authorizer, in the authorized tx");
  ok(!ev.some((e) => e.amountUsd === 0), "Base: a zero-value transfer (address-poisoning shape) is dropped");
  ok(!ev.some((e) => e.amountUsd > 50), "Base: a transfer above the per-payment ceiling is dropped");
  ok(pairSettlements([], tr).length === 0, "Base: no signed authorization, no payment");
}

// --- Base: a payment to a referral split contract is drawn as a payment to the seller it paid on
{
  const R = "0x" + "e".repeat(40), US = "0x" + "d".repeat(40), OTHER = "0x" + "f".repeat(40);
  const auth = [{ transactionHash: "0x7", topics: [AUTH_USED_TOPIC, T(A), "0xn"] }, { transactionHash: "0x8", topics: [AUTH_USED_TOPIC, T(C), "0xn"] }];
  const tr = [
    { transactionHash: "0x7", logIndex: "0x1", blockNumber: "0x20", topics: [TRANSFER_TOPIC, T(A), T(R)], data: amt(0.01) },
    { transactionHash: "0x8", logIndex: "0x1", blockNumber: "0x20", topics: [TRANSFER_TOPIC, T(C), T(R)], data: amt(0.02) },
  ];
  const payouts = [
    { transactionHash: "0x7", logIndex: "0x3", blockNumber: "0x20", topics: [TRANSFER_TOPIC, T(R), T(US)], data: amt(0.0075) },
    { transactionHash: "0x8", logIndex: "0x3", blockNumber: "0x20", topics: [TRANSFER_TOPIC, T(R), T(OTHER)], data: amt(0.015) },
  ];
  const ev = attributeRouted(pairSettlements(auth, tr), payouts, { routers: new Set([R]), sellers: new Set([US]) });
  const ours = ev.find((e) => e.tx === "0x7"), theirs = ev.find((e) => e.tx === "0x8");
  ok(ev.length === 2 && ours.payTo === US && ours.payer === A && ours.amountUsd === 0.01, "Base: a referral sale is drawn once, to the seller the split contract paid, at what the buyer paid");
  ok(theirs.payTo === R, "Base: a split-contract payment that paid no seller the page names keeps the contract as its payTo (never dropped)");
  ok(attributeRouted(pairSettlements(auth, tr), payouts, { routers: new Set(), sellers: new Set([US]) }).every((e) => e.payTo === R), "Base: with no router configured nothing is re-attributed");
}

// --- Tempo: only transfers to known recipients, never self-transfers
{
  const logs = [
    { transactionHash: "0xA", logIndex: "0x0", blockNumber: "0x1", topics: [TRANSFER_TOPIC, T(A), T(B)], data: amt(0.005) },
    { transactionHash: "0xB", logIndex: "0x0", blockNumber: "0x1", topics: [TRANSFER_TOPIC, T(A), T(C)], data: amt(0.005) },
    { transactionHash: "0xC", logIndex: "0x0", blockNumber: "0x1", topics: [TRANSFER_TOPIC, T(B), T(B)], data: amt(0.005) },
  ];
  const ev = tempoEvents(logs, new Set([B]));
  ok(ev.length === 1 && ev[0].chain === "mpp" && ev[0].payTo === B, "Tempo: a transfer to a known MPP recipient counts; others and self-transfers do not");
}

// --- Directory from Bazaar items
{
  const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const d = bazaarDirectory([
    { resource: "https://seller.example/a", serviceName: "Seller", iconUrl: "https://seller.example/i.png", accepts: [{ network: "eip155:8453", asset: USDC, payTo: B.toUpperCase().replace("0X", "0x") }] },
    { resource: "https://seller.example/b", serviceName: "Seller", accepts: [{ network: "base", asset: USDC, payTo: B }] },
    { resource: "http://insecure.example/x", serviceName: "<script>x</script>", accepts: [{ network: "eip155:8453", asset: USDC, payTo: C }] },
    { resource: "https://other.example/x", accepts: [{ network: "eip155:137", asset: USDC, payTo: A }] },
  ]);
  const s = d.get(B);
  ok(s && s.name === "Seller" && s.icon === "https://seller.example/i.png" && s.origin === "https://seller.example" && s.endpoints.length === 2, "Bazaar: payTo lowercased, name, icon, origin and endpoints collected");
  ok(!d.get(C).name.includes("<") && d.get(C).origin === null, "Bazaar: markup stripped from names; an http resource is not an origin");
  ok(!d.has(A), "Bazaar: a non-Base accept is not a Base seller");
}

// --- Logo state: unknown until tried, then a hit or a remembered miss
{
  const lc = makeLogoCache({ fetchImpl: async () => { throw new Error("offline"); } });
  ok(lc.known("x402:0xabc") === null, "logo: an untried seller's logo state is unknown (no URL is published for it)");
  await lc.get("x402:0xabc", { origin: "https://seller.example" });
  ok(lc.known("x402:0xabc") === "miss", "logo: a seller with no usable icon is remembered as a miss (still no URL)");
}

// --- Private address guard for the logo fetcher
{
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) ok(isPrivateIp(ip), `logo guard refuses ${ip}`);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"]) ok(!isPrivateIp(ip), `logo guard allows ${ip}`);
}

// --- Store: dedupe, window, distinct buyers, prune
{
  let t = Date.now();
  const st = makeStore({ now: () => t });
  const seller = { key: "x402:" + B };
  const e = (i, payer, ts, usd = 0.01) => ({ chain: "x402", tx: "0x" + i, logIndex: 0, payer, payTo: B, amountUsd: usd, ts, seller });
  ok(st.add(e(1, A, t - 1000)) && !st.add(e(1, A, t - 1000)), "store: the same settlement is counted once");
  st.add(e(2, A, t - 2000)); st.add(e(3, C, t - 3000));
  st.add(e(4, C, t - 2 * 3600_000));
  const s = st.stats((k) => ({ key: k, name: "Seller" }));
  ok(s.x402.h1.payments === 3 && s.x402.h24.payments === 4, "store: 1h and 24h windows");
  ok(s.x402.h1.buyers === 2, "store: buyers are distinct payers");
  ok(s.mpp.h1.payments === 0 && s.all.h1.payments === 3, "store: scopes separate x402 and MPP");
  ok(st.recent().length === 3, "store: the replay buffer keeps only the last hour");
  const st2 = makeStore({ now: () => t });
  for (const [i, dt] of [[1, 100], [2, 500], [3, 300], [4, 50]]) st2.add(e(i + 10, A, t - dt * 1000));
  ok(st2.recent().map((x) => x.ts).every((ts, i, a) => i === 0 || a[i - 1] <= ts), "store: events arriving newest first are kept in time order");
  // Top sellers rank two ways: by dollars and by number of calls.
  const st3 = makeStore({ now: () => t });
  const big = { key: "x402:0x" + "b".repeat(40) }, many = { key: "x402:0x" + "c".repeat(40) };
  st3.add({ ...e(50, A, t - 1000, 5), seller: big, payTo: "0x" + "b".repeat(40) });
  for (let i = 0; i < 4; i++) st3.add({ ...e(60 + i, A, t - 2000 - i, 0.001), seller: many, payTo: "0x" + "c".repeat(40) });
  const s3 = st3.stats((k) => ({ key: k, name: k })).x402.h1;
  ok(s3.topSellers[0].key === big.key && s3.topSellersByCalls[0].key === many.key && s3.topSellersByCalls[0].payments === 4, "store: top sellers by dollars and by calls rank differently");
  const wide = { key: "x402:0x" + "d".repeat(40) };
  for (const [i, payer] of [A, C, "0x" + "e".repeat(40)].entries()) st3.add({ ...e(70 + i, payer, t - 3000 - i, 0.001), seller: wide, payTo: "0x" + "d".repeat(40) });
  const s4 = st3.stats((k) => ({ key: k, name: k })).x402.h1;
  const wideRow = s4.topSellersByBuyers.find((r) => r.key === wide.key);
  ok(wideRow?.buyers === 3 && s4.topSellersByCalls[0].key === many.key && s4.topSellersByCalls[0].buyers === 1, "store: a seller's payers count each payer once per seller");
  ok(JSON.stringify(s4.topSellersByBuyers.map((r) => r.key)) === JSON.stringify([big.key, many.key, wide.key]), "store: the payers board is ordered by what the counted payers paid, never by the count alone");
  // Snare 2.28.1 final (LOW): sixty minted payers at the floor, paid to a
  // seller's own address, do not outrank a seller with ten real buyers; the
  // count is still shown beside each row.
  {
    const st6 = makeStore({ now: () => t });
    const S = { key: "x402:0x" + "5".repeat(40) }, H = { key: "x402:0x" + "4".repeat(40) };
    for (let i = 0; i < 10; i++) st6.add({ ...e(500 + i, "0x" + String(i + 1).padStart(40, "a"), t - 1000 - i, 1), seller: H, payTo: "0x" + "4".repeat(40) });
    for (let i = 0; i < 60; i++) st6.add({ ...e(600 + i, "0x" + String(i + 1).padStart(40, "c"), t - 1000 - i, 0.001), seller: S, payTo: "0x" + "5".repeat(40) });
    const top = st6.stats((k) => ({ key: k })).x402.h1.topSellersByBuyers;
    ok(top[0]?.key === H.key && top[0].buyers === 10 && top[1]?.key === S.key && top[1].buyers === 60, `store: sixty payers at the floor rank below ten real buyers, their count shown (${JSON.stringify(top.map((r) => [r.key.slice(7, 11), r.buyers]))})`);
  }
  // Our own wallets are drawn and never a seller's buyer; a payer counts only
  // with at least BUYER_MIN_USD paid to that seller in the window.
  const ours = "0x" + "f".repeat(40);
  const st5 = makeStore({ now: () => t, internalPayers: new Set([ours]) });
  const sybil = { key: "x402:0x" + "5".repeat(40) }, real = { key: "x402:0x" + "4".repeat(40) };
  for (let i = 0; i < 30; i++) st5.add({ ...e(100 + i, "0x" + String(i + 1).padStart(40, "c"), t - 1000 - i, 0.000001), seller: sybil, payTo: "0x" + "5".repeat(40) });
  for (let i = 0; i < 3; i++) st5.add({ ...e(200 + i, "0x" + String(i + 1).padStart(40, "a"), t - 1000 - i, 1), seller: real, payTo: "0x" + "4".repeat(40) });
  for (let i = 0; i < 5; i++) st5.add({ ...e(300 + i, ours, t - 1000 - i, 1), seller: sybil, payTo: "0x" + "5".repeat(40) });
  // Small payments that add up past the floor count once.
  for (let i = 0; i < 4; i++) st5.add({ ...e(400 + i, A, t - 60_000 * (i + 1), 0.0003), seller: real, payTo: "0x" + "4".repeat(40) });
  const s5 = st5.stats((k) => ({ key: k, name: k })).x402.h1;
  const bySel = Object.fromEntries(s5.topSellersByBuyers.map((r) => [r.key, r.buyers]));
  ok(s5.topSellersByBuyers[0].key === real.key && bySel[real.key] === 4 && (bySel[sybil.key] || 0) === 0, `store: micro-payment payers and our own wallets are no seller's buyers (${JSON.stringify(bySel)})`);
  ok(st5.recent().filter((x) => x.payer === ours).length === 5 && s5.payments === 42, "control: our own payments are still drawn and counted as payments");
}

// --- HTTP surface, booted offline
{
  process.env.PORT = "0"; process.env.LIVE_OFFLINE = "1"; process.env.LIVE_POLL_KEEP_BATCHES = "2"; process.env.LIVE_POLL_HELLO_PER_MIN = "14"; process.env.GA_MEASUREMENT_ID = "G-TEST12345";
  const { server, onEvents } = await import("./server.js");
  await new Promise((r) => server.listening ? r() : server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  onEvents([{ chain: "x402", tx: "0xabc", logIndex: 1, block: 1, payer: A, payTo: "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0", amountUsd: 0.001, ts: Date.now() }]);
  onEvents([{ chain: "x402", tx: "0xdef", logIndex: 1, block: 1, payer: A, payTo: C, amountUsd: 0.001, ts: Date.now() }]);
  const page = await fetch(base + "/");
  const html = await page.text();
  ok(page.status === 200 && /script-src|default-src 'self'/.test(page.headers.get("content-security-policy") || "") && /app\.js\?v=[0-9a-f]{12}/.test(html), "page: served with a CSP and a versioned script");
  const health = await (await fetch(base + "/health")).json();
  ok(health.ok === true && health.events1h === 1, "health: one event, the unlisted Base payTo was not counted");
  const { onEvents: push } = await import("./server.js");
  push([{ chain: "x402", tx: "0xold", logIndex: 1, block: 1, payer: A, payTo: "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0", amountUsd: 0.001, ts: Date.now() - 600_000 }], { backfill: true });
  ok((await (await fetch(base + "/health")).json()).events1h === 2, "health: a backfilled payment joins the hour");
  const ctl = new AbortController();
  const es = await fetch(base + "/events", { signal: ctl.signal });
  const reader = es.body.getReader(); const { value } = await reader.read(); ctl.abort();
  const hello = JSON.parse(/data: (.*)\n/.exec(new TextDecoder().decode(value))[1]);
  const p = hello.payments.find((x) => x.tx === "0xabc");
  ok(p && p.seller.agent402 === true && p.seller.name === "Agent402" && p.txUrl === "https://basescan.org/tx/0xabc", "events: an Agent402 payment is marked and links to basescan");
  ok(/^0x[0-9a-f]{4}…[0-9a-f]{4}$/.test(p.payer), "events: the buyer is shortened");
  ok((await fetch(base + "/logo/v2/x402%3A" + "0".repeat(40))).status === 404 && (await fetch(base + "/logo/https%3A%2F%2Fevil.example")).status === 404, "logo: only a directory key is served, never an arbitrary URL");
  ok((await fetch(base + "/", { method: "POST" })).status === 405, "read-only: POST is refused");
  {
    // The value the hosted apex sends, read from its module, on every answer here.
    const { readFileSync } = await import("node:fs");
    const apex = /const HSTS = isHostedService\(\) \? "([^"]+)"/.exec(readFileSync(new URL("../../src/security-headers.js", import.meta.url), "utf8"))?.[1];
    const answers = await Promise.all(["/", "/embed", "/app.js", "/health", "/api/stats", "/api/poll", "/nope"].map((p) => fetch(base + p)));
    answers.push(await fetch(base + "/", { method: "POST" }));
    const vals = answers.map((r) => r.headers.get("strict-transport-security"));
    ok(apex && /max-age=\d{8}/.test(apex) && vals.every((v) => v === apex), `HSTS: every answer (page, asset, API, 404, 405) carries the apex's value (${JSON.stringify([...new Set(vals)])})`);
    ok(answers[0].headers.get("x-content-type-options") === "nosniff" && /frame-ancestors 'none'/.test(answers[0].headers.get("content-security-policy") || ""), "control: the page's other security headers are unchanged");
  }
  {
    const home = await fetch(base + "/"), emb = await fetch(base + "/embed");
    const hc = home.headers.get("content-security-policy") || "", ec = emb.headers.get("content-security-policy") || "";
    ok(/frame-ancestors 'none'/.test(hc), "the live page itself still refuses every framer");
    ok(emb.status === 200 && /frame-ancestors https:\/\/agent402\.tools https:\/\/www\.agent402\.tools(;|$)/.test(ec) && !/'none'/.test(ec.split("frame-ancestors")[1].split(";")[0]), "/embed may be framed by agent402.tools only");
    const html = await emb.text();
    ok(/<style id="embed">[\s\S]*header\.hero[\s\S]*display:none/.test(html) && /<canvas id="scene"/.test(html) && /id="latest"/.test(html), "/embed is the scene and the LATEST bar, nothing else shown");
    ok(!/frame-ancestors [^;]*\*/.test(ec), "no wildcard ancestor");
  }
  {
    const html = await (await fetch(base + "/")).text(), app = await (await fetch(base + "/app.js")).text();
    const toolbar = html.split('<div class="toolbar">')[1]?.split('<div class="field"')[0] || "";
    ok(/<button id="fs" type="button"/.test(toolbar), "full screen: the button sits in the stage toolbar (which /embed hides)");
    ok(/stage\.requestFullscreen \|\| stage\.webkitRequestFullscreen/.test(app) && /classList\.toggle\("is-full"/.test(app) && /\.stage\.is-full \{ position: fixed; inset: 0;/.test(html), "full screen: native fullscreen of the whole stage, with a fixed overlay where the browser has none");
  }
  {
    const home = await fetch(base + "/"), html = await home.text(), csp = home.headers.get("content-security-policy") || "";
    ok(/<script id="ga-config" type="application\/json">\{"id":"G-TEST12345"\}<\/script><script src="\/ga-loader\.js\?v=[0-9a-f]{12}"><\/script><\/head>/.test(html), "analytics: the id island and the versioned loader sit in the page head");
    ok(/script-src 'self' https:\/\/www\.googletagmanager\.com;/.test(csp) && /connect-src 'self' [^;]*google-analytics\.com[^;]* https:\/\/agent402\.tools(?:;|$)/.test(csp) && !/unsafe-inline'[^;]*script|script-src[^;]*unsafe/.test(csp) && /frame-ancestors 'none'/.test(csp), "analytics: CSP allows Google tag and collection hosts only, no inline script, still unframeable");
    const emb = await fetch(base + "/embed"), ehtml = await emb.text(), ecsp = emb.headers.get("content-security-policy") || "";
    ok(!/ga-config|ga-loader/.test(ehtml) && !/googletagmanager/.test(ecsp), "analytics: /embed carries no tag, so the homepage hero is not counted twice");
    const app = await fetch(base + "/app.js", { headers: { "accept-encoding": "gzip" } });
    ok(app.headers.get("content-encoding") === "gzip" && /accept-encoding/i.test(app.headers.get("vary") || "") && (await app.text()).length > 1000, "compression: app.js goes out gzipped when accepted, and varies on it");
    const st = await fetch(base + "/api/stats", { headers: { "accept-encoding": "gzip" } });
    ok(st.headers.get("content-encoding") === "gzip" && typeof (await st.json()) === "object", "compression: /api/stats is gzipped JSON");
    const loader = await fetch(base + "/ga-loader.js"), src = await loader.text();
    ok(loader.status === 200 && /javascript/.test(loader.headers.get("content-type")) && /https:\/\/agent402\.tools\/privacy/.test(src), "analytics: loader served, its privacy link points at agent402.tools");
  }
  {
    // Polling fallback: the opening hour, then only the batches after the cursor.
    const AG = "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0";
    const pay = (tx) => ({ chain: "x402", tx, logIndex: 1, block: 1, payer: A, payTo: AG, amountUsd: 0.001, ts: Date.now() });
    const poll = async (after) => { const r = await fetch(base + "/api/poll" + (after === undefined ? "" : `?after=${encodeURIComponent(after)}`), { headers: { "accept-encoding": "gzip" } }); return { r, d: await r.json() }; };
    const flushed = () => new Promise((r) => setTimeout(r, 1200));
    const first = await poll();
    ok(first.r.status === 200 && first.r.headers.get("cache-control") === "no-store" && first.r.headers.get("content-encoding") === "gzip", "poll: no-store, gzipped JSON");
    ok(first.d.hello === true && first.d.payments.some((x) => x.tx === "0xabc") && /^[0-9a-f]{8}\.\d+$/.test(first.d.cursor) && typeof first.d.stats === "object", "poll: without a cursor, the opening hour, stats and a cursor");
    await flushed();
    let cur = (await poll(first.d.cursor)).d.cursor;
    onEvents([pay("0xp1")]); await flushed();
    const next = await poll(cur);
    ok(!next.d.hello && next.d.payments.length === 1 && next.d.payments[0].tx === "0xp1" && next.d.cursor !== cur, "poll: with a cursor, only the batch sent after it");
    const again = await poll(next.d.cursor);
    ok(!again.d.hello && again.d.payments.length === 0 && again.d.cursor === next.d.cursor, "poll: nothing new, an empty list and the same cursor");
    const stale = next.d.cursor;
    for (const tx of ["0xp2", "0xp3", "0xp4"]) { onEvents([pay(tx)]); await flushed(); }
    const gap = await poll(stale);
    ok(gap.d.hello === true && ["0xp2", "0xp3", "0xp4"].every((tx) => gap.d.payments.some((x) => x.tx === tx)), "poll: a cursor older than the kept batches gets the hour again, never a gap");
    const [bootId, n] = gap.d.cursor.split(".");
    const other = (bootId[0] === "0" ? "1" : "0") + bootId.slice(1);
    ok((await poll(gap.d.cursor)).d.hello !== true && (await poll(`${other}.${n}`)).d.hello === true, "poll: another process's cursor gets the hour (restart or replica), a current one does not");
    for (const bad of ["x", "", `${bootId}.99999999`, `${bootId}.-1`, "<script>"]) ok((await poll(bad)).d.hello === true, `poll: cursor ${JSON.stringify(bad)} gets the hour`);
    ok((await fetch(base + "/api/poll", { method: "POST" })).status === 405, "poll: read-only");
    {
      // One address gets the whole hour a bounded number of times a minute;
      // a cursor poll is never refused, and another address is unaffected.
      const xff = (ip) => ({ headers: { "x-forwarded-for": ip } });
      const codes = [];
      for (let i = 0; i < 16; i++) codes.push((await fetch(base + "/api/poll", xff("203.0.113.9"))).status);
      ok(codes.slice(0, 14).every((c) => c === 200) && codes.slice(14).every((c) => c === 429), `poll: the 15th full-hour poll in a minute from one address is refused (${codes.join(",")})`);
      const cur = (await (await fetch(base + "/api/poll", xff("203.0.113.10"))).json()).cursor;
      ok((await fetch(base + `/api/poll?after=${cur}`, xff("203.0.113.9"))).status === 200, "poll: a cursor poll from that address still answers");
      const a1 = await (await fetch(base + "/api/poll", xff("203.0.113.11"))).arrayBuffer(), a2 = await (await fetch(base + "/api/poll", xff("203.0.113.12"))).arrayBuffer();
      ok(Buffer.from(a1).equals(Buffer.from(a2)), "poll: back-to-back full-hour answers are the same cached body");
    }
    const app = await (await fetch(base + "/app.js")).text();
    ok(/STREAM_WAIT_MS = 8000/.test(app) && /if \(!heard\) \{ es\.close\(\); poll\(""\); \}/.test(app) && /fetch\(`\/api\/poll\?after=/.test(app), "page: with no opening hour on the stream in 8 s, it closes the stream and polls");
    ok(/!seenIds\.has\(p\.id\)/.test(app), "page: a payment seen twice is taken once");
    ok(/function frame\(now\) \{\s*(\/\/[^\n]*\n\s*)*requestAnimationFrame\(frame\);/.test(app), "page: each frame asks for the next one first, so a draw that throws never stops the animation");
    ok(/k = Math\.max\(0, \(now - b\.t0\) \/ BURST_MS\)/.test(app), "page: a burst whose start is after the frame's timestamp draws at radius 6, never a negative radius");
    ok(/\$\("conn"\)\.textContent = link;/.test(app) && !/textContent = conn \|\|/.test(app), "page: the status label is the connection's state, not whether a payment arrived in the last 45 s");
  }
  server.close();
}

// --- Analytics consent on the live page: the main site's rule. Nothing is
// requested from Google before "Allow" where the visitor is asked first, and
// Global Privacy Control loads nothing and asks nothing.
{
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const src = readFileSync(new URL("./public/ga-loader.js", import.meta.url), "utf8");
  // `region`: the main site's consent-region answer ("no" asks nothing,
  // "yes" asks first, "fail" errors, "garbled" is unreadable).
  const run = ({ tz = "America/New_York", gpc = false, stored = null, region = "no", cookie = "" } = {}) => {
    const head = [], body = [], kept = new Map(stored ? [["a402-analytics-consent", stored]] : []);
    const reads = [], cookies = [];
    const choicesButton = { hidden: true, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } };
    class XMLHttpRequest {
      open(method, url) { reads.push(`${method} ${url}`); }
      send() {
        if (region === "fail") return this.onerror();
        this.status = 200;
        this.responseText = region === "garbled" ? "<html>" : JSON.stringify({ asksFirst: region === "yes", source: "country" });
        this.onload();
      }
    }
    const node = () => ({ style: {}, attrs: {}, kids: [], listeners: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.kids.push(c); }, addEventListener(t, f) { this.listeners[t] = f; }, remove() { const i = body.indexOf(this); if (i >= 0) body.splice(i, 1); } });
    const document = {
      getElementById: (id) => (id === "ga-config" ? { textContent: JSON.stringify({ id: "G-TEST12345" }) } : null),
      createElement: () => node(), createTextNode: (t) => ({ t }),
      head: { appendChild: (c) => head.push(c) }, body: { appendChild: (c) => body.push(c) }, addEventListener() {},
      readyState: "complete", querySelectorAll: (sel) => (sel === "[data-analytics-choices]" ? [choicesButton] : []),
      get cookie() { return cookie; }, set cookie(v) { cookies.push(v); },
    };
    const ctx = {
      document, location: { pathname: "/", search: "", origin: "https://live.example.test", hostname: "live.example.test" }, URLSearchParams, XMLHttpRequest,
      navigator: { globalPrivacyControl: gpc }, localStorage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) },
      Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: tz }) }) }, Date,
    };
    ctx.window = ctx;
    vm.runInNewContext(src, ctx);
    const strip = body[0];
    const button = (v, bar = body[body.length - 1]) => { const find = (n) => n?.attrs?.["data-consent"] === v ? n : (n?.kids || []).map(find).find(Boolean); return find(bar); };
    return { tags: () => head.filter((h) => /googletagmanager/.test(h.src || "")).length, sent: () => (ctx.dataLayer || []).length, strip, button, kept, reads, cookies, body, choicesButton, ctx };
  };
  const eu = run({ tz: "Europe/Berlin" });
  ok(eu.strip && eu.tags() === 0 && eu.sent() === 0, "consent: a European visitor is asked and nothing is requested from or queued for Google before a choice");
  eu.button("denied").listeners.click();
  ok(eu.tags() === 0 && eu.sent() === 0 && eu.kept.get("a402-analytics-consent") === "denied", "consent: No thanks keeps the tag unloaded and stores the answer");
  const eu2 = run({ tz: "Asia/Nicosia" });
  ok(eu2.strip && eu2.tags() === 0, "consent: an EU zone outside Europe/ (Cyprus) is asked first");
  eu2.button("granted").listeners.click();
  ok(eu2.tags() === 1 && eu2.sent() > 0, "consent: Allow loads the tag once");
  const none = run({ tz: "" });
  ok(none.strip && none.tags() === 0, "consent: no time zone at all asks first");
  const gpcEu = run({ tz: "Europe/Paris", gpc: true }), gpcUs = run({ gpc: true, stored: "granted" });
  ok(!gpcEu.strip && gpcEu.tags() === 0 && !gpcUs.strip && gpcUs.tags() === 0, "consent: Global Privacy Control loads nothing and asks nothing, even over a stored Allow");
  const us = run();
  ok(!us.strip && us.tags() === 1 && us.reads.join() === "GET https://agent402.tools/api/consent-region", "control: a visitor outside the asked-first zones whose country is not asked first loads the tag with no strip");
  ok(eu.reads.length === 0, "consent: a European time zone asks without reading the country");
  // The time zone is not European: the main site's country read decides, and
  // any answer that is not a clear "not asked first" asks.
  for (const region of ["yes", "fail", "garbled"]) {
    const r = run({ region });
    ok(r.strip && r.tags() === 0 && r.sent() === 0 && r.reads.length === 1, `consent: a non-European time zone whose country read says ${region} is asked first and nothing loads`);
  }
  // "analytics choices" in the footer reopens the strip, and No thanks after
  // an Allow withdraws the way the main site does.
  ok(us.choicesButton.hidden === false && run({ gpc: true }).choicesButton.hidden === true, "choices: the footer's analytics choices button shows, and stays hidden under Global Privacy Control");
  const g = run({ stored: "granted", cookie: "_ga=GA1.1.1; _ga_TEST12345=GS1; other=1" });
  ok(g.tags() === 1 && g.body.length === 0, "choices: a granted visitor sees no strip until asked");
  g.choicesButton.listeners.click();
  const reopened = g.body[g.body.length - 1];
  const find = (n, pred) => (pred(n) ? n : (n?.kids || []).map((k) => find(k, pred)).find(Boolean));
  ok(reopened && g.button("granted").attrs["aria-pressed"] === "true" && find(reopened, (n) => n?.attrs && "data-consent-close" in n.attrs), "choices: the strip reopens with the stored answer marked and a Close");
  g.button("denied").listeners.click();
  const updates = Array.from(g.ctx.dataLayer || []).filter((a) => a[0] === "consent" && a[1] === "update").map((a) => a[2].analytics_storage);
  ok(g.kept.get("a402-analytics-consent") === "denied" && g.ctx["ga-disable-G-TEST12345"] === true && updates.at(-1) === "denied"
    && ["_ga", "_ga_TEST12345"].every((n) => g.cookies.some((c) => c.startsWith(`${n}=;`) && /expires=Thu, 01 Jan 1970/.test(c))) && !g.cookies.some((c) => c.startsWith("other=")),
    "choices: No thanks after an Allow sets Google's disable switch, denies storage and removes the measurement cookies only");
  g.choicesButton.listeners.click();
  g.button("granted").listeners.click();
  ok(g.ctx["ga-disable-G-TEST12345"] === false && g.tags() === 1, "choices: a later Allow clears the switch without loading the tag twice");
  ok(run({ tz: "Europe/Rome", stored: "granted" }).tags() === 1 && run({ stored: "denied" }).tags() === 0, "control: a stored choice is read in either direction");
}

// The footer's analytics choices button keeps a visible keyboard focus ring:
// no inline style resets it, and the page's style draws the ring.
{
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("./public/index.html", import.meta.url), "utf8");
  const button = /<button[^>]*data-analytics-choices[^>]*>/.exec(html)?.[0] || "";
  ok(button && !/\bstyle=/.test(button) && /class="choices"/.test(button)
    && /footer \.choices:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)[^}]*outline-offset:\s*2px/.test(html),
    `the analytics choices button shows a focus ring on keyboard focus (${button})`);
  // "all: unset" on the button also unsets the hidden attribute's display:
  // none, so the page's style hides a hidden button itself (the Global Privacy
  // Control case leaves the attribute set). The rule is read from the page's
  // stylesheet: a [hidden] rule on the button whose display is none, at least
  // as specific as the rule that unsets it.
  const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1].replace(/\/\*[\s\S]*?\*\//g, "")).join("\n");
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ selectors: m[1].split(",").map((x) => x.trim()), body: m[2] }));
  const unsets = rules.filter((r) => r.selectors.includes("footer .choices") && /(?:^|;)\s*all:\s*unset/.test(r.body));
  const hides = rules.filter((r) => r.selectors.some((x) => /^(?:footer \.choices\[hidden\]|footer \.choices\[data-analytics-choices\]\[hidden\]|\[data-analytics-choices\]\[hidden\])$/.test(x))
    && /(?:^|;)\s*display:\s*none\s*(?:!important\s*)?(?:;|$)/.test(r.body.trim()));
  ok(button.includes(" hidden") && unsets.length === 1 && hides.length >= 1,
    `the hidden analytics choices button is not displayed: the stylesheet sets display none on it while hidden (${hides.length} rule(s))`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
