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
ok(EVM.length === 8 && !["eip155:10", "eip155:1329", "eip155:43114"].some((c) => EVM.includes(c)), `production's EVM rail set has 8 chains, none of the removed three (${EVM.length})`);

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
  ok(qr.length === 13 && !qr.some((a) => a.scheme === "upto"), `a fixed-price route offers 13 accepts and no upto (${qr.length}: ${qr.map(label).join(" ")})`);
  ok(qr.filter((a) => a.extra?.name === "GatewayWalletBatched").length === 2, "and keeps both Gateway batched accepts");
  ok([SOL, XLM, ALGO].every((n) => qr.some((a) => a.network === n)), "and every non-EVM rail");
  const chat = acceptsForItem(defs.find((d) => d.slug === "v1-chat"), prodRails);
  ok(chat.length === 14 && chat.some((a) => a.scheme === "upto" && a.network === BASE), `a /v1 chat route keeps upto on Base (${chat.length}: ${chat.map(label).join(" ")})`);
  ok(chat.filter((a) => a.extra?.name === "GatewayWalletBatched").length === 2, "and keeps both Gateway batched accepts (Base and Arc)");
  // The drop order: a list over the cap gives up a named accept first, then
  // cuts the tail. Its entries, in order: the Base channel (2026-12-14: a
  // route with upto, the channel, CASHCAT and the Lightning entry announces
  // 17, and the channel gives way while Base's exact and upto accepts stay),
  // then the Gateway batched accept on Arc (BNB Chain as a regular accept
  // takes that route to 18: Arc's exact accept and the Gateway batched accept
  // on Base stay). Neither takes a network off the 402.
  {
    const { capAccepts, CAP_DROP_FIRST, capDropKey } = await import("../src/accepts-cap.js");
    const ARC = "eip155:5042";
    ok(JSON.stringify(CAP_DROP_FIRST) === JSON.stringify([{ scheme: "batch-settlement", network: BASE }, { scheme: "exact", network: ARC, kind: "gateway" }]), `CAP_DROP_FIRST names the Base channel, then the Gateway batched accept on Arc (${JSON.stringify(CAP_DROP_FIRST)})`);
    ok(JSON.stringify(CAP_DROP_FIRST.map(capDropKey)) === JSON.stringify([`batch-settlement@${BASE}`, `gateway@${ARC}`]), "and names them as the cap report does");
    {
      const lnB = { scheme: "exact", network: "lnbtc:000000000019d6689c085ae165831e93" };
      const gw = (network) => ({ scheme: "exact", network, extra: { name: "GatewayWalletBatched", verifyingContract: "0xbe" } });
      const plain = [BASE, "eip155:137", "eip155:42161", "eip155:143", "eip155:4663", "eip155:42220", "eip155:57073", ARC, "eip155:56", "solana:x", "stellar:pubnet", "algorand:x"].map((network) => ({ scheme: "exact", network }));
      const channel = { scheme: "batch-settlement", network: BASE, extra: { receiverAuthorizer: "0x0" } };
      const cashcat = { scheme: "exact", network: "eip155:4663", asset: "cashcat" };
      // A fixed-price GET route with the Lightning entry: 17 announced.
      const get17 = capAccepts([...plain, gw(BASE), gw(ARC), channel, cashcat, lnB]);
      ok(get17.length === 16 && !get17.includes(channel) && plain.every((a) => get17.includes(a)) && get17.filter((a) => a.extra?.verifyingContract).length === 2 && get17.includes(cashcat) && get17.includes(lnB), "17 with BNB Chain: the Base channel goes; every plain accept, both Gateway accepts, CASHCAT and the Lightning entry stay");
      // The route that also offers upto: 18 announced.
      const upto = { scheme: "upto", network: BASE };
      const all18 = [...plain, upto, gw(BASE), gw(ARC), channel, cashcat, lnB];
      const get18 = capAccepts(all18);
      ok(all18.length === 18 && get18.length === 16 && !get18.includes(channel) && !get18.some((a) => a.network === ARC && a.extra?.verifyingContract), "18 with BNB Chain: the Base channel, then the Gateway batched accept on Arc, go");
      ok(plain.every((a) => get18.includes(a)) && get18.includes(upto) && get18.some((a) => a.network === BASE && a.extra?.verifyingContract) && get18.includes(cashcat) && get18.includes(lnB), "and every plain accept (Arc's and BNB Chain's among them), upto, the Gateway accept on Base, CASHCAT and the Lightning entry stay");
      ok(new Set(get18.map((a) => a.network)).size === new Set(all18.map((a) => a.network)).size, "no network leaves the 402");
      // The second entry is not reached while the first is enough.
      ok(get17.some((a) => a.network === ARC && a.extra?.verifyingContract), "a list one over the cap keeps the Gateway accept on Arc");
    }
    const lnA = { scheme: "exact", network: "lnbtc:000000000019d6689c085ae165831e93" };
    const seventeen = [...Array.from({ length: 13 }, (_, i) => ({ scheme: "exact", network: i === 0 ? BASE : `eip155:${910000 + i}` })), { scheme: "upto", network: BASE }, { scheme: "batch-settlement", network: BASE, extra: { receiverAuthorizer: "0x0" } }, { scheme: "exact", network: "eip155:4663", asset: "cashcat" }, lnA];
    const cut = capAccepts(seventeen);
    ok(cut.length === 16 && !cut.some((a) => a.scheme === "batch-settlement") && cut.some((a) => a.scheme === "upto" && a.network === BASE) && cut.some((a) => a.scheme === "exact" && a.network === BASE) && cut.some((a) => a.asset === "cashcat") && cut[15] === lnA, "17 accepts: the Base channel goes, Base exact and upto, CASHCAT and the Lightning entry stay");
    const filler = Array.from({ length: 15 }, (_, i) => ({ scheme: "exact", network: `eip155:${900000 + i}` }));
    const named = { scheme: "exact", network: "eip155:900003" };
    const list = [...filler, { scheme: "exact", network: "eip155:900003", extra: { verifyingContract: "0xbe" } }, { scheme: "exact", network: "tail:1" }];
    const out = capAccepts(list, [named]);
    ok(out.length === 16 && !out.some((a) => a.network === named.network && !a.extra) && out.some((a) => a.network === named.network && a.extra) && out.some((a) => a.network === "tail:1"), "control: a named drop-first accept goes first and the tail is kept");
    ok(capAccepts(list).length === 16 && !capAccepts(list).some((a) => a.network === "tail:1"), "with nothing named, the tail is cut");
    const ln = { scheme: "exact", network: "lnbtc:000000000019d6689c085ae165831e93" };
    const withLn = capAccepts([...qr, ln]);
    ok(withLn.length === qr.length + 1 && withLn.some((a) => a.network === ln.network), `a fixed-price route plus the Lightning entry keeps every accept (${withLn.length})`);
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

// ---- 2b. production's switches cut nothing -----------------------------------
// With the switches production sets (the Base channel accept, X402_BATCH_
// SETTLEMENT_NETWORKS=eip155:8453; CASHCAT; the x402 lnbtc entry on GET
// routes) every route's announced list fits the cap: the report the paywall
// logs and serves (summarizeCapDrops) reads none. A tail cut would need its
// accept named in ACCEPTED_TAIL_CUTS (src/accepts-cap.js), empty today.
{
  const { announcedAcceptsForItem, enabledNetworks, RETIRED_PAYMENT_NETWORKS } = await import("../src/payments.js");
  const { summarizeCapDrops, ACCEPTED_TAIL_CUTS, capAccepts } = await import("../src/accepts-cap.js");
  const { setCashcatAccept, isCashcatOption } = await import("../src/cashcat-accept.js");
  const { lightningOfferRefusal } = await import("../src/lightning-rail.js");
  const { hasLastingEffect } = await import("../src/hangup-forgiveness.js");
  const { LNBTC_MAINNET } = await import("../src/x402-lnbtc.js");
  const LN = { scheme: "exact", network: LNBTC_MAINNET };
  const priceUsd = (d) => Number(String(d.price ?? "").replace(/[^0-9.]/g, "")) || 0;
  const lnbtcFor = (d) => typeof d.route === "string" && d.route.startsWith("GET ") && typeof d.quote !== "function" && priceUsd(d) > 0
    && !lightningOfferRefusal({ priceUsd: priceUsd(d), slug: d.slug, identityBound: !!d.identityBound, longRunning: !!d.longRunning, lastingEffect: hasLastingEffect(d.slug), paysThirdParty: !!d.paysThirdPartySeller }, { path: d.route.slice(4) });
  const reportFor = (rails, { lnbtc } = {}) => {
    let max = 0;
    const r = summarizeCapDrops(defs.map((d) => {
      const ln = lnbtc && lnbtcFor(d);
      const announced = ln ? [...announcedAcceptsForItem(d, rails), LN] : announcedAcceptsForItem(d, rails);
      max = Math.max(max, announced.length);
      return { route: d.route, announced, offered: ln ? capAccepts([...acceptsForItem(d, rails), LN]) : acceptsForItem(d, rails) };
    }), { isCashcat: isCashcatOption });
    return { ...r, max };
  };
  setCashcatAccept({ quoter: { kick() {} }, treasury: wallets.walletAddress });
  try {
    const channelOn = { ...prodRails, batchCaip2: [BASE] };
    const prod = reportFor(channelOn, { lnbtc: true });
    ok(ACCEPTED_TAIL_CUTS.length === 0, "ACCEPTED_TAIL_CUTS is empty");
    ok(prod.status === "none" && prod.routesCut === 0 && !prod.byOrder.length && !prod.tail.length, `production's switches: the cap cuts nothing on any route (${prod.status}, ${prod.routesCut} of ${prod.routes} routes cut)`);
    ok(prod.max === MAX_ACCEPTS_PER_402, `the longest announced list is exactly ${MAX_ACCEPTS_PER_402} (${prod.max})`);
    // The control: the rail set before 2026-12-14 (with OP Mainnet, Sei and
    // Avalanche) is over the cap with the same switches, so the report and
    // this guard do see a cut when there is one.
    const old = reportFor({ ...channelOn, evmCaip2: [...EVM, "eip155:43114", "eip155:1329", "eip155:10"] }, { lnbtc: true });
    ok(old.status === "tail-cut" && old.tail.length > 0 && old.tail.every((r) => !r.accepted) && old.max > MAX_ACCEPTS_PER_402, `control: with the three removed rails the same switches cut past the order (${old.tail.map((r) => `${r.key} x${r.routes}`).join(", ")}; longest ${old.max})`);
    // The removed networks are dropped by code whatever PAYMENT_NETWORKS lists.
    const prior = process.env.PAYMENT_NETWORKS;
    process.env.PAYMENT_NETWORKS = "base,polygon,sei,optimism,avalanche,celo";
    const nets = enabledNetworks("base");
    if (prior === undefined) delete process.env.PAYMENT_NETWORKS; else process.env.PAYMENT_NETWORKS = prior;
    ok(JSON.stringify(RETIRED_PAYMENT_NETWORKS) === JSON.stringify(["avalanche", "sei", "optimism"]) && !nets.some((n) => RETIRED_PAYMENT_NETWORKS.includes(n)) && nets.includes("polygon") && nets.includes("celo"), `a PAYMENT_NETWORKS that still lists sei, optimism and avalanche configures neither of them (${nets.join(",")}); the others stand`);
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
      PAYMENT_NETWORKS: "base,polygon,arbitrum,monad,avalanche,sei,optimism,robinhood,celo,ink,arc,solana,stellar,algorand", // the variable as production sets it today: the removed three are dropped by code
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
      ["GET", "/api/qr?data=x", 13, false],
      ["GET", "/api/whois?domain=example.com", 13, false],
      ["GET", "/api/screenshot?url=https://example.com", 13, false],
      ["POST", "/v1/chat/completions", 14, true],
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
    const over = [], read = [], fixedUpto = [], markOff = [];
    const schemesOff = [];
    let i = 0;
    await Promise.all(Array.from({ length: 12 }, async () => {
      while (i < routes.length) {
        const t = routes[i++];
        const path = t.path.replace(/:[a-zA-Z_]+/g, "x");
        const { accepts } = await acceptsOn(t.method, path).catch(() => ({ accepts: null }));
        if (!accepts) continue;
        read.push(t.slug);
        if (accepts.length > MAX_ACCEPTS_PER_402) over.push(`${t.slug}=${accepts.length}`);
        // The row's upto mark (read by the presence check's card reading,
        // scripts/lib/card-drift.js) says exactly what the route's 402 offers.
        if (accepts.some((a) => a.scheme === "upto") !== (t.upto === true)) markOff.push(`${t.slug}=${t.upto === true ? "marked" : "unmarked"}`);
        // And its x402Schemes mark: on exactly the routes whose 402 offers upto alone.
        if ((accepts.length > 0 && accepts.every((a) => a.scheme === "upto")) !== (JSON.stringify(t.x402Schemes) === '["upto"]')) schemesOff.push(t.slug);
        if (accepts.some((a) => a.scheme === "upto") && !t.quoted && !/^v1-chat|^embed|^transcribe|^v1-audio-transcriptions|^tts|^onchain-sql$|^onchain-sql-v2$|^funding-screener$|^decide-execute$|^room-types-batch$|^image-describe$|^site-crawl-large$/.test(t.slug)) fixedUpto.push(t.slug);
      }
    }));
    ok(read.length >= 400, `read ${read.length} unpaid 402s`);
    ok(over.length === 0, `every 402 holds at most ${MAX_ACCEPTS_PER_402} accepts${over.length ? ` (${over.slice(0, 10).join(", ")})` : ""}`);
    ok(fixedUpto.length === 0, `no fixed-price route's 402 offers upto${fixedUpto.length ? ` (${fixedUpto.slice(0, 10).join(", ")})` : ""}`);
    ok(schemesOff.length === 0 && routes.some((t) => t.x402Schemes), `/api/pricing names upto as the only x402 scheme on exactly the routes whose 402 offers nothing else (${routes.filter((t) => t.x402Schemes).map((t) => t.slug).join(", ")}${schemesOff.length ? `; off: ${schemesOff.slice(0, 10).join(", ")}` : ""})`);
    ok(markOff.length === 0 && routes.filter((t) => t.upto === true).length >= 5, `/api/pricing marks upto on exactly the routes whose 402 offers it (${routes.filter((t) => t.upto === true).length} marked${markOff.length ? `; off: ${markOff.slice(0, 10).join(", ")}` : ""})`);

    // Nothing is cut and the removed networks are nowhere: the variable
    // still lists them, the boot drops them by code and says so.
    const log = srv.log();
    const line = (log.match(/Accepting USDC on: [^\n]*/) || [""])[0];
    ok(/ - cap-dropped: none$/.test(line) && !/\b(sei|optimism|avalanche)\b/.test(line), `the boot line offers none of the three and the cap drops nothing (${line.slice(-160)})`);
    ok(/PAYMENT_NETWORKS lists avalanche, sei, optimism: removed by code, not offered/.test(log), "the boot log names them removed by code");
    const gs = await (await fetch(`${srv.url}/api/gateway-status`)).json();
    ok(gs.capDropped?.status === "none" && Object.keys(gs.capDropped).length === 1, `/api/gateway-status capDropped reads none (${JSON.stringify(gs.capDropped)})`);
    const wk = await (await fetch(`${srv.url}/.well-known/x402`)).json();
    ok(!wk.payment?.x402?.capDropped && !wk.payment.x402.networks.some((n) => ["sei", "optimism", "avalanche"].includes(n)), `/.well-known/x402 lists none of them and no cap block (${wk.payment.x402.networks.join(",")})`);
    ok(!pricing.payment?.capDroppedNetworks && !pricing.payment.networks.some((n) => ["sei", "optimism", "avalanche"].includes(n)), "/api/pricing payment lists none of them");
    const llms = await (await fetch(`${srv.url}/llms.txt`)).text();
    ok(!/left out of the 402/.test(llms), "/llms.txt carries no cap sentence");
    const gone = [];
    for (const [method, path] of [["POST", "/v1/chat/completions"], ["GET", "/api/qr?data=x"]]) {
      const { accepts } = await acceptsOn(method, path);
      if (accepts.some((a) => ["eip155:10", "eip155:1329", "eip155:43114"].includes(a.network))) gone.push(path);
    }
    ok(gone.length === 0, `no 402 offers eip155:10, eip155:1329 or eip155:43114${gone.length ? ` (${gone.join(", ")})` : ""}`);
  } finally {
    try { srv.child.kill("SIGKILL"); } catch { /* gone */ }
  }
}
stub.close(); decideStub.close();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
