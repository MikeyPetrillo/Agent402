#!/usr/bin/env node
// A seller's first use: what a first-time seller's trial found, pinned.
//
//   1. A registration whose read lists nothing leaves no row: the answer, the
//      index, the single-seller lookup and the status state agree. A row an
//      earlier build stored for such a read is served nowhere, is counted for
//      the operator, and is dropped only on the operator's confirm. An origin
//      a registry names, a seed, and a listed origin whose read later fails
//      all stay listed.
//   2. A placeholder host from an example (seller.example, example.com) is
//      refused before any read.
//   3. The private check reads a pasted manifest, OpenAPI document or 402
//      answer with the registration's readers, fetching nothing.
//   4. Every failure cause names the address that was read; a failed
//      registration answers `ok: false`, and a `replaces` it carried is said
//      to have not been applied.
//   5. The owner's listing choice file removes a listing, or keeps it listed
//      and not bought by the router, and lifts either; an operator's removal
//      is never lifted by it.
//   6. /sell answers markdown to an Accept that prefers it.
// Booted: the routes' status codes and the pages' copy.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { oursMs } from "./lib/ours-clock.js";

const dir = mkdtempSync(join(tmpdir(), "a402-seller-first-use-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
process.env.OWNER_LIST_ONLY_FILE = join(dir, "owner-list-only.json");
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
process.env.ALLOW_EPHEMERAL_STATS = "true";

const idx = await import("../src/x402-index.js");
const { reservedExampleHost, reservedHostError } = await import("../src/reserved-hosts.js");
const { validateSellerDocuments, parseRawAnswer, INDEX_VALIDATE_PATH } = await import("../src/seller-validate.js");
const { parseOwnerChoice, ownerListedOnly, OWNER_CHOICE_PATH, OWNER_CHOICE_API, loadOwnerListOnly, __resetOwnerListOnlyForTests, startOwnerListOnly, ownerListOnlyCount } = await import("../src/owner-listing-choice.js");
const { applyOwnerChoice } = await import("../src/owner-choice-apply.js");
const { sellerListedOnly } = await import("../src/router-listed-only.js");
const { TESTNET_ONLY_ERROR } = await import("../src/testnet-networks.js");

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log(`ok - ${m}`); };

const ctx = { baseUrl: "https://agent402.test", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "w" };
const listedOrigins = () => idx.indexSnapshot(ctx).sellers.map((s) => s.origin);
const cache = idx._cacheForTests();
const errorEntry = (error = "Source URL returned HTTP 404 - check the URL is correct and publicly reachable") => ({ error, fetchedAt: Date.now(), history: [0], fallbackErrors: [{ path: "/openapi.json", error }, { path: "/agents.json", error: "Source URL returned HTTP 500 - upstream error" }] });
const goodEntry = () => ({ manifest: { name: "T" }, tools: [{ slug: "x", route: "/v1/x", method: "POST", networks: ["eip155:8453"], price: "$0.01" }], error: null, fetchedAt: Date.now(), history: [1] });

// --- 1. a failed registration leaves no row -------------------------------
idx.__testResetSubmitted();
const NEVER = "https://never-read.acme-seller.dev";
// The real crawl stores its error entry before it returns: the injected one does the same.
const failingCrawl = async (o) => { const e = errorEntry(); idx.__testSeedCache([[o, e]]); return e; };
let r = await idx.registerOrigin(NEVER, { crawl: failingCrawl });
ok(r.listed === false && r.ok === false, `a registration whose read finds nothing answers listed false and ok false (${JSON.stringify(r).slice(0, 120)})`);
ok(!cache.has(NEVER), "and its read's error entry is not kept as a row");
ok(!listedOrigins().includes(NEVER), "the index snapshot does not list the origin");
ok(idx.sellerDetail(NEVER) === null && idx.findSellerKey("never-read.acme-seller.dev") === null, "the single-seller lookup holds nothing for it");
ok(!idx.seedList().includes(NEVER), "and it is no crawl seed");
{
  const st = idx.listingStateOf(NEVER);
  ok(st.state === "registration-not-read" && st.errorCause === "not-found" && typeof st.lastReadAt === "string", `the status state says a registration read found nothing, with the cause (${st.state}, ${st.errorCause})`);
  ok(idx.listingStateOf("https://nobody-named.acme-seller.dev").state === "not-listed", "control: a host nobody registered reads not-listed");
}

// 4. the failure names what was read
ok(r.fetched?.url === `${NEVER}/.well-known/x402` && r.fetched.status === 404 && r.errorCause === "not-found", `a 404 names the address read and its status (${JSON.stringify(r.fetched)})`);
ok(r.error.includes(`${NEVER}/.well-known/x402`) && r.error.includes(`${NEVER}/openapi.json`) && r.error.includes(`${NEVER}/agents.json`), "the sentence names the manifest address and each other document tried");
ok(Array.isArray(r.alsoRead) && r.alsoRead.find((t) => t.url === `${NEVER}/agents.json`)?.status === 500, "each other document carries its own status");
ok(!/Source URL returned/.test(r.error) && r.errorDetail.startsWith("Source URL returned HTTP 404"), "the fetch guard's sentence is in errorDetail, not the error");
{
  const dns = await idx.registerOrigin("https://no-such-host.acme-seller.dev", { crawl: async (o) => { const e = { error: "URL host could not be resolved, or resolves to a private address", fetchedAt: Date.now(), history: [0] }; idx.__testSeedCache([[o, e]]); return e; } });
  ok(dns.errorCause === "host-not-found" && dns.fetched?.url === "https://no-such-host.acme-seller.dev/.well-known/x402" && dns.fetched.status === null, "a host that does not resolve names the address too, with no status");
  const html = idx.registerFailureReply("https://html.acme-seller.dev", { error: "Unexpected token '<', \"<!doctype \"... is not valid JSON", fetchedAt: 1, errorRead: { url: "https://html.acme-seller.dev/.well-known/x402", status: 200, contentType: "text/html" } });
  ok(html.errorCause === "returned-html" && html.fetched?.contentType === "text/html" && html.error.includes("we received HTTP 200"), "control: a document that is not JSON is answered as before (address, status, content type)");
  const bare = idx.registerFailureReply("https://x.acme-seller.dev", undefined);
  ok(bare.error === "no x402 surface found (manifest, OpenAPI, or Bazaar entry)" && !bare.fetched, "control: an answer that came from no read names no address");
}

// `replaces` on a failed registration is said to have not been applied
{
  const OLD = "https://old-home.acme-seller.dev";
  idx.__testSeedCache([[OLD, goodEntry()]]);
  const moved = await idx.registerOrigin("https://new-home.acme-seller.dev", { crawl: failingCrawl, replaces: OLD });
  ok(moved.listed === false && moved.replaces === OLD && moved.replacesApplied === false && /nothing was moved/.test(moved.replacesNote || ""), `a failed registration says its replaces was not applied (${moved.replacesNote})`);
  ok(listedOrigins().includes(OLD), "and the old origin keeps its listing");
  const plain = await idx.registerOrigin("https://plain-fail.acme-seller.dev", { crawl: failingCrawl });
  ok(!("replacesApplied" in plain), "control: a failed registration without replaces says nothing of one");
}

// Controls: what stays listed
{
  const GOOD = "https://listed.acme-seller.dev";
  r = await idx.registerOrigin(GOOD, { crawl: async () => goodEntry() });
  ok(r.listed === true && listedOrigins().includes(GOOD), "control: a registration whose read finds a route is listed");
  // A listed origin whose later read fails keeps its routes and its row.
  idx.__testSeedCache([[GOOD, { ...goodEntry(), error: "Source URL returned HTTP 503 - upstream error", history: [1, 0] }]]);
  ok(!idx.isUnreadRow(GOOD) && listedOrigins().includes(GOOD) && idx.sellerDetail(GOOD)?.error, "control: a listed origin whose read fails stays listed, with the error on its row");
  // An origin a registry names is listed even when its own documents do not answer.
  const REG = "https://registry-named.acme-seller.dev";
  idx.__testSetBazaarTools(REG, [{ slug: "r", route: "/r", networks: ["eip155:8453"] }]);
  idx.__testSeedCache([[REG, errorEntry()]]);
  ok(!idx.isUnreadRow(REG) && listedOrigins().includes(REG), "control: an origin found by public discovery stays listed while its own read fails");
  r = await idx.registerOrigin(REG, { crawl: failingCrawl });
  ok(r.listed === false && cache.has(REG) && listedOrigins().includes(REG), "and a failed registration of it leaves that row in place");
  // Once no registry names it, the same row is one no read verified.
  idx.__testSetBazaarTools(REG, null);
  ok(idx.isUnreadRow(REG) && !listedOrigins().includes(REG), "the same row with no registry behind it is unread");
  idx.__testSetBazaarTools(REG, [{ slug: "r", route: "/r", networks: ["eip155:8453"] }]);
}

// Rows an earlier build stored for a failed registration
{
  const STALE = ["https://stale-one.acme-seller.dev", "https://stale-two.acme-seller.dev", "https://stale-three.acme-seller.dev"];
  idx.__testSeedCache(STALE.map((o) => [o, errorEntry()]));
  ok(STALE.every((o) => cache.has(o)), "precondition: three stored rows that hold an error and nothing else");
  ok(STALE.every((o) => !listedOrigins().includes(o)), "a stored unread row is on no index page");
  ok(STALE.every((o) => idx.sellerDetail(o) === null && idx.listingStateOf(o).state === "registration-not-read"), "its lookup says a registration read found nothing");
  ok(![...idx.sellerEntriesForReputation()].some(([o]) => STALE.includes(o)) && !idx.sellerEyeOrigins().some((o) => STALE.includes(o)), "and it is in neither the reputation pass nor the seller's-eye pass");
  const count = idx.unreadRegistrationRows();
  ok(count.total === 3 && count.rows.every((x) => x.errorCause === "not-found"), `the operator's count reads them (${count.total})`);
  const preview = idx.dropUnreadRegistrationRows({});
  ok(preview.dropped === 0 && preview.wouldDrop === 3 && STALE.every((o) => cache.has(o)), "a drop without confirm reads and drops nothing");
  const one = idx.dropUnreadRegistrationRows({ origins: [STALE[0], "https://listed.acme-seller.dev"], confirm: true });
  ok(one.dropped === 1 && !cache.has(STALE[0]) && cache.has("https://listed.acme-seller.dev"), "a confirmed drop of named origins takes the unread one and never a listed one");
  const all = idx.dropUnreadRegistrationRows({ confirm: true });
  ok(all.dropped === 2 && idx.unreadRegistrationRows().total === 0 && listedOrigins().includes("https://listed.acme-seller.dev"), "a confirmed drop takes the rest and leaves every listed seller");
}

// --- 2. placeholder hosts --------------------------------------------------
for (const h of ["https://seller.example", "seller.example", "https://example.com", "https://api.example.org/v1", "https://x.test", "http://app.localhost:3000", "https://thing.invalid", "EXAMPLE.NET", "https://seller.example."]) ok(reservedExampleHost(h), `placeholder: ${h}`);
for (const h of ["https://example.dev", "https://myexample.com", "https://api.acme.dev", "https://test.io", "https://exampleapi.org", "", null]) ok(!reservedExampleHost(h), `control: ${JSON.stringify(h)} is not a placeholder`);
ok(/placeholder host \(\.example is reserved/.test(reservedHostError("https://seller.example")) && reservedHostError("https://api.acme.dev") === null, "the refusal names the reserved name");

// --- 3. the private check ---------------------------------------------------
{
  const accept = (network) => ({ scheme: "exact", network, maxAmountRequired: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1111111111111111111111111111111111111111" });
  const manifest = (network, host = "localhost:3000") => ({ name: "Acme", resources: [{ resource: `http://${host}/v1/quote`, method: "POST", description: "A quote", accepts: [accept(network)] }] });
  let v = validateSellerDocuments({});
  ok(v.status === 400 && v.body.ok === false && /paste at least one/.test(v.body.error), "nothing pasted: 400 naming the three documents");
  v = validateSellerDocuments({ origin: "http://localhost:3000", manifest: manifest("eip155:8453") });
  ok(v.status === 200 && v.body.ok === true && v.body.fetched === false && v.body.listed === false && v.body.documentsWouldList === true, "a localhost manifest with a mainnet route passes, with nothing fetched or listed");
  ok(v.body.checks.manifest.routes === 1 && v.body.checks.manifest.sample[0].route === "/v1/quote" && v.body.checks.manifest.sample[0].price === "$0.01", "the rows are the ones the registration's reader gives (route and price)");
  v = validateSellerDocuments({ origin: "http://localhost:3000", manifest: JSON.stringify(manifest("eip155:8453")) });
  ok(v.body.ok === true, "a manifest pasted as text is read the same");
  v = validateSellerDocuments({ origin: "https://api.acme.dev", manifest: manifest("base-sepolia", "api.acme.dev") });
  ok(v.body.ok === false && v.body.checks.manifest.error === TESTNET_ONLY_ERROR, "a testnet-only manifest fails with the registration's own sentence");
  v = validateSellerDocuments({ origin: "https://api.acme.dev", manifest: manifest("eip155:8453", "other-host.dev") });
  ok(v.body.ok === false && v.body.checks.manifest.routes === 0 && /no x402 surface found/.test(v.body.checks.manifest.error), "a manifest whose routes sit on another host lists nothing, as in a registration");
  v = validateSellerDocuments({ manifest: "<!doctype html><html></html>" });
  ok(v.body.checks.manifest.errorCause === "returned-html" && /HTML page, not JSON/.test(v.body.checks.manifest.error), "an HTML page pasted as the manifest reads returned-html, the crawl's cause");
  v = validateSellerDocuments({ manifest: "{not json" });
  ok(v.body.checks.manifest.errorCause === "not-json", "other text that is not JSON reads not-json");
  v = validateSellerDocuments({ origin: "https://api.acme.dev", openapi: { openapi: "3.1.0", paths: { "/a": { get: { summary: "x" } } } } });
  ok(v.body.ok === false && v.body.checks.openapi.paymentAnnotation === false, "an OpenAPI document with no payment annotation is said to list nothing by itself");
  v = validateSellerDocuments({ origin: "https://api.acme.dev", openapi: { openapi: "3.1.0", paths: { "/a": { get: { summary: "x", "x-payment-info": { price: "0.01" } } } } } });
  ok(v.body.checks.openapi.paymentAnnotation === true && v.body.checks.openapi.routes === 1, "control: one with a priced operation reads its route");
  const b64 = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [accept("eip155:8453")] })).toString("base64");
  v = validateSellerDocuments({ paymentRequired: { status: 402, headers: { "PAYMENT-REQUIRED": b64 }, body: {} } });
  ok(v.body.ok === true && v.body.checks.paymentRequired.readFrom === "PAYMENT-REQUIRED header" && v.body.checks.paymentRequired.mainnetNetworks.join() === "eip155:8453", "a 402 with its requirements in the header is read from the header");
  v = validateSellerDocuments({ paymentRequired: { status: 402, body: JSON.stringify({ accepts: [accept("base-sepolia")] }) } });
  ok(v.body.ok === false && /testnet/.test(v.body.checks.paymentRequired.error) && v.body.checks.paymentRequired.readFrom === "body", "a testnet-only 402 fails and says so");
  // A whole answer pasted with its headers, as curl prints it.
  {
    const head = (name = "PAYMENT-REQUIRED", eol = "\r\n") => ["HTTP/2 402 ", "content-type: application/json", `${name}: ${b64}`, "x-other: a:b", "", '{"error":"Payment required"}'].join(eol);
    const check = (paymentRequired) => validateSellerDocuments({ paymentRequired }).body.checks.paymentRequired;
    const verbose = `< HTTP/1.1 402 Payment Required\n< Payment-Required: ${b64}\n< \n{}`;
    const session = (eol = "\n", before = "") => `${before}* Host api.acme.dev:443 was resolved.${eol}*   Trying 192.0.2.1:443...${eol}* [HTTP/2] [1] [:path: /x]${eol}> GET /x HTTP/2${eol}> Host: api.acme.dev${eol}> Accept: */*${eol}> ${eol}* Request completely sent off${eol}< HTTP/2 402 ${eol}< content-type: application/json${eol}* Added cookie a="b" for domain api.acme.dev${eol}< payment-required: ${b64}${eol}< ${eol}{ [31 bytes data]${eol}{"error":"Payment required"}* Connection #0 to host api.acme.dev left intact`;
    for (const [what, raw] of [["curl -i", head()], ["a lowercase name and bare newlines", head("payment-required", "\n")], ["curl -v", verbose], ["a whole curl -v session", session()], ["the same with its prompt and a redirect before it", `$ curl -vL https://api.acme.dev/x\n${session("\n", "* Trying\n> GET /x HTTP/1.1\n> \n< HTTP/1.1 301 Moved\n< location: /y\n< \n* Ignoring the response-body\n")}`], ["the prompt above curl -i", `me@host ~ % curl -i https://api.acme.dev/x\n${head()}`], ["the header line alone", `Payment-Required: ${b64}`], ["an earlier answer above it", `HTTP/1.1 301 Moved\r\nlocation: /x\r\n\r\n${head()}`]]) {
      const c = check(raw);
      ok(c.ok === true && c.status === 402 && c.readFrom === "PAYMENT-REQUIRED header", `a raw 402 is read from its header: ${what} (${c.error || "ok"})`);
    }
    ok(/status is 200/.test(check(head().replace("402", "200")).error) && /whole answer as text/.test(check("payment required please").error) && /no payment requirements/.test(check("HTTP/1.1 402 Payment Required\r\n\r\nnope").error), "another status, plain text and a 402 with no requirements keep their own causes");
    const v1 = JSON.stringify({ x402Version: 1, accepts: JSON.parse(Buffer.from(b64, "base64").toString("utf8")).accepts });
    const bodyOnly = `* Trying\n> GET /x HTTP/1.1\n>\n< HTTP/1.1 402 Payment Required\n< content-type: application/json\n<\n${v1}`;
    ok(["", "\n* Connection #0 to host api.acme.dev left intact", "* Connection #0 to host api.acme.dev left intact\n"].every((end) => parseRawAnswer(bodyOnly + end).body.trim() === v1) && parseRawAnswer("> GET /x HTTP/1.1\n> Host: a.example") === null, "curl's own lines around a 402's body are not read as the body, and a request alone is no answer");
    const t0 = oursMs(); check("* Connection #0 to host a left intact ".repeat(13_000)); check(`< HTTP/1.1 402 x\n< \n${"* Connection #0 to host a left intact ".repeat(13_000)}`); check("> a\n".repeat(130_000)); check(`HTTP/1.1 402 x\n${"a:b\n".repeat(120_000)}`); check("HTTP/1.1 402 x\n\n".repeat(30_000)); check("x".repeat(512 * 1024));
    const readMs = oursMs() - t0;
    ok(readMs < 1000, `a paste at the size limit is read quickly (${Math.round(readMs)} ms)`);
    // The paste box sends such a paste whole, and only the body of an answer that is no 402.
    const { runInNewContext } = await import("node:vm");
    const js = (await import("node:fs")).readFileSync(new URL("../assets/js/seller-check.js", import.meta.url), "utf8");
    const sent = (text) => {
      let submit, body; const el = (value = "") => ({ value, textContent: "", focus() {}, appendChild() {}, addEventListener: (_t, f) => { submit = f; } });
      const els = { "check-doc": el(), "check-out": el(), "check-text": el(text), "check-origin": el("") };
      runInNewContext(js, { document: { getElementById: (id) => els[id], createElement: () => el() }, fetch: (_u, o) => { body = JSON.parse(o.body); return new Promise(() => {}); }, atob });
      submit({ preventDefault() {} }); return body;
    };
    ok(sent(head()).paymentRequired === head() && sent(verbose).paymentRequired === verbose && check(sent(session()).paymentRequired).readFrom === "PAYMENT-REQUIRED header" && check(sent(bodyOnly).paymentRequired).status === 402 && check(sent(`$ curl -i https://api.acme.dev/x\n${head()}`).paymentRequired).ok && check(sent(head()).paymentRequired).ok, "the paste box sends a raw 402 whole");
    ok(sent('$ curl -v https://a.example\n* Trying\n> GET / HTTP/1.1\n> \n< HTTP/1.1 200 OK\n< x: y\n< \n{"resources":[]}* Connection #0 to host a.example left intact').manifest === '{"resources":[]}', "a manifest pasted from a curl -v session is sent as the manifest");
    ok(sent('HTTP/2 200\r\ncontent-type: application/json\r\n\r\n{"resources":[]}').manifest === '{"resources":[]}' && sent('{"resources":[]}').manifest === '{"resources":[]}' && sent(b64).paymentRequired.headers["PAYMENT-REQUIRED"] === b64, "a manifest pasted with its headers is sent as the manifest; the other pastes are sent as before");
  }
  v = validateSellerDocuments({ paymentRequired: { status: 200, body: {} } });
  ok(v.body.ok === false && /status is 200/.test(v.body.checks.paymentRequired.error), "an answer that is not a 402 fails on its status");
  v = validateSellerDocuments({ paymentRequired: { status: 402, body: "payment required" } });
  ok(v.body.ok === false && /no payment requirements/.test(v.body.checks.paymentRequired.error) && /not JSON/.test(v.body.checks.paymentRequired.error), "a 402 with no readable requirements says where it looked");
  // Listed is not payable: each of these is listed by a registration and stops
  // a stock buyer, so the check names it.
  const good = { ...accept("eip155:8453"), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
  const one = (over, path = "/v1/quote") => validateSellerDocuments({ origin: "https://api.acme.dev", manifest: { resources: [{ resource: `https://api.acme.dev${path}`, method: "POST", accepts: [{ ...good, ...over }] }] } }).body;
  ok(one({}).warnings === undefined && one({}).buyersCanPay === true, "control: a manifest a buyer can pay draws no warning, and says they can");
  for (const [what, field, over] of [["no price", "amount", { maxAmountRequired: undefined }], ["a price in dollars", "amount", { maxAmountRequired: "0.01" }], ["a bare chain id", "network", { network: "8453" }], ["no payTo", "payTo", { payTo: undefined }], ["a placeholder payTo", "payTo", { payTo: "0xYourWalletAddress" }], ["another chain's token", "asset", { asset: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" }], ["the wrong token name", "extra.name", { extra: { name: "USDC", version: "2" } }]]) {
    const b = one(over);
    ok(b.documentsWouldList === true && b.buyersCanPay === false && b.warnings.some((w) => w.field === field && w.stops === true), `${what}: listed, and the check says buyers cannot pay it (${field})`);
  }
  {
    // What a stock buyer cannot sign, as a first-time seller wrote it.
    const usdcBase = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", to = "0x1111111111111111111111111111111111111111";
    const good = { scheme: "exact", network: "eip155:8453", amount: "10000", asset: usdcBase, payTo: to, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
    const live = (a, x402Version = 2) => validateSellerDocuments({ paymentRequired: { status: 402, body: { x402Version, accepts: [a] } } }).body;
    const stops = (b, field) => b.buyersCanPay === false && b.warnings.some((w) => w.field === field && w.stops);
    ok(live(good).warnings === undefined, "control: a complete 402 draws no warning");
    ok(stops(live({ ...good, extra: undefined }), "extra") && /USD Coin/.test(JSON.stringify(live({ ...good, extra: undefined }).warnings)), "a 402 without the token's name and version is one a stock buyer cannot sign, and the check gives both");
    ok(stops(live({ ...good, network: "base" }), "network") && /eip155:8453/.test(JSON.stringify(live({ ...good, network: "base" }).warnings)), "a version 1 network name in a version 2 answer is named with the version 2 one");
    ok(live({ scheme: "exact", network: "base", maxAmountRequired: "10000", asset: usdcBase, payTo: to, maxTimeoutSeconds: 60, extra: good.extra }, 1).warnings === undefined, "control: the same name in a version 1 answer is right");
    const listed = (accept, origin = "https://api.acme.dev", resource = "https://api.acme.dev/v1/quote") => validateSellerDocuments({ origin, manifest: { x402Version: 2, resources: [{ resource, method: "POST", accepts: [accept] }] } }).body;
    ok(stops(listed({ ...good, scheme: undefined }), "scheme"), "a missing scheme is named");
    ok(stops(listed({ ...good, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }), "payTo"), "a 0x address on Solana is named");
    {
      const b = listed({ ...good, extra: undefined }), w = b.warnings.find((x) => x.field === "extra");
      ok(b.buyersCanPay === null && w.confirm === true && w.stops === false && /confirm that the route's own 402 has it: a buyer cannot pay without it/.test(w.message) && /paste the 402/.test(b.buyersCanPayNote), "a manifest that leaves the signing name out must be fixed or confirmed in its 402, and the check does not say buyers can pay");
      const settled = validateSellerDocuments({ origin: "https://api.acme.dev", manifest: { x402Version: 2, resources: [{ resource: "https://api.acme.dev/v1/quote", method: "POST", accepts: [{ ...good, extra: undefined }] }] }, paymentRequired: { status: 402, body: { x402Version: 2, accepts: [good] } } }).body;
      ok(settled.buyersCanPay === true && !settled.warnings, "and once that 402 is pasted and has it, the answer is that buyers can pay");
    }
    ok(listed({ ...good, amount: "1" }).warnings.some((w) => w.field === "amount" && /0\.000001/.test(w.message)), "a price far below a cent is pointed out");
    ok(listed(good, "http://api.acme.dev").warnings.some((w) => w.field === "origin" && /https only/.test(w.message)), "an http origin is told registration takes https only");
    ok(listed(good, "https://api.acme.dev/v1/quote").warnings.some((w) => w.field === "origin" && /one of your routes/.test(w.message)), "an origin that is one route is named");
    ok(listed(good, "https://api.acme.dev", "api.acme.dev/v1/quote").warnings.some((w) => w.field === "resource" && /https:\/\/api\.acme\.dev/.test(w.message)), "a route address without https:// is named");
    const spec = { openapi: "3.1.0", paths: { "/v1/quote": { post: { "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.10" }, protocols: ["x402"] }, responses: { 402: { description: "Payment Required" } } } } } };
    const both = validateSellerDocuments({ origin: "https://api.acme.dev", manifest: { x402Version: 2, resources: [{ resource: "https://api.acme.dev/v1/quote", method: "POST", accepts: [good] }] }, openapi: spec }).body;
    ok((both.warnings || []).some((w) => w.document === "openapi" && w.field === "price" && /\$0\.1 here and \$0\.01/.test(w.message)), `two documents with two prices are named (${JSON.stringify(both.warnings || both.error)})`);
    const bare = validateSellerDocuments({ origin: "https://api.acme.dev", manifest: { resources: ["https://api.acme.dev/v1/quote"] } }).body;
    ok(bare.warnings.some((w) => w.field === "accepts" && !w.stops), "a route with no price in the manifest is told to paste its 402");
  }
  ok(one({ network: "eip155:8435" }).warnings.some((w) => w.field === "network" && /8453/.test(w.message)), "an unknown chain id is named, with Base's");
  ok(one({}, "/v1/{id}").warnings.some((w) => w.field === "route") && one({}, "/v1/{id}").buyersCanPay === true, "a placeholder in a route is a warning and does not say buyers cannot pay");
  v = validateSellerDocuments({ origin: "https://api.acme.dev", manifest: { resources: [{ resource: "https://api.acme.dev/v1/quote", method: "POST", accepts: [good] }] }, paymentRequired: { status: 402, body: { accepts: [{ ...good, maxAmountRequired: "20000" }] } } });
  ok(v.body.warnings.some((w) => w.document === "paymentRequired" && /\$0\.02 .*\$0\.01/.test(w.message)), "a 402 that asks another price than the manifest lists is named with both");
  v = validateSellerDocuments({ origin: "https://api.acme.dev", manifest: { x402Version: 2, accepts: [good] } });
  ok(v.body.ok === false && /looks like the 402 answer/.test(v.body.checks.manifest.error), "a 402 body pasted as the manifest is named as one");
  {
    // The route's 402, the manifest and the OpenAPI document, compared.
    const O = "https://api.acme.dev", to2 = "0x2222222222222222222222222222222222222222", v2 = { ...good, maxAmountRequired: undefined, amount: "10000" };
    const m = (over = {}, entry = {}) => ({ x402Version: 2, resources: [{ resource: `${O}/v1/quote`, method: "POST", accepts: [{ ...v2, ...over }], ...entry }] });
    const pay = (over = {}, more = {}) => ({ status: 402, body: { x402Version: 2, accepts: [{ ...v2, ...over }] }, ...more });
    const run = (o) => validateSellerDocuments({ origin: O, ...o }).body;
    const named = (b, document, field) => (b.warnings || []).some((w) => w.document === document && w.field === field && w.stops === false);
    ok(!run({ manifest: m(), paymentRequired: pay({}, { method: "POST" }) }).warnings, "control: a manifest and a 402 that agree draw no warning");
    ok(!run({ manifest: m({ payTo: v2.payTo.toUpperCase().replace("0X", "0x") }), paymentRequired: pay() }).warnings, "control: one address in two letter cases is one address");
    ok(named(run({ manifest: m(), paymentRequired: pay({ payTo: to2 }) }), "paymentRequired", "payTo"), "a 402 that pays another address than the manifest lists is named");
    ok(named(run({ manifest: m(), paymentRequired: pay({ network: "eip155:137", asset: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359" }) }), "paymentRequired", "network"), "and one on another network");
    ok(named(run({ manifest: m(), paymentRequired: pay({}, { method: "GET" }) }), "paymentRequired", "method"), "and one that answered another method");
    const spec = (verb) => ({ openapi: "3.1.0", paths: { "/v1/quote": { [verb]: { "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.01" }, protocols: ["x402"] } } } } });
    ok(named(run({ manifest: m({}, { method: "GET" }), openapi: spec("post") }), "openapi", "method"), "an OpenAPI document that gives a route another method than the manifest is named");
    ok(!run({ manifest: m(), openapi: spec("post") }).warnings && !run({ manifest: m({}, { method: undefined }), openapi: spec("post") }).warnings, "control: the same method, or a manifest that names none, draws none");
    // Prices no buyer pays.
    ok(run({ manifest: m({ amount: "10000000000000000" }) }).warnings.some((w) => w.field === "amount" && !w.stops && /\$10,000,000,000 a call/.test(w.message) && /6 decimals, not 18/.test(w.message)), "an amount in 18 decimals shows the price it is read as");
    const dear = structuredClone(spec("post")); dear.paths["/v1/quote"].post["x-payment-info"].price.amount = "10000";
    ok(run({ openapi: dear }).warnings.some((w) => w.field === "price" && !w.stops && /\$10,000 a call/.test(w.message) && /in dollars/.test(w.message)), "an OpenAPI price written in token units shows the price it is read as");
    ok(run({ manifest: m({ amount: "3000000" }) }).buyersCanPay === true && /stops at \$1 a call/.test(run({ manifest: m({ amount: "3000000" }) }).warnings[0].message) && !run({ manifest: m({ amount: "1000000" }) }).warnings, "a price over a stock buyer's own limit is said, and a price at it is not");
    // An address with a path.
    ok(validateSellerDocuments({ origin: `${O}/v1/`, manifest: m() }).body.warnings.some((w) => w.field === "origin" && w.message.includes(`${O}/v1/.well-known/x402`) && w.message.includes(`give ${O}`)), "an address with a path is told where a registration looks for the manifest");
    // Why no route was found.
    const cause = (o) => { const c = validateSellerDocuments(o).body.checks.manifest; return `${c.noRouteCause} ${(c.hostsFound || []).join(",")}`; };
    const at = (host) => ({ x402Version: 2, resources: [{ resource: `${host}/v1/quote`, method: "POST", accepts: [v2] }] });
    assert.equal(cause({ manifest: m() }), "no-address api.acme.dev");
    assert.equal(cause({ origin: O, manifest: at("https://other-host.dev") }), "other-host other-host.dev");
    assert.equal(cause({ origin: O, manifest: at("http://localhost:3000") }), "localhost localhost:3000");
    assert.equal(cause({ origin: O, manifest: spec("post") }), "openapi-as-manifest ");
    assert.equal(cause({ origin: O, manifest: { resources: [] } }), "no-routes ");
    assert.equal(cause({ origin: `${O}/docs`, manifest: m() }), "outside-path api.acme.dev");
    ok(true, "a manifest that lists nothing names its cause and the hosts it was written for");
    // One bad option beside a good one, and one ahead of it.
    const two = run({ paymentRequired: { status: 402, body: { x402Version: 2, accepts: [v2, { ...v2, network: "base" }] } } });
    ok(two.buyersCanPay === true && two.warnings.length === 1 && two.warnings[0].option === 2 && two.warnings[0].stops === false, "one broken option beside a good one: buyers can pay, with a warning that names the option");
    ok(/such|0xYourWalletAddress/.test(run({ paymentRequired: pay({ payTo: undefined }) }).warnings[0].message), "a missing payTo shows the format to write");
    // The check's own examples are ones it passes.
    ok(!JSON.stringify(validateSellerDocuments({}).body.example).includes("maxAmountRequired"), "the example in the refusal uses version 2's own field");
  }
  ok(validateSellerDocuments({ origin: "ftp://x", manifest: {} }).status === 400, "an origin that is not http or https is refused");
}

// --- 5. the owner's listing choice -----------------------------------------
ok(parseOwnerChoice("remove") === "remove" && parseOwnerChoice("# mine\n\n  List-Only  \nremove") === "list-only" && parseOwnerChoice("listed\n") === "listed", "the file's first line that is not a comment is the word");
for (const bad of ["", "delete", "remove now", "# remove", "<html>remove</html>", null, 7]) ok(parseOwnerChoice(bad) === null, `not a word: ${JSON.stringify(bad)}`);
{
  __resetOwnerListOnlyForTests();
  const O = "https://owned.acme-seller.dev";
  const reader = (text, { unreached = false } = {}) => async (_o, path, opts) => { assert.equal(path, OWNER_CHOICE_PATH); assert.equal(opts.text, true); if (unreached) opts.noAnswer(); return text; };
  const apply = (text, o = O, opt) => applyOwnerChoice(o, { baseUrl: "https://agent402.test", operatorMailbox: "help@agent402.test", read: reader(text, opt) });
  idx.__testSeedCache([[O, goodEntry()]]);
  let a = await apply(null);
  ok(a.status === 404 && a.body.ok === false && a.body.changed === false && a.body.file === OWNER_CHOICE_PATH && listedOrigins().includes(O), "no file: 404, nothing changed");
  a = await apply(null, O, { unreached: true });
  ok(a.status === 502 && a.body.changed === false, "an origin that did not answer: 502, nothing changed");
  a = await apply("please remove me");
  ok(a.status === 422 && a.body.changed === false && listedOrigins().includes(O), "a file that holds no word: 422, nothing changed");

  a = await apply("list-only");
  ok(a.status === 200 && a.body.applied === "list-only" && a.body.changed === true, "list-only is applied");
  ok(ownerListedOnly(O) && sellerListedOnly(O) && sellerListedOnly(`${O}/v1/x`) && listedOrigins().includes(O), "the router reads the host as listed and not bought, and the origin stays in the index");
  ok(!sellerListedOnly("https://other.acme-seller.dev") && !sellerListedOnly("https://acme-seller.dev"), "control: only that exact host, never a sibling or the parent domain");
  a = await apply("list-only");
  ok(a.status === 200 && a.body.changed === false, "the same word again changes nothing");
  // A process that starts reads the stored choices at once, before the router asks about any seller.
  __resetOwnerListOnlyForTests();
  const settled = async (ms) => { const end = Date.now() + ms; while (!ownerListOnlyCount().loadedAt && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); return ownerListOnlyCount(); };
  ok(startOwnerListOnly() === undefined, "the boot read is started, never awaited");
  ok((await settled(5_000)).hosts === 1 && sellerListedOnly(O), "a fresh process holds the choice after its boot read");
  // A first read that fails is tried again within seconds, not at the next refresh.
  __resetOwnerListOnlyForTests();
  const file = process.env.OWNER_LIST_ONLY_FILE;
  renameSync(file, `${file}.kept`); mkdirSync(file);
  startOwnerListOnly();
  await new Promise((r) => setTimeout(r, 300));
  ok(ownerListOnlyCount().loadedAt === null, "precondition: the first read failed");
  rmdirSync(file); renameSync(`${file}.kept`, file);
  ok((await settled(10_000)).hosts === 1 && sellerListedOnly(O), "the failed first read is tried again and lands");
  a = await apply("listed");
  ok(a.status === 200 && a.body.applied === "listed" && a.body.changed === true && !sellerListedOnly(O), "listed lifts it");

  a = await apply("remove");
  ok(a.status === 200 && a.body.applied === "remove" && a.body.changed === true && idx.isRemovedOrigin(O) && !cache.has(O) && idx.removalMadeBy(O) === "owner", "remove withdraws the origin, recorded as the owner's own removal");
  r = await idx.registerOrigin(O, { crawl: async () => goodEntry() });
  ok(r.listed === false && r.removed === true, "a removed origin is not listed again by a registration");
  a = await apply("listed");
  ok(a.status === 200 && a.body.changed === true && !idx.isRemovedOrigin(O) && /register the origin/.test(a.body.note), "listed lifts the owner's own removal and says to register");
  r = await idx.registerOrigin(O, { crawl: async () => goodEntry() });
  ok(r.listed === true, "and the origin registers again");

  // Two sellers on one host: a path seller's file speaks for its own prefix.
  {
    const S = "https://shared.acme-apps.dev", A = `${S}/app/attacker`, V = `${S}/app/victim`;
    const bought = (...refs) => refs.every((x) => !sellerListedOnly(x));
    a = await apply("list-only", A);
    ok(a.body.changed === true && sellerListedOnly(A) && sellerListedOnly(`${A}/paid?x=1`), "shared host: a path seller's list-only covers its own prefix");
    ok(bought(V, `${V}/paid`, S, `${S}/app`, `${S}/app/attacker2`, `${S}:8443/app/attacker`), "and never its neighbor, a longer name, the parent path, the host or another port");
    ok(ownerListedOnly(`${S}/%61pp/attack%65r/paid`), "a path spelled with escaped letters is the same seller");
    a = await apply("listed", V);
    ok(a.body.changed === false && sellerListedOnly(A), "a neighbor's listed does not lift it");
    a = await apply("remove", V);
    ok(idx.isRemovedOrigin(V) && !idx.isRemovedOrigin(A) && !idx.isRemovedOrigin(S) && sellerListedOnly(A), "a neighbor's remove removes only itself and leaves the choice");
    a = await apply("listed", A);
    ok(bought(A) && idx.isRemovedOrigin(V), "its own listed lifts its own choice, not the neighbor's removal");
    await apply("listed", V);
    // The root owner speaks for the host, and no path seller lifts that.
    a = await apply("list-only", S);
    ok(sellerListedOnly(S) && sellerListedOnly(A) && sellerListedOnly(`${V}/paid`) && bought("https://other.acme-apps.dev"), "a root choice covers every path on that host only");
    a = await apply("listed", A);
    ok(a.body.changed === false && /whole host still holds/.test(a.body.note) && sellerListedOnly(A) && sellerListedOnly(V), "a path seller's listed does not lift the root's, and is told so");
    a = await apply("listed", S);
    ok(a.body.changed === true && bought(S, A, V), "the root's own listed does");
    // A record kept by host name, from before the prefix was kept.
    writeFileSync(process.env.OWNER_LIST_ONLY_FILE, JSON.stringify({ hosts: { "shared.acme-apps.dev": { at: 1 } } }));
    __resetOwnerListOnlyForTests();
    a = await apply("listed", A);
    ok(a.body.changed === false && [S, A, V, `${S}:8443`].every((x) => sellerListedOnly(x)), "an older record by host still means the whole host, and a path seller does not lift it");
    a = await apply("list-only", S);
    ok(a.body.changed === false, "the root owner's same choice is already in force");
    a = await apply("listed", S);
    ok(a.body.changed === true && bought(S, A, V, `${S}:8443`), "and the root owner lifts it");
    __resetOwnerListOnlyForTests();
    await loadOwnerListOnly();
    ok(bought(S, A, V), "in the stored document too");
    // Where the file was served.
    const served = (finalUrl) => async () => ({ ok: true, status: 200, url: finalUrl, text: async () => "list-only" });
    const readAt = (key, finalUrl) => idx.readOriginMarker(key, OWNER_CHOICE_PATH, { text: true, fetchImpl: served(finalUrl) });
    ok(await readAt(S, `${S}${OWNER_CHOICE_PATH}`) === "list-only" && await readAt(A, `${A}${OWNER_CHOICE_PATH}`) === "list-only", "control: a file served where its seller is read");
    ok(await readAt(S, `${A}${OWNER_CHOICE_PATH}`) === null && await readAt(V, `${A}${OWNER_CHOICE_PATH}`) === null, "a root or a neighbor redirected to another seller's file is not read");
  }

  // An operator's removal is never lifted by the file.
  const P = "https://operator-removed.acme-seller.dev";
  ok(idx.removeOrigin(P, { note: "operator" }).removed === true && idx.removalMadeBy(P) === "operator", "precondition: an operator's removal");
  for (const word of ["listed", "list-only"]) {
    a = await apply(word, P);
    ok(a.status === 409 && a.body.changed === false && idx.isRemovedOrigin(P) && !sellerListedOnly(P), `the file's ${word} does not lift an operator's removal (409)`);
  }
  a = await apply("remove", P);
  ok(a.status === 200 && a.body.changed === false && idx.removalMadeBy(P) === "operator", "and its remove leaves the operator's record as it is");
}

// --- booted: the routes and the pages ---------------------------------------
const TOKEN = "seller-first-use-operator-token";
const srv = await bootServer({ stores: "seller-first-use", timeoutMs: 120_000, env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false" } });
try {
  const base = srv.url;
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  let res = await post("/api/index/register", { origin: "https://seller.example" });
  let j = await res.json();
  ok(res.status === 400 && j.ok === false && j.listed === false && j.errorCode === "placeholder_host", `the documented example host is refused before any read (${res.status})`);
  res = await post("/api/index/register", { origin: "https://api.acme-seller.dev", replaces: "https://old.example" });
  ok(res.status === 400 && (await res.json()).errorCode === "placeholder_host", "a placeholder named as replaces is refused too");
  res = await post("/api/mpp-index/register", { origin: "https://example.com" });
  ok(res.status === 400 && (await res.json()).errorCode === "placeholder_host", "the MPP register refuses a placeholder host");
  j = await (await fetch(`${base}/api/index`)).json();
  ok(!(j.sellers || []).some((s) => /example/.test(s.origin)), "no row exists for a placeholder host");
  // An address typed without https:// is read as https, as the free check does.
  res = await post("/api/index/register", { origin: "seller.example" });
  { const b = await res.json(); assert.equal(b.errorCode, "placeholder_host"); }
  for (const [raw, want] of [["api.acme.dev", "https://api.acme.dev"], [" api.acme.dev:8443/v1 ", "https://api.acme.dev:8443/v1"], ["http://api.acme.dev", "http://api.acme.dev"], ["javascript:alert(1)", "javascript:alert(1)"], [undefined, undefined]]) assert.equal(idx.withHttpsScheme(raw), want);
  res = await post("/api/index/register", { origin: "not a url" });
  j = await res.json();
  ok(res.status === 400 && j.ok === false && j.validate === `${base}${INDEX_VALIDATE_PATH}`, "a registration refusal names the private check");

  res = await post(INDEX_VALIDATE_PATH, { origin: "http://localhost:3000", manifest: { name: "A", resources: [{ resource: "http://localhost:3000/v1/q", method: "POST", accepts: [{ scheme: "exact", network: "eip155:8453", maxAmountRequired: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1111111111111111111111111111111111111111" }] }] } });
  j = await res.json();
  ok(res.status === 200 && j.ok === true && j.fetched === false && j.checks.manifest.routes === 1, "the private check answers a localhost manifest over HTTP");
  res = await post(INDEX_VALIDATE_PATH, { manifest: "x".repeat(600 * 1024) });
  ok(res.status === 413, `a body over the bound is refused (${res.status})`);
  res = await post(INDEX_VALIDATE_PATH, { manifest: { name: "A", pad: "y".repeat(200 * 1024), resources: [] } });
  ok(res.status === 200, "a 200 KB document is read (past the global 100 KB parser)");
  ok((await fetch(`${base}${INDEX_VALIDATE_PATH}`)).status === 405, "a GET is answered 405 with the method");

  res = await post(OWNER_CHOICE_API, { origin: "https://seller.example" });
  ok(res.status === 400 && (await res.json()).errorCode === "placeholder_host", "the listing choice call refuses a placeholder host");
  res = await post(OWNER_CHOICE_API, { origin: "http://api.acme-seller.dev" });
  ok(res.status === 400, "and an origin that is not an https URL");
  res = await post(OWNER_CHOICE_API, { origin: "no-such-host.acme-seller.dev" });
  ok(res.status === 502 && (await res.json()).origin !== undefined, `a bare host name is read as its https origin, as a registration reads it (${res.status})`);

  ok((await fetch(`${base}/__operator/sellers/unread.json`)).status === 404, "the unread-rows count is not served without the operator token");
  res = await fetch(`${base}/__operator/sellers/unread.json`, { headers: { "x-operator-token": TOKEN } });
  j = await res.json();
  ok(res.status === 200 && j.total === 0, "with it, a fresh boot counts none");
  res = await post("/__operator/sellers/unread/drop", { confirm: "true" }, { "x-operator-token": TOKEN });
  ok(res.status === 400, "a confirm that is not a JSON boolean drops nothing");

  // 6. markdown
  res = await fetch(`${base}/sell`, { headers: { accept: "text/markdown" } });
  let md = await res.text();
  ok(res.status === 200 && /^text\/markdown/.test(res.headers.get("content-type")) && /^---\n(?:[^\n]*\n)+?---\n\n# /.test(md), "/sell answers markdown to an Accept that prefers it: front matter, then the page's own heading");
  ok(md.includes("YOUR-API-HOST") && !md.includes("seller.example"), "its register one-liner carries a placeholder the reader replaces, not an example host");
  ok(md.includes(INDEX_VALIDATE_PATH) && md.includes(OWNER_CHOICE_PATH) && md.includes(OWNER_CHOICE_API), "it documents the private check and the listing choice file");
  ok(/hosted index/.test(md) && /503/.test(md), "and says where the re-check runs");
  res = await fetch(`${base}/sell.md`);
  ok(res.status === 200 && /^text\/markdown/.test(res.headers.get("content-type")), "/sell.md is served");
  res = await fetch(`${base}/sell`, { headers: { accept: "text/html" } });
  ok(/^text\/html/.test(res.headers.get("content-type")), "control: a browser still gets HTML");
  res = await fetch(`${base}/how-to-pay`, { headers: { accept: "text/markdown" } });
  ok(res.status === 200 && /^text\/markdown/.test(res.headers.get("content-type")), "/how-to-pay answers markdown too");
  for (const url of ["/sell", "/sell.md"]) {
    const page = (await (await fetch(`${base}${url}`)).text()).replace(/<[^>]+>/g, "").replace(/&quot;/g, "\"").replace(/&gt;/g, ">").replace(/&#0*39;/g, "'");
    ok(/"replaces":"https:\/\/YOUR-OLD-HOST"/.test(page) && page.includes("echo remove > public/.well-known/agent402-removal.txt") && page.includes("echo list-only >") && page.includes(`curl -X POST ${"http"}`) && page.includes("/api/index/check"), `${url} has the move, removal, list-only and live check calls to copy`);
  }
  const spec = await (await fetch(`${base}/openapi.json`)).json();
  for (const p of ["register", "check", "validate", "owner-choice"]) ok(spec.paths[`/api/index/${p}`]?.post, `openapi.json has /api/index/${p}`);
  {
    const example = spec.paths["/api/index/validate"].post.requestBody.content["application/json"].example;
    const read = validateSellerDocuments(example).body;
    ok(read.ok && read.buyersCanPay === true && !read.warnings, "and its check example is one the check passes");
  }
  for (const url of ["/llms.txt", "/SKILL.md", "/docs"]) {
    const t = await (await fetch(`${base}${url}`)).text();
    ok(["check", "register", "owner-choice"].every((w) => t.includes(w)) && t.includes("/api/index/check"), `${url} names the check, register and removal calls`);
  }
  const guide = await (await fetch(`${base}/guides/sell-your-api-over-x402`)).text();
  ok(/npm install express @x402\/express @x402\/core @x402\/evm/.test(guide) && /Choosing a facilitator for mainnet/.test(guide), "the selling guide has its install line and what to look for in a mainnet facilitator");
  const llms = await (await fetch(`${base}/llms.txt`)).text();
  ok(!/any page as markdown/.test(llms), "llms.txt no longer says any page has a markdown copy");
  // Both new routes are free, so each is rate limited per network address:
  // drive each past its limit and read the refusal (last, so nothing above
  // meets a spent allowance).
  let codes = [];
  for (let i = 0; i < 24; i++) codes.push((await post(INDEX_VALIDATE_PATH, { manifest: { name: "A", resources: [] } })).status);
  ok(codes.includes(429) && codes[0] !== 429, `the private check refuses a caller past its per-minute allowance (${codes.filter((c) => c === 429).length} of 24 refused)`);
  codes = [];
  for (let i = 0; i < 14; i++) codes.push((await post(OWNER_CHOICE_API, { origin: "https://no-such-host.acme-seller.dev" })).status);
  ok(codes.includes(429), `the listing choice call refuses a caller past its hourly allowance (answers: ${codes.join(" ")})`);
} finally { await srv.stop(); }

console.log(`\n${n} checks passed`);
process.exit(0);
