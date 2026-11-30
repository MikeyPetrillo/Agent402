#!/usr/bin/env node
// CASHCAT on Robinhood Chain gets what a stablecoin payment there gets, offline:
//
//   node scripts/test-cashcat-parity.js
//
// 1. Sanctions: a listed payer of a CASHCAT Permit2 payment is refused by our
//    relayer before any chain read or send, as a USDG payer is.
// 2. In-flight cover: a CASHCAT ledger is judged on the lower of the payer's
//    balance and its Permit2 allowance; a USDG ledger on its balance alone.
// 3. Signed receipts: a CASHCAT receipt names its token; a stablecoin
//    receipt carries exactly the keys it always did.
// 4. Cost before verify: a Permit2 payload for another token, amount,
//    spender, recipient or network, or past its deadline, is refused by our
//    relayer's verify with no chain read.
// 5. The cashcatQuote word on /api/gateway-status (off, refused, ok,
//    unknown, stale), the heartbeat step and the status Worker paging on it
//    with the fixed neutral issue text.
// 6. /status: the CASHCAT rail row (the paid canary's rail_robinhood-cashcat)
//    is shown only while the accept is on, with the daily bound and the
//    behind-its-peers rule of every rail row.
// 7. Copy: nothing we publish for CASHCAT asks a buyer to approve anything
//    but Permit2, or for an unlimited approval.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load as yamlLoad } from "js-yaml";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const A = await import("../src/cashcat-accept.js");
const Q = await import("../src/cashcat-quote.js");
const { createOwnRelayerClient, RELAYER_PERMIT2_PROXY } = await import("../src/robinhood-relayer.js");
const RH = "eip155:4663";
const CC = Q.CASHCAT.address;
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const TREASURY = "0x00000000000000000000000000000000000ab0de";
const OTHER = "0x0000000000000000000000000000000000005be1";

// The relayer over a public client that counts every read and send.
const AMOUNT = 250_000_000_000_000_000n;
const payer = privateKeyToAccount(generatePrivateKey()).address;
const requirements = { scheme: "exact", network: RH, asset: CC, amount: String(AMOUNT), payTo: TREASURY, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2" } };
const p2 = (over = {}) => ({ from: payer, permitted: { token: CC, amount: String(AMOUNT) }, spender: RELAYER_PERMIT2_PROXY, nonce: "77", deadline: String(Math.floor(Date.now() / 1000) + 300), witness: { to: TREASURY, validAfter: "0" }, ...over });
const payloadWith = (auth, accepted = requirements) => ({ x402Version: 2, accepted, payload: { signature: "0x00", permit2Authorization: auth } });
function countingPub() {
  const reads = [];
  const note = (n) => (...a) => { reads.push(n); return n === "getBalance" ? 10n ** 18n : n === "getCode" ? "0x" : n === "estimateGas" ? 100_000n : n === "getTransactionCount" ? 0 : n === "getGasPrice" ? 1_000_000n : 0n; };
  return { reads, readContract: note("readContract"), getTransactionCount: note("getTransactionCount"), getGasPrice: note("getGasPrice"), getBalance: note("getBalance"), estimateGas: note("estimateGas"), getCode: note("getCode"), getTransactionReceipt: note("getTransactionReceipt"), request: async () => { reads.push("request"); return null; }, call: note("call") };
}
const lease = async (_k, _o, fn) => ({ ran: true, result: await fn({ stillHeld: () => true }) });
const relayerOver = (pub, { screen = async () => "clear", scheme = null } = {}) => createOwnRelayerClient({ key: generatePrivateKey(), network: RH, asset: USDG, payTo: TREASURY, rpcUrl: "http://127.0.0.1:1", leaseImpl: lease, log: () => {}, screen, permit2Tokens: [CC], publicClient: pub, ...(scheme ? { schemeFor: () => scheme } : {}) });

// ---------------------------------------------------------------------------
// 1. Sanctions.
{
  const pub = countingPub();
  let schemeAsked = 0;
  const scheme = { settle: async () => { schemeAsked++; return { success: true, transaction: "0x01" }; }, verify: async () => ({ isValid: true }) };
  const screened = [];
  const r = await relayerOver(pub, { screen: async (a) => { screened.push(String(a).toLowerCase()); return String(a).toLowerCase() === payer.toLowerCase() ? "listed" : "clear"; }, scheme }).settle(payloadWith(p2()), requirements);
  ok(r.success !== true && r.nothingSent === true && /screen/i.test(String(r.errorReason)), `a listed CASHCAT payer is refused by the screen (${r.errorReason})`);
  ok(screened.includes(payer.toLowerCase()), "the Permit2 owner is the payer screened");
  ok(schemeAsked === 0 && !pub.reads.includes("request") && !pub.reads.includes("estimateGas"), "nothing is read for or sent on the settle of a listed payer");
  const control = await relayerOver(countingPub(), { scheme }).settle(payloadWith(p2()), requirements);
  ok(schemeAsked === 1 && control.errorReason !== "own_settler_sanctions_screen", "control: a clear payer's CASHCAT payment reaches the settle");
}

// ---------------------------------------------------------------------------
// 2. In-flight cover: balance and Permit2 allowance.
{
  const { readTokenBalance } = await import("../src/inflight-cover.js");
  const calls = [];
  const rpc = (balance, allowance) => async (_rpcs, method, [{ to, data }]) => {
    calls.push({ to: to.toLowerCase(), sel: data.slice(0, 10), data });
    return `0x${(data.startsWith("0xdd62ed3e") ? allowance : balance).toString(16)}`;
  };
  const who = "0x" + "ab".repeat(20);
  calls.length = 0;
  const low = await readTokenBalance({ network: RH, asset: CC.toLowerCase(), payer: who }, { rpcCallImpl: rpc(10n ** 20n, 3n * 10n ** 17n) });
  ok(low === 3n * 10n ** 17n, `a CASHCAT ledger is judged on the allowance when it is the lower (${low})`);
  const allow = calls.find((c) => c.sel === "0xdd62ed3e");
  ok(!!allow && allow.to === CC.toLowerCase() && allow.data.endsWith("000000000022d473030f116ddee9f6b43ac78ba3"), "the allowance read is the payer's allowance to Permit2 on the CASHCAT token");
  ok((await readTokenBalance({ network: RH, asset: CC.toLowerCase(), payer: who }, { rpcCallImpl: rpc(5n, 10n ** 30n) })) === 5n, "a CASHCAT ledger is judged on the balance when it is the lower");
  calls.length = 0;
  const usdg = await readTokenBalance({ network: RH, asset: USDG.toLowerCase(), payer: who }, { rpcCallImpl: rpc(7n, 1n) });
  ok(usdg === 7n && calls.length === 1 && calls[0].sel === "0x70a08231", "a USDG ledger is judged on its balance alone (one read, no allowance)");
  ok((await readTokenBalance({ network: RH, asset: CC.toLowerCase(), payer: who }, { rpcCallImpl: async (_r, _m, [{ data }]) => (data.startsWith("0xdd62ed3e") ? "nope" : "0x10") })) === null, "an unreadable allowance is no balance read (judged as when reads are down)");
}

// ---------------------------------------------------------------------------
// 3. Signed receipts.
{
  const R = await import("../src/receipt-signing.js");
  const { generateKeyPairSync } = await import("node:crypto");
  const base = { method: "GET", path: "/api/x", slug: "x", requestSha256: "a".repeat(64), responseSha256: "b".repeat(64), priceUsd: 0.01, rail: "x402", network: RH, payer, settlement: "0x" + "c".repeat(64), now: Date.UTC(2026, 10, 28) };
  const plain = R.buildReceiptRecord(base);
  ok(JSON.stringify(Object.keys(plain)) === JSON.stringify(["v", "id", "iss", "iat", "method", "path", "slug", "requestSha256", "responseSha256", "priceUsd", "rail", "network", "payer", "settlement", "replay"]), "a stablecoin receipt carries exactly the keys it always did");
  const cc = R.buildReceiptRecord({ ...base, asset: CC });
  ok(cc.asset === CC && cc.priceUsd === "0.01", "a CASHCAT receipt names the token beside its USD price");
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  const keys = R.loadReceiptKeys({ RECEIPT_SIGNING_KEY: Buffer.from(pem).toString("base64"), RECEIPT_SIGNING_KEY_ID: "t1" });
  const v = R.verifyReceipt(R.signReceipt(cc, keys.signer), { keys: keys.keys });
  ok(v.valid === true && v.record.asset === CC, "the asset is inside the signed record (it verifies)");
  const server = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  ok(/isNonDollarAsset\(r\.network, paidToken\.asset\) \? paidToken\.asset : null/.test(server) && /\.\.\.\(asset \? \{ asset \} : \{\}\)/.test(server), "the server names the asset only for a token whose units are not dollars");
}

// ---------------------------------------------------------------------------
// 4. Cost before verify.
{
  const cases = [
    ["another token", payloadWith(p2({ permitted: { token: USDG, amount: String(AMOUNT) } }))],
    ["another amount", payloadWith(p2({ permitted: { token: CC, amount: String(AMOUNT + 1n) } }))],
    ["another spender (the upto proxy or any other)", payloadWith(p2({ spender: "0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002" }))],
    ["another recipient", payloadWith(p2({ witness: { to: OTHER, validAfter: "0" } }))],
    ["a deadline already past", payloadWith(p2({ deadline: String(Math.floor(Date.now() / 1000) - 1) }))],
    ["a payment not valid yet", payloadWith(p2({ witness: { to: TREASURY, validAfter: String(Math.floor(Date.now() / 1000) + 3600) } }))],
    ["another network in the payload", payloadWith(p2(), { ...requirements, network: "eip155:8453" })],
    ["an EIP-3009 block beside it", { ...payloadWith(p2()), payload: { ...payloadWith(p2()).payload, authorization: { from: payer } } }],
    ["an unreadable nonce", payloadWith(p2({ nonce: "x" }))],
  ];
  for (const [label, pl] of cases) {
    const pub = countingPub();
    let schemeAsked = 0;
    const scheme = { verify: async () => { schemeAsked++; return { isValid: true }; }, settle: async () => ({ success: false }) };
    const r = await relayerOver(pub, { scheme }).verify(pl, requirements);
    ok(r.isValid === false && schemeAsked === 0 && pub.reads.length === 0, `verify: ${label} is refused with no chain read (${r.invalidMessage})`);
  }
  let asked = 0;
  const r = await relayerOver(countingPub(), { scheme: { verify: async () => { asked++; return { isValid: true }; }, settle: async () => ({}) } }).verify(payloadWith(p2()), requirements);
  ok(r.isValid === true && asked === 1, "control: the payment that names exactly this sale goes on to the full verify");
}

// ---------------------------------------------------------------------------
// 5. The cashcatQuote word and its paging.
{
  A.__resetCashcat();
  const on = { ROBINHOOD_CASHCAT_ACCEPT: "on" };
  ok(JSON.stringify(A.cashcatQuoteStatus({ env: {} })) === '{"status":"off"}', "switch off: off");
  ok(JSON.stringify(A.cashcatQuoteStatus({ env: on })) === '{"status":"refused"}', "switch on and never turned on: refused, one word");
  await A.cashcatBootGate({ env: on, robinhoodOffered: true, relayerReady: false, log: () => {} });
  const full = A.cashcatQuoteStatus({ env: on, full: true });
  ok(full.status === "refused" && /relayer/.test(full.why), "the operator read names the gate's reason");
  let current = { usdPerToken: 0.04, at: Date.now() }, kicks = 0;
  A.setCashcatAccept({ quoter: { current: () => current, kick: () => { kicks++; }, status: () => ({ why: "pool under the liquidity floor" }) }, treasury: TREASURY });
  const k0 = kicks;
  ok(JSON.stringify(A.cashcatQuoteStatus({ env: on })) === '{"status":"ok"}' && kicks > k0, "on with a current quote: ok, and the read starts a refresh when one is due");
  current = null;
  const t = 1_000_000_000_000;
  ok(A.cashcatQuoteStatus({ env: on, now: t }).status === "unknown", "no quote: unknown at first");
  ok(A.cashcatQuoteStatus({ env: on, now: t + A.CASHCAT_STALE_MS - 1 }).status === "unknown", "...still unknown inside the window");
  const stale = A.cashcatQuoteStatus({ env: on, now: t + A.CASHCAT_STALE_MS + 1 });
  ok(stale.status === "stale" && Object.keys(stale).length === 1, "...stale past it, one word publicly");
  ok(A.cashcatQuoteStatus({ env: on, now: t + A.CASHCAT_STALE_MS + 1, full: true }).why === "pool under the liquidity floor", "the operator read carries the reason");
  current = { usdPerToken: 0.04, at: Date.now() };
  ok(A.cashcatQuoteStatus({ env: on, now: t + A.CASHCAT_STALE_MS + 2 }).status === "ok", "a quote again: ok");
  current = null;
  ok(A.cashcatQuoteStatus({ env: on, now: t + 10 * A.CASHCAT_STALE_MS }).status === "unknown", "...and the window starts over");
  A.__resetCashcat();
  const server = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  ok(/cashcatQuote: \(\(\) => \{ try \{ return cashcatQuoteStatus\(\{ full \}\); \}/.test(server), "/api/gateway-status carries the word, the reason for the operator only");

  // The heartbeat step as written, with stub curl and gh.
  const TITLE = "Scheduled check needs review: cashcat-quote";
  const wf = yamlLoad(readFileSync(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8"));
  const step = Object.values(wf.jobs).flatMap((j) => j.steps || []).find((s) => String(s.name || "").startsWith("Tool, upstream and facilitator failure checks"));
  const dir = mkdtempSync(join(tmpdir(), "hb-cashcat-"));
  writeFileSync(join(dir, "curl"), "#!/usr/bin/env bash\ncat \"$GS_FILE\"\n");
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
if [ "$1 $2" = "issue list" ]; then
  for a in "$@"; do case "$a" in *"$OPEN_TITLE"*) [ -n "$OPEN_TITLE" ] && echo 41 && exit 0;; esac; done
  exit 0
fi
printf '%s\\x1f' "$@" >> "$GH_LOG"; printf '\\x1e' >> "$GH_LOG"
`);
  chmodSync(join(dir, "curl"), 0o755); chmodSync(join(dir, "gh"), 0o755);
  const hb = (gateway, open = "") => {
    const gs = join(dir, "gs.json"), log = join(dir, "gh.log");
    writeFileSync(gs, JSON.stringify(gateway)); writeFileSync(log, "");
    const r = spawnSync("bash", ["-e", "-c", step.run], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PROD: "https://example.invalid", GITHUB_REPOSITORY: "o/r", GS_FILE: gs, GH_LOG: log, OPEN_TITLE: open }, encoding: "utf8" });
    if (r.status !== 0) return { error: r.stderr };
    return readFileSync(log, "utf8").split("\x1e").filter((l) => l.trim()).map((l) => l.split("\x1f").filter((x) => x !== ""));
  };
  const OK = { toolFailures: { status: "ok" }, upstreamHealth: { status: "ok" }, facilitatorFunds: { status: "ok" }, buyerRefusals: { status: "ok" } };
  ok(!!step, "heartbeat.yml has the failure-words step");
  for (const w of ["stale", "refused", "paused"]) {
    const calls = hb({ ...OK, cashcatQuote: { status: w } });
    const made = Array.isArray(calls) ? calls.filter((c) => c[1] === "create") : [];
    const body = made[0] ? made[0][made[0].indexOf("--body") + 1] : "";
    ok(made.length === 1 && made[0][made[0].indexOf("--title") + 1] === TITLE && /^A scheduled check reported a result that needs review\. Run: /.test(body) && !/cashcat|CASHCAT|stale|refused|paused/.test(body), `heartbeat: ${w} opens one issue under the fixed title with the neutral body`);
  }
  let calls = hb({ ...OK, cashcatQuote: { status: "stale" } }, TITLE);
  ok(Array.isArray(calls) && !calls.some((c) => c[1] === "create") && calls.some((c) => c[1] === "comment" && c[2] === "41"), "heartbeat: an open issue gets a comment, not a second issue");
  for (const w of ["ok", "off"]) {
    calls = hb({ ...OK, cashcatQuote: { status: w } }, TITLE);
    ok(Array.isArray(calls) && calls.filter((c) => c[1] === "close" && c[2] === "41").length === 1, `heartbeat: ${w} closes it`);
  }
  calls = hb({ ...OK, cashcatQuote: { status: "unknown" } }, TITLE);
  ok(Array.isArray(calls) && !calls.some((c) => c[1] === "close" || c[1] === "create"), "heartbeat: unknown does neither");
  rmSync(dir, { recursive: true, force: true });

  const { ALARMS, judge } = await import("../workers/status-probe/src/index.js");
  const alarm = ALARMS.find((x) => x.title === TITLE);
  const j = (gw) => judge({ gateway: gw })[TITLE];
  ok(!!alarm && j({ cashcatQuote: { status: "stale" } }) === "bad" && j({ cashcatQuote: { status: "refused" } }) === "bad" && j({ cashcatQuote: { status: "paused" } }) === "bad", "status Worker: the same title; stale, refused and paused are bad");
  ok(j({ cashcatQuote: { status: "ok" } }) === "good" && j({ cashcatQuote: { status: "off" } }) === "good" && j({ cashcatQuote: { status: "unknown" } }) === "quiet" && j({ cashcatQuote: { status: "<b>" } }) === "quiet" && j({}) === "quiet", "status Worker: ok and off good, anything else quiet");
  ok(alarm && !/<b>/.test(alarm.body({ gateway: { cashcatQuote: { status: "<b>" } } })), "status Worker: the detail never echoes a word it did not expect");
}

// ---------------------------------------------------------------------------
// 6. /status: the CASHCAT rail row.
{
  const S = await import("../src/status.js");
  const T = Date.UTC(2026, 10, 28, 12, 0, 0);
  const MIN = 60_000, H = 3600_000;
  const all = [...S.COMPONENTS, ...S.RAIL_COMPONENTS, S.CASHCAT_RAIL_COMPONENT];
  const storeAt = (age) => ({
    probeRows: (key, since) => (T - age(key) >= since ? [{ ts: T - age(key), ok: 1 }] : []),
    probeCounts: () => ({ observed: 1, up: 1 }),
    latestByComponent: () => all.map((c) => ({ component: c.key, ts: T - age(c.key), ok: 1, detail: null })),
    latestBySource: () => [{ source: "heartbeat", ts: T - 30 * MIN, ok: 1 }, { source: "cloudflare-cron", ts: T - 4 * MIN, ok: 1 }],
    earliestObservation: () => T - 40 * 86400000,
    totalObservations: () => 1000,
    statusPersistent: () => true,
  });
  const fresh = (key) => (/^rail_|^settlement$/.test(key) ? 23 * H : 4 * MIN);
  const of = (snap, key) => snap.railComponents.find((c) => c.key === key);
  ok(S.CASHCAT_RAIL_COMPONENT.key === "rail_robinhood-cashcat" && S.CASHCAT_RAIL_COMPONENT.asset === "CASHCAT", "the row is keyed to the paid canary's CASHCAT leg (rail_robinhood-cashcat)");
  let snap = S.statusSnapshot({ baseUrl: "https://example.test", nowMs: T, store: storeAt(fresh), cashcatOn: false });
  ok(!of(snap, "rail_robinhood-cashcat"), "accept off: no CASHCAT row");
  ok(!/CASHCAT/.test(S.statusPage("https://example.test", {}, snap)), "accept off: /status names no CASHCAT");
  snap = S.statusSnapshot({ baseUrl: "https://example.test", nowMs: T, store: storeAt(fresh), cashcatOn: true });
  const row = of(snap, "rail_robinhood-cashcat");
  ok(row && row.current.state === "operational" && snap.overall === "operational", "accept on: the row reads its canary reading like every rail");
  const html = S.statusPage("https://example.test", {}, snap);
  ok(/<span class="comp-n">Robinhood Chain \(CASHCAT\)<\/span>/.test(html) && /<td data-l="Asset" class="mono">CASHCAT<\/td>/.test(html), "accept on: /status shows the row with its asset");
  snap = S.statusSnapshot({ baseUrl: "https://example.test", nowMs: T, store: storeAt((k) => (k === "rail_robinhood-cashcat" ? 27 * H : fresh(k))), cashcatOn: true });
  ok(of(snap, "rail_robinhood-cashcat").current.state === "unknown" && snap.overall === "degraded", "past the daily bound: unknown, and the headline is degraded, as for every rail");
  snap = S.statusSnapshot({ baseUrl: "https://example.test", nowMs: T, store: storeAt((k) => (k === "rail_robinhood-cashcat" ? 23 * H : /^rail_/.test(k) ? 28 * MIN : fresh(k))), cashcatOn: true });
  const lag = of(snap, "rail_robinhood-cashcat");
  ok(lag.current.state === "unknown" && lag.current.reason === S.BEHIND_PEERS && snap.overall === "operational", "behind its peers: unknown on its own card, the headline unmoved, as for every rail");
}

// ---------------------------------------------------------------------------
// 7. Copy: Permit2 only, never an unlimited approval.
{
  A.setCashcatAccept({ quoter: { current: () => null, kick: () => {} }, treasury: TREASURY });
  const sentence = A.cashcatGuidanceSentence();
  const other = JSON.stringify(A.otherAssetsByNetwork());
  const terms = A.CASHCAT_REFUND_TERMS;
  A.__resetCashcat();
  ok(/approves Permit2 once/.test(sentence) && !/unlimited|infinite|max(imum)? (approval|allowance)|2\^256|uint256\.max/i.test(sentence + other + terms), "the guidance names an approval of Permit2 only, never an unlimited one");
  const approvals = (sentence.match(/approv\w*/gi) || []).length;
  ok(approvals === 1 && JSON.parse(other).robinhood[0].spender === RELAYER_PERMIT2_PROXY && JSON.parse(other).robinhood[0].permit2.toLowerCase() === "0x000000000022d473030f116ddee9f6b43ac78ba3", "one approval sentence; the published spender is the x402 proxy through the canonical Permit2");
}

if (fail) { console.error(`\nFAILED: ${pass} passed, ${fail} failed`); process.exit(1); }
console.log(`\nOK: ${pass} passed, ${fail} failed`);
