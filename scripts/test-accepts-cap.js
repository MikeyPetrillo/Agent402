#!/usr/bin/env node
// Every route's 402 holds at most MAX_ACCEPTS_PER_402 accepts, and `upto` is
// offered only where the settled amount can be lower than the signed one.
//
// Coinbase's x402 validator (the check the Bazaar listing runs,
// scripts/bazaar-validate.js) refuses a 402 whose `accepts` list holds more
// than 16 items: "payment-required OpenAPI validation failed: accepts:
// maximum number of items is 16". Production offered 17 on most routes (11 EVM
// exact, upto on Base, Solana, Stellar, Algorand and two Gateway batched), so
// the upto accept leaves the fixed-price routes, where its ceiling equals the
// price and bought nothing, and the builder holds every list to the cap.
//
//   1. Offline, over every kit definition and the packs: production's rail
//      set (a fixed-price route offers 16, no upto, both Gateway accepts) and
//      the widest set this build can make (every EVM rail and BNB Chain, upto
//      and Gateway and the channel on every EVM rail): no list over the cap.
//   2. offersUpto: a route priced per request, a route that settles what its
//      run spent, an unread-share route and the /v1 chat wires keep upto
//      (controls); a fixed-price route does not.
//   3. A paid-mode boot with production's rails against local stubs: every
//      route /api/pricing lists answers an unpaid 402 of at most 16 accepts,
//      and the named routes read the expected counts.
//
//   node scripts/test-accepts-cap.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";

const stellarSdk = await import("@stellar/stellar-sdk");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const { acceptsForItem, offersUpto, MAX_ACCEPTS_PER_402, isIdentityBoundRoute } = await import("../src/payments.js");
const { RAILS } = await import("../src/rails.js");
const { isLongRunningSlug } = await import("../src/composite-spend-guard.js");
const { buildSkillTools } = await import("../src/tools/skill-runner.js");

ok(MAX_ACCEPTS_PER_402 === 16, `the cap is the validator's 16 (${MAX_ACCEPTS_PER_402})`);

// ---- 1. offline, every definition the kits export ---------------------------
const tools = new Map();
for (const file of (await readdir(new URL("../src/tools/", import.meta.url))).filter((f) => f.endsWith(".js") && !/-worker\.js$/.test(f)).sort()) {
  const mod = await import(new URL(`../src/tools/${file}`, import.meta.url));
  for (const v of Object.values(mod)) if (Array.isArray(v)) for (const t of v) if (t && typeof t === "object" && typeof t.slug === "string" && typeof t.route === "string" && !tools.has(t.slug)) tools.set(t.slug, t);
}
const catalog = Object.fromEntries([...tools.values()].map((t) => [t.route, t]));
for (const d of buildSkillTools({ getCatalog: () => catalog })) if (!tools.has(d.slug)) tools.set(d.slug, d);
// The flags server.js sets on every catalog definition before it is served.
const served = (def) => ({ ...def, ...(isLongRunningSlug(def.slug) ? { longRunning: true } : {}), ...(isIdentityBoundRoute(def) ? { identityBound: true } : {}) });
const defs = [...tools.values()].map(served);
ok(defs.length >= 400, `the kits export the catalog (${defs.length} definitions)`);

const BASE = "eip155:8453", ARC = "eip155:5042", BNB = "eip155:56";
const SOL = RAILS.find((r) => r.caip2.startsWith("solana:")).caip2;
const XLM = RAILS.find((r) => r.caip2.startsWith("stellar:")).caip2;
const ALGO = RAILS.find((r) => r.caip2.startsWith("algorand:")).caip2;
const EVM = RAILS.filter((r) => r.caip2.startsWith("eip155:")).map((r) => r.caip2);
const kind = { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x" + "be".repeat(20), maxTimeoutSeconds: 604800 };
const wallets = { walletAddress: "0x" + "ab".repeat(20), solanaWallet: "So1ana1111111111111111111111111111111111111", stellarWallet: "G" + "A".repeat(55), algorandWallet: "A".repeat(58) };
const prodRails = { ...wallets, evmCaip2: EVM, svmCaip2: [SOL], stellarCaip2: [XLM], avmCaip2: [ALGO], uptoCaip2: [BASE], gatewayKinds: new Map([[BASE, kind], [ARC, kind]]) };
const widest = { ...wallets, evmCaip2: [...EVM, BNB], svmCaip2: [SOL], stellarCaip2: [XLM], avmCaip2: [ALGO], uptoCaip2: [...EVM, BNB], gatewayKinds: new Map([...EVM, BNB].map((c) => [c, kind])), batchCaip2: [...EVM, BNB] };
ok(EVM.length === 11, `production's EVM rail set has 11 chains (${EVM.length})`);

const label = (a) => `${a.scheme}${a.extra?.name === "GatewayWalletBatched" ? "(gateway)" : ""}@${a.network}`;
for (const [name, rails] of [["production's rails", prodRails], ["the widest rail set", widest]]) {
  const over = defs.map((d) => [d.slug, acceptsForItem(d, rails).length]).filter(([, n]) => n > MAX_ACCEPTS_PER_402);
  ok(over.length === 0, `${name}: no route offers more than ${MAX_ACCEPTS_PER_402} accepts${over.length ? ` (${over.slice(0, 8).map(([s, n]) => `${s}=${n}`).join(", ")})` : ""}`);
}
// The control: without the cap the widest set really is over it.
{
  const qr = defs.find((d) => d.slug === "qr");
  const uncapped = 2 * (EVM.length + 1) + 3 + (EVM.length + 1) + (EVM.length + 1);
  ok(qr && uncapped > MAX_ACCEPTS_PER_402 && acceptsForItem({ ...qr, chargesActualSpend: false }, widest).length === MAX_ACCEPTS_PER_402, `control: the widest set would build ${uncapped} for a fixed route and is held to ${MAX_ACCEPTS_PER_402}`);
}

// Production's rails, route by route.
{
  const qr = acceptsForItem(defs.find((d) => d.slug === "qr"), prodRails);
  ok(qr.length === 16 && !qr.some((a) => a.scheme === "upto"), `a fixed-price route offers 16 accepts and no upto (${qr.length}: ${qr.map(label).join(" ")})`);
  ok(qr.filter((a) => a.extra?.name === "GatewayWalletBatched").length === 2, "and keeps both Gateway batched accepts");
  ok([SOL, XLM, ALGO].every((n) => qr.some((a) => a.network === n)), "and every non-EVM rail");
  const chat = acceptsForItem(defs.find((d) => d.slug === "v1-chat"), prodRails);
  ok(chat.length === 16 && chat.some((a) => a.scheme === "upto" && a.network === BASE), `a /v1 chat route keeps upto on Base within 16 (${chat.length}: ${chat.map(label).join(" ")})`);
  ok(chat.filter((a) => a.extra?.name === "GatewayWalletBatched").length === 2, "and keeps both Gateway batched accepts (Base and Arc)");
  ok(!chat.some((a) => a.scheme === "exact" && a.network === "eip155:10" && !a.extra?.verifyingContract), "and gives up OP Mainnet's plain exact accept first (CAP_DROP_FIRST, the owner's choice)");
  ok(qr.some((a) => a.scheme === "exact" && a.network === "eip155:10"), "control: a fixed-price route at 16 keeps OP Mainnet");
  // The Lightning entry is added AFTER the paywall builds its list
  // (src/x402-lnbtc.js); the final header is held to the cap too.
  {
    const { capAccepts } = await import("../src/accepts-cap.js");
    const ln = { scheme: "exact", network: "lnbtc:000000000019d6689c085ae165831e93" };
    const withLn = capAccepts([...qr, ln]);
    ok(withLn.length === 16 && withLn.some((a) => a.network === ln.network) && !withLn.some((a) => a.network === "eip155:10" && !a.extra?.verifyingContract), `a 16-accept route plus the Lightning entry stays at 16, keeps Lightning and gives up OP Mainnet's plain accept (${withLn.length})`);
    const lnSrc = readFileSync(new URL("../src/x402-lnbtc.js", import.meta.url), "utf8");
    ok(/capAccepts\(\[\.\.\.pr\.accepts, offer\.__lnbtcAccept\]\)/.test(lnSrc), "src/x402-lnbtc.js caps the list after adding its entry");
  }
  const fixedWithUpto = defs.filter((d) => !offersUpto(d) && acceptsForItem(d, prodRails).some((a) => a.scheme === "upto")).map((d) => d.slug);
  ok(fixedWithUpto.length === 0, `no fixed-price route offers upto (${fixedWithUpto.slice(0, 8).join(", ")})`);
}

// ---- 2. who keeps upto ------------------------------------------------------
{
  const keep = (slug, why) => {
    const d = defs.find((x) => x.slug === slug);
    ok(d && offersUpto(d) && acceptsForItem(d, prodRails).some((a) => a.scheme === "upto"), `${slug} keeps upto (${why})`);
  };
  keep("v1-chat-metered", "priced per request: quote");
  keep("v1-chat", "price by model: tierQuote");
  keep("v1-chat-auto", "its handler names the metered amount");
  keep("v1-chat-grounded", "its handler names the metered amount");
  keep("v1-chat-auto-messages", "its handler names the metered amount");
  keep("v1-chat-auto-responses", "its handler names the metered amount");
  keep("v1-chat-auto-gemini", "its handler names the metered amount");
  keep("image-describe", "priced per request: quote");
  keep("onchain-sql", "an unread share is charged less");
  keep("onchain-sql-v2", "an unread share is charged less");
  keep("funding-screener", "an unread share is charged less");
  // chargesActualSpend, as decide-execute declares it (built only with the
  // decide service configured; the boot below reads the live route).
  const exec = { slug: "decide-execute", route: "POST /api/decide/execute", price: "$0.002", chargesActualSpend: true, quote: () => 0.01, uptoQuote: () => 0.05, onlyNetworks: [BASE] };
  const ea = acceptsForItem(exec, prodRails);
  ok(offersUpto(exec) && ea[0]?.scheme === "upto", `a route that settles its spend keeps upto, listed first (${ea.map(label).join(" ")})`);
  ok(offersUpto({ slug: "x", chargesActualSpend: true }), "chargesActualSpend alone keeps upto");
  // The media meter's routes follow METERED_MEDIA, read per build.
  const embed = defs.find((d) => d.slug === "embed");
  const prior = process.env.METERED_MEDIA;
  process.env.METERED_MEDIA = "on";
  const on = offersUpto(embed);
  process.env.METERED_MEDIA = "";
  const off = offersUpto(embed);
  if (prior === undefined) delete process.env.METERED_MEDIA; else process.env.METERED_MEDIA = prior;
  ok(on === true && off === false, `a media meter route offers upto only while METERED_MEDIA is on (on=${on}, off=${off})`);
  for (const slug of ["qr", "whois", "v1-embeddings", "v1-images", "uuid"]) {
    const d = defs.find((x) => x.slug === slug);
    ok(d && !offersUpto(d), `${slug} (fixed price) does not offer upto`);
  }
}

// ---- 2b. a tail cut needs a decision ----------------------------------------
// The cap gives up CAP_DROP_FIRST first; anything it cuts past that (the
// tail) is a payment option some routes' 402 silently lacks. With the
// switches production sets (the Base channel accept, X402_BATCH_SETTLEMENT_
// NETWORKS=eip155:8453; CASHCAT; the x402 lnbtc entry on GET routes), every
// tail cut must be named in ACCEPTED_TAIL_CUTS (src/accepts-cap.js), and the
// report the paywall logs and serves (summarizeCapDrops) must say so.
{
  const { announcedAcceptsForItem } = await import("../src/payments.js");
  const { summarizeCapDrops, ACCEPTED_TAIL_CUTS, CAP_DROP_FIRST, capAccepts } = await import("../src/accepts-cap.js");
  const { setCashcatAccept, isCashcatOption } = await import("../src/cashcat-accept.js");
  const { lightningOfferRefusal } = await import("../src/lightning-rail.js");
  const { hasLastingEffect } = await import("../src/hangup-forgiveness.js");
  const { LNBTC_MAINNET } = await import("../src/x402-lnbtc.js");
  const LN = { scheme: "exact", network: LNBTC_MAINNET };
  const priceUsd = (d) => Number(String(d.price ?? "").replace(/[^0-9.]/g, "")) || 0;
  const lnbtcFor = (d) => typeof d.route === "string" && d.route.startsWith("GET ") && typeof d.quote !== "function" && priceUsd(d) > 0
    && !lightningOfferRefusal({ priceUsd: priceUsd(d), slug: d.slug, identityBound: !!d.identityBound, longRunning: !!d.longRunning, lastingEffect: hasLastingEffect(d.slug), paysThirdParty: !!d.paysThirdPartySeller }, { path: d.route.slice(4) });
  const reportFor = (rails, { lnbtc, acceptedTail } = {}) => summarizeCapDrops(defs.map((d) => {
    const ln = lnbtc && lnbtcFor(d);
    const announced = announcedAcceptsForItem(d, rails);
    return { route: d.route, announced: ln ? [...announced, LN] : announced, offered: ln ? capAccepts([...acceptsForItem(d, rails), LN]) : acceptsForItem(d, rails) };
  }), { isCashcat: isCashcatOption, ...(acceptedTail ? { acceptedTail } : {}) });
  setCashcatAccept({ quoter: { kick() {} }, treasury: wallets.walletAddress });
  try {
    const channelOn = { ...prodRails, batchCaip2: [BASE] };
    const prod = reportFor(channelOn, { lnbtc: true });
    const unaccepted = prod.tail.filter((r) => !r.accepted).map((r) => `${r.key} (${r.routes} routes)`);
    ok(unaccepted.length === 0, `production's switches: every accept the cap cuts past CAP_DROP_FIRST is named in ACCEPTED_TAIL_CUTS${unaccepted.length ? ` (cut and not accepted: ${unaccepted.join(", ")})` : ""}`);
    ok(prod.status === (prod.tail.length ? "tail-cut" : prod.byOrder.length ? "by-order" : "none"), `the report's word follows what it cut (${prod.status})`);
    ok(prod.byOrder.some((r) => r.key === `${CAP_DROP_FIRST[0].scheme}@${CAP_DROP_FIRST[0].network}`) && prod.networksCut.has(CAP_DROP_FIRST[0].network), `OP Mainnet's plain accept is cut by order, and its network is reported lost on ${prod.networksCut.get(CAP_DROP_FIRST[0].network) || 0} routes`);
    // The control: the same switches with no accepted tail cuts fail the
    // guard (today: CASHCAT and the lnbtc entry), so the list above is what
    // passes it, and one line there is the owner's decision.
    const strict = reportFor(channelOn, { lnbtc: true, acceptedTail: [] });
    ok(strict.tail.length > 0 && strict.tail.every((r) => !r.accepted), `control: with ACCEPTED_TAIL_CUTS empty the Base channel's tail cut fails the guard (${strict.tail.map((r) => r.key).join(", ")})`);
    ok(strict.tail.every((r) => ACCEPTED_TAIL_CUTS.includes(r.key)), "and every accept it cuts is one ACCEPTED_TAIL_CUTS names (no broader exemption)");
    // Without the channel, lnbtc and CASHCAT (the switches before 12-11),
    // nothing is cut past the order: the tail cuts above are theirs.
    setCashcatAccept(null);
    const before = reportFor(prodRails, { lnbtc: false, acceptedTail: [] });
    ok(before.tail.length === 0, `control: without the channel, CASHCAT and lnbtc nothing is cut past CAP_DROP_FIRST (${before.status}${before.tail.length ? `: ${before.tail.map((r) => `${r.key} x${r.routes}`).join(", ")}` : ""})`);
    console.log(`# production report: ${JSON.stringify({ status: prod.status, routes: prod.routes, routesCut: prod.routesCut, byOrder: prod.byOrder, tail: prod.tail })}`);
    const id = defs.find((d) => d.identityBound);
    ok(id && !prod.routeNetworksCut.has(id.route), `an identity-bound route (${id?.slug}) keeps OP Mainnet: its list is under the cap`);
  } finally {
    setCashcatAccept(null);
  }
}

// ---- 3. a paid-mode boot with production's rails ---------------------------
const FAC = "0x000000000000000000000000000000000000bEEF";
const CIRCLE_USDC = { [BASE]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", [ARC]: "0x3600000000000000000000000000000000000000" };
const exact = (network, extra) => ({ x402Version: 2, scheme: "exact", network, ...(extra ? { extra } : {}) });
const SUPPORTED = {
  "/supported": [
    ...RAILS.filter((r) => r.chainId && r.caip2 !== ARC).map((r) => exact(r.caip2)),
    { x402Version: 2, scheme: "upto", network: BASE, extra: { facilitatorAddress: FAC } },
    exact(SOL, { feePayer: "FAC42xNoVBZctsRJqwNcRZnXCwmGZvfHcZLD7hQPXuwu" }),
  ],
  "/stellar/supported": [exact(XLM, { areFeesSponsored: true })],
  "/avm/supported": [exact(ALGO, { feePayer: "A".repeat(58) })],
  "/up/api.circle.com/v1/facilitator/x402/supported": [{ ...exact(ARC, { name: "USDC", version: "2" }), asset: CIRCLE_USDC[ARC] }],
  "/up/gateway-api.circle.com/v1/x402/supported": [BASE, ARC].map((n) => exact(n, { name: "GatewayWalletBatched", version: "1", verifyingContract: FAC, minValiditySeconds: 604800, assets: [{ symbol: "USDC", address: CIRCLE_USDC[n], decimals: 6 }] })),
};
const stub = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const kinds = SUPPORTED[req.url.split("?")[0]];
    res.writeHead(kinds ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(kinds ? { x402Version: 2, kinds, extensions: [], signers: {} } : {}));
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${stub.address().port}`;
const decideStub = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(503); res.end(); }); });
await new Promise((r) => decideStub.listen(0, "127.0.0.1", r));

let srv = null;
try {
  srv = await bootServer({
    stores: "accepts-cap",
    timeoutMs: 90_000,
    env: {
      FREE_MODE: "", NODE_ENV: "test", NETWORK: "base", BASE_URL: "https://agent402.tools",
      PAYMENT_NETWORKS: "base,polygon,arbitrum,monad,avalanche,sei,optimism,robinhood,celo,ink,arc,solana,stellar,algorand",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD",
      SOLANA_WALLET_ADDRESS: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      STELLAR_WALLET_ADDRESS: stellarSdk.Keypair.random().publicKey(),
      ALGORAND_WALLET_ADDRESS: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      FACILITATOR_URL: F, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "",
      PAYAI_FACILITATOR_URL: F, INK_FACILITATOR_URL: F, MONAD_FACILITATOR_URL: F, ROBINHOOD_FACILITATOR_URL: F, ALGORAND_FACILITATOR_URL: `${F}/avm`,
      CELO_FACILITATOR_URL: F, CELO_FACILITATOR_KEY: "stub-key", SOLVADOR_FACILITATOR_URL: F, SOLVADOR_KEY: "stub-key", STELLAR_FACILITATOR_URL: `${F}/stellar`, STELLAR_FACILITATOR_KEY: "stub-key", STELLAR_HORIZON_URL: `${F}/horizon`, STELLAR_HORIZON_URLS: `${F}/horizon`, STELLAR_FALLBACK_FACILITATOR_URL: "", STELLAR_FALLBACK_FACILITATOR_KEY: "",
      X402_UPTO_NETWORKS: BASE, GATEWAY_NANOPAYMENTS: "on", CIRCLE_FACILITATOR_API_KEY: "stub-key",
      UPSTREAM_STUB_HOSTS: "api.circle.com,gateway-api.circle.com", UPSTREAM_STUB_URL: F, NETWORK_PRICE_PREMIUMS: "", NETWORK_PRICE_FLOORS: "",
      // Key-gated routes mount with placeholders (only the unpaid 402 is read).
      OPENROUTER_API_KEY: "placeholder", X_BEARER_TOKEN: "placeholder", TYPESAFE_API_KEY: "placeholder", BRAVE_API_KEY: "placeholder", OPENROUTER_TTS_ENABLED: "true",
      DECIDE_SERVICE_URL: `http://127.0.0.1:${decideStub.address().port}`, DECIDE_INTERNAL_TOKEN: "accepts-cap-token-0123456789abcdef",
      FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true",
    },
  });
} catch (e) {
  ok(false, `the paid-mode server boots (${String(e?.message || e).slice(-800)})`);
}

const acceptsOn = async (method, path) => {
  const r = await fetch(`${srv.url}${path}`, method === "POST" ? { method, headers: { "content-type": "application/json" }, body: "{}" } : {});
  await r.arrayBuffer().catch(() => null);
  const hdr = r.headers.get("payment-required");
  if (!hdr) return { status: r.status, accepts: null };
  try { return { status: r.status, accepts: JSON.parse(Buffer.from(hdr, "base64").toString("utf8")).accepts || [] }; } catch { return { status: r.status, accepts: null }; }
};

if (srv) {
  try {
    const named = [
      ["GET", "/api/qr?data=x", 16, false],
      ["GET", "/api/whois?domain=example.com", 16, false],
      ["GET", "/api/screenshot?url=https://example.com", 16, false],
      ["POST", "/v1/chat/completions", 16, true],
      // Sold on upto alone (a multi-page run is settled for the pages read).
      ["POST", "/api/room-types-batch", null, true],
      ["POST", "/api/decide/execute", null, true],
    ];
    for (const [method, path, want, upto] of named) {
      const { status, accepts } = await acceptsOn(method, path);
      const n = accepts?.length ?? 0;
      const hasUpto = !!accepts?.some((a) => a.scheme === "upto");
      ok(status === 402 && n > 0 && n <= MAX_ACCEPTS_PER_402 && (want === null || n === want) && hasUpto === upto,
        `${method} ${path.split("?")[0]}: ${n} accepts, upto ${hasUpto ? "offered" : "not offered"} (${(accepts || []).map(label).join(" ")})`);
    }
    // Every route the server lists.
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const routes = (pricing.endpoints || pricing.tools || Object.values(pricing).find(Array.isArray) || []).filter((t) => t.path && t.method);
    ok(routes.length >= 400, `/api/pricing lists the catalog (${routes.length})`);
    const over = [], read = [], fixedUpto = [];
    let i = 0;
    await Promise.all(Array.from({ length: 12 }, async () => {
      while (i < routes.length) {
        const t = routes[i++];
        const path = t.path.replace(/:[a-zA-Z_]+/g, "x");
        const { accepts } = await acceptsOn(t.method, path).catch(() => ({ accepts: null }));
        if (!accepts) continue;
        read.push(t.slug);
        if (accepts.length > MAX_ACCEPTS_PER_402) over.push(`${t.slug}=${accepts.length}`);
        if (accepts.some((a) => a.scheme === "upto") && !t.quoted && !/^v1-chat|^embed|^transcribe|^v1-audio-transcriptions|^tts|^onchain-sql$|^onchain-sql-v2$|^funding-screener$|^decide-execute$|^room-types-batch$|^image-describe$|^site-crawl-large$/.test(t.slug)) fixedUpto.push(t.slug);
      }
    }));
    ok(read.length >= 400, `read ${read.length} unpaid 402s`);
    ok(over.length === 0, `every 402 holds at most ${MAX_ACCEPTS_PER_402} accepts${over.length ? ` (${over.slice(0, 10).join(", ")})` : ""}`);
    ok(fixedUpto.length === 0, `no fixed-price route's 402 offers upto${fixedUpto.length ? ` (${fixedUpto.slice(0, 10).join(", ")})` : ""}`);

    // What the cap removes is said, not silent: here the upto routes (17
    // before the cap) give up OP Mainnet's plain accept by the order, and
    // nothing past it.
    const line = (srv.log().match(/Accepting USDC on: [^\n]*/) || [""])[0];
    ok(/ - cap-dropped: optimism exact \(\d+ of \d+ routes, by order\)$/.test(line), `the boot line names what the cap drops (${line.slice(-120)})`);
    const gs = await (await fetch(`${srv.url}/api/gateway-status`)).json();
    ok(gs.capDropped?.status === "by-order" && Object.keys(gs.capDropped).length === 1 && typeof gs.legend?.["by-order"] === "string", `/api/gateway-status capDropped reads by-order, one word publicly, with its legend line (${JSON.stringify(gs.capDropped)})`);
    const wk = await (await fetch(`${srv.url}/.well-known/x402`)).json();
    const block = wk.payment?.x402?.capDropped;
    ok(JSON.stringify(block?.networks) === JSON.stringify(["optimism"]) && block.options.some((o) => o.option === "exact@eip155:10" && o.cut === "by-order") && wk.payment.x402.networks.includes("optimism"), `/.well-known/x402 marks optimism as cap-dropped beside its network list (${JSON.stringify(block)})`);
    ok(JSON.stringify(pricing.payment?.capDroppedNetworks) === JSON.stringify(["optimism"]) && typeof pricing.payment?.capDroppedNote === "string", "/api/pricing payment marks it too");
    const llms = await (await fetch(`${srv.url}/llms.txt`)).text();
    ok(/on routes whose list is longer optimism is left out of the 402/.test(llms), "/llms.txt says so under its settlement chains");
    const chat = await acceptsOn("POST", "/v1/chat/completions");
    const qr = await acceptsOn("GET", "/api/qr?data=x");
    ok(!chat.accepts.some((a) => a.network === "eip155:10") && qr.accepts.some((a) => a.network === "eip155:10"), "and the 402s agree: the chat route's lacks eip155:10, the qr route's (16, under the cap) carries it");
    const rows = (await (await fetch(`${srv.url}/api/index/tools?q=chat&limit=200`)).json().catch(() => ({})));
    const list = Object.values(rows).find(Array.isArray) || [];
    const chatRow = list.find((r) => r.ours && r.route === "/v1/chat/completions");
    if (chatRow) ok(!chatRow.networks.includes("optimism"), "the index row for a cut route leaves optimism out of its networks");
  } finally {
    try { srv.child.kill("SIGKILL"); } catch { /* gone */ }
  }
}
stub.close(); decideStub.close();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
