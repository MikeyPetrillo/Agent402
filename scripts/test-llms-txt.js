// /llms.txt is the orientation file an LLM crawler (or an agent doing first-
// touch discovery) reads to learn what this host sells, how to discover it,
// and how to pay. The file is rendered from src/seo.js's llmsTxt() — there is
// no schema, just a long markdown document with a known structure that
// downstream consumers grep for.
//
// This test boots FREE_MODE, fetches /llms.txt, and locks the contract that
// has to hold for an agent to use the file:
//
//   1. Content-type is text/plain (otherwise the agent reads it as HTML and
//      loses the structure).
//   2. The tool-count claim is present and matches the live catalog. The text
//      says "1199 tools" or similar — a regression where the claim drifts
//      from CATALOG (because the count is hard-coded somewhere instead of
//      derived) is exactly the kind of trust-eroding bug an LLM would notice.
//   3. The discovery section pinpoints /api/find, /api/route, /api/index,
//      /api/leaderboard, /openapi.json, /.well-known/x402 — the URLs an
//      agent uses to keep going after reading llms.txt. Silent drop = agent
//      can't proceed.
//   4. The proof-of-work path is mentioned (otherwise free-tier agents won't
//      know they can skip the wallet).
//   5. The MCP path is mentioned (otherwise agents using MCP-only clients
//      can't find the right entrypoint).
//   6. The wallet identity / receiving address (agent402.base.eth) is
//      mentioned — trust-signal a payer reads before sending USDC.
//
//   node scripts/test-llms-txt.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); try { proc.kill("SIGKILL"); } catch {} process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// Port 0, read back (scripts/lib/boot-server.js): a fixed port collides with
// another suite's when lanes run side by side (scripts/test-port-hygiene.js).
const srv = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" } });
const proc = srv.child;
const BASE = srv.url;

try {
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  const res = await fetch(`${BASE}/llms.txt`);
  ok(res.status === 200, `/llms.txt → 200 (got ${res.status})`);
  ok((res.headers.get("content-type") || "").includes("text/plain"), `content-type is text/plain (got ${res.headers.get("content-type")})`);
  const txt = await res.text();
  // The trust and settlement copy lives in the full text; llms.txt links to it.
  const fullTxt = await fetch(`${BASE}/llms-full.txt`).then((r) => r.text());
  // Blocks are one blank line apart: an empty optional block (MPP methods
  // off, no nanopayments line) leaves no extra blank lines behind.
  {
    const runs = [...txt.matchAll(/\n{3,}/g)].map((m) => JSON.stringify(txt.slice(Math.max(0, m.index - 40), m.index).split("\n").at(-1)));
    ok(runs.length === 0, `llms.txt has no run of two or more blank lines${runs.length ? ` (after ${runs.join(", ")})` : ""}`);
    const mpp = txt.indexOf("**MPP: start here.**");
    ok(mpp > 0 && txt.slice(mpp - 3, mpp) !== "\n\n\n" && txt.slice(mpp - 2, mpp) === "\n\n", "the compact MPP block follows exactly one blank line");
    // One line: the routes and their prices are in /llms-full.txt.
    const after = txt.indexOf("\n", mpp);
    ok(txt.slice(after, after + 2) === "\n\n" && txt[after + 2] !== "\n", "the compact MPP block is followed by exactly one blank line");
  }
  ok(txt.startsWith("# Agent402"), `body opens with '# Agent402' (got '${txt.slice(0, 30)}…')`);
  // The summary opens with the front door's lead (src/front-door-copy.js):
  // this FREE_MODE boot sells no credits, so no card is offered; then the
  // featured tools, the weather first (the headline), then a live page,
  // images and voice marked model-backed,
  // and neither company-financials nor image-ocr featured.
  {
    const { frontDoorLead, NOT_FEATURED } = await import("../src/front-door-copy.js");
    const summary = txt.split("\n").find((l) => l.startsWith("> ")) || "";
    const at = (s) => summary.indexOf(s);
    ok(/^> Your AI can read about the world\. Agent402 lets it act: /.test(summary) && (summary.startsWith(`> ${frontDoorLead({ card: false, mpp: true })}`) || summary.startsWith(`> ${frontDoorLead({ card: false, mpp: false })}`)) && !/by card/i.test(summary), `the summary opens with the front door's lead, no card while credits are off (${summary.slice(0, 160)}...)`);
    ok(at("**Start with** the weather (`/api/weather-current`, `/api/weather-risk-brief`)") > 0 && at("the weather") < at("a live page (`/api/render`") && at("a live page") < at("market data (`/api/perp-funding`") && at("market data") < at("barcodes (`/api/barcode-decode`)"), "the featured tools lead with the weather, then a live page, market data and barcodes");
    ok(NOT_FEATURED.every((x) => !summary.includes(x)), `the summary features neither ${NOT_FEATURED.join(" nor ")}`);
  }
  // While the lead offers card, a featured tool credits cannot pay (one that
  // buys from an outside seller with our wallet) is not featured after it;
  // with card off it stays (control).
  {
    const { leadCapabilities } = await import("../src/seo.js");
    const cat = { "GET /api/render": { slug: "render" }, "POST /api/seller-payability": { slug: "seller-payability", spendsOwnWallet: true } };
    const withCard = leadCapabilities(cat, { cards: true }), noCard = leadCapabilities(cat, { cards: false });
    ok(!withCard.includes("seller-payability") && withCard.includes("/api/render"), `with card offered, the featured list leaves out a tool credits cannot pay (${withCard.slice(0, 120)})`);
    ok(noCard.includes("/api/seller-payability"), "control: with card off, the seller check is featured");
  }

  // The tool count claim is the one evergreen count every surface states
  // ("500+", scripts/sync-count.js BRAND_FLOOR), held true against the live
  // catalog. The exact total rots with every deploy and disagreed with "500+"
  // elsewhere, so the prose never states it; /api/pricing (the same source
  // /openapi.json and capabilities.tools read) carries it for a machine.
  const { BRAND_FLOOR } = await import("./sync-count.js");
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const liveCount = pricing.endpoints?.length ?? 0;
  ok(liveCount >= BRAND_FLOOR, `live catalog holds the evergreen claim (${liveCount} >= ${BRAND_FLOOR})`);
  ok(txt.includes(`${BRAND_FLOOR}+ ready tools`), `llms.txt states the evergreen count "${BRAND_FLOOR}+"`);
  ok(!new RegExp(`(?<![\\d,.$])${liveCount}(?![\\d,])\\s+(?:paid |ready )?tools\\b|of the ${liveCount}\\b`).test(txt), `llms.txt states no exact catalog total in prose (${liveCount})`);

  // Discovery URLs — what an agent reads next.
  for (const path of ["/api/find", "/api/route", "/api/leaderboard", "/openapi.json", "/.well-known/x402", "/api/pricing"]) {
    ok(txt.includes(path), `llms.txt mentions ${path}`);
  }

  // PoW path — free-tier agents need to know this exists.
  ok(/proof[- ]of[- ]work/i.test(txt), "llms.txt mentions proof-of-work (free-tier path)");

  // MCP path — MCP-client agents need to know the connector exists.
  ok(/MCP|mcp/.test(txt), "llms.txt mentions MCP");

  // Trust signal — receiving wallet name. Resolves to the on-chain address an
  // x402 payer settles to; a regression that drops this leaves payers
  // verifying against an unknown address.
  ok(txt.includes("agent402.base.eth"), "llms.txt mentions agent402.base.eth (receiving-wallet trust signal)");

  // The structural no-charge-on-failure guarantee: the strongest buyer trust
  // signal we have - a refund PROGRAM is customer service, ours is settlement
  // ordering. If this vanishes, agents choosing a seller on trust copy lose the
  // differentiator.
  //
  // Guards the SUBSTANCE, not the old wording. The copy used to read "a failed
  // call is NEVER charged - structurally", and that absolute is refuted by our
  // own charged-failure detector: a non-200 carrying a settle receipt that does
  // not say success:false is counted as charged-but-failed and paged on.
  // Publishing an absolute while operating a detector for its exception is an
  // overclaim, so the guarantee is now stated with the residual case disclosed
  // and made checkable from the response. Assert the mechanism and the
  // verifiability; test-retry-contract.js pins the four branches.
  ok(/settlement runs AFTER the tool handler/i.test(fullTxt) && /cancels settlement/i.test(fullTxt),
    "llms.txt carries the structural no-charge-on-failure guarantee (settlement ordering, not a refund programme)");
  ok(/PAYMENT-RESPONSE/.test(fullTxt),
    "...and tells the buyer how to VERIFY it from the response rather than trust the claim");
  ok(!/never charged - structurally/.test(txt),
    "...without re-publishing the absolute our own charged-failure alarm refutes");

  // Section count sanity — the file currently has multiple `## ` headers. A
  // floor of 3 catches a regression that collapses the structure into a flat
  // wall of text.
  // The short index keeps the model section from the full text, after the
  // catalog's own sections, so an agent that reads only /llms.txt still learns
  // the default way to call a model.
  {
    const sec = (txt.split(/^## /m).find((p) => p.startsWith("Call a model (metered, the default)")) || "");
    ok(sec.length > 0, "llms.txt keeps the 'Call a model (metered, the default)' section");
    ok(sec.includes("POST /v1/metered/chat/completions") && /settlement never exceeds that quote/.test(sec) && /curl -i -X POST \S+\/v1\/metered\/chat\/completions/.test(sec),
      "...with the metered routes, the quote sentence and a runnable call");
    ok(txt.indexOf("## Call a model (metered, the default)") > txt.indexOf("## Settlement chains"), "...after the tools, the connectors and the chains: the catalog leads");
  }
  const sectionCount = (txt.match(/^## /gm) || []).length;
  ok(sectionCount >= 3, `llms.txt has >= 3 '##' sections (got ${sectionCount}) — structure must remain navigable`);

  // The MPP rails in the summary line name each rail's coin from the config
  // (in process; the env is read per call): Base and Celo USDC with Tempo
  // USDC.e and pathUSD reads as before, and a Tempo with pathUSD only names
  // pathUSD only.
  {
    const keep = { ...process.env };
    Object.assign(process.env, { MPP_SECRET_KEY: "x".repeat(40), TEMPO_API_KEY: "stub", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", TEMPO_CURRENCY: "usdc,pathusd", NETWORK: "base", PAYMENT_NETWORKS: "base,celo", MPP_CHALLENGE_NETWORKS: "", TEMPO_RELAY: "", CELO_USDC_ADDRESS: "" });
    const { mppRailsProse } = await import("../src/seo.js");
    const both = mppRailsProse();
    ok(both === ", or MPP on Base/Celo (USDC) or Tempo (USDC.e or pathUSD, native)", `the MPP rails read Base/Celo (USDC) and Tempo (USDC.e or pathUSD) from the config (${both})`);
    process.env.TEMPO_CURRENCY = "pathusd";
    const pathOnly = mppRailsProse();
    ok(pathOnly === ", or MPP on Base/Celo (USDC) or Tempo (pathUSD, native)", `a Tempo configured with pathUSD only names pathUSD only (${pathOnly})`);
    process.env.MPP_SECRET_KEY = ""; process.env.TEMPO_API_KEY = "";
    ok(mppRailsProse() === "", "no MPP method offered: no MPP rails named");
    const mixed = mppRailsProse({ evm: { rails: [{ chain: "Base", asset: "USDC" }, { chain: "Celo", asset: "USDT" }, { chain: "Polygon", asset: "USDC" }] }, tempo: null });
    ok(mixed === ", or MPP on Base/Polygon (USDC) or Celo (USDT)", `each EVM rail is named with its own coin, chains sharing one grouped (${mixed})`);
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }

  console.log(`\n${pass} passed (${liveCount} tools, ${sectionCount} sections)`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
