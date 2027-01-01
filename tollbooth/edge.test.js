// Offline test for the edge gate (Web Crypto + Fetch globals; Node 22+).
import { createEdgeTollbooth, createEdgePow, memorySink, edgeGateFromEnv, describe402 } from "./edge.js";
import worker, * as workerModule from "./worker.js";
const WORKER_402_MESSAGE = describe402({ pow: true, paid: false });
import { CLIENT_TRUST_HEADERS, HOP_BY_HOP_HEADERS } from "./strip-headers.js";

const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const lz = (bytes) => { let n = 0; for (const b of bytes) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; };
const sha = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const solve = async (chal, diff) => { let n = 0; while (lz(await sha(`${chal}:${n}`)) < diff) n++; return n; };

// verifyX402 is required for this build to ADVERTISE a usdc quote: it used to
// emit one whenever payTo was set, with no code path able to accept a payment,
// so a crawler that paid was 402d forever. This gate offers both rails, so it
// supplies a verifier; the withheld-quote case is asserted in features.test.js.
const gate = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 16, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", verifyX402: async () => false });
const req = (ua, extra = {}) => new Request("https://site.test/article", { headers: { "user-agent": ua, ...extra } });
const HUMAN = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const BOT = "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)";

// 0. strict mode consults the bot list: a listed crawler with a browser-like
// UA and an HTML Accept pays; a real browser page load passes.
{
  const GPT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
  const strict = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 8, mode: "strict" });
  const html = { accept: "text/html,application/xhtml+xml" };
  const charged = await strict(new Request("https://site.test/a", { headers: { "user-agent": GPT, ...html } }));
  if (!charged || charged.status !== 402) fail(`strict: GPTBot with a browser-like UA must be charged, got ${charged && charged.status}`);
  const human = await strict(new Request("https://site.test/a", { headers: { "user-agent": "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/124.0 Safari/537.36", ...html } }));
  if (human !== null) fail("strict: a browser page load passes free");
  const noList = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 8, mode: "strict", botUserAgents: [] });
  if (await noList(new Request("https://site.test/a", { headers: { "user-agent": GPT, ...html } })) !== null) fail("control: with an empty bot list the same request passes");
  console.log("0. strict mode charges a listed crawler that looks like a browser ✓");
}

// 0b. An empty User-Agent pays in the default mode too (no browser sends none).
{
  const bots = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 8 });
  const none = await bots(new Request("https://site.test/a"));
  const blank = await bots(new Request("https://site.test/a", { headers: { "user-agent": " " } }));
  if (!none || none.status !== 402 || !blank || blank.status !== 402) fail(`bots: an empty or absent User-Agent must be charged, got ${none && none.status}, ${blank && blank.status}`);
  console.log("0b. an empty User-Agent is charged in the default mode ✓");
  const health = await bots(new Request("https://site.test/healthz"));
  const health2 = await bots(new Request("https://site.test/health", { method: "HEAD" }));
  const post = await bots(new Request("https://site.test/healthz", { method: "POST" }));
  const other = await bots(new Request("https://site.test/healthz/x"));
  if (health !== null || health2 !== null || !post || post.status !== 402 || !other || other.status !== 402) fail(`bots: an empty-UA GET or HEAD of a health path passes free, nothing else does (${health && health.status}, ${health2 && health2.status}, ${post && post.status}, ${other && other.status})`);
  const own = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 8, healthPaths: ["/up"] });
  if (await own(new Request("https://site.test/up")) !== null || (await own(new Request("https://site.test/healthz")))?.status !== 402) fail("healthPaths replaces the default list");
  console.log("0c. an empty-UA health check passes free ✓");
  for (const p of ["/%68ealthz", "/healthz/", "/healthz%2f", "//healthz"]) {
    const r = await bots(new Request("https://site.test" + p));
    if (!r || r.status !== 402) fail(`bots: an empty-UA ${p} must be charged (exact health path only), got ${r && r.status}`);
  }
  const q = await bots(new Request("https://site.test/healthz?x=1"));
  if (q?.status !== 402) fail("bots: with a query it is no health check");
  console.log("0d. only the exact health path is exempt ✓");
}

// 1. Human allowed (gate returns null).
let res = await gate(req(HUMAN));
if (res !== null) fail("human should be allowed (null)");
console.log("1. human -> allow (null) ✓");

// 2. Bot charged 402 with both rails.
res = await gate(req(BOT));
if (!res || res.status !== 402) fail(`bot should be charged 402, got ${res && res.status}`);
const q = await res.json();
if (!q.proofOfWork?.challenge) fail("402 must include a proof-of-work challenge");
if (!q.accepts?.[0]?.payTo) fail("402 must include an x402 quote");
console.log("2. bot -> 402 with PoW challenge + x402 quote ✓");

// 3. Solve the PoW -> allowed.
const nonce = await solve(q.proofOfWork.challenge, q.proofOfWork.difficulty);
const solution = `${q.proofOfWork.token}:${nonce}`;
res = await gate(req(BOT, { "x-pow-solution": solution }));
if (res !== null) fail("valid PoW should be allowed (null)");
console.log("3. bot solves proof-of-work -> allow ✓");

// 4. Replay rejected (single-use).
res = await gate(req(BOT, { "x-pow-solution": solution }));
if (res === null) fail("replayed PoW solution must not be accepted");
console.log(`4. replayed solution -> ${res.status} (single-use) ✓`);

// 5. Resource-bound: a /article token must not unlock /other.
const gate2 = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 16 });
res = await gate2(new Request("https://site.test/other", { headers: { "user-agent": BOT, "x-pow-solution": solution } }));
if (res === null) fail("PoW token bound to /article must not work on /other");
console.log(`5. cross-resource reuse -> ${res.status} (resource-bound) ✓`);

// 6. REGRESSION (bug 1.1): dotted paths + query strings must work on the edge.
for (const path of ["/blog/post.html", "/a?v=1.2.3", "/feed.xml?since=2024.01"]) {
  let rr = await gate(new Request(`https://site.test${path}`, { headers: { "user-agent": BOT } }));
  if (!rr || rr.status !== 402) fail(`edge dotted path ${path} should 402`);
  const qq = await rr.json();
  const nn = await solve(qq.proofOfWork.challenge, qq.proofOfWork.difficulty);
  rr = await gate(new Request(`https://site.test${path}`, { headers: { "user-agent": BOT, "x-pow-solution": `${qq.proofOfWork.token}:${nn}` } }));
  if (rr !== null) fail(`edge dotted path ${path} should unlock with valid PoW, got ${rr && rr.status}`);
}
console.log("6. edge: dotted paths + query strings unlock correctly ✓");

// 7. Stats counter exists on the edge gate (regression: didn't before 0.3.0).
const counted = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 12 });
await counted(req(HUMAN));
await counted(req(BOT));
const s = counted.stats();
if (s.requests !== 2 || s.freeAllowed !== 1 || s.charged !== 1) fail(`edge stats wrong: ${JSON.stringify(s)}`);
console.log("7. edge gate exposes .stats() counters ✓");

// 8. Observe mode: never returns a 402; bumps wouldCharge.
const obs = createEdgeTollbooth({ secret: "test-secret", observe: true, powDifficulty: 12 });
const oRes = await obs(req(BOT));
if (oRes !== null) fail(`observe must never 402, got ${oRes && oRes.status}`);
const oStats = obs.stats();
if (oStats.wouldCharge !== 1 || oStats.observe !== true) fail(`observe stats wrong: ${JSON.stringify(oStats)}`);
console.log("8. edge observe mode: bot lets through, wouldCharge counted ✓");

// 9. Pluggable statsSink: snapshot() returns the sink's view (durable path).
const externalSink = memorySink();
const piped = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 12, statsSink: externalSink });
await piped(req(HUMAN));
await piped(req(BOT));
const durable = await piped.snapshot();
if (durable.requests !== 2 || durable.charged !== 1) fail(`edge durable snapshot wrong: ${JSON.stringify(durable)}`);
// flush() is a no-op for memorySink but must resolve.
await piped.flush();
console.log("9. edge statsSink: snapshot() reads from sink, flush() resolves ✓");

console.log("\nedge tollbooth: all assertions passed ✓");

// ---- MPP on the edge (edge-mpp.js): Web Crypto HMAC, same verifier ------------
{
  const { mintEdgeChallenge, translateEdgeCredential, toBaseUnits, edgeChainId } = await import("./edge-mpp.js");
  if (toBaseUnits("$0.001") !== "1000" || toBaseUnits("0.25") !== "250000" || toBaseUnits("$0.0000001") !== null || toBaseUnits("abc") !== null) fail("toBaseUnits");
  if (edgeChainId("base") !== 8453 || edgeChainId("eip155:42220") !== 42220 || edgeChainId("solana") !== null) fail("edgeChainId");
  const seen = [];
  const mppGate = createEdgeTollbooth({
    secret: "test-secret", powDifficulty: 16, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    verifyX402: async (r, reqs) => { seen.push({ sig: r.headers.get("payment-signature"), auth: r.headers.get("authorization"), reqs }); return true; },
  });
  // 1. the 402 carries ONE evm/charge challenge for the quote
  const r402 = await mppGate(req(BOT));
  const www = r402.headers.get("www-authenticate") || "";
  if (!/^Payment id="[^"]+", realm="site\.test", method="evm", intent="charge", request="[^"]+", expires="[^"]+", opaque="[^"]+"$/.test(www)) fail(`402 must carry one Payment challenge, got: ${www.slice(0, 120)}`);
  const param = (k) => (www.match(new RegExp(`${k}="((?:[^"\\\\]|\\\\.)*)"`)) || [])[1];
  const decode = (s) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)), (c) => c.charCodeAt(0))));
  const request = decode(param("request"));
  if (request.amount !== "1000" || request.currency !== "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" || request.recipient !== "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" || request.methodDetails.chainId !== 8453) fail(`challenge request wrong: ${JSON.stringify(request)}`);
  const opaque = decode(param("opaque"));
  const accepted = JSON.parse(opaque.x402);
  if (accepted.network !== "eip155:8453" || accepted.amount !== "1000" || accepted.extra.name !== "USD Coin" || opaque.resource !== "https://site.test/article") fail(`opaque binding wrong: ${JSON.stringify(opaque)}`);
  if (!(await r402.json()).accepts?.[0]?.payTo) fail("the x402 accepts block still rides beside the MPP challenge");
  console.log("11. edge 402 carries one HMAC-bound MPP evm/charge challenge for the quote ✓");
  // 2. a credential built from that challenge reaches verifyX402 as PAYMENT-SIGNATURE
  const challenge = { id: param("id"), realm: param("realm"), method: "evm", intent: "charge", request: param("request"), expires: param("expires"), opaque: param("opaque") };
  const payload = { type: "authorization", from: "0x" + "11".repeat(20), to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", value: "1000", validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce: "0x" + "22".repeat(32), signature: "0x" + "33".repeat(65) };
  const cred = (c, p) => "Payment " + btoa(JSON.stringify({ challenge: c, payload: p })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const paid = await mppGate(req(BOT, { authorization: cred(challenge, payload) }));
  if (paid !== null || seen.length !== 1) fail("valid MPP credential must be verified and allowed");
  if (seen[0].auth !== null || !seen[0].sig) fail("verifier must see PAYMENT-SIGNATURE and no Authorization");
  const sig = JSON.parse(atob(seen[0].sig));
  if (sig.x402Version !== 2 || sig.accepted.amount !== "1000" || sig.payload.authorization.nonce !== payload.nonce || sig.payload.signature !== payload.signature) fail(`translated payload wrong: ${JSON.stringify(sig).slice(0, 200)}`);
  if (seen[0].reqs.resource !== "https://site.test/article" || seen[0].reqs.accepted?.network !== "eip155:8453") fail("verifier requirements must carry the resource and the accept");
  if (mppGate.stats().mppPaid !== 1) fail("mppPaid counted");
  console.log("12. MPP credential -> PAYMENT-SIGNATURE -> the same verifyX402 -> allow ✓");
  // 3. tampered / foreign / wrong-resource / expired credentials never reach the verifier
  const tampered = await mppGate(req(BOT, { authorization: cred({ ...challenge, request: challenge.request.slice(0, -2) + "AA" }, payload) }));
  if (tampered === null || seen.length !== 1) fail("tampered challenge must be refused before the verifier");
  const other = await mppGate(new Request("https://site.test/other", { headers: { "user-agent": BOT, authorization: cred(challenge, payload) } }));
  if (other === null || seen.length !== 1) fail("a credential minted for /article must not pay for /other");
  const badPayload = await mppGate(req(BOT, { authorization: cred(challenge, { ...payload, nonce: "0x12" }) }));
  if (badPayload === null || seen.length !== 1) fail("a malformed payload never reaches the verifier");
  const expiredMint = await mintEdgeChallenge({ secret: "test-secret", realm: "site.test", price: "$0.001", network: "base", payTo: payload.to, resource: "https://site.test/article", ttlSeconds: -1 });
  const expiredParam = (k) => (expiredMint.header.match(new RegExp(`${k}="((?:[^"\\\\]|\\\\.)*)"`)) || [])[1];
  const expired = await translateEdgeCredential(cred({ id: expiredParam("id"), realm: "site.test", method: "evm", intent: "charge", request: expiredParam("request"), expires: expiredParam("expires"), opaque: expiredParam("opaque") }, payload), { secret: "test-secret" });
  if (expired !== null) fail("an expired challenge is refused");
  const wrongSecret = await translateEdgeCredential(cred(challenge, payload), { secret: "other-secret" });
  if (wrongSecret !== null) fail("another operator's secret does not verify our id");
  console.log("13. tampered, foreign-resource, malformed, expired and wrong-secret MPP credentials are refused ✓");
  // 4. no MPP without the pieces that make the quote real
  const noVerifier = createEdgeTollbooth({ secret: "s", payTo: payload.to, verifyX402: null });
  if ((await noVerifier(req(BOT))).headers.get("www-authenticate")) fail("no verifier -> no MPP challenge (a price we cannot take)");
  const off = createEdgeTollbooth({ secret: "s", payTo: payload.to, verifyX402: async () => true, mpp: false });
  if ((await off(req(BOT))).headers.get("www-authenticate")) fail("mpp:false -> no challenge");
  const usdg = createEdgeTollbooth({ secret: "s", payTo: payload.to, verifyX402: async () => true, network: "eip155:4663", asset: "USDG" });
  if ((await usdg(req(BOT))).headers.get("www-authenticate")) fail("a token the table does not know mints nothing (never a guessed address)");
  const custom = createEdgeTollbooth({ secret: "s", payTo: payload.to, verifyX402: async () => true, network: "eip155:4663", asset: "USDG", mppAssetAddress: "0x" + "ab".repeat(20), mppAssetName: "USDG" });
  if (!(await custom(req(BOT))).headers.get("www-authenticate")) fail("an explicit token address mints a challenge");
  console.log("14. MPP is withheld without verifier/secret, when mpp:false, or for an unknown token (unless named) ✓");
}

// 15. A solution is held to the CONFIGURED difficulty, not only the one its token claims.
{
  const low = createEdgePow({ secret: "shared-secret", difficulty: 4 });
  const high = createEdgePow({ secret: "shared-secret", difficulty: 12 });
  const c = await low.challenge("https://site.test/article");
  // a nonce that meets 4 bits but not 12, so the policy check is what refuses
  let guess = 0;
  for (;;) { const bits = lz(await sha(`${c.challenge}:${guess}`)); if (bits >= 4 && bits < 12) break; guess++; }
  const v = await high.verify(`${c.token}:${guess}`, "https://site.test/article");
  if (v.ok || v.reason !== "difficulty below policy") fail(`a token minted at 4 bits must not pass a 12-bit gate (got ${JSON.stringify(v)})`);
  const same = await low.verify(`${c.token}:${guess}`, "https://site.test/article");
  if (!same.ok) fail(`control: the same solution passes the 4-bit gate that minted it (got ${JSON.stringify(same)})`);
  console.log("15. claimed difficulty below the configured difficulty is refused (control passes) ✓");
}

// 16. Worker: the public placeholder secret charges nothing and fails no
// request (asserted in full in 23); client-IP headers are stripped.
{
  const base = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_OBSERVE: "true" };
  const origFetch = globalThis.fetch;
  let forwarded = null;
  globalThis.fetch = async (url, init) => { forwarded = { url, headers: new Headers(init.headers) }; return new Response("origin ok"); };
  try {
  const origError = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(" "));
  try {
    for (const placeholder of ["change-me-to-a-long-random-string", "Change-Me-please"]) {
      forwarded = null;
      const r1 = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": HUMAN } }), { ...base, TOLLBOOTH_OBSERVE: undefined, TOLLBOOTH_REPLAY: { idFromName: () => "x", get: () => ({}) }, TOLLBOOTH_SECRET: placeholder }, null);
      if (r1.status !== 200 || !forwarded) fail(`a person is served whatever the secret is (${placeholder}: ${r1.status})`);
      const bot = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2" } }), { ...base, TOLLBOOTH_OBSERVE: undefined, TOLLBOOTH_REPLAY: { idFromName: () => "x", get: () => ({}) }, TOLLBOOTH_SECRET: placeholder }, null);
      if (bot.status !== 200 || bot.headers.get("x-tollbooth-observed") !== "would-charge") fail("with the placeholder secret no challenge is signed: the Worker observes, any change-me prefix, case aside, like the CLI's rule");
    }
    if (!logged.some((l) => /NOT CHARGING/.test(l) && /placeholder/.test(l))) fail("the placeholder secret is named loudly in the log");
  } finally { console.error = origError; }
    const spoof = Object.fromEntries(CLIENT_TRUST_HEADERS.map((h) => [h, "1.2.3.4"]));
    const r2 = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": HUMAN, ...spoof, "x-keep": "yes" } }), { ...base, TOLLBOOTH_SECRET: "a-real-secret-for-tests" }, null);
    if (r2.status !== 200 || !forwarded) fail(`control: a real secret proxies to the origin (got ${r2.status})`);
    const leaked = CLIENT_TRUST_HEADERS.filter((h) => forwarded.headers.get(h) === "1.2.3.4");
    if (leaked.length) fail(`worker forwarded client-set trust headers: ${leaked.join(", ")}`);
    if (forwarded.headers.get("x-keep") !== "yes") fail("worker keeps ordinary headers");
    if (!new URL(forwarded.url).hostname.endsWith("origin.test")) fail("worker proxies to the configured upstream");
  } finally { globalThis.fetch = origFetch; }
  for (const h of ["x-real-ip", "cf-connecting-ip", "true-client-ip", "x-client-ip", "fastly-client-ip", "x-forwarded-proto", "x-forwarded-port", "via", "forwarded", "x-forwarded-host"]) {
    if (!CLIENT_TRUST_HEADERS.includes(h)) fail(`shared strip list lost ${h}`);
  }
  if (HOP_BY_HOP_HEADERS.some((h) => CLIENT_TRUST_HEADERS.includes(h))) fail("hop-by-hop and trust lists overlap");
  console.log("16. worker refuses the placeholder secret and strips the shared client-trust header list ✓");
}

// 17. The proof-of-work binds the method case-insensitively and never across
// methods: a proof minted for a lowercase method (which the Fetch API does not
// normalize for PATCH) redeems on the same method in capitals, and a proof for
// GET does not unlock POST of the same URL.
{
  const g = createEdgeTollbooth({ secret: "test-secret", powDifficulty: 10 });
  const at = (method, extra = {}) => new Request("https://site.test/doc", { method, headers: { "user-agent": BOT, ...extra } });
  const solved = async (method) => { const r = await g(at(method)); const c = await r.json(); return `${c.proofOfWork.token}:${await solve(c.proofOfWork.challenge, c.proofOfWork.difficulty)}`; };
  if (await g(at("PATCH", { "x-pow-solution": await solved("patch") })) !== null) fail("a proof for patch must redeem on PATCH (one method, any case)");
  const other = await g(at("POST", { "x-pow-solution": await solved("GET") }));
  if (other === null || other.status !== 402) fail("a proof for GET must not unlock POST");
  console.log("17. edge: the PoW binds the method case-insensitively, never across methods ✓");
}

// 18. Worker: who pays, from settings (TOLLBOOTH_CHARGE_AGENTS, TOLLBOOTH_FREE_AGENTS).
{
  const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests", TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY: "true" };
  const origFetch = globalThis.fetch, origWarn = console.warn;
  globalThis.fetch = async () => new Response("origin ok");
  console.warn = () => {};
  const hit = (ua, extra = {}) => worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": ua } }), { ...env, ...extra }, null);
  try {
    if ((await hit("GPTBot/1.2")).status !== 402 || (await hit("SomeNewBot/1.0")).status !== 200) fail("control: with no setting the Worker charges a listed bot and proxies an unlisted one");
    const added = { TOLLBOOTH_CHARGE_AGENTS: "SomeNewBot, OtherBot" };
    if ((await hit("SomeNewBot/1.0", added)).status !== 402 || (await hit("GPTBot/1.2", added)).status !== 402) fail("TOLLBOOTH_CHARGE_AGENTS charges the named agents on top of the default list");
    const freed = { TOLLBOOTH_FREE_AGENTS: "GPTBot" };
    if ((await hit("GPTBot/1.2", freed)).status !== 200 || (await hit("ClaudeBot/1.0", freed)).status !== 402) fail("TOLLBOOTH_FREE_AGENTS exempts the named agent and no other");
    const both = { TOLLBOOTH_CHARGE_AGENTS: "SomeNewBot", TOLLBOOTH_FREE_AGENTS: "SomeNewBot" };
    if ((await hit("SomeNewBot/1.0", both)).status !== 200) fail("an agent on both lists is free: free wins over charge");
    // A list that cannot be read fails no request: the Worker observes and names the reason.
    const origError = console.error;
    const logged = [];
    console.error = (...a) => logged.push(a.join(" "));
    try {
      const bad = await hit("GPTBot/1.2", { TOLLBOOTH_FREE_AGENTS: "a" });
      if (bad.status !== 200 || bad.headers.get("x-tollbooth-observed") !== "would-charge") fail(`a token too short to mean anything charges nothing and fails nothing (${bad.status})`);
      if ((await hit(HUMAN, { TOLLBOOTH_FREE_AGENTS: "a" })).status !== 200) fail("a person is served while a list cannot be read");
      if (!logged.some((l) => /NOT CHARGING/.test(l) && /too short/.test(l))) fail("the unreadable list is named in the log, with the reason");
    } finally { console.error = origError; }
  } finally { globalThis.fetch = origFetch; console.warn = origWarn; }
  // The library gate takes the same lists.
  const g = createEdgeTollbooth({ secret: "s".repeat(32), freeAgents: ["GPTBot"], chargeAgents: "SomeNewBot", mode: "strict" });
  const at = (ua) => g(new Request("https://site.test/a", { headers: { "user-agent": ua } }));
  if ((await at("GPTBot/1.2")) !== null || (await at("SomeNewBot/1.0"))?.status !== 402) fail("createEdgeTollbooth: freeAgents exempts in strict mode and chargeAgents charges");
  if (g.agents.free.join() !== "GPTBot" || !g.agents.charged.includes("SomeNewBot")) fail("the edge gate reads back the lists in force");
  console.log("18. worker and edge gate: TOLLBOOTH_CHARGE_AGENTS adds, TOLLBOOTH_FREE_AGENTS exempts, free wins ✓");
}

// 19. Worker and edge gate: TOLLBOOTH_PRESET picks the groups the list charges.
{
  const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests", TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY: "true" };
  const origFetch = globalThis.fetch, origWarn = console.warn;
  globalThis.fetch = async () => new Response("origin ok");
  console.warn = () => {};
  const hit = async (ua, extra = {}) => (await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": ua } }), { ...env, ...extra }, null)).status;
  try {
    if (await hit("GPTBot/1.2") !== 402 || await hit("OAI-SearchBot/1.0") !== 402 || await hit("ChatGPT-User/1.0") !== 200) fail("with no preset the Worker charges training crawlers and search indexers, and leaves user-triggered fetchers free, as init does");
    if (await hit("ChatGPT-User/1.0", { TOLLBOOTH_PRESET: "all" }) !== 402) fail("TOLLBOOTH_PRESET=all charges them too");
    const t = { TOLLBOOTH_PRESET: "training" };
    if (await hit("GPTBot/1.2", t) !== 402 || await hit("OAI-SearchBot/1.0", t) !== 200 || await hit("ChatGPT-User/1.0", t) !== 200) fail("TOLLBOOTH_PRESET=training charges training crawlers only");
    const ts = { TOLLBOOTH_PRESET: "training+search" };
    if (await hit("OAI-SearchBot/1.0", ts) !== 402 || await hit("ChatGPT-User/1.0", ts) !== 200) fail("TOLLBOOTH_PRESET=training+search leaves user-triggered fetchers free");
    const origError = console.error;
    const logged = [];
    console.error = (...a) => logged.push(a.join(" "));
    try {
      const bad = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2" } }), { ...env, TOLLBOOTH_PRESET: "everything" }, null);
      if (bad.status !== 200 || bad.headers.get("x-tollbooth-observed") !== "would-charge") fail(`an unknown preset charges nothing and fails nothing (${bad.status})`);
      if (!logged.some((l) => /NOT CHARGING/.test(l) && /not a preset/.test(l))) fail("the unknown preset is named in the log, with the reason");
    } finally { console.error = origError; }
  } finally { globalThis.fetch = origFetch; console.warn = origWarn; }
  const g = createEdgeTollbooth({ secret: "s".repeat(32), preset: "training" });
  if (g.agents.preset !== "training" || g.agents.charged.includes("OAI-SearchBot") || !g.agents.charged.includes("GPTBot")) fail("createEdgeTollbooth({ preset }) reads the same groups");
  let both = false;
  try { createEdgeTollbooth({ secret: "s".repeat(32), preset: "training", botUserAgents: ["X-Bot"] }); } catch { both = true; }
  if (!both) fail("a preset beside a botUserAgents list is refused on the edge too");
  console.log("19. worker and edge gate: TOLLBOOTH_PRESET charges training only, training and search, or all ✓");
}

// 20. Worker: per-agent counts in observe mode, summed across isolates through KV.
{
  const kvData = new Map();
  const kv = { put: async (k, v) => { kvData.set(k, v); }, get: async (k) => kvData.get(k) ?? null, list: async ({ prefix }) => ({ keys: [...kvData.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }) };
  const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests", TOLLBOOTH_OBSERVE: "true", TOLLBOOTH_KV: kv, TOLLBOOTH_PRESET: "training", TOLLBOOTH_STATS_TOKEN: "stats-token-for-tests" };
  const withToken = { headers: { authorization: "Bearer stats-token-for-tests" } };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("origin ok");
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const hit = (ua, extra = {}) => worker.fetch(new Request("https://site.test/a", { headers: ua === null ? {} : { "user-agent": ua } }), { ...env, ...extra }, ctx);
  const missed = "some-new-indexer/1.1 (+https://example.test/crawler)";
  try {
    for (let i = 0; i < 3; i++) if ((await hit("Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)")).status !== 200) fail("observe mode serves the crawler");
    await hit("Mozilla/5.0 (compatible; OAI-SearchBot/1.0)");
    for (let i = 0; i < 4; i++) await hit(missed);
    await hit("evil\u0007<script>x</script>");
    await hit(HUMAN);
    await Promise.all(pending);
    const stats = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats", withToken), env, ctx)).json();
    if (stats.agents?.charged?.GPTBot !== 3) fail(`worker stats count the listed agent across isolates: ${JSON.stringify(stats.agents)}`);
    if (stats.agents.notCharged["OAI-SearchBot"] !== 1) fail("worker stats count a known agent the preset leaves free");
    if (stats.agents.unmatched[0]?.userAgent !== missed || stats.agents.unmatched[0]?.count !== 4) fail(`worker stats list the unmatched non-browser user-agent first: ${JSON.stringify(stats.agents.unmatched)}`);
    if (!stats.agents.unmatched.some((r) => r.userAgent === "evil<script>x</script>") || JSON.stringify(stats).includes("\\u0007")) fail("a control character never reaches the stats");
    if (JSON.stringify(stats.agents).includes("Macintosh") || stats.wouldCharge !== 3) fail(`a browser is not recorded by name, and only listed agents would be charged: ${stats.wouldCharge}`);
    const one = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats", withToken), { ...env, TOLLBOOTH_AGENT_TOP_N: "1" }, ctx)).json();
    if (one.agents.unmatched.length !== 1 || one.agents.topN !== 1 || one.agents.unmatchedOther < 1) fail("TOLLBOOTH_AGENT_TOP_N sets the list's size on the Worker");
    const page = await (await worker.fetch(new Request("https://site.test/__tollbooth", withToken), env, ctx)).text();
    if (!page.includes('id="agents"') || !page.includes("agentsHtml(s.agents)")) fail("the Worker's dashboard carries the agents panel");
  } finally { globalThis.fetch = origFetch; }
  // The library edge gate, no durable sink: this isolate's own counts.
  const g = createEdgeTollbooth({ secret: "s".repeat(32), observe: true });
  await g(new Request("https://site.test/a", { headers: { "user-agent": "ClaudeBot/1.0" } }));
  await g(new Request("https://site.test/a", { headers: { "user-agent": missed } }));
  const s1 = g.stats(), s2 = await g.snapshot();
  if (s1.agents.charged.ClaudeBot !== 1 || s2.agents.unmatched[0]?.userAgent !== missed) fail("the edge gate's stats() and snapshot() carry the agents object");
  console.log("20. worker and edge gate: per-agent counts and a bounded unmatched list, summed through KV ✓");
}

// 21. The stock Worker is proof-of-work only: it quotes no price it cannot take.
{
  const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests", TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY: "true",
    TOLLBOOTH_PAYTO: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", TOLLBOOTH_PRICE: "$0.05", TOLLBOOTH_NETWORK: "base", TOLLBOOTH_FACILITATOR_URL: "https://facilitator.test" };
  const origFetch = globalThis.fetch, origWarn = console.warn;
  let reachedOrigin = 0;
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); reachedOrigin++; return new Response("origin ok"); };
  const warned = [];
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    const r = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2" } }), env, null);
    const body = await r.json();
    if (r.status !== 402 || !body.proofOfWork?.token) fail("the Worker's 402 carries a proof-of-work challenge");
    if (!Array.isArray(body.accepts) || body.accepts.length !== 0) fail(`with TOLLBOOTH_PAYTO set the Worker still quotes no price: ${JSON.stringify(body.accepts)}`);
    if (r.headers.get("www-authenticate") || r.headers.get("payment-required")) fail("the Worker's 402 carries no MPP challenge and no x402 offer");
    if (/USDC|x402|\$0\.05|0x0000/i.test(JSON.stringify({ ...body, proofOfWork: undefined }))) fail(`the Worker's 402 names no payment it cannot take: ${body.message}`);
    if (body.message !== WORKER_402_MESSAGE || !/proof-of-work/.test(body.message)) fail("the Worker's 402 message is the proof-of-work one");
    const paid = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2", "payment-signature": "anything", "x-payment": "anything", authorization: "Payment abc" } }), env, null);
    if (paid.status !== 402 || reachedOrigin !== 0) fail("a request carrying a payment header is not served: the Worker verifies no payment");
    if (calls.some((u) => u.includes("facilitator.test"))) fail("the Worker calls no facilitator");
    const about = warned.filter((w) => /TOLLBOOTH_PAYTO/.test(w));
    if (about.length !== 1 || !/proof-of-work only/.test(about[0]) || !/Node proxy/.test(about[0])) fail(`TOLLBOOTH_PAYTO is answered with one warning per isolate that says proof-of-work only (${about.length})`);
    if (warned.some((w) => /WITHHELD/.test(w))) fail("the per-request edge warning is not printed by the Worker");
  } finally { globalThis.fetch = origFetch; console.warn = origWarn; }
  console.log("21. the stock Worker is proof-of-work only: no quote, no challenge, no payment taken, one warning ✓");
}

// 22. Worker with no store bound: one gate per isolate, so its counts and its
// single-use record of solved tokens last across requests.
{
  const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "another-real-secret-for-tests", TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY: "true", TOLLBOOTH_POW_BITS: "8" };
  const origFetch = globalThis.fetch, origWarn = console.warn;
  globalThis.fetch = async () => new Response("origin ok");
  console.warn = () => {};
  const hit = (h = {}, e = env) => worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2", ...h } }), e, null);
  try {
    const q = await (await hit()).json();
    let n = 0;
    while (leadingZeroBitsOf(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${q.proofOfWork.challenge}:${n}`)))) < q.proofOfWork.difficulty) n++;
    const sol = `${q.proofOfWork.token}:${n}`;
    const first = (await hit({ "x-pow-solution": sol })).status, again = (await hit({ "x-pow-solution": sol })).status;
    if (first !== 200 || again !== 402) fail(`with no store bound a solved token is accepted once per isolate, not once per request (${first}, ${again})`);
    const stats = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats"), env, null)).json();
    if (stats.requests !== 3 || stats.powSolved !== 1 || stats.charged !== 2 || stats.agents.charged.GPTBot !== 3) fail(`with no KV bound the stats are the isolate's own running counts: ${JSON.stringify(stats)}`);
    // A changed setting is a new gate: the lists are read again, the counts start again.
    const changed = { ...env, TOLLBOOTH_FREE_AGENTS: "GPTBot" };
    if ((await hit({}, changed)).status !== 200) fail("a changed setting takes effect on the next request");
    const stats2 = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats"), changed, null)).json();
    if (stats2.requests !== 1 || stats2.agents.notCharged.GPTBot !== 1) fail("a changed setting starts a new gate with its own counts");
  } finally { globalThis.fetch = origFetch; console.warn = origWarn; }
  console.log("22. worker keeps one gate per isolate: counts and the single-use record last across requests ✓");
}
function leadingZeroBitsOf(bytes) { let n = 0; for (const b of bytes) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; }

// ---- 2.29.15 first-use findings ---------------------------------------------
const quiet = async (fn) => {
  const o = { error: console.error, warn: console.warn };
  const logged = [];
  console.error = (...a) => logged.push(a.join(" "));
  console.warn = (...a) => logged.push(a.join(" "));
  try { return { value: await fn(), logged }; } finally { console.error = o.error; console.warn = o.warn; }
};
const withOrigin = async (fn) => {
  const origFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => { seen.push(String(url)); return new Response("origin ok", { headers: { "content-type": "text/html" } }); };
  try { return await fn(seen); } finally { globalThis.fetch = origFetch; }
};
const SEARCH = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const PREVIEW = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
const fakeDurableObject = () => {
  const claimed = new Set();
  return { idFromName: (k) => k, get: (id) => ({ fetch: async () => { const granted = !claimed.has(id); claimed.add(id); return Response.json({ granted }); } }) };
};

// 23. A misconfigured Worker never fails a request. The stock steps ("remove
// TOLLBOOTH_OBSERVE and redeploy") with no Durable Object used to answer 500
// to EVERY visitor. Now people, search engines and previews are served, a
// charged agent is observed and marked, and the problem is in the log and in
// the stats.
{
  const base = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests-23" };
  const cases = [
    ["no Durable Object while charging", { ...base }, /TOLLBOOTH_REPLAY/],
    ["no secret", { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_REPLAY: fakeDurableObject() }, /TOLLBOOTH_SECRET is not set/],
    ["the placeholder secret", { ...base, TOLLBOOTH_SECRET: "change-me-to-a-long-random-string", TOLLBOOTH_REPLAY: fakeDurableObject() }, /placeholder/],
    ["an unreadable free-agents list", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_FREE_AGENTS: "zz" }, /too short/],
    ["an unknown preset", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_PRESET: "everything" }, /not a preset/],
    ["an unreadable free-paths list", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_FREE_PATHS: "robots.txt" }, /not a path/],
    ["an on/off value that is neither", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_OBSERVE: "ture" }, /not true or false/],
    ["a misspelt setting name", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_OBSERV: "true" }, /TOLLBOOTH_OBSERV \(did you mean TOLLBOOTH_OBSERVE\?\)/],
    ["payment required on a Worker that takes none", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_PAYMENT_REQUIRED: "true" }, /takes no payment/],
    ["a charge list that names people's browsers", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_CHARGE_AGENTS: "SomeBot,Chrome" }, /would charge people/],
    ["proof-of-work bits past the range", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_POW_BITS: "60" }, /TOLLBOOTH_POW_BITS: the value set is not a whole number from 1 to 32/],
    ["proof-of-work bits that are not a number", { ...base, TOLLBOOTH_REPLAY: fakeDurableObject(), TOLLBOOTH_POW_BITS: "lots" }, /TOLLBOOTH_POW_BITS/],
  ];
  await withOrigin(async () => {
    for (const [name, env, reason] of cases) {
      const { value: r, logged } = await quiet(async () => {
        const out = {};
        for (const [who, ua] of [["person", HUMAN], ["search", SEARCH], ["preview", PREVIEW], ["charged", "GPTBot/1.2"]]) {
          out[who] = await worker.fetch(new Request("https://site.test/articles/one", { headers: { "user-agent": ua, accept: "text/html" } }), env, null);
        }
        out.stats = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats"), env, null)).json();
        return out;
      });
      for (const who of ["person", "search", "preview"]) {
        if (r[who].status !== 200 || r[who].headers.get("x-tollbooth-observed")) fail(`${name}: a ${who} is served untouched (got ${r[who].status})`);
      }
      if (r.charged.status !== 200 || r.charged.headers.get("x-tollbooth-observed") !== "would-charge") fail(`${name}: a charged agent is observed, not failed and not charged (got ${r.charged.status})`);
      if (!logged.some((l) => /NOT CHARGING/.test(l) && reason.test(l))) fail(`${name}: the problem is logged loudly with its reason (${logged.join(" | ").slice(0, 300)})`);
      if (r.stats.observe !== true || !Array.isArray(r.stats.notices) || !r.stats.notices.some((n) => reason.test(n))) fail(`${name}: the stats say the gate is observing, and why (${JSON.stringify(r.stats.notices)})`);
      if (r.stats.wouldCharge !== 1 || r.stats.charged !== 0) fail(`${name}: nothing was charged (${r.stats.wouldCharge} would be, ${r.stats.charged} were)`);
    }
    // Control: with the Durable Object bound and a real secret, the same Worker charges.
    const good = { ...base, TOLLBOOTH_PRESET: "training+search", TOLLBOOTH_REPLAY: fakeDurableObject() };
    const { value: ctl } = await quiet(() => worker.fetch(new Request("https://site.test/articles/one", { headers: { "user-agent": "GPTBot/1.2" } }), good, null));
    if (ctl.status !== 402) fail(`control: a well-configured Worker charges the same agent (got ${ctl.status})`);
    const stats = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats"), good, null)).json();
    if (stats.observe !== false || stats.notices.length !== 0) fail("control: a well-configured Worker has no notice");
    // No site set, or set to nothing: the request goes on as it came (on a
    // route that is the site), nobody is charged, and the log says why. Only
    // where there is nothing behind the Worker does a visitor get an error.
    const site = globalThis.fetch;
    for (const [value, words] of [[undefined, /is not set/], ["", /set but empty/], ["  ", /set but empty/]]) {
      const env = { TOLLBOOTH_SECRET: base.TOLLBOOTH_SECRET, TOLLBOOTH_REPLAY: fakeDurableObject(), ...(value === undefined ? {} : { TOLLBOOTH_UPSTREAM: value }) };
      const ask = (ua, more = {}) => quiet(() => worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": ua, ...more } }), env, null));
      let sent = null;
      globalThis.fetch = async (url, init) => { sent = { url, init }; return new Response("the site", { status: 200 }); };
      const { value: person, logged } = await ask(HUMAN);
      if (person.status !== 200 || await person.text() !== "the site" || sent.url !== "https://site.test/a") fail(`no upstream (${JSON.stringify(value)}): a person gets the site behind the route (${person.status})`);
      if (!logged.some((l) => /NOT CHARGING/.test(l) && /TOLLBOOTH_UPSTREAM/.test(l) && words.test(l))) fail(`no upstream (${JSON.stringify(value)}): the log names the setting (${logged.join(" ")})`);
      if ((await ask("GPTBot/1.2")).value.status !== 200) fail("no upstream: nobody is charged");
      if ((await ask(HUMAN, { "x-tollbooth-pass": "1" })).value.status !== 500) fail("a request that comes back to the Worker is not sent round again");
      for (const gone of [["x", 522], ["error code: 1042", 404]]) {
        globalThis.fetch = async () => new Response(gone[0], { status: gone[1] });
        const { value: none } = await ask(HUMAN);
        if (none.status !== 500 || !/TOLLBOOTH_UPSTREAM/.test(await none.text())) fail("with nothing behind the Worker the answer names TOLLBOOTH_UPSTREAM");
      }
    }
    globalThis.fetch = site;
  });
  // Settings set to nothing: health checks and robots.txt stay free, a secret
  // of spaces signs nothing, and a gate made in code with none of them watches.
  {
    const { value: g, logged } = await quiet(async () => edgeGateFromEnv({ TOLLBOOTH_SECRET: "s".repeat(32), TOLLBOOTH_FREE_PATHS: " ", TOLLBOOTH_POW_BITS: "", TOLLBOOTH_PRESET: "" }));
    if (g.problems.length || (await g(new Request("https://site.test/robots.txt", { headers: { "user-agent": "GPTBot" } }))) !== null) fail("an empty TOLLBOOTH_FREE_PATHS keeps the default list");
    if (!logged.some((l) => /set but empty/.test(l) && /TOLLBOOTH_FREE_PATHS/.test(l))) fail("and the log names it");
    const { value: spaces } = await quiet(async () => edgeGateFromEnv({ TOLLBOOTH_SECRET: "   " }));
    if (!spaces.observe || !/set but empty/.test(spaces.problems.join())) fail("a secret of spaces is no secret: the gate watches");
    for (const secret of [undefined, "", "  "]) {
      const { value: own } = await quiet(async () => createEdgeTollbooth({ secret }));
      if (own.observe !== true || (await own(req(BOT))) !== null || !own.notices.some((n) => /no secret/.test(n))) fail("createEdgeTollbooth with no secret watches and says so, and does not throw at every visitor");
    }
    for (const [given, watches] of [["ture", true], ["", true], [" ", true], [{}, true], ["true", true], ["false", false], ["off", false], [false, false], [undefined, false]]) {
      const { value: own } = await quiet(async () => createEdgeTollbooth({ secret: "s".repeat(32), observe: given }));
      if (own.observe !== watches || (await own(req(BOT)) === null) !== watches || own.stats().observe !== watches) fail(`edge observe ${JSON.stringify(given)}: watches ${watches}`);
    }
  }
  // The same rule for the Next.js template's helper: a missing secret observes.
  const { value: g, logged } = await quiet(() => edgeGateFromEnv({ TOLLBOOTH_PRESET: "training" }));
  if (g.observe !== true || g.problems.length !== 1 || (await g(req(BOT))) !== null || (await g(req(HUMAN))) !== null) fail("edgeGateFromEnv with no secret serves every request and charges nothing");
  if (!logged.some((l) => /NOT CHARGING/.test(l))) fail("edgeGateFromEnv logs the problem");
  const fine = edgeGateFromEnv({ TOLLBOOTH_SECRET: "s".repeat(32) });
  if (fine.observe || fine.problems.length || (await fine(req(BOT)))?.status !== 402 || (await fine(req(HUMAN))) !== null) fail("control: edgeGateFromEnv with a secret charges a listed agent and passes a person");
  const template = (await import("node:fs")).readFileSync(new URL("./deploy/nextjs/middleware.js", import.meta.url), "utf8");
  if (!/edgeGateFromEnv\(/.test(template) || /status: 503/.test(template)) fail("the Next.js template builds its gate with edgeGateFromEnv and answers no 503 of its own");
  console.log("23. a configuration problem fails no request: the Worker and the Next.js gate observe, log it and show it ✓");
}

// 23b. The origin behind the Worker is told the visitor's address and scheme,
// and what it sends back stays on that address: a redirect, every cookie.
{
  const real = globalThis.fetch;
  let sent = null;
  globalThis.fetch = async (url, init) => {
    sent = { url: String(url), headers: new Headers(init.headers) };
    const h = new Headers({ location: "https://origin.test/account" });
    h.append("set-cookie", "session=abc; Path=/"); h.append("set-cookie", "theme=dark; Domain=origin.test");
    return new Response(null, { status: 303, headers: h });
  };
  try {
    const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests-23", TOLLBOOTH_REPLAY: fakeDurableObject() };
    const { value: r } = await quiet(() => worker.fetch(new Request("https://site.test/login", { headers: { "user-agent": HUMAN, "x-forwarded-proto": "http", "x-forwarded-host": "evil.test", "cf-connecting-ip": "192.0.2.7" } }), env, null));
    if (sent.headers.get("x-forwarded-proto") !== "https" || sent.headers.get("x-forwarded-host") !== "site.test" || sent.headers.get("x-forwarded-for") !== "192.0.2.7") fail(`the Worker sends the visitor's own scheme, host and address (${[...sent.headers].join(" ")})`);
    if (r.status !== 303 || r.headers.get("location") !== "https://site.test/account") fail(`a redirect that names the origin goes back on the public address (${r.headers.get("location")})`);
    const cookies = r.headers.getSetCookie();
    if (cookies.length !== 2 || cookies[1] !== "theme=dark") fail(`every cookie is kept, and none names the origin (${JSON.stringify(cookies)})`);
  } finally { globalThis.fetch = real; }
  console.log("23b. the Worker tells the origin the public address and keeps redirects and cookies on it ✓");
}

// 23c. Only a payment known to be taken counts as paid; one with no answer is
// counted by itself, and once more as resolved when its verdict comes. A
// charged request with no User-Agent is among the charged.
{
  let answer = async () => true;
  const g = createEdgeTollbooth({ secret: "s", powDifficulty: 8, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", verifyTimeoutMs: 40, verifyX402: () => answer() });
  const paid = (sig) => g(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2", "payment-signature": sig } }));
  if ((await paid("one")) !== null || g.stats().x402Paid !== 1 || g.stats().agents.paid.GPTBot !== 1) fail(`a taken payment counts once, by agent (${JSON.stringify(g.stats())})`);
  let land; answer = () => new Promise((r) => { land = r; });
  const waiting = await paid("two"), still = await paid("two");
  if (waiting.status !== 503 || still.status !== 503 || g.stats().x402Paid !== 1 || g.stats().outcomeUnknown !== 1 || g.stats().paymentUnavailable) fail(`a payment with no answer is not counted as paid, and is counted once as not known (${JSON.stringify(g.stats())})`);
  land(true); await new Promise((r) => setTimeout(r, 5));
  if ((await paid("two")) !== null || g.stats().x402Paid !== 2 || g.stats().outcomeResolved !== 1) fail(`once it landed it is paid and resolved (${JSON.stringify(g.stats())})`);
  await g(new Request("https://site.test/a"));
  if (g.stats().agents.charged["(no user-agent)"] !== 1 || g.stats().agents.unmatched.length) fail(`a charged request with no User-Agent is among the charged (${JSON.stringify(g.stats().agents)})`);
  console.log("23c. the edge gate counts taken payments, and those not known by themselves ✓");
}

// 24. The stock wrangler.toml ships what charging needs, so the README's
// steps work as written; and the Worker module exports only what the Workers
// runtime accepts as an entry point (a string export stopped it from starting).
{
  const { readFileSync } = await import("node:fs");
  const toml = readFileSync(new URL("./deploy/cloudflare/wrangler.toml", import.meta.url), "utf8");
  const live = toml.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  if (!/\[\[durable_objects\.bindings\]\]\s*\nname = "TOLLBOOTH_REPLAY"\s*\nclass_name = "TollboothReplay"/.test(live)) fail("the stock wrangler.toml binds the Durable Object as TOLLBOOTH_REPLAY (not commented out)");
  if (!/\[\[migrations\]\]\s*\ntag = "v1"\s*\nnew_sqlite_classes = \["TollboothReplay"\]/.test(live)) fail("the stock wrangler.toml carries the migration that creates the class");
  if (!/^main = "node_modules\/agent402-tollbooth\/worker\.js"$/m.test(live)) fail("the stock wrangler.toml points at the package's worker.js");
  if (/TOLLBOOTH_OBSERVE\s*=/.test(live)) fail("observe is not switched on in the stock file: the README passes it with --var");
  const shapes = Object.entries(workerModule).map(([name, value]) => [name, typeof value]);
  const bad = shapes.filter(([name, type]) => !(name === "default" ? type === "object" : type === "function"));
  if (bad.length) fail(`worker.js exports only a handler object, classes and functions (found ${bad.map(([n, t]) => `${n}: ${t}`).join(", ")})`);
  if (typeof workerModule.default.fetch !== "function" || typeof workerModule.TollboothReplay !== "function" || !/^class /.test(String(workerModule.TollboothReplay))) fail("worker.js exports the fetch handler and the TollboothReplay class the toml names");
  const readme = readFileSync(new URL("./deploy/cloudflare/README.md", import.meta.url), "utf8");
  if (!/Durable Object/.test(readme) || !/TOLLBOOTH_REPLAY/.test(readme)) fail("the Cloudflare README names the Durable Object the Worker needs to charge");
  // In the real Workers runtime, when MINIFLARE_PATH names an installed
  // miniflare package folder (it installs from the registry with no account:
  // `npm i --prefix /tmp/mf miniflare`, then MINIFLARE_PATH=/tmp/mf/node_modules/miniflare):
  // the module loads in workerd and the gate answers. It is not a dependency
  // of this package, so without the variable this part is skipped and says so.
  const { pathToFileURL, fileURLToPath } = await import("node:url");
  const { join } = await import("node:path");
  let Miniflare = null, toOptions = (o) => o;
  try {
    const mod = process.env.MINIFLARE_PATH ? await import(pathToFileURL(join(process.env.MINIFLARE_PATH, "dist/src/index.js")).href) : null;
    Miniflare = mod?.Miniflare || mod?.default?.Miniflare || null;
    // Newer miniflare takes another option shape and ships a converter from this one.
    toOptions = mod.convertV4MiniflareOptions || toOptions;
  } catch { Miniflare = null; }
  if (process.env.MINIFLARE_PATH && !Miniflare) fail(`MINIFLARE_PATH is set and no miniflare loads from it (${process.env.MINIFLARE_PATH})`);
  if (!Miniflare) console.log("24. the stock wrangler.toml binds the Durable Object and worker.js exports only what the Workers runtime accepts (MINIFLARE_PATH unset: the load in workerd is skipped) ✓");
  else {
    const root = fileURLToPath(new URL("./", import.meta.url));
    // worker.js and every file it imports, as ES modules (the same closure wrangler bundles).
    const closure = new Map();
    const walk = (file) => {
      if (closure.has(file)) return;
      const contents = readFileSync(join(root, file), "utf8");
      closure.set(file, contents);
      for (const m of contents.matchAll(/^\s*(?:import|export)\s[^"']*?from\s+["']\.\/([\w.-]+\.js)["']/gm)) walk(m[1]);
    };
    walk("worker.js");
    if (!closure.has("edge.js") || [...closure.values()].some((c) => /from\s+["']node:/.test(c))) fail(`worker.js imports edge.js and nothing from node: (${[...closure.keys()].join(", ")})`);
    const mf = new Miniflare(toOptions({
      modulesRoot: root, modules: [...closure].map(([file, contents]) => ({ type: "ESModule", path: join(root, file), contents })),
      compatibilityDate: "2026-01-01",
      bindings: { TOLLBOOTH_UPSTREAM: "http://127.0.0.1:9", TOLLBOOTH_SECRET: "workerd-secret-for-tests-0123456789" },
      durableObjects: { TOLLBOOTH_REPLAY: { className: "TollboothReplay", useSQLite: true } },
    }));
    try {
      const r = await mf.dispatchFetch("http://site.test/articles/one", { headers: { "user-agent": "GPTBot/1.2" } });
      const body = await r.json();
      if (r.status !== 402 || !body.proofOfWork?.token) fail(`in the Workers runtime the stock Worker starts and charges a listed agent (got ${r.status})`);
      const n = await solve(body.proofOfWork.challenge, body.proofOfWork.difficulty);
      const robots = await mf.dispatchFetch("http://site.test/__tollbooth/stats");
      if (robots.status !== 200 || (await robots.json()).charged !== 1) fail("in the Workers runtime the stats answer");
      // The Durable Object claims the solved token once (the origin is unreachable here, so a pass is a 5xx from the proxy hop, never a 402).
      const first = await mf.dispatchFetch("http://site.test/articles/one", { headers: { "user-agent": "GPTBot/1.2", "x-pow-solution": `${body.proofOfWork.token}:${n}` } }).catch(() => ({ status: 599 }));
      const again = await mf.dispatchFetch("http://site.test/articles/one", { headers: { "user-agent": "GPTBot/1.2", "x-pow-solution": `${body.proofOfWork.token}:${n}` } }).catch(() => ({ status: 599 }));
      if (first.status === 402 || again.status !== 402) fail(`in the Workers runtime a solved token passes once through the Durable Object (${first.status}, then ${again.status})`);
    } finally { await mf.dispose(); }
    console.log("24. the stock Worker loads in the Workers runtime, charges, and claims a solved token once ✓");
  }
}

// 25. robots.txt and the other discovery files are read free by every client,
// in every mode; the list is a setting.
{
  const paths = ["/robots.txt", "/sitemap.xml", "/sitemap_index.xml", "/wp-sitemap-posts-post-1.xml", "/.well-known/security.txt", "/favicon.ico", "/ads.txt", "/app-ads.txt", "/security.txt", "/llms.txt", "/llms-full.txt"];
  for (const mode of ["bots", "strict", "all"]) {
    const g = createEdgeTollbooth({ secret: "s".repeat(32), mode, powDifficulty: 8 });
    for (const p of paths) {
      if ((await g(new Request(`https://site.test${p}`, { headers: { "user-agent": "GPTBot/1.2" } }))) !== null) fail(`mode ${mode}: ${p} is read free by a charged crawler`);
    }
    if ((await g(new Request("https://site.test/articles/one", { headers: { "user-agent": "GPTBot/1.2" } })))?.status !== 402) fail(`mode ${mode}: control, an article is still charged`);
    if ((await g(new Request("https://site.test/robots.txt", { method: "POST", headers: { "user-agent": "GPTBot/1.2" } })))?.status !== 402) fail(`mode ${mode}: only GET and HEAD read a free path`);
    for (const p of ["/.well-known/%2e%2e/articles/one", "/x/robots.txt", "/robots.txt/extra", "/.well-known/", "/robots.txt?rest_route=/wp/v2/posts", "/llms.txt?p=1", "/.well-known/x?pagename=premium", "/.well-known/x&p=1", "/.well-known/a.php/one"]) {
      if ((await g(new Request(`https://site.test${p}`, { headers: { "user-agent": "GPTBot/1.2" } })))?.status !== 402) fail(`mode ${mode}: ${p} is not a free path`);
    }
  }
  const plain = createEdgeTollbooth({ secret: "s".repeat(32), powDifficulty: 8 });
  const as = (h) => plain(new Request("https://site.test/robots.txt", { headers: { "user-agent": "GPTBot/1.2", ...h } }));
  if ((await as({ "x-rewrite-url": "/articles/one" }))?.status !== 402 || (await as({ "x-http-method-override": "POST" }))?.status !== 402 || (await as({ "x-original-url": "/robots.txt" })) !== null) fail("a header that names another method or address makes a free path one that is charged");
  const off = createEdgeTollbooth({ secret: "s".repeat(32), freePaths: "off", powDifficulty: 8 });
  if ((await off(new Request("https://site.test/robots.txt", { headers: { "user-agent": "GPTBot/1.2" } })))?.status !== 402 || off.freePaths.length !== 0) fail('freePaths: "off" charges robots.txt as before');
  const own = createEdgeTollbooth({ secret: "s".repeat(32), freePaths: ["/feeds/*"], powDifficulty: 8 });
  if ((await own(new Request("https://site.test/feeds/all.xml", { headers: { "user-agent": "GPTBot/1.2" } }))) !== null || (await own(new Request("https://site.test/robots.txt", { headers: { "user-agent": "GPTBot/1.2" } })))?.status !== 402) fail("a list of your own replaces the default list");
  let refused = "";
  try { createEdgeTollbooth({ secret: "s".repeat(32), freePaths: "/*" }); } catch (e) { refused = e.message; }
  if (!/every path free/.test(refused)) fail('"/*" alone is refused: it would free the whole site');
  await withOrigin(async () => {
    const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests-25", TOLLBOOTH_REPLAY: fakeDurableObject() };
    const r = await worker.fetch(new Request("https://site.test/robots.txt", { headers: { "user-agent": "GPTBot/1.2" } }), env, null);
    if (r.status !== 200) fail(`the Worker serves robots.txt to a charged crawler (got ${r.status})`);
    const offEnv = { ...env, TOLLBOOTH_FREE_PATHS: "off" };
    if ((await worker.fetch(new Request("https://site.test/robots.txt", { headers: { "user-agent": "GPTBot/1.2" } }), offEnv, null)).status !== 402) fail("TOLLBOOTH_FREE_PATHS=off on the Worker charges it");
  });
  console.log("25. robots.txt, sitemaps, /.well-known/ and the like are free in every mode; freePaths changes the list ✓");
}

// 26. The Worker in observe mode marks a would-be-charged request, as the docs say.
{
  await withOrigin(async () => {
    const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests-26", TOLLBOOTH_OBSERVE: "true", TOLLBOOTH_PRESET: "all" };
    const bot = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2" } }), env, null);
    const person = await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": HUMAN } }), env, null);
    const robots = await worker.fetch(new Request("https://site.test/robots.txt", { headers: { "user-agent": "GPTBot/1.2" } }), env, null);
    if (bot.status !== 200 || bot.headers.get("x-tollbooth-observed") !== "would-charge" || (await bot.text()) !== "origin ok") fail("observe mode on the Worker: a listed crawler is served and carries X-Tollbooth-Observed: would-charge");
    if (person.headers.get("x-tollbooth-observed") || robots.headers.get("x-tollbooth-observed")) fail("a person, and a free path, carry no observed header");
    const stats = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats"), env, null)).json();
    if (stats.notices.length !== 0 || stats.observe !== true) fail("observe mode asked for is no problem: no notice");
  });
  console.log("26. the Worker in observe mode sends X-Tollbooth-Observed on a request it would charge ✓");
}

// 27. The 402 says what this gate takes; a misspelt option is an error.
{
  const powOnly = createEdgeTollbooth({ secret: "s".repeat(32), powDifficulty: 8 });
  const b1 = await (await powOnly(req(BOT))).json();
  if (/USDC|x402/.test(b1.message) || !/proof-of-work/.test(b1.message) || b1.accepts.length !== 0) fail(`a proof-of-work only gate names no payment (${b1.message})`);
  const both = await (await gate(req(BOT))).json();
  if (!/USDC via x402 or by solving a proof-of-work/.test(both.message)) fail("a gate that takes both says both");
  const strict = createEdgeTollbooth({ secret: "s".repeat(32), payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", verifyX402: async () => false, paymentRequired: true });
  const b3 = await (await strict(req(BOT))).json();
  if (b3.proofOfWork || !/payment is required/i.test(b3.message) || strict.rails.pow !== false) fail("paymentRequired: no proof-of-work is offered, and the message says a payment is required");
  let err = "";
  try { createEdgeTollbooth({ secret: "s".repeat(32), observ: true }); } catch (e) { err = e.message; }
  if (!/unknown option observ \(did you mean observe\?\)/.test(err)) fail(`a misspelt option is an error naming the nearest one (${err})`);
  const { value: lenient, logged } = await quiet(() => createEdgeTollbooth({ secret: "s".repeat(32), futureOption: 1, allowUnknown: true }));
  if (typeof lenient !== "function" || !logged.some((l) => /futureOption/.test(l))) fail("allowUnknown: true starts anyway, with a warning");
  console.log("27. the edge 402 names only what the gate takes; an unknown option is refused with the nearest name ✓");
}

// 28. The Worker's dashboard: private with a token (header or browser sign-in),
// and a public page never shows a visitor's user-agent text.
{
  await withOrigin(async () => {
    const pub = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests-28", TOLLBOOTH_OBSERVE: "true" };
    for (let i = 0; i < 3; i++) await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "secret-internal-tool/9.9 (+https://intranet.example/x)" } }), pub, null);
    await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": SEARCH } }), pub, null);
    await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2" } }), pub, null);
    const open = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats"), pub, null)).json();
    if (JSON.stringify(open).includes("secret-internal-tool") || open.agents.unmatched.length !== 0 || open.agents.unmatchedHidden !== true || open.agents.unmatchedOther !== 3) fail(`a public stats page shows no user-agent text, only how many requests (${JSON.stringify(open.agents)})`);
    if (open.agents.charged.GPTBot !== 1 || open.agents.known.search.Googlebot !== 1) fail("a public stats page still shows counts by group");
    const priv = { ...pub, TOLLBOOTH_ADMIN_TOKEN: "worker-admin-token-0123456789" };
    await worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": "secret-internal-tool/9.9 (+https://intranet.example/x)" } }), priv, null);
    const noAuth = await worker.fetch(new Request("https://site.test/__tollbooth/stats"), priv, null);
    const inUrl = await worker.fetch(new Request("https://site.test/__tollbooth/stats?token=worker-admin-token-0123456789"), priv, null);
    if (noAuth.status !== 401 || inUrl.status !== 401) fail("with a token set the stats need it, and a token in the URL is not read");
    const page = await worker.fetch(new Request("https://site.test/__tollbooth", { headers: { accept: "text/html" } }), priv, null);
    const form = await page.text();
    if (page.status !== 401 || !/<form method="post" action="\/__tollbooth\/login"/.test(form) || /worker-admin-token/.test(form)) fail("a browser without a session gets the sign-in form");
    const byHeader = await (await worker.fetch(new Request("https://site.test/__tollbooth/stats", { headers: { authorization: "Bearer worker-admin-token-0123456789" } }), priv, null)).json();
    if (byHeader.agents.unmatched[0]?.label !== "secret-internal-tool" || byHeader.agents.unmatchedHidden) fail("with the token the unmatched list is shown, by product name");
    const post = (token, extra = {}) => worker.fetch(new Request("https://site.test/__tollbooth/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://site.test", "cf-connecting-ip": "203.0.113.9", ...extra }, body: `token=${encodeURIComponent(token)}`, redirect: "manual" }), priv, null);
    const wrong = await post("nope");
    if (wrong.status !== 401 || wrong.headers.get("set-cookie")) fail("a wrong token signs nobody in");
    const cross = await post("worker-admin-token-0123456789", { origin: "https://evil.example" });
    if (cross.status !== 403 || cross.headers.get("set-cookie")) fail("a form posted from another site is refused");
    const okLogin = await post("worker-admin-token-0123456789");
    const cookie = okLogin.headers.get("set-cookie") || "";
    if (okLogin.status !== 303 || !/^__tollbooth_session=v1\.admin\.\d+\.[A-Za-z0-9_-]+; Path=\/__tollbooth; HttpOnly; SameSite=Strict; Max-Age=3600; Secure$/.test(cookie)) fail(`the right token sets a one-hour HttpOnly, SameSite=Strict, Secure cookie (${cookie.replace(/=v1[^;]*/, "=<v>")})`);
    if (cookie.includes("worker-admin-token")) fail("the cookie does not hold the token");
    const session = cookie.split(";")[0];
    const viaCookie = await worker.fetch(new Request("https://site.test/__tollbooth/stats", { headers: { cookie: session } }), priv, null);
    const dash = await worker.fetch(new Request("https://site.test/__tollbooth", { headers: { cookie: session, accept: "text/html" } }), priv, null);
    if (viaCookie.status !== 200 || dash.status !== 200 || !/Sign out/.test(await dash.text())) fail("the session cookie opens the page and the stats");
    const forged = await worker.fetch(new Request("https://site.test/__tollbooth/stats", { headers: { cookie: `${session.slice(0, -2)}xx` } }), priv, null);
    const otherToken = await worker.fetch(new Request("https://site.test/__tollbooth/stats", { headers: { cookie: session } }), { ...priv, TOLLBOOTH_ADMIN_TOKEN: "a-different-admin-token-000000" }, null);
    if (forged.status !== 401 || otherToken.status !== 401) fail("a changed cookie is refused, and changing the token ends the session");
    let limited = null;
    for (let i = 0; i < 8; i++) limited = await post("guess-" + i, { "cf-connecting-ip": "203.0.113.77" });
    if (limited.status !== 429 || !limited.headers.get("retry-after")) fail(`wrong tokens from one address are limited (got ${limited.status})`);
    const stillOk = await post("worker-admin-token-0123456789", { "cf-connecting-ip": "203.0.113.10" });
    if (stillOk.status !== 303) fail("another address still signs in");
  });
  console.log("28. the Worker dashboard: header or browser sign-in with a token; a public page shows counts by group only ✓");
}

// 29. The edge gate says why a solution was not taken, stores no 402, and
// reads strict mode as the Node gate does.
{
  const g = createEdgeTollbooth({ secret: "s".repeat(32), powDifficulty: 8 });
  const r1 = await g(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2", "x-pow-solution": "a.b.c.d.e:1" } }));
  if (r1.status !== 402 || r1.headers.get("x-pow-error") !== "bad signature" || r1.headers.get("cache-control") !== "no-store") fail(`a refused solution carries its reason and the 402 is not stored (${r1.headers.get("x-pow-error")}, ${r1.headers.get("cache-control")})`);
  const strict = createEdgeTollbooth({ secret: "s".repeat(32), powDifficulty: 8, mode: "strict" });
  const st = async (h) => (await strict(new Request("https://site.test/a.css", { headers: h })))?.status ?? 200;
  if (await st({ "user-agent": HUMAN, accept: "text/css,*/*;q=0.1" }) !== 200 || await st({ "user-agent": HUMAN, accept: "*/*", "sec-fetch-mode": "cors" }) !== 200 || await st({ "user-agent": HUMAN, accept: "*/*", referer: "https://site.test/a" }) !== 200) fail("strict: a browser's own requests for a page's files are free");
  if (await st({ "user-agent": SEARCH, accept: "*/*" }) !== 200 || await st({ "user-agent": PREVIEW }) !== 200 || await st({ "user-agent": "curl/8" }) !== 402 || await st({ "user-agent": HUMAN, accept: "application/json" }) !== 402) fail("strict: search engines and link previews are free, a script pays");
  let err = "";
  for (const bad of [{ mode: "observe" }, { price: "abc" }, { payTo: "0xYourWallet" }, { powDifficulty: 60 }, { chargeAgents: "Mozilla" }]) { err = ""; try { createEdgeTollbooth({ secret: "s", ...bad }); } catch (e) { err = e.message; } if (!err.includes(Object.keys(bad)[0])) fail(`a value the edge gate cannot use is an error naming it (${JSON.stringify(bad)}: ${err})`); }
  console.log("29. edge gate: a refusal has its reason, a 402 is never stored, strict spares browsers' files and search engines, bad values are named ✓");
}

// 30. A verifier that does not answer in time: never "not charged", and the
// same payment sent again is served when the first check went through, without
// a second call to the verifier.
{
  let calls = 0, finish = null;
  const g = createEdgeTollbooth({ secret: "s".repeat(32), powDifficulty: 8, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", verifyTimeoutMs: 60, verifyX402: () => { calls++; return new Promise((r) => { finish = r; }); } });
  const pay = () => g(new Request("https://site.test/a", { headers: { "user-agent": "GPTBot/1.2", "x-payment": "signed-once" } }));
  const t0 = Date.now();
  const r1 = await pay();
  const b1 = await r1.json();
  if (r1.status !== 503 || b1.charged !== "unknown" || !/may have been charged/.test(b1.message) || r1.headers.get("retry-after") !== "30" || Date.now() - t0 > 2000) fail(`a verifier that hangs is answered in time, as an outcome not known (${r1.status} ${JSON.stringify(b1)})`);
  if ((await pay()).status !== 503 || calls !== 1) fail("while the first check still runs the same payment is told to wait, and is not checked twice");
  finish(true);
  await new Promise((r) => setTimeout(r, 5));
  if ((await pay()) !== null || calls !== 1) fail(`the first check went through: the same payment is served with no second check (${calls} calls)`);
  console.log("30. edge gate: a verifier with no answer is bounded, said to be unknown, and its payment is honored once it lands ✓");
}

// 31. The Worker with its origin down, or an origin address it cannot use.
{
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("connect ECONNREFUSED"); };
  const env = { TOLLBOOTH_UPSTREAM: "https://origin.test", TOLLBOOTH_SECRET: "a-real-secret-for-tests-31", TOLLBOOTH_REPLAY: fakeDurableObject() };
  const person = (e) => worker.fetch(new Request("https://site.test/a", { headers: { "user-agent": HUMAN, accept: "text/html" } }), e, null);
  try {
    const { value: down } = await quiet(() => person(env));
    if (down.status !== 502 || down.headers.get("cache-control") !== "no-store") fail(`an origin that does not answer is a 502 (got ${down.status})`);
    const { value: badUrl, logged } = await quiet(() => person({ ...env, TOLLBOOTH_UPSTREAM: "origin.test" }));
    if (badUrl.status !== 500 || !/TOLLBOOTH_UPSTREAM/.test(await badUrl.text()) || !logged.some((l) => /the value set is not an address/.test(l) && !l.includes("origin.test"))) fail("an upstream with no scheme is named, in the answer and in the log");
  } finally { globalThis.fetch = origFetch; }
  const priv = { ...env, TOLLBOOTH_ADMIN_TOKEN: "worker-admin-token-31-abcdefgh" };
  const stats = (token, ip = "203.0.113.31") => worker.fetch(new Request("https://site.test/__tollbooth/stats", { headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": ip } }), priv, null);
  const got = [];
  for (let i = 0; i < 7; i++) got.push((await stats(`guess-${i}`)).status);
  const over = await stats("worker-admin-token-31-abcdefgh");
  if (got.join() !== "401,401,401,401,401,429,429" || over.status !== 429 || !over.headers.get("retry-after")) fail(`five wrong tokens in a header are answered 429 from then on (${got.join()})`);
  if ((await stats("worker-admin-token-31-abcdefgh", "203.0.113.32")).status !== 200) fail("another address still reads the stats");
  console.log("31. the Worker: origin down is a 502, a bad origin address is named, wrong Bearer tokens are limited ✓");
}
