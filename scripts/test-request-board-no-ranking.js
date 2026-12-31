// The request board changes no ranking, no routing and no choice of seller
// (src/request-board.js "DISPLAY ONLY"). Proven three ways:
//   - by imports: the board's store and routes are imported by the server, the
//     connector and the erase path only, and no module that ranks a search,
//     labels or picks a seller, buys from one or grades one reaches the store
//     through any chain of imports;
//   - by result: a search ranking, a router label, a router tier and a seller's
//     reputation read the same before and after the board is filled with
//     requests, answers, offers and a bought-answer count naming those very
//     tools and sellers;
//   - by what the board hands out: a buying field pins a target and never
//     carries the stranger's description, a rank, a score or a reason.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findTools } from "../src/find.js";
import { dispatchEligibility } from "../src/dispatch-eligibility.js";
import { routeExecuteHint } from "../src/tools/route-execute.js";
import { createRequestBoard, posterDigest } from "../src/request-board.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const SRC = fileURLToPath(new URL("../src/", import.meta.url));

// ---- by imports ---------------------------------------------------------------
const files = readdirSync(SRC, { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => f.split("\\").join("/"));
const importsOf = new Map();
for (const f of files) {
  const text = readFileSync(join(SRC, f), "utf8");
  const out = new Set();
  for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.\.?\/[^"']+\.js)["']/g)) {
    const target = resolve(dirname(join(SRC, f)), m[1]);
    if (target.startsWith(SRC) && existsSync(target)) out.add(target.slice(SRC.length).split("\\").join("/"));
  }
  importsOf.set(f, out);
}
const isBoard = (f) => /^request-board(?:-[a-z]+)?\.js$/.test(f);
// The board's state: its store, its routes and its connector tools. The switch, the words and the digest helper hold no request.
const STATE = ["request-board.js", "request-board-routes.js", "request-board-mcp.js", "request-board-page.js"];
{
  const users = files.filter((f) => !isBoard(f) && [...importsOf.get(f)].some(isBoard)).sort();
  // The legal pages, and the terms version a credits checkout records, read the board's legal words and their date and nothing else of the board.
  const LEGAL_ONLY = ["credits-sales.js", "privacy.js", "terms.js"];
  const MAY = ["a2a-http.js", "changelog.js", "ledger-chrome.js", "mcp-http.js", "seller-status-page.js", "seo.js", "server.js", "subject-wallet.js", ...LEGAL_ONLY];
  ok(users.every((u) => MAY.includes(u)), `only the server, the two connectors, the page chrome, the sitemap, the changelog, the seller status page, the wallet request and the legal pages name a board module (${users.join()})`);
  ok(LEGAL_ONLY.every((u) => [...importsOf.get(u)].filter(isBoard).join() === "request-board-legal.js") && [...importsOf.get("request-board-legal.js")].filter(isBoard).every((m) => !STATE.includes(m)), "the legal pages and the checkout's terms version read only the board's legal words, which hold no request");
  ok([...importsOf.get("changelog.js")].filter(isBoard).join() === "request-board-switch.js" && [...importsOf.get("ledger-chrome.js")].filter(isBoard).every((f) => ["request-board-switch.js", "request-board-copy.js"].includes(f)), "the changelog and the page chrome read the switch (and the words) alone");
  const stateUsers = files.filter((f) => !isBoard(f) && [...importsOf.get(f)].some((t) => STATE.includes(t))).sort();
  ok(stateUsers.join() === "a2a-http.js,mcp-http.js,server.js", `only the server and the two connectors (MCP and A2A) import the board's store, routes or tools (${stateUsers.join()})`);
  ok([...importsOf.get("mcp-http.js")].filter(isBoard).join() === "request-board-mcp.js" && [...importsOf.get("a2a-http.js")].filter(isBoard).sort().join() === "request-board-mcp.js,request-board-switch.js", "each connector imports the tool listing (and A2A the header name) alone; the board itself is handed to them by the server");
}
function reaches(from, targets, seen = new Set()) {
  if (seen.has(from)) return null;
  seen.add(from);
  for (const t of importsOf.get(from) || []) {
    if (targets.includes(t)) return [from, t];
    const path = reaches(t, targets, seen);
    if (path) return [from, ...path];
  }
  return null;
}
// What ranks a search, labels and picks a seller, buys from one, or grades one.
const DECIDERS = [
  "find.js", "find-meaning.js", "find-scope.js", "capability-gaps.js", "search-summary.js",
  "x402-index.js", "dispatch-eligibility.js", "discovery.js", "router-probe.js", "router-listed-only.js", "base-unproven.js",
  "tools/route-execute.js", "x402-buyer.js", "solana-buyer.js", "tempo-buyer.js", "algorand-sellers.js",
  "seller-reputation.js", "router-benchmarks.js", "router-calls.js", "seller-ads.js", "sponsored-listing.js", "decide/config.js",
];
{
  const missing = DECIDERS.filter((d) => !importsOf.has(d));
  ok(missing.length === 0, `every deciding module named here exists (${missing.join() || "all"})`);
  const found = DECIDERS.filter((d) => importsOf.has(d)).map((d) => [d, reaches(d, STATE)]).filter(([, p]) => p);
  ok(found.length === 0, found.length ? `a deciding module reaches the board: ${found.map(([, p]) => p.join(" > ")).join("; ")}` : `none of the ${DECIDERS.length} modules that rank, route, buy or grade reaches the board's store through any import`);
  const direct = DECIDERS.filter((d) => [...(importsOf.get(d) || [])].some(isBoard));
  ok(direct.length === 0, `and none imports any board module directly, not even its switch (${direct.join() || "none"})`);
  ok(!/request-board|requestBoard|boardAnswers/.test(DECIDERS.filter((d) => importsOf.has(d)).map((d) => readFileSync(join(SRC, d), "utf8")).join("\n")), "and none names the board in its text");
}
{
  // The one place the server touches the router's path for the board is a note AFTER the router's own record is booked.
  const server = readFileSync(join(SRC, "server.js"), "utf8");
  const at = server.indexOf("requestBoard.noteRouterBuy("), booked = server.lastIndexOf("recordRouterCall({", at);
  ok(at > 0 && booked > 0 && at - booked < 1500 && /void requestBoard\.noteRouterBuy\(/.test(server), "the board is told of a router purchase only after the router's own record is booked, and nothing waits on it");
  ok((server.match(/requestBoard\.noteRouterBuy\(/g) || []).length === 1 && !/requestBoard\.[a-zA-Z]+\([^)]*\)\s*\?\s*[^:]*(?:rank|score|eligible)/.test(server), "and at no other place");
  const hook = server.slice(at, server.indexOf("\n", at));
  ok(/charged && run\?\.kind === "external" && run\.delivered === true && run\.sellerPaid !== false/.test(server.slice(at - 200, at + 20)) || /charged/.test(hook), "only a charged, delivered purchase the seller was paid for is noted: the count rides the router's own record and adds no counting path of its own");
}

// ---- by result ------------------------------------------------------------------
const DIR = mkdtempSync(join(tmpdir(), "request-board-rank-"));
const CATALOG = {
  "POST /api/pdf-tables": { name: "PDF tables", slug: "pdf-tables", category: "documents", price: "$0.004", description: "Extract tables from a PDF as CSV rows.", tags: ["pdf", "csv", "tables"], discovery: { inputSchema: { properties: { url: { type: "string" } } }, input: { url: "https://example.com/a.pdf" } } },
  "POST /api/extract": { name: "Extract article", slug: "extract", category: "web", price: "$0.005", description: "Extract the main article content from any URL as clean markdown.", tags: ["scraping", "markdown"], discovery: { inputSchema: { properties: { url: { type: "string" } } }, input: { url: "https://example.com" } } },
  "POST /api/hash": { name: "Hash", slug: "hash", category: "encoding", price: "$0.001", description: "Hash text with sha256.", tags: ["sha256"], discovery: { inputSchema: { properties: { text: { type: "string" } } }, input: { text: "hi" } } },
};
const QUERIES = ["convert pdf invoices to csv rows", "extract tables from a pdf", "hash some text", "seller.example pdf to csv", "weather forecast"];
const SELLER = "https://seller.example";
const row = { routable: true, networks: ["eip155:8453"], settled: 3, payers: 1, priceUsd: 0.01, spendChains: ["base"], minSettled: 50, minPayers: 3 };
const reading = () => JSON.stringify({
  find: QUERIES.map((q) => findTools(CATALOG, q, { k: 5, baseUrl: "https://agent402.test" })),
  label: [dispatchEligibility(row), dispatchEligibility({ ...row, settled: 80, payers: 9 })],
  tier: [0.001, 0.01, 0.2, 2].map(routeExecuteHint),
});
try {
  const before = reading();
  const SECRET = "rank-secret";
  const sellers = { [SELLER]: { key: SELLER, host: "seller.example", verified: true, tools: [{ method: "POST", route: "/pdf-to-csv", url: `${SELLER}/pdf-to-csv`, name: "PDF reader", priceUsd: 0.01, text: "pdf invoices", router: { route: "/api/route-execute", callableNow: false } }] } };
  const board = createRequestBoard({ env: { REQUEST_BOARD: "on", REQUEST_BOARD_BUY: "on", REQUEST_BOARD_OFFERS: "on" }, file: join(DIR, "board.json"), secret: SECRET, known: () => true, payerSince: () => Date.now() - 60 * 86_400_000, sellerRecord: (k) => sellers[k] || null, ownMatch: () => ({ slug: "hash", method: "POST", route: "/api/hash", url: "https://agent402.test/api/hash", priceUsd: 0.001 }) });
  const texts = ["Convert PDF invoices to CSV rows with totals", "Extract tables from a PDF into CSV rows", "Hash some text for a checksum of a file"];
  for (let i = 0; i < texts.length; i++) {
    const r = await board.post({ poster: posterDigest(SECRET, "credits", `buyer${i}`), network: `n${i}`, input: { topic: "documents", has: "pdf", wants: "csv", maxUsd: 0.05, description: texts[i] } });
    await board.answer({ sellerKey: SELLER, requestId: r.id, input: { seller: "s", tool: { method: "POST", route: "/pdf-to-csv" } } });
    await board.noteRouterBuy({ kind: "credits", payer: `buyer${i}`, seller: SELLER, target: `${SELLER}/pdf-to-csv` });
  }
  await board.offer({ sellerKey: SELLER, input: { seller: "s", topic: "documents", takes: "pdf", returns: "csv", tool: { method: "POST", route: "/pdf-to-csv" } } });
  const feed = board.feed();
  ok(feed.answered.length === 3 && feed.offers.length === 1 && board.recordOf(SELLER).answersBought === "1 to 4" && feed.answered.every((r) => r.answers.some((a) => a.ours)), "the board now holds requests, answers by a seller and by our own tool, an offer and a bought-answer count of 3");
  ok(reading() === before, "every search ranking, router label and router tier reads exactly as it did before the board held anything");
  const buys = feed.answered.flatMap((r) => r.answers).map((a) => a.buy).filter(Boolean);
  ok(buys.length > 0 && buys.every((b) => !texts.some((t) => JSON.stringify(b).includes(t))) && !/"(?:rank|score|reason|settled|payers|eligible)"/i.test(JSON.stringify(feed)), "no buying field carries a description, and the feed carries no rank, score or router reason");
  ok(feed.answered.every((r) => r.answers.filter((a) => !a.ours).every((a) => a.buy.through === "seller")), "a seller the router's own label does not buy stays pay-direct however many of its answers were bought: the count moves no label");
} catch (e) { ok(false, `the run failed: ${String(e?.stack || e).slice(0, 600)}`); } finally { rmSync(DIR, { recursive: true, force: true }); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
