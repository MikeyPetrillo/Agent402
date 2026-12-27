// Offline end-to-end test for the tollbooth (Node). Humans pass free, AI bots
// are charged 402, a solved proof-of-work unlocks, solutions are single-use and
// resource-bound — including resources that contain dots/query strings — and the
// reverse proxy pins the host and strips forgeable trust headers.
import express from "express";
import http from "node:http";
import { createHash } from "node:crypto";
import { createTollbooth, createProxy } from "./index.js";

const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const lz = (buf) => { let n = 0; for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; };
const solve = (chal, diff) => { let n = 0; while (lz(createHash("sha256").update(`${chal}:${n}`).digest()) < diff) n++; return n; };

const app = express();
app.use(createTollbooth({ powDifficulty: 16, payTo: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" }));
app.use((_req, res) => res.status(200).send("PREMIUM CONTENT"));
const server = app.listen(0);
const base = `http://localhost:${server.address().port}`;

const humanUA = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" };
const botUA = { "user-agent": "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)" };

// Solve a 402 challenge for `path` and return the X-Pow-Solution header value.
async function payWith(path) {
  const r = await fetch(`${base}${path}`, { headers: botUA });
  if (r.status !== 402) fail(`expected 402 for ${path}, got ${r.status}`);
  const q = await r.json();
  if (!q.proofOfWork?.challenge) fail(`no PoW challenge for ${path}`);
  return `${q.proofOfWork.token}:${solve(q.proofOfWork.challenge, q.proofOfWork.difficulty)}`;
}

try {
  // 1. Human passes free.
  let r = await fetch(`${base}/article`, { headers: humanUA });
  if (r.status !== 200 || (await r.text()) !== "PREMIUM CONTENT") fail(`human should pass free, got ${r.status}`);
  console.log("1. human (browser UA) -> 200 free ✓");

  // 1b. The current AI crawlers are charged by default (their published
  // user-agent strings); a browser is not, and nor is an assistant fetching
  // the page a person asked it for.
  for (const ua of [
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +Claude-SearchBot@anthropic.com)",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 (compatible; GoogleOther)",
    "python-httpx/0.28.1",
  ]) {
    const b = await fetch(`${base}/article`, { headers: { "user-agent": ua } });
    if (b.status !== 402) fail(`${ua.slice(0, 60)} should be charged, got ${b.status}`);
    if (b.headers.get("cache-control") !== "no-store") fail("every 402 is Cache-Control: no-store");
  }
  for (const ua of ["Claude-User/1.0; +Claude-User@anthropic.com", "Perplexity-User/1.0", "ChatGPT-User/1.0", "MistralAI-User/1.0"]) {
    const b = await fetch(`${base}/article`, { headers: { "user-agent": `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ${ua})` } });
    if (b.status !== 200) fail(`${ua.slice(0, 40)} fetches for a person and is free by default, got ${b.status}`);
  }
  console.log("1b. Claude-SearchBot, Claude-User, Perplexity-User, MistralAI-User, GoogleOther, python-httpx -> 402 ✓");

  // 2. Bot charged 402 with both rails.
  r = await fetch(`${base}/article`, { headers: botUA });
  const quote = await r.json();
  if (r.status !== 402 || !quote.proofOfWork?.challenge || !quote.accepts?.[0]?.payTo) fail("bot should get 402 with PoW + x402");
  console.log("2. bot (ClaudeBot UA) -> 402 with PoW + x402 quote ✓");

  // 3. Solve -> 200.
  const sol = `${quote.proofOfWork.token}:${solve(quote.proofOfWork.challenge, quote.proofOfWork.difficulty)}`;
  r = await fetch(`${base}/article`, { headers: { ...botUA, "x-pow-solution": sol } });
  if (r.status !== 200 || r.headers.get("x-tollbooth-paid") !== "pow") fail(`valid PoW should serve 200, got ${r.status}`);
  console.log("3. bot solves proof-of-work -> 200 ✓");

  // 4. Replay rejected (single-use).
  r = await fetch(`${base}/article`, { headers: { ...botUA, "x-pow-solution": sol } });
  if (r.status === 200) fail("replayed PoW solution must not be accepted");
  console.log(`4. replayed solution -> ${r.status} (single-use) ✓`);

  // 5. Resource-bound.
  r = await fetch(`${base}/other`, { headers: { ...botUA, "x-pow-solution": sol } });
  if (r.status === 200) fail("PoW token bound to /article must not work on /other");
  console.log(`5. cross-resource reuse -> ${r.status} (resource-bound) ✓`);

  // 6. REGRESSION (bug 1.1): resources with dots / query strings must work.
  for (const path of ["/blog/post.html", "/a?v=1.2.3", "/feed.xml?since=2024.01"]) {
    const s = await payWith(path);
    r = await fetch(`${base}${path}`, { headers: { ...botUA, "x-pow-solution": s } });
    if (r.status !== 200) fail(`dotted/query path ${path} should unlock with valid PoW, got ${r.status}`);
  }
  console.log("6. dotted paths + query strings unlock correctly ✓");

  console.log("\ngate: all assertions passed ✓");
} finally {
  server.close();
}

// ---- Reverse-proxy: host pinning + header stripping (bugs 2.1 / 2.3) ----
const upstream = http.createServer((q, s) => {
  s.writeHead(200, { "content-type": "application/json" });
  s.end(JSON.stringify({ host: q.headers.host, headers: q.headers }));
});
await new Promise((r) => upstream.listen(0, r));
const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

const proxyApp = express();
proxyApp.use(createTollbooth({ free: () => true })); // let everything through to exercise the proxy
proxyApp.use(createProxy(upstreamBase));
const proxyServer = proxyApp.listen(0);
const proxyBase = `http://127.0.0.1:${proxyServer.address().port}`;

try {
  const r = await fetch(`${proxyBase}/x`, {
    headers: { "x-tollbooth-paid": "x402", "x-forwarded-host": "evil.example", "x-custom": "ok" },
  });
  const seen = await r.json();
  // The connection is pinned to the upstream; a private upstream is told the name the visitor asked for.
  if (seen.host !== `127.0.0.1:${proxyServer.address().port}`) fail(`a private upstream sees the Host the visitor used, saw ${seen.host}`);
  if (seen.headers["x-tollbooth-paid"]) fail("proxy must strip client-forged X-Tollbooth-Paid");
  if (seen.headers["x-forwarded-host"] !== seen.host) fail(`proxy must replace a client's X-Forwarded-Host, saw ${seen.headers["x-forwarded-host"]}`);
  if (seen.headers["x-custom"] !== "ok") fail("proxy should forward normal headers");
  console.log("7. proxy pins host + strips forged trust headers, forwards normal ones ✓");
} finally {
  proxyServer.close();
  upstream.close();
}

// ---- Reverse-proxy: an upstream whose answer ends early ----
{
  // /cut sends part of its answer, /none only its headers, then the connection closes.
  const origin = http.createServer((q, s) => {
    s.writeHead(200, { "content-type": "text/plain", "cache-control": "public, max-age=600", "content-length": "1000" });
    if (q.url === "/ok") return s.end("x".repeat(1000));
    if (q.url === "/slow") { q.socket.once("close", () => { originClosed = true; }); s.write("part"); return; }
    if (q.url === "/none") s.flushHeaders(); else s.write("part");
    setTimeout(() => s.destroy(), 30);
  });
  let originClosed = false, held = null;
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const a = express();
  // A payment layer in front: it holds the answer until the handler ends it, then settles only below 400.
  a.use("/held", (req, res, next) => {
    const write = res.write, end = res.end, parts = [];
    res.write = (c) => { parts.push(c); return true; };
    res.end = (c) => { if (c) parts.push(c); held = res.statusCode; res.write = write; res.end = end; for (const p of parts) res.write(p); return res.end(); };
    next();
  });
  a.use((req, _res, next) => { req.originalUrl = req.url = req.originalUrl.replace("/held", ""); next(); });
  a.use(createProxy(`http://127.0.0.1:${origin.address().port}`));
  const srv = a.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const get = async (path) => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, { signal: AbortSignal.timeout(5000) });
    return { status: r.status, cache: r.headers.get("cache-control"), text: await r.text().catch((e) => e) };
  };
  const uncaught = [];
  const onUncaught = (e) => uncaught.push(e.message);
  process.on("uncaughtException", onUncaught);
  try {
    const cut = await get("/cut");
    if (cut.status !== 200 || !(cut.text instanceof Error) || cut.text.name === "TimeoutError") fail(`an answer cut after part was sent closes the connection (${cut.status} ${cut.text})`);
    const none = await get("/none");
    if (none.status !== 502 || none.cache !== "no-store" || !/^tollbooth proxy failed/.test(JSON.parse(none.text).error)) fail(`an answer cut before any of it was sent is a 502 without the upstream's headers (${none.status} ${none.cache} ${none.text})`);
    const paid = await get("/held/cut");
    if (paid.status !== 502 || held !== 502 || paid.cache !== null) fail(`an answer a payment layer holds ends as a 502, so nothing settles (${paid.status} ${held})`);
    const whole = await get("/ok");
    if (whole.status !== 200 || whole.text.length !== 1000 || whole.cache !== "public, max-age=600") fail(`control: a whole answer passes as it is (${whole.status} ${whole.text.length})`);
    const paidWhole = await get("/held/ok");
    if (paidWhole.status !== 200 || held !== 200 || paidWhole.text.length !== 1000) fail(`control: a held whole answer passes and settles (${paidWhole.status} ${held})`);
    // A client that leaves ends the read of the upstream.
    const gone = new AbortController();
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/slow`, { signal: gone.signal });
    await r.body.getReader().read(); gone.abort();
    for (let i = 0; i < 100 && !originClosed; i++) await new Promise((x) => setTimeout(x, 20));
    if (!originClosed) fail("a client that leaves ends the read of the upstream");
    if (uncaught.length) fail(`no error is left uncaught (${uncaught})`);
  } finally { process.off("uncaughtException", onUncaught); srv.closeAllConnections(); srv.close(); origin.closeAllConnections(); origin.close(); }
  console.log("8. an upstream answer that ends early: 502 or a closed connection, never a hang or a crash ✓");
}

// ---- Middleware mode strips the same forgeable headers before next() ----
{
  const FORGED = {
    "x-tollbooth-paid": "pow", "x-tollbooth-error": "none", "x-pow-error": "none", "x-forwarded-host": "evil.example",
    forwarded: "for=1.2.3.4;proto=https", "x-real-ip": "1.2.3.4", "cf-connecting-ip": "1.2.3.4", "true-client-ip": "1.2.3.4",
    "x-client-ip": "1.2.3.4", "fastly-client-ip": "1.2.3.4", "x-forwarded-proto": "https", "x-forwarded-port": "443",
    via: "1.1 evil", "x-forwarded-for": "1.2.3.4",
  };
  const GATE = ["x-tollbooth-paid", "x-tollbooth-error", "x-pow-error"];
  const echoApp = (trust) => {
    const a = express();
    if (trust !== undefined) a.set("trust proxy", trust);
    a.use(createTollbooth({ powDifficulty: 8 }));
    a.use((req, res) => res.json({ headers: req.headers, raw: req.rawHeaders.filter((_, i) => i % 2 === 0).map((h) => h.toLowerCase()), ip: req.ip, protocol: req.protocol }));
    return a;
  };
  const call = async (app, headers) => {
    const srv = app.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    try { return await (await fetch(`http://127.0.0.1:${srv.address().port}/page`, { headers })).json(); }
    finally { srv.close(); }
  };
  // No trusted proxy (Express's default): every forgeable header is gone, from headers and rawHeaders.
  const plain = await call(echoApp(), { ...humanUA, ...FORGED, "x-custom": "ok" });
  const left = Object.keys(FORGED).filter((h) => plain.headers[h] !== undefined || plain.raw.includes(h));
  if (left.length) fail(`middleware must strip client-forged trust headers before next(), left: ${left.join(", ")}`);
  if (plain.headers["x-custom"] !== "ok" || !plain.raw.includes("x-custom")) fail("middleware must keep ordinary headers");
  if (plain.ip !== "127.0.0.1" && plain.ip !== "::ffff:127.0.0.1") fail(`req.ip stays the socket address, saw ${plain.ip}`);
  // A charged request that pays by proof of work reaches the app stripped too.
  const sol = await (async () => {
    const srv = echoApp().listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    try {
      const u = `http://127.0.0.1:${srv.address().port}/page`;
      const q = await (await fetch(u, { headers: botUA })).json();
      const pow = `${q.proofOfWork.token}:${solve(q.proofOfWork.challenge, q.proofOfWork.difficulty)}`;
      const r = await fetch(u, { headers: { ...botUA, ...FORGED, "x-pow-solution": pow } });
      return { status: r.status, body: await r.json() };
    } finally { srv.close(); }
  })();
  if (sol.status !== 200 || Object.keys(FORGED).some((h) => sol.body.headers[h] !== undefined)) fail(`a paid request reaches the app stripped too (${sol.status})`);
  // A proxy the app trusts: its forwarding headers stay for req.ip and req.protocol; the gate's own never pass.
  const trusted = await call(echoApp("loopback"), { ...humanUA, ...FORGED });
  if (GATE.some((h) => trusted.headers[h] !== undefined)) fail("the gate's own signals are stripped even from a trusted proxy");
  if (trusted.headers["x-forwarded-for"] !== "1.2.3.4" || trusted.ip !== "1.2.3.4" || trusted.protocol !== "https") fail(`a trusted proxy's forwarding headers stay (ip ${trusted.ip}, protocol ${trusted.protocol})`);
  // A hop count, true or a function that reads the position names no proxy: what Express reads stays, the other headers a client can write go.
  for (const t of [1, true, (_addr, i) => i < 1, () => true]) {
    const hop = await call(echoApp(t), { ...humanUA, ...FORGED });
    const stay = Object.keys(FORGED).filter((h) => hop.headers[h] !== undefined).sort().join(",");
    if (stay !== "x-forwarded-for,x-forwarded-host,x-forwarded-proto" || hop.ip !== "1.2.3.4" || hop.protocol !== "https") fail(`trust proxy ${t}: kept ${stay} (ip ${hop.ip}, protocol ${hop.protocol})`);
  }
  // Control: a function that reads the address names its proxy, so every forwarding header stays.
  const named = await call(echoApp((addr) => /^(::ffff:)?127\./.test(addr)), { ...humanUA, ...FORGED });
  if (Object.keys(FORGED).some((h) => !GATE.includes(h) && named.headers[h] === undefined) || GATE.some((h) => named.headers[h] !== undefined)) fail("a trust function that names the proxy's address keeps its forwarding headers");
  // Control: trust set for another address only: the loopback peer is not trusted, so they go.
  const other = await call(echoApp("10.0.0.1"), { ...humanUA, ...FORGED });
  if (Object.keys(FORGED).some((h) => other.headers[h] !== undefined)) fail("a peer the trust setting does not name is not trusted");
  console.log("9. middleware strips forged trust headers before next(); a trusted proxy keeps its forwarding headers ✓");
}

console.log("\nagent402-tollbooth: all assertions passed ✓");
