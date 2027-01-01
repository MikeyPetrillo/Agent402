// Runtime smoke for the tollbooth dashboard. features.test.js asserts the
// HTML *string* shape returned by dashboardHtml(); this boots the actual CLI
// process, hits /__tollbooth and /__tollbooth/stats over HTTP, and verifies:
//
//   1. /__tollbooth returns 200 text/html.
//   2. The HTML carries every dashboard contract the features test pins (the
//      probes panel, the sparkline meta, the derived ratios) — i.e. the
//      runtime path actually delivers what the unit test asserted.
//   3. /__tollbooth/stats returns valid JSON with every counter key the
//      dashboard's `cards` array reads. A silent rename on either side
//      (counter renamed in index.js, card label still expects the old key)
//      would surface here as a key the JSON doesn't have.
//   4. The <origin> placeholder is present in the HTML — so initProbes()'s
//      client-side substitution has something to substitute. (We can't run
//      the JS without a DOM; this is the static guard for the runtime piece.)
//
//   node scripts/test-tollbooth-runtime.js
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { solvePowAsync } from "../client/pow-solver.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// PORT=0, the bound port read back from the CLI's listening line: a fixed port
// collides with another suite's when lanes run side by side (scripts/test-port-hygiene.js).
let PORT = 0;
let BASE = "";

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); try { proc.kill("SIGKILL"); } catch {} process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// Boot the published CLI entrypoint. TOLLBOOTH_UPSTREAM points at a closed
// port — the dashboard + stats routes mount before the proxy and don't need a
// reachable origin to answer.
const proc = spawn(process.execPath, [join(ROOT, "tollbooth", "index.js")], {
  cwd: join(ROOT, "tollbooth"),
  env: {
    ...process.env,
    PORT: "0",
    TOLLBOOTH_UPSTREAM: "http://127.0.0.1:1",
    TOLLBOOTH_SECRET: "test-secret-runtime-smoke",
  },
  stdio: ["ignore", "pipe", "ignore"],
});
let out = "";
proc.stdout.on("data", (c) => { out += c; });

try {
  await waitUntil(() => { const m = /listening on :(\d+)/.exec(out); if (m) { PORT = Number(m[1]); BASE = `http://127.0.0.1:${PORT}`; } return PORT > 0; }, { deadlineMs: 120_000, stepMs: 100 });
  ok(PORT > 0, "tollbooth prints the port it bound inside the 120 s deadline");
  // Wait for the listener — the dashboard route is the cheapest readiness probe.
  const up = await waitUntil(async () => {
    try { return (await fetch(`${BASE}/__tollbooth`)).ok; } catch { return false; }
  }, { deadlineMs: 120_000, stepMs: 250 });
  ok(up, `tollbooth listens on :${PORT} and serves /__tollbooth inside the 120 s deadline`);

  const dashRes = await fetch(`${BASE}/__tollbooth`);
  ok(dashRes.status === 200, `/__tollbooth → 200 (got ${dashRes.status})`);
  ok((dashRes.headers.get("content-type") || "").includes("text/html"), `/__tollbooth content-type is text/html`);
  const html = await dashRes.text();
  ok(html.startsWith("<!doctype html>"), "dashboard body opens with <!doctype html>");

  // Contract surfaces — every section the unit test asserts must actually
  // arrive at the runtime endpoint, not just exist in the source.
  ok(html.includes('id="probes"') && html.includes("Operator probes"), "runtime: operator-probes panel is served");
  ok(html.includes('id="ratenow"') && html.includes('id="paidnow"'), "runtime: sparkline rate meta is served");
  ok(html.includes('id="paidpct"') && html.includes('id="usdcpct"'), "runtime: derived ratios are served");
  ok(html.includes("&lt;origin&gt;"), "runtime: <origin> placeholder present for client-side substitution");
  ok(html.includes("initProbes") && html.includes("navigator.clipboard"), "runtime: clipboard handler is in the served script");

  // Stats endpoint shape — every counter the dashboard's `cards` array reads
  // must appear in the JSON. A silent rename on either side surfaces here.
  const statsRes = await fetch(`${BASE}/__tollbooth/stats`);
  ok(statsRes.status === 200, `/__tollbooth/stats → 200 (got ${statsRes.status})`);
  const stats = await statsRes.json();
  for (const key of ["requests", "freeAllowed", "wouldCharge", "charged", "powSolved", "x402Paid", "difficultyNow"]) {
    ok(key in stats, `stats.${key} present (got keys: ${Object.keys(stats).join(",")})`);
  }
  ok(typeof stats.requests === "number" && stats.requests >= 0, `stats.requests is a non-negative number (got ${stats.requests})`);
  // Per-agent counts ride the same endpoint, and the page carries their panel.
  await fetch(`${BASE}/x`, { headers: { "user-agent": "some-new-indexer/1.1 (+https://example.test/crawler)" } });
  const stats2 = await (await fetch(`${BASE}/__tollbooth/stats`)).json();
  // No token is set here, so the page is public: counts by group, and no
  // user-agent text a visitor sent (the row is counted, not shown).
  ok(stats2.agents && typeof stats2.agents.charged === "object" && Array.isArray(stats2.agents.unmatched) && stats2.agents.unmatched.length === 0
    && stats2.agents.unmatchedHidden === true && stats2.agents.unmatchedOther === 1 && !JSON.stringify(stats2).includes("some-new-indexer"),
    `runtime: public /__tollbooth/stats carries agents by group and counts the unmatched non-browser user-agent without showing its text (${JSON.stringify(stats2.agents).slice(0, 160)})`);
  ok(html.includes('id="agents"') && html.includes("agentsHtml(s.agents)"), "runtime: the agents panel is served");

  proc.kill("SIGKILL");
  await firstUse();
  console.log(`\n${pass} passed`);
  process.exit(0);
} catch (e) {
  // A failed fetch says only "fetch failed": why (the connection refused,
  // reset, closed by the other side) is in its cause, so it goes on the first line.
  const cause = e?.cause ? ` (cause: ${[e.cause.code, e.cause.message].filter(Boolean).join(" ")})` : "";
  fail(`${e?.message || e}${cause}\n${e?.stack || ""}`);
}

// ---- What a first-time user runs into: the CLI as a proxy in front of a site.
// Each case starts the real CLI process with a clean environment.
async function firstUse() {
  const { createServer } = await import("node:http");
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const CLI = join(ROOT, "tollbooth", "index.js");
  const kids = new Set();
  const cleanEnv = (extra) => ({ PATH: process.env.PATH, HOME: process.env.HOME, PORT: "0", ...extra });
  const start = async (env, args = []) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    kids.add(child);
    const io = { out: "", exited: null };
    child.stdout.on("data", (c) => { io.out += c; });
    child.stderr.on("data", (c) => { io.out += c; });
    child.on("exit", (code) => { io.exited = code; });
    let port = 0;
    await waitUntil(() => { const m = /listening on :(\d+)/.exec(io.out); if (m) port = Number(m[1]); return port > 0 || io.exited !== null; }, { deadlineMs: 60_000, stepMs: 50 });
    if (!port) throw new Error(`the CLI did not start (exit ${io.exited}): ${io.out.slice(0, 600)}`);
    await waitUntil(async () => { try { await fetch(`http://127.0.0.1:${port}/__tollbooth/stats`); return true; } catch { return false; } }, { deadlineMs: 20_000, stepMs: 50 });
    const stop = async (signal = "SIGKILL") => { child.kill(signal); await waitUntil(() => io.exited !== null || child.signalCode !== null, { deadlineMs: 20_000, stepMs: 25 }); kids.delete(child); };
    return { base: `http://127.0.0.1:${port}`, io, stop };
  };
  const once = (env, args = []) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, env: cleanEnv(env), encoding: "utf8", timeout: 30_000 });
  // Solved as the shipped client solves it: on a worker thread, this thread's
  // event loop free (client/pow-solver.js). A search on this thread holds the
  // loop for as long as it runs, and it has no upper bound (18 bits by
  // default: 262,144 hashes expected, about 0.2 s alone, 6 s and more beside
  // other suites on a shared runner). Past 6 s the CLI has closed the kept
  // connection (Node's 5 s keep-alive and its 1 s buffer), fetch cannot see
  // that while the loop is held, and the request that carries the solution is
  // written into the closed connection: "fetch failed" (other side closed),
  // read in the date-rot sweep of 2026-12-28 and repeated here with a search
  // held to 7 s.
  const solve = async (p) => `${p.token}:${await solvePowAsync(p)}`;
  const GPT = { "user-agent": "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)" };
  const PERSON = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/126 Safari/537.36", accept: "text/html" };
  const SECRET = "first-use-secret-0123456789abcdef";

  // The site behind the proxy.
  const origin = createServer((req, res) => {
    if (req.url === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("User-agent: *\nAllow: /\n"); }
    res.writeHead(200, { "content-type": "text/html" }); res.end(`<h1>page ${req.url}</h1>`);
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const UP = `http://127.0.0.1:${origin.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "tb-first-use-"));
  try {
    // --help names the settings a first user needs, and starts nothing.
    const help = once({}, ["--help"]);
    ok(help.status === 0 && ["TOLLBOOTH_OBSERVE", "TOLLBOOTH_ADMIN_TOKEN", "TOLLBOOTH_FREE_PATHS", "TOLLBOOTH_PAYMENT_REQUIRED", "TOLLBOOTH_STATS_FILE", "--observe"].every((n) => help.stdout.includes(n)),
      "--help lists TOLLBOOTH_OBSERVE, TOLLBOOTH_ADMIN_TOKEN and the other settings, and the --observe flag");

    // A misspelt flag or variable refuses the start and names the nearest one.
    const flag = once({ TOLLBOOTH_SECRET: SECRET }, ["--observ"]);
    ok(flag.status === 2 && /--observ\b/.test(flag.stderr) && /did you mean --observe\?/.test(flag.stderr), `--observ refuses the start and names --observe (exit ${flag.status})`);
    const envTypo = once({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_OBSERV: "true" });
    ok(envTypo.status === 1 && /TOLLBOOTH_OBSERV \(did you mean TOLLBOOTH_OBSERVE\?\)/.test(envTypo.stderr) && /Refusing to start/.test(envTypo.stderr) && /TOLLBOOTH_ALLOW_UNKNOWN=true/.test(envTypo.stderr),
      `TOLLBOOTH_OBSERV=true refuses the start, names TOLLBOOTH_OBSERVE and the way past it (exit ${envTypo.status})`);
    const badBool = once({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_OBSERVE: "maybe" });
    ok(badBool.status === 1 && /TOLLBOOTH_OBSERVE/.test(badBool.stderr) && /true or false/.test(badBool.stderr), "TOLLBOOTH_OBSERVE=maybe refuses the start: an on/off setting is true or false");
    const badPath = once({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_FREE_PATHS: "robots.txt" });
    ok(badPath.status === 1 && /TOLLBOOTH_FREE_PATHS/.test(badPath.stderr), "a free path that is not a path refuses the start");
    let g = await start({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_OBSERV: "true", TOLLBOOTH_ALLOW_UNKNOWN: "true", TOLLBOOTH_UPSTREAM: UP });
    ok(/TOLLBOOTH_OBSERV/.test(g.io.out) && (await fetch(`${g.base}/a`, { headers: PERSON })).status === 200, "TOLLBOOTH_ALLOW_UNKNOWN=true starts anyway, with a warning");
    await g.stop();

    // Observe mode: the start-up line says so, and nothing is charged.
    g = await start({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_UPSTREAM: UP }, ["--observe"]);
    let r = await fetch(`${g.base}/articles/one`, { headers: GPT });
    ok(/observing only/.test(g.io.out) && !/charging AI bots/.test(g.io.out), `in observe mode the start-up line says observing, not charging (${(/listening on[^\n]*/.exec(g.io.out) || [""])[0].slice(0, 120)})`);
    ok(r.status === 200 && r.headers.get("x-tollbooth-observed") === "would-charge", "--observe serves a listed crawler and marks it would-charge");
    await g.stop();

    // Charging, proof-of-work only, behind a proxy with no public URL set.
    g = await start({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_UPSTREAM: UP, TOLLBOOTH_ADMIN_TOKEN: "first-use-admin-token-0123456789", TOLLBOOTH_STATS_FILE: join(dir, "stats.json") });
    ok(/charging AI bots via proof-of-work/.test(g.io.out) && !/x402/.test((/listening on[^\n]*/.exec(g.io.out) || [""])[0]) && !/MPP/.test((/listening on[^\n]*/.exec(g.io.out) || [""])[0]), "a proof-of-work only gate's start-up line names no payment rail");
    ok(/TOLLBOOTH_RESOURCE_BASE/.test(g.io.out) && /public address/.test(g.io.out), "with an upstream and no public URL the CLI warns at start");
    r = await fetch(`${g.base}/robots.txt`, { headers: GPT });
    ok(r.status === 200 && /User-agent/.test(await r.text()), `a charged crawler reads /robots.txt through the proxy (got ${r.status})`);
    ok((await fetch(`${g.base}/sitemap.xml`, { headers: GPT })).status === 200 && (await fetch(`${g.base}/.well-known/security.txt`, { headers: GPT })).status === 200, "and the sitemap and /.well-known/");
    r = await fetch(`${g.base}/articles/one`, { headers: GPT });
    let body = await r.json();
    ok(r.status === 402 && body.accepts.length === 0 && !/USDC|x402/.test(body.message), `an article answers 402 with a message that names no payment (${body.message.slice(0, 70)})`);
    const upHost = new URL(UP).host;
    ok(!JSON.stringify(body).includes(upHost) && !JSON.stringify([...r.headers]).includes(upHost) && body.proofOfWork.token.includes(new URL(g.base).host),
      "with no public URL the 402 names the address the client used, and the origin's address is not in the body or the headers");
    const solved = await fetch(`${g.base}/articles/one`, { headers: { ...GPT, "x-pow-solution": await solve(body.proofOfWork) } });
    ok(solved.status === 200 && /page \/articles\/one/.test(await solved.text()), "the solved proof-of-work is served");
    ok((await fetch(`${g.base}/articles/one`, { headers: PERSON })).status === 200, "a person is served");
    await fetch(`${g.base}/articles/one`, { headers: { "user-agent": "go-feed-reader/1.4 (+https://reader.example)" } });

    // The dashboard: a header for scripts, a sign-in form for a browser.
    const TOKEN = "first-use-admin-token-0123456789";
    r = await fetch(`${g.base}/__tollbooth`, { headers: { accept: "text/html" } });
    let text = await r.text();
    ok(r.status === 401 && /<form method="post" action="\/__tollbooth\/login"/.test(text) && /type="password"/.test(text) && !text.includes(TOKEN), "a browser with no session gets the sign-in form, not a bare 401");
    ok((await fetch(`${g.base}/__tollbooth/stats`)).status === 401 && (await fetch(`${g.base}/__tollbooth/stats?token=${TOKEN}`)).status === 401 && (await fetch(`${g.base}/__tollbooth?token=${TOKEN}`)).status === 401, "no token, or a token in the URL, does not open the stats");
    r = await fetch(`${g.base}/__tollbooth/stats`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const full = await r.json();
    ok(r.status === 200 && full.agents.unmatched.some((x) => x.label === "go-feed-reader") && full.agents.charged.GPTBot >= 2, "the Authorization: Bearer header opens the stats, unmatched user-agents included");
    const login = (token, extra = {}) => fetch(`${g.base}/__tollbooth/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: g.base, ...extra }, body: `token=${encodeURIComponent(token)}` });
    r = await login("wrong-token");
    ok(r.status === 401 && !r.headers.get("set-cookie") && /<form/.test(await r.text()), "a wrong token signs nobody in and shows the form again");
    r = await login(TOKEN, { origin: "https://evil.example" });
    ok(r.status === 403 && !r.headers.get("set-cookie"), "a sign-in posted from another site is refused");
    r = await login(TOKEN);
    const cookie = r.headers.get("set-cookie") || "";
    ok(r.status === 303 && r.headers.get("location") === "/__tollbooth" && /^__tollbooth_session=v1\.admin\.\d+\.[A-Za-z0-9_-]+; Path=\/__tollbooth; HttpOnly; SameSite=Strict; Max-Age=3600$/.test(cookie) && !cookie.includes(TOKEN),
      `the right token sets a one-hour HttpOnly, SameSite=Strict session cookie that does not hold the token (${cookie.replace(/=v1[^;]*/, "=<v>")})`);
    const session = cookie.split(";")[0];
    r = await fetch(`${g.base}/__tollbooth`, { headers: { cookie: session, accept: "text/html" } });
    text = await r.text();
    ok(r.status === 200 && /Sign out/.test(text) && (await fetch(`${g.base}/__tollbooth/stats`, { headers: { cookie: session } })).status === 200, "the session opens the page and its stats");
    ok((await fetch(`${g.base}/__tollbooth/stats`, { headers: { cookie: `${session.slice(0, -3)}AAA` } })).status === 401, "a changed cookie is refused");
    r = await fetch(`${g.base}/__tollbooth/logout`, { method: "POST", redirect: "manual", headers: { cookie: session, origin: g.base } });
    ok(r.status === 303 && /__tollbooth_session=;.*Max-Age=0/.test(r.headers.get("set-cookie") || ""), "sign out clears the cookie");
    for (let i = 0; i < 6; i++) r = await login(`guess-${i}`);
    ok(r.status === 429 && Number(r.headers.get("retry-after")) > 0, `repeated wrong tokens are answered 429 with Retry-After (got ${r.status})`);
    ok(!g.io.out.includes(TOKEN), "the token is not written to the log");

    // The stats file: the counts go on after a restart.
    ok((await fetch(`${g.base}/__tollbooth/stats`, { headers: { authorization: `Bearer ${TOKEN}` } })).status === 429, "and the limit holds for a token in a header");
    r = await fetch(`${g.base}/__tollbooth/stats`, { headers: { cookie: session } });
    ok(r.status === 200, "a signed-in owner is not held up by wrong tokens");
    const before = (await r.json()).requests;
    await g.stop("SIGTERM");
    const saved = JSON.parse(readFileSync(join(dir, "stats.json"), "utf8"));
    ok(saved.counters.requests === before && before >= 7, `on SIGTERM the counts are in the stats file (${saved.counters.requests} requests)`);
    g = await start({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_UPSTREAM: UP, TOLLBOOTH_ADMIN_TOKEN: TOKEN, TOLLBOOTH_STATS_FILE: join(dir, "stats.json"), TOLLBOOTH_RESOURCE_BASE: "https://news.example" });
    await fetch(`${g.base}/articles/one`, { headers: GPT });
    const after = await (await fetch(`${g.base}/__tollbooth/stats`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    ok(after.requests === before + 1 && after.agents.unmatched.some((x) => x.label === "go-feed-reader") && /counts kept in /.test(g.io.out), `after a restart the counts go on from the file (${before} then ${after.requests})`);
    ok(!/public address/.test(g.io.out), "with the public URL set there is no warning about it");
    await g.stop();

    // The payment service not answering: the 402 and the proof-of-work do not
    // depend on it. Port 9 on this host answers nothing.
    g = await start({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_UPSTREAM: UP, TOLLBOOTH_RESOURCE_BASE: "https://news.example", TOLLBOOTH_REPLAY_STORE: "memory",
      TOLLBOOTH_PAYTO: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", TOLLBOOTH_NETWORK: "base-sepolia", TOLLBOOTH_FACILITATOR_URL: "http://127.0.0.1:9" });
    const line = (/listening on[^\n]*/.exec(g.io.out) || [""])[0];
    ok(/proof-of-work \+ x402 \(/.test(line) && !/x402 \+ MPP/.test(line) && /MPP: no challenge is sent on base-sepolia/.test(g.io.out), `on a chain no MPP challenge is sent for, the start-up line does not say MPP (${line.slice(0, 110)})`);
    r = await fetch(`${g.base}/articles/one`, { headers: GPT });
    body = await r.json();
    ok(r.status === 402 && body.proofOfWork?.token && body.paymentUnavailable === true, `facilitator unreachable: a crawler with no payment gets the 402 and its proof-of-work, not a 500 (got ${r.status})`);
    ok((await fetch(`${g.base}/articles/one`, { headers: { ...GPT, "x-pow-solution": await solve(body.proofOfWork) } })).status === 200, "facilitator unreachable: the solved proof-of-work is served");
    r = await fetch(`${g.base}/articles/one`, { headers: { ...GPT, "payment-signature": "eyJ4IjoxfQ==" } });
    body = await r.json();
    ok(r.status === 503 && r.headers.get("retry-after") === "30" && body.charged === false && /not charged/i.test(body.message), `facilitator unreachable: a payment attempt gets 503 with Retry-After and "not charged" (got ${r.status})`);
    ok((await fetch(`${g.base}/articles/one`, { headers: PERSON })).status === 200 && (await fetch(`${g.base}/robots.txt`, { headers: GPT })).status === 200, "facilitator unreachable: people and robots.txt are served");
    await g.stop();

    // No token: the page is public and shows counts by group only.
    g = await start({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_UPSTREAM: UP, TOLLBOOTH_STATS_TOKEN: "older-stats-token-0123456789" });
    r = await fetch(`${g.base}/__tollbooth/stats`);
    ok(r.status === 401, "TOLLBOOTH_STATS_TOKEN alone still gates the stats");
    ok((await fetch(`${g.base}/__tollbooth/stats`, { headers: { authorization: "Bearer older-stats-token-0123456789" } })).status === 200, "and its Bearer header still reads them");
    await g.stop();
  } finally {
    for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* gone */ } }
    origin.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
