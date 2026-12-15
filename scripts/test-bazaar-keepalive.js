// The keep-alive must actually run on a schedule, and page when it doesn't.
//
// CDP's seller docs: "Resources that go 30 days without a settlement are
// removed." Measured 2026-08-31: our oldest surviving Bazaar listing was dated
// exactly 30 days back and 405 of 573 routes had aged out - not a registration
// failure, a cull. scripts/refresh-bazaar.js already carried the remedy
// (MODE=sweep) and had been wired to workflow_dispatch ONLY, so it had never
// run on a cadence in the catalog's life.
//
// So the properties worth pinning are not about the payment logic - that script
// is unchanged and tested elsewhere - but about the things that would silently
// undo this again: no schedule, too slow a cadence, a missing key treated as a
// skip, or a failure nobody hears about.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const wf = await readFile(new URL("../.github/workflows/bazaar-keepalive.yml", import.meta.url), "utf8");

ok(/^on:/m.test(wf) && /schedule:/.test(wf), "it is scheduled at all - the whole defect was a dispatch-only job");

// Cadence: a 30-day rule needs real headroom, because GitHub throttles
// schedules (measured 2026-08-30: a */15 cron delivered one run in 9.8 hours).
const cron = (wf.match(/cron:\s*"([^"]+)"/) || [])[1] || "";
const dom = cron.split(/\s+/)[2], dow = cron.split(/\s+/)[4];
ok(cron !== "", `carries a cron (${cron})`);
ok(dow !== "*" && dom === "*", "weekly, not monthly - four missed runs still leave the listings alive");

ok(/MODE:\s*sweep/.test(wf), "uses the sweep mode that re-settles every affordable route");
// The scheduled ceiling and the per-batch cap: a fixed-price route above the
// ceiling has no scheduled buyer, and a batch whose estimate is over the cap
// refuses to start.
const ceiling = Number((wf.match(/MAX_PRICE_USD:\s*\$\{\{\s*inputs\.max_price_usd\s*\|\|\s*'([0-9.]+)'/) || [])[1]);
const batchCap = Number((wf.match(/MAX_SPEND_USD:\s*\$\{\{\s*inputs\.max_spend_usd\s*\|\|\s*'([0-9.]+)'/) || [])[1]);
ok(ceiling >= 0.1, `the scheduled pass buys routes priced up to at least $0.10 (${ceiling})`);
ok(batchCap >= 2 && batchCap <= 5, `the per-batch cap leaves room for a batch with every route due and stays bounded (${batchCap})`);
// A weekly pass with a 21-day threshold reaches a listing once before the
// 30-day removal (at 21 to 28 days); at 14 it reaches it twice.
const staleDays = Number((wf.match(/STALE_DAYS:\s*\$\{\{\s*inputs\.stale_days\s*\|\|\s*'([0-9]+)'/) || [])[1]);
ok(staleDays >= 7 && staleDays <= 16, `the scheduled pass buys a listing with no settlement in ${staleDays} days, early enough for a second weekly attempt`);
ok(/SLUGS:\s*\$\{\{\s*inputs\.slugs\s*\}\}/.test(wf), "a dispatch can name exact slugs");
// The script's own money bounds and request shapes.
{
  const { examplesFromSpec, sweepRequest, atRiskFailures, sweepVerdict } = await import("./refresh-bazaar.js");
  const src = await readFile(new URL("./refresh-bazaar.js", import.meta.url), "utf8");
  ok(/if \(estCost > MAX_SPEND_USD\) \{[\s\S]{0,200}return 2;/.test(src), "a pass whose estimate is over the spend cap refuses to start");
  ok(/Math\.min\(MAX_PRICE_USD \+ 0\.05, MAX_SPEND_USD\)/.test(src), "one signature pays at most the per-route ceiling plus five cents, never above the run's cap");
  const ex = examplesFromSpec({ paths: {
    "/v1/audio/transcriptions": { post: { requestBody: { content: { "multipart/form-data": { example: { file: "<audio bytes, multipart part named file>", language: "en" } } } } } },
    "/api/hash": { post: { requestBody: { content: { "application/json": { example: { text: "hello" } } } } } },
    "/api/time": { get: { parameters: [{ name: "tz", example: "UTC" }] } },
  } });
  ok(ex.multipart.has("POST /v1/audio/transcriptions") && !ex.multipart.has("POST /api/hash") && ex.get("POST /api/hash").text === "hello", "a multipart operation is told apart from a JSON one");
  const clip = async () => new Uint8Array([82, 73, 70, 70]);
  const mp = await sweepRequest({ method: "POST", path: "/v1/audio/transcriptions" }, ex, { target: "http://t", headers: { "X-H": "1" }, clip });
  ok(mp.init.body instanceof FormData && mp.init.body.get("file") instanceof Blob && mp.init.body.get("file").size === 4 && mp.init.body.get("language") === "en" && !("Content-Type" in mp.init.headers) && mp.init.headers["X-H"] === "1", "a multipart route is paid with a file part and its text fields, with no JSON content type");
  const js = await sweepRequest({ method: "POST", path: "/api/hash" }, ex, { target: "http://t", headers: { "X-H": "1" }, clip });
  ok(js.init.body === '{"text":"hello"}' && js.init.headers["Content-Type"] === "application/json" && js.init.headers["X-H"] === "1" && js.url === "http://t/api/hash", "a JSON route is paid with its JSON example and the caller's headers");
  const gt = await sweepRequest({ method: "GET", path: "/api/time" }, ex, { target: "http://t", headers: { "X-H": "1" }, clip });
  ok(gt.url === "http://t/api/time?tz=UTC" && gt.init.body === undefined && gt.init.headers["X-H"] === "1", "a GET route is paid with its query example and the caller's headers");
  // A quoted route is paid with its fromInput, never its published example
  // (which can quote over the list price the buy holds each signature to).
  ex.set("POST /api/brief", { sites: [1, 2, 3, 4, 5, 6] });
  const fl = await sweepRequest({ method: "POST", path: "/api/brief", fromInput: { sites: [1] } }, ex, { target: "http://t", headers: { "X-H": "1" }, clip });
  ok(fl.init.body === '{"sites":[1]}' && fl.init.headers["Content-Type"] === "application/json" && fl.init.headers["X-H"] === "1", "a quoted route with a fromInput is paid with that body, not its example");
  const nf = await sweepRequest({ method: "POST", path: "/api/brief", fromInput: null }, ex, { target: "http://t", clip });
  ok(nf.init.body === '{"sites":[1,2,3,4,5,6]}', "a route with no fromInput is paid with its example (and the list-price hold refuses an over-list quote)");
  // A REQUEST-PRICED route with no fromInput whose body takes the buyer's own
  // spend ceiling (decide-execute: list $0.001, its example's plan quotes more)
  // is sent with that ceiling at the list price, so its 402 quotes the list
  // price; the per-signature guard is unchanged and still holds it there.
  {
    const spec = { paths: { "/api/decide/execute": { post: { requestBody: { content: { "application/json": {
      example: { steps: ["ens-resolve", "wallet-balance"], params: { 1: { name: "vitalik.eth" } } },
      schema: { properties: { steps: { type: "array" }, maxBudgetUsd: { type: "number" } } },
    } } } } } } };
    const ex2 = examplesFromSpec(spec);
    ok(ex2.ceilings.get("POST /api/decide/execute") === "maxBudgetUsd", "the spend-ceiling field is read from the route's body schema");
    const de = await sweepRequest({ method: "POST", path: "/api/decide/execute", quoted: true, priceUsd: 0.001, fromInput: null }, ex2, { target: "http://t", clip });
    const body = JSON.parse(de.init.body);
    ok(body.maxBudgetUsd === 0.001 && JSON.stringify(body.steps) === '["ens-resolve","wallet-balance"]' && body.params["1"].name === "vitalik.eth", `a request-priced route is sent with its ceiling at the list price over its example (${de.init.body})`);
    const unq = await sweepRequest({ method: "POST", path: "/api/decide/execute", quoted: false, priceUsd: 0.001 }, ex2, { target: "http://t", clip });
    ok(!("maxBudgetUsd" in JSON.parse(unq.init.body)), "control: a route not marked quoted is sent its example as published");
    const own = await sweepRequest({ method: "POST", path: "/api/decide/execute", quoted: true, priceUsd: 0.001, fromInput: { steps: ["a", "b"] } }, ex2, { target: "http://t", clip });
    ok(own.init.body === '{"steps":["a","b"]}', "a route with a fromInput keeps it, untouched");
    ok(/quoted: t\.quoted === true/.test(src), "the catalog row's quoted flag is carried to the request");
    // The real route: its schema declares the field, and the ceiling at the
    // list price makes the exact quote the list price.
    const { executeQuoteUsd, EXECUTE_EXAMPLE_INPUT } = await import("../src/tools/decide-kit.js");
    const catalog = [{ slug: "ens-resolve", price: "$0.001" }, { slug: "wallet-balance", price: "$0.002" }];
    const ledger = { getDecisionSync: () => null, getDecision: () => null };
    const asPublished = executeQuoteUsd(EXECUTE_EXAMPLE_INPUT, { ledger, getCatalog: () => catalog, fixed: true });
    const capped = executeQuoteUsd({ ...EXECUTE_EXAMPLE_INPUT, maxBudgetUsd: 0.001 }, { ledger, getCatalog: () => catalog, fixed: true });
    ok(asPublished > 0.001 && capped === 0.001, `the published example quotes over the list price (${asPublished}) and the capped body at it (${capped})`);
  }
  // A slow route (the catalog row's async block) is paid with Prefer:
  // respond-async up front, so its one buy is one signature.
  ex.set("POST /api/transcribe-long", { url: "https://e/a.mp3" });
  const slow = await sweepRequest({ method: "POST", path: "/api/transcribe-long", prefer: "respond-async" }, ex, { target: "http://t", headers: { "X-H": "1" }, clip });
  ok(slow.init.headers.Prefer === "respond-async" && slow.init.headers["X-H"] === "1" && slow.init.body === '{"url":"https://e/a.mp3"}', "a slow route is paid with Prefer: respond-async up front");
  ok(!("Prefer" in js.init.headers), "a route the catalog does not mark slow carries no Prefer header");
  ok(/prefer: slowPreferOf\(t\.async, \{ method: t\.method \}\)/.test(src) && /maxSeconds: t\.asyncMaxSeconds/.test(src), "the catalog row's async advice is carried to the request and to the job's wait");
  ok(/budget\.forRoute\(t\.priceUsd\)/.test(src) && /fromInput: fromInputOf\(t\)/.test(src), "each buy is still held to the route's list price, and the catalog row's fromInput is carried to the request");
  ok(/priceUsd: fromInputOf\(t\) \? buyPriceUsd\(t\) : priceToUsd\(t\.price\),/.test(src), "a route's buy price is its published fromInput quote when one stands above list (buyPriceUsd), else its list price");
  const day = 86400000;
  const fresh = new Map([["/a", 5 * day], ["/b", 20 * day], ["/c", 29 * day], ["/d", 19.9 * day]]);
  ok(JSON.stringify(atRiskFailures(["/a", "/b", "/c", "/d", "/unlisted"], fresh)) === JSON.stringify(["/b", "/c", "/unlisted"]), "a failed buy puts a listing at risk when it is unlisted or 20 days from its last settlement");
  ok(sweepVerdict({ ok: 9, fail: 1, failedPaths: ["/b"] }, fresh).exitCode === 1 && sweepVerdict({ ok: 9, fail: 1, failedPaths: ["/a"] }, fresh).exitCode === 0, "the pass fails on a failed buy at risk and passes on one that is not");
  ok(sweepVerdict({ ok: 0, fail: 2, failedPaths: ["/a", "/d"] }, fresh).exitCode === 1 && sweepVerdict({ ok: 0, fail: 0, failedPaths: [] }, fresh).exitCode === 0 && sweepVerdict({ ok: 3, fail: 0, failedPaths: [] }, new Map()).exitCode === 0, "a wipeout fails; nothing to buy and a clean pass do not");
  ok(/AT_RISK_DAYS \|\| "20"/.test(src), "the at-risk age defaults to 20 days");
  ok(atRiskFailures(["/a", "/c"], new Map()).length === 0 && atRiskFailures([], fresh).length === 0, "with no feed read, or no failed buy, nothing is at risk");
  ok(/const verdict = sweepVerdict\(results, freshness, AT_RISK_DAYS\);[\s\S]{0,400}return verdict\.exitCode;/.test(src) && /Failed buys \(/.test(src), "the sweep names every failed buy and returns the verdict's exit code");
}
// A batch never starves its last route: it buys its stalest listings first,
// and its signing budget is its own planned total plus a margin, so one
// retry's extra signature still leaves room for the last route.
{
  const { batchSignCapMicros, stalestFirst, usdMicros } = await import("./lib/keepalive-plan.js");
  const { signedSpendBudget } = await import("./refresh-bazaar.js");
  const src = await readFile(new URL("./refresh-bazaar.js", import.meta.url), "utf8");
  const day = 86400000;
  const routes = [
    { path: "/a", priceUsd: 0.01 }, { path: "/b", priceUsd: 0.05 }, { path: "/c", priceUsd: 0.02 }, { path: "/d", priceUsd: 0.001 },
  ];
  const age = new Map([["/a", 15 * day], ["/b", 27 * day], ["/c", 14 * day]]); // /d never settled
  const order = stalestFirst(routes, (r) => age.get(r.path)).map((r) => r.path);
  ok(JSON.stringify(order) === '["/d","/b","/a","/c"]', `a batch buys its stalest listing first, an unsettled one before all (${order.join(" ")})`);
  const planned = routes.reduce((s2, r) => s2 + usdMicros(r.priceUsd), 0);
  // A pass of the batch, in order, where the first buy signs twice (a retry).
  const pass = (capMicros) => {
    const b = signedSpendBudget(capMicros / 1e6);
    const bought = [], starved = [];
    stalestFirst(routes, (r) => age.get(r.path)).forEach((r, i) => {
      if (!b.fits(r.priceUsd)) { starved.push(r.path); return; }
      b.record(usdMicros(r.priceUsd));
      if (i === 0) b.record(usdMicros(r.priceUsd)); // the retry's second signature
      bought.push(r.path);
    });
    return { bought, starved };
  };
  const tight = pass(planned - usdMicros(0.02));
  ok(tight.starved.length >= 1 && tight.starved.at(-1) === "/c", `fixture: a cap of the planned total less one route starves a route, and it is the freshest (${JSON.stringify(tight)})`);
  const sized = pass(batchSignCapMicros(routes.map((r) => ({ micros: usdMicros(r.priceUsd) }))));
  // The scheduled cap leaves room for the margin, so the sized budget is what binds.
  ok(batchCap * 1e6 >= batchSignCapMicros(routes.map((r) => ({ micros: usdMicros(r.priceUsd) }))), "the scheduled per-batch cap leaves room for the fixture's margin");
  ok(sized.starved.length === 0 && sized.bought.length === 4, `the batch's own budget (planned total plus margin) buys every route after a retry (${JSON.stringify(sized)})`);
  ok(batchSignCapMicros([{ micros: 2_000_000 }, { micros: 1_000 }]) === 2_001_000 + 2_000_000 && batchSignCapMicros([]) === 0, "the margin is the larger of the dearest route and a quarter of the total; an empty batch gets nothing");
  ok(/signedSpendBudget\(Math\.min\(usdMicros\(MAX_SPEND_USD\), batchSignCapMicros\(missing\.map/.test(src) && /stalestFirst\(missing, \(t\) => freshness\.get\(t\.path\)\)/.test(src) && /if \(estCost > MAX_SPEND_USD\)/.test(src), "the sweep signs under its batch's sized budget, never past MAX_SPEND_USD, buys stalest first, and still refuses an estimate over MAX_SPEND_USD");
}
ok(/BATCH_COUNT/.test(wf) && /BATCH_INDEX/.test(wf), "batches the pass so one run cannot time out mid-catalog");
ok(/max-parallel:\s*1/.test(wf), "batches run sequentially - one burner address, concurrent buys race their own nonces");

// The matrix is fixed, the batch count is an input: with fewer batches than
// matrix jobs, the extra jobs must select nothing. A clamped index made every
// extra job repeat the last batch, so each route was bought once per matrix job.
{
  const { inBatch, batchIndexOf } = await import("./refresh-bazaar.js");
  const matrix = [...(wf.match(/batch:\s*\[([^\]]*)\]/) || [, ""])[1].matchAll(/\d+/g)].map((m) => batchIndexOf(m[0]));
  ok(matrix.length >= 2, "reads the fixed sweep matrix from the workflow");
  let once = true;
  for (let count = 1; count <= matrix.length; count++) {
    for (let i = 0; i < 9; i++) {
      const picks = matrix.filter((idx) => inBatch(i, count, idx)).length;
      if (picks !== 1) once = false;
    }
  }
  ok(once, "every route is bought by exactly one matrix job for every batch count up to the matrix size");
  const rsrc = await readFile(new URL("./refresh-bazaar.js", import.meta.url), "utf8");
  ok(/const BATCH_INDEX = batchIndexOf\(process\.env\.BATCH_INDEX\);/.test(rsrc) && /inBatch\(i, BATCH_COUNT, BATCH_INDEX\)/.test(rsrc), "the sweep uses the unclamped index and the tested selector");
  const { batchCountFits } = await import("./refresh-bazaar.js");
  const envSize = Number((wf.match(/BATCH_MATRIX_SIZE:\s*"?(\d+)"?/) || [])[1]);
  ok(envSize === matrix.length, "the workflow tells the sweep its matrix size, and it matches the matrix");
  ok(batchCountFits(4, 4) && batchCountFits(1, 4) && !batchCountFits(5, 4) && batchCountFits(9, 0), "a batch count above the matrix size is refused; no size means no check");
  ok(/if \(!batchCountFits\(BATCH_COUNT, BATCH_MATRIX_SIZE\)\)[\s\S]{0,300}process\.exit\(2\)/.test(rsrc), "the sweep exits before buying when the batch count does not fit the matrix");
  ok(batchIndexOf("3") === 3 && batchIndexOf("") === 0 && batchIndexOf("x") === 0 && batchIndexOf("-2") === 0, "the batch index is read as given, never clamped to the batch count");
}

// A missing key must FAIL, never skip: a silent skip is indistinguishable from
// success for 30 days, and then the catalog is gone.
ok(/BURNER_KEY is not set/.test(wf) && /exit 1/.test(wf), "a missing burner key fails the run loudly, never skips");
ok(/add-mask/.test(wf), "the key is masked in the log");
ok(/secrets\.BURNER_KEY/.test(wf), "uses the same burner secret as the existing sweep job, not a new one");

// Nobody watches a weekly job, so it has to speak up.
ok(/issues:\s*write/.test(wf), "may open an issue");
ok(/TITLE="Scheduled check needs review: listing-keep-alive"/.test(wf), "pages on failure under the check's neutral title");
ok(/gh issue close/.test(wf), "and closes the issue when a later run succeeds");
ok(/if:\s*always\(\)/.test(wf), "the report step runs even when the sweep failed - the failure is the point");

// The file must PARSE, not merely contain the right substrings. Every check
// above is a regex over the raw text, and a regex is happy with a YAML file
// GitHub would reject: adding an env key that already existed produced a
// duplicate mapping key on 2026-08-31 and all 13 assertions still passed. A
// workflow that cannot parse never runs, and a keep-alive that never runs is
// a silent 30-day cull.
try {
  const yaml = await import("js-yaml");
  const load = yaml.load || yaml.default?.load;
  const doc = load(wf);
  ok(!!doc && typeof doc === "object", "the workflow is valid YAML (duplicate keys included)");
  const crons = (doc.on?.schedule || []).map((x) => x.cron);
  ok(crons.length >= 2, `both cadences are scheduled (${crons.join(" | ")})`);
  const env = doc.jobs?.sweep?.steps?.find((x) => x.name === "Refresh settlements")?.env || {};
  ok(String(env.UPSTREAM_FREE_ONLY || "").includes("37 5 * * *"), "the daily cron is the one that sweeps only zero-upstream routes");
  ok(String(env.SKIP_UPSTREAM_FREE || "").includes("17 4 * * 2"), "the Tuesday cron is the one that skips what daily already covered");
  ok(crons.every((c) => String(env.UPSTREAM_FREE_ONLY).includes(c) || String(env.SKIP_UPSTREAM_FREE).includes(c)),
     "every schedule selects a mode - a cron nobody keys on would sweep the whole priced catalog by accident");
} catch (e) {
  ok(false, `the workflow is valid YAML (${e.message})`);
}

// The deploy job that registers new routes must not cry wolf. It exited 1
// whenever ANY route was left over, and the spend cap, price cap and batch
// stride all exist to leave routes for a later pass - so it failed on almost
// every deploy that added routes, logging "5 ok, 0 failed" as it went. Measured
// 2026-08-31: 4 of the last 7 red "Deploy to Railway" runs were exactly that.
// A failure mail that is usually noise is a failure mail nobody reads.
{
  const src = await readFile(new URL("./refresh-bazaar.js", import.meta.url), "utf8");
  ok(/if \(failCount === 0\) \{[\s\S]{0,600}?exitCode: 0/.test(src),
     "leftover routes with no failed buy exit 0 - the caps working is not a failure");
  ok(/failCount/.test(src) && /exitCode: 1/.test(src) && /FAILED/.test(src),
     "a buy that actually FAILED still exits 1 - the alarm still works");
  ok(!/exitCode: 1,\n\s*message: `Work remaining/.test(src),
     "the old always-fails message is gone");
}

// An upto buy needs the paying wallet's Permit2 allowance on Base to cover
// the amount. The pay client reads it before an upto signature: under the
// amount with no eip2612GasSponsoring declared, the buy is aborted unsigned
// and the route fails once, with that reason, never retried; with it
// declared, the sponsored permit is signed; unread, the Permit2
// authorization is signed alone (an approved wallet pays; the seller refuses
// an unapproved one, uncharged). An exact buy reads nothing.
{
  const { generatePrivateKey } = await import("viem/accounts");
  const { buildPayClient, buyMissingRoute, signedSpendBudget, PERMIT2_ADDRESS, PERMIT2_MISSING, PERMIT2_NO_SPONSORING } = await import("./refresh-bazaar.js");
  const { verifyTypedData, getAddress } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const offer = (scheme, extensions) => ({ x402Version: 2, resource: { url: "https://agent402.tools/api/x" }, ...(extensions ? { extensions } : {}), accepts: [{ scheme, network: "eip155:8453", asset: USDC, amount: "10000", payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2", facilitatorAddress: "0x2222222222222222222222222222222222222222" } }] });
  const attempt = async (scheme, allowance, extensions, nonce = 3n) => {
    const reads = [];
    const nonceReads = [];
    let signed = 0;
    const key = generatePrivateKey();
    const readAllowance = async (a) => { reads.push(a); if (allowance instanceof Error) throw allowance; return allowance; };
    const readNonce = async (a) => { nonceReads.push(a); if (nonce instanceof Error) throw nonce; return nonce; };
    const client = await buildPayClient(null, { key, readAllowance, readNonce });
    client.onAfterPaymentCreation(async () => { signed++; });
    try { const payload = await client.createPaymentPayload(offer(scheme, extensions)); return { ok: true, reads, nonceReads, signed, payload, owner: privateKeyToAccount(key).address }; }
    catch (e) { return { ok: false, message: e.message, reads, nonceReads, signed }; }
  };
  const none = await attempt("upto", 0n);
  ok(!none.ok && none.message.includes(PERMIT2_NO_SPONSORING) && none.signed === 0, `an upto buy with no Permit2 allowance and no sponsoring declared is refused unsigned, saying so (${none.message})`);
  ok(none.reads.length === 1 && none.reads[0].spender === PERMIT2_ADDRESS && none.reads[0].token === USDC && /^0x[0-9a-fA-F]{40}$/.test(none.reads[0].owner), "the allowance read is the paying wallet's USDC to the canonical Permit2 address");
  const short = await attempt("upto", 9999n);
  ok(!short.ok && short.message.includes(PERMIT2_MISSING), "an allowance under the accept's amount is refused");
  const unread = await attempt("upto", new Error("rpc down"));
  ok(unread.ok && unread.signed === 1 && !unread.payload?.extensions?.eip2612GasSponsoring?.info?.signature, `an allowance that cannot be read signs the Permit2 authorization alone, no permit (${unread.message || "signed"})`);
  const { readErrorClass } = await import("./refresh-bazaar.js");
  const rpcErr = Object.assign(new Error("HTTP request failed. URL: https://rpc.example/v2/SECRETKEY"), { status: 429 });
  ok(readErrorClass(rpcErr) === "HTTP 429" && !/SECRET/.test(readErrorClass(new Error("https://rpc.example/SECRETKEY"))), "an unread allowance is logged by its HTTP status or class, never the RPC error's text");
  const enough = await attempt("upto", 10000n);
  ok(enough.ok && enough.signed === 1, "CONTROL: an allowance at the amount signs the upto buy");
  const exact = await attempt("exact", 0n);
  ok(exact.ok && exact.reads.length === 0, "CONTROL: an exact buy reads no allowance and signs");
  // The 402 declares eip2612GasSponsoring (production's upto-only routes do):
  // a wallet with no allowance signs the package's sponsored EIP-2612 permit
  // (mcp/x402-schemes.js uptoClientOf), Permit2 as its only spender, beside
  // the Permit2 authorization for the accept's amount, and the buy goes on.
  const PERMIT_TYPES = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
  const SPONSOR = { eip2612GasSponsoring: { info: { description: "permit", version: "1" } } };
  const sp = await attempt("upto", 0n, SPONSOR);
  const info = sp.payload?.extensions?.eip2612GasSponsoring?.info || {};
  ok(sp.ok && sp.signed === 1 && info.signature, `no allowance, eip2612GasSponsoring declared: the upto buy signs a permit and pays (${sp.message || "signed"})`);
  ok(String(sp.payload?.payload?.permit2Authorization?.permitted?.amount) === "10000", "the Permit2 authorization beside the permit is for the accept's amount, the figure the caps hold");
  // The permit's value is the package's choice (uptoClientOf), not asserted here.
  ok(sp.ok && getAddress(info.spender) === getAddress(PERMIT2_ADDRESS) && getAddress(info.from) === getAddress(sp.owner) && /^\d+$/.test(String(info.amount)), "the permit approves Permit2, from the paying wallet");
  ok(sp.ok && await verifyTypedData({ address: sp.owner, domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC }, types: PERMIT_TYPES, primaryType: "Permit", message: { owner: sp.owner, spender: PERMIT2_ADDRESS, value: BigInt(info.amount), nonce: 3n, deadline: BigInt(info.deadline) }, signature: info.signature }), "the permit's signature verifies for Permit2, its stated value and the nonce read");
  ok(sp.nonceReads.length === 1 && sp.reads.length >= 1 && sp.reads.every((r) => r.spender === PERMIT2_ADDRESS), "the allowance and the permit nonce come from the injected readers (no chain read)");
  const spOk = await attempt("upto", 10000n, SPONSOR);
  ok(spOk.ok && !spOk.payload?.extensions?.eip2612GasSponsoring?.info?.signature && spOk.nonceReads.length === 0, "CONTROL: sponsoring declared with the allowance in place signs no permit");
  const approveOnly = await attempt("upto", 0n, { erc20ApprovalGasSponsoring: { info: { description: "approve", version: "1" } } });
  ok(!approveOnly.ok && approveOnly.message.includes(PERMIT2_NO_SPONSORING) && approveOnly.signed === 0, "CONTROL: only the raw approve sponsoring declared is refused unsigned");
  const spUnread = await attempt("upto", new Error("rpc down"), SPONSOR);
  ok(spUnread.ok && spUnread.signed === 1 && !spUnread.payload?.extensions?.eip2612GasSponsoring?.info?.signature && spUnread.nonceReads.length === 0, "sponsoring declared but the allowance unread: the Permit2 authorization alone, no permit");
  const spNonce = await attempt("upto", 0n, SPONSOR, new Error("http://rpc.example/SECRET"));
  ok(!spNonce.ok && spNonce.signed === 0 && !/SECRET/.test(spNonce.message), "a permit nonce that cannot be read signs nothing and never quotes the RPC's error");
  // The route fails once with the reason: the next attempt would meet the same refusal.
  const results = { ok: 0, fail: 0, errors: [], bought: new Set(), failedPaths: [] };
  let buys = 0;
  await buyMissingRoute({ method: "POST", path: "/api/room-types-batch", slug: "room-types-batch" }, {
    payFetch: null, examples: new Map(), budget: signedSpendBudget(1), results, warn: () => {}, log: () => {}, sleep: async () => {},
    buy: async () => { buys++; throw new Error(`Failed to create payment payload: Payment creation aborted: ${PERMIT2_NO_SPONSORING}`); },
  });
  ok(buys === 1 && results.fail === 1 && results.errors[0] === `/api/room-types-batch: ${PERMIT2_NO_SPONSORING}`, `a route refused for no Permit2 allowance fails once with that reason (${results.errors[0]}, ${buys} attempt)`);
}

// --- the sweep leaves out routes whose effect outlives the answer, as the presence buys do ---
{
  const { sweepExemption } = await import("./refresh-bazaar.js");
  const { LASTING_EFFECT_SLUG_LIST } = await import("../src/lasting-effect-slugs.js");
  const { CLEANUP_BUYS } = await import("./lib/keepalive-plan.js");
  const r = (slug, extra = {}) => ({ slug, method: "POST", path: `/api/${slug}`, priceUsd: 0.01, ...extra });
  const screened = LASTING_EFFECT_SLUG_LIST.filter((x) => !Object.hasOwn(CLEANUP_BUYS, x));
  const named = ["memory-write", "attest", "route-execute", "route-execute-max", "route-execute-pro", "seller-payability", "flight-search", "flight-status", "form-inbox"];
  ok(named.every((x) => screened.includes(x)) && screened.every((x) => sweepExemption(r(x)) !== null), `every lasting-effect route with no cleanup rule is left out of the sweep (${screened.length}, among them memory-write: ${sweepExemption(r("memory-write"))})`);
  ok(sweepExemption(r("route-execute-pro")) === "route-execute", "a route-execute tier is left out");
  ok(sweepExemption(r("own-tool", { spendsOwnWallet: true })) === "lasting-effect" && sweepExemption(r("own-tool", { paysThirdPartySeller: true })) === "lasting-effect" && sweepExemption(r("own-tool", { lastingEffect: true })) === "lasting-effect", "a row the server flags as spending our wallet, paying an outside seller or lasting is left out");
  ok(Object.keys(CLEANUP_BUYS).every((x) => sweepExemption(r(x)) === null), `a lasting-effect route with a cleanup rule stays in, held to its rule by buyMissingRoute (${Object.keys(CLEANUP_BUYS).join(", ")})`);
  ok(sweepExemption(r("hash")) === null && sweepExemption(r("brief", { quoted: true, fromInput: null })) === null, "control: an ordinary route, and a quoted one (its own handling), are swept as before");
  const src = await readFile(new URL("./refresh-bazaar.js", import.meta.url), "utf8");
  ok(/\.filter\(\(t\) => !sweep \|\| !sweepExemption\(t\)\)/.test(src), "the sweep's route selection applies the screen");
  ok(/lastingEffect: t\.lastingEffect === true,/.test(src) && /spendsOwnWallet: t\.spendsOwnWallet === true,/.test(src) && /paysThirdPartySeller: t\.paysThirdPartySeller === true,/.test(src), "the catalog rows keep the server's lasting-effect flags for the screen");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
