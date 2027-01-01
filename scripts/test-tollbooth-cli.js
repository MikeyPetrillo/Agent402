// agent402-tollbooth CLI mode (`npx agent402-tollbooth`) settles x402 AND MPP
// from env alone: TOLLBOOTH_PAYTO + TOLLBOOTH_FACILITATOR_URL build a real
// @x402/express v2 middleware inside the CLI (tollbooth/index.js
// buildCliX402Middleware) and hand it to createTollbooth({ x402 }).
//
// Why this test exists: before 0.8.0 the CLI with TOLLBOOTH_PAYTO ADVERTISED
// a quote and refused every payment (no verifier in that mode) - a price
// nobody could pay, silently. This drives the REAL CLI process (spawned, env
// only, no upstream so the bare gate answers) against a stub facilitator and
// proves, with a stock mppx client and a stock @x402/fetch client:
//   - the 402 carries the middleware's PAYMENT-REQUIRED and an MPP challenge;
//   - each buy is served AND settled exactly once (settle-after-handler);
//   - PoW is still checked first and never touches the facilitator;
//   - misconfiguration fails CLOSED and loudly (non-USDC asset, unknown
//     network, PAYTO without a facilitator = quote-only with a warning).
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Receipt } from "mppx";
import { Fetch as MppFetch, evm } from "mppx/client";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { buildCliX402Middleware, CLI_NETWORKS } from "../tollbooth/index.js";
import { waitUntil } from "./lib/wait-until.js";
import { solvePowAsync } from "../client/pow-solver.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
let facilitator = null; let child = null;
const fail = (m) => { console.error("FAIL:", m); try { facilitator?.close(); child?.kill("SIGKILL"); } catch {} process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

const PAYTO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const TX = `0x${"cd".repeat(32)}`;
const SECRET = "tollbooth-cli-test-secret";

// ---- stub facilitator: exact USDC on Base + Polygon ----
const facCalls = { verify: [], settle: [], supported: 0, headers: [] };
facilitator = createServer((req, res) => {
  let body = ""; req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const reply = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    facCalls.headers.push(req.headers["x-test-key"] || null);
    if (req.url === "/supported") { facCalls.supported++; return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }, { x402Version: 2, scheme: "exact", network: "eip155:137" }], extensions: [], signers: {} }); }
    const parsed = body ? JSON.parse(body) : {};
    if (req.url === "/verify") { facCalls.verify.push(parsed); return reply({ isValid: true, payer: parsed.paymentPayload?.payload?.authorization?.from }); }
    if (req.url === "/settle") { facCalls.settle.push(parsed); return reply({ success: true, transaction: TX, network: parsed.paymentRequirements?.network, payer: parsed.paymentPayload?.payload?.authorization?.from }); }
    res.writeHead(404); res.end();
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;

// ---- 1. the builder alone: quote-only, misconfig, network mapping ----
ok((await buildCliX402Middleware({})) === null, "no TOLLBOOTH_PAYTO -> no middleware (proof-of-work only, as before)");
ok((await buildCliX402Middleware({ TOLLBOOTH_PAYTO: PAYTO })) === null, "PAYTO without a facilitator -> null (quote-only) with a loud warning, never a silent settling claim");
{
  // Coinbase Business path: CDP keys and NO facilitator URL -> the CLI settles
  // through Coinbase's facilitator (createFacilitatorConfig mints the JWTs),
  // so a middleware is built where the URL-less env used to yield null.
  // @coinbase/x402 is tollbooth's own optional peer, not a root dependency, so
  // this runs on what a tollbooth user installs: the package as `npm pack`
  // publishes it, plus @coinbase/x402 at the range tollbooth declares and the
  // @x402 peers at the versions the root resolves, in a temporary folder
  // outside the repository. The install runs with no lifecycle scripts and an
  // environment of PATH and the home and temp folders only, so no secret the
  // CI job holds reaches it. Under CI a failed install fails this test.
  // The key is GENERATED here (never committed): the CLI proves the key
  // parses by minting one JWT at boot, so the fixture must be a real EC key.
  const { mkdtempSync, writeFileSync, rmSync, realpathSync, readFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const { generateKeyPairSync } = await import("node:crypto");
  const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
  const installEnv = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot"]
    .filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  ok(Object.keys(installEnv).every((k) => !/KEY|SECRET|TOKEN|COSTS|PASSWORD/i.test(k)), "the tollbooth install environment carries no secret-named variable");
  const npmBin = existsSync(join(dirname(process.execPath), "npm")) ? join(dirname(process.execPath), "npm") : "npm";
  const npm = (args, cwd) => spawnSync(npmBin, args, { cwd, env: installEnv, encoding: "utf8", timeout: 240_000, shell: process.platform === "win32" });
  const range = readJson(join(ROOT, "tollbooth/package.json")).peerDependencies?.["@coinbase/x402"];
  ok(!!range, `tollbooth declares @coinbase/x402 (${range})`);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tb-cdp-")));
  const fault = (step, r) => `${step} failed (status ${r.status}${r.error ? `, ${r.error.message}` : ""}): ${String(r.stderr || r.stdout || "").trim().split("\n").slice(-6).join(" | ")}`;
  let installError = null;
  const packed = npm(["pack", join(ROOT, "tollbooth"), "--pack-destination", dir, "--ignore-scripts", "--json"], dir);
  let tarball = null;
  if (packed.status !== 0) installError = fault("npm pack", packed);
  else tarball = JSON.parse(packed.stdout)[0]?.filename;
  if (!installError) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tollbooth-cdp-check", private: true, type: "module" }));
    const peers = ["@x402/express", "@x402/core", "@x402/evm"].map((n) => `${n}@${readJson(join(ROOT, "node_modules", n, "package.json")).version}`);
    // A live registry install: packages already in the runner's npm cache are
    // read from it (--prefer-offline), and an attempt the spawn timeout kills
    // (status null, ETIMEDOUT: twice on CI on 2026-11-03, each at exactly the
    // cap) is tried once more. Any other refusal is the install's own answer.
    const installArgs = ["install", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error", `./${tarball}`, `@coinbase/x402@${range}`, ...peers];
    let inst = npm(installArgs, dir);
    if (inst.status === null && inst.error?.code === "ETIMEDOUT") {
      console.warn("tollbooth CDP path: npm install hit the spawn timeout; trying once more");
      inst = npm(installArgs, dir);
    }
    if (inst.status !== 0) installError = fault("npm install", inst);
  }
  if (installError && process.env.CI) fail(`tollbooth CDP path: ${installError} (a missing dependency is a failure under CI)`);
  if (installError) {
    console.warn(`SKIP - tollbooth CDP path not exercised: ${installError}`);
  } else {
    const tbDir = join(dir, "node_modules/agent402-tollbooth");
    const cbEntry = createRequire(join(tbDir, "package.json")).resolve("@coinbase/x402");
    ok(cbEntry.startsWith(dir) && !cbEntry.startsWith(ROOT), `tollbooth resolves @coinbase/x402 ${readJson(join(dir, "node_modules/@coinbase/x402/package.json")).version} from its own install, not the repository`);
    ok(!existsSync(join(tbDir, "test.js")) && existsSync(join(tbDir, "index.js")), "the CDP path runs on the packed package (published files only)");
    const runCdp = (secret) => new Promise((resolve) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", `const m = await import("agent402-tollbooth"); const x = await m.buildCliX402Middleware(process.env); console.log(typeof x === "function" ? "MW" : "NULL"); process.exit(0);`], {
        cwd: dir, env: { ...installEnv, TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_CDP_API_KEY_ID: "organizations/test/apiKeys/test", TOLLBOOTH_CDP_API_KEY_SECRET: secret },
      });
      let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
      c.on("exit", (code) => resolve({ code, out }));
    });
    const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });
    const good = await runCdp(pem);
    ok(good.code === 0 && /^MW$/m.test(good.out), `TOLLBOOTH_CDP_API_KEY_ID/SECRET without a facilitator URL -> a settling middleware via Coinbase's facilitator (the Coinbase Business path) (exit ${good.code}: ${good.out.trim().slice(0, 300)})`);
    const bad = await runCdp("not-a-key");
    ok(bad.code === 1 && /cannot sign/i.test(bad.out) && !/not-a-key/.test(bad.out), `a CDP secret that cannot sign fails the boot (exit 1) with the reason, never the key itself, instead of booting 'settling' and answering 500s (exit ${bad.code}: ${bad.out.replace(/not-a-key/g, "<key>").trim().slice(0, 300)})`);
  }
  rmSync(dir, { recursive: true, force: true });
}
ok(CLI_NETWORKS.base === "eip155:8453" && CLI_NETWORKS.polygon === "eip155:137" && CLI_NETWORKS.celo === "eip155:42220", "CLI network names map to CAIP-2");
{
  const mw = await buildCliX402Middleware({ TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_NETWORK: "polygon", TOLLBOOTH_PRICE: "$0.005", TOLLBOOTH_FACILITATOR_HEADERS: JSON.stringify({ "X-Test-Key": "k1" }) });
  ok(typeof mw === "function", "PAYTO + facilitator -> a middleware function");
  // Drive it in-process to read the quote it would advertise.
  const { default: express } = await import("express");
  const e = express(); e.use(mw); e.get("/x", (_q, r) => r.json({ ok: 1 }));
  const srv = e.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/x`);
  const req = JSON.parse(Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8"));
  ok(r.status === 402 && req.accepts?.[0]?.network === "eip155:137" && req.accepts[0].payTo === PAYTO && req.accepts[0].amount === "5000", `TOLLBOOTH_NETWORK=polygon, PRICE=$0.005 -> accepts eip155:137, 5000 base units, our payTo (got ${r.status} ${req.accepts?.[0]?.network} ${req.accepts?.[0]?.amount})`);
  ok(facCalls.headers.includes("k1"), "TOLLBOOTH_FACILITATOR_HEADERS ride the facilitator calls (/supported saw X-Test-Key)");
  srv.close();
}
// Misconfiguration fails closed: run the builder in a child so process.exit is observable.
{
  const runBuilder = (env) => new Promise((resolve) => {
    const c = spawn(process.execPath, ["-e", `import("${join(ROOT, "tollbooth/index.js").replace(/\\\\/g, "/")}").then(m => m.buildCliX402Middleware(process.env)).then(x => { console.log(x ? "MW" : "NULL"); process.exit(0); })`], { env: { ...env, PATH: process.env.PATH }, cwd: ROOT });
    let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
    c.on("exit", (code) => resolve({ code, out }));
  });
  const a = await runBuilder({ TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_ASSET: "USDG" });
  ok(a.code === 1 && /TOLLBOOTH_ASSET is not USDC/.test(a.out) && /Refusing to start/.test(a.out), "non-USDC asset with a facilitator: refuses to start (would advertise a quote it cannot settle)");
  const b = await runBuilder({ TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_NETWORK: "solana" });
  ok(b.code === 1 && /TOLLBOOTH_NETWORK is not a chain the CLI can settle USDC on\. Known: base,/.test(b.out), "unknown network: refuses to start, names the known ones");
  const c = await runBuilder({ TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_FACILITATOR_HEADERS: "not json" });
  ok(c.code === 1 && /TOLLBOOTH_FACILITATOR_HEADERS/.test(c.out), "malformed facilitator headers: refuses to start");
}

// ---- 1b. the README flow under npx: the gate's own copy sits in npm's cache
// and cannot see ./node_modules, so the settlement packages installed in the
// folder the operator works in are read from there. The copy below holds the
// published files only and has no node_modules at or above it. ----
{
  const { mkdtempSync, cpSync, mkdirSync, symlinkSync, rmSync, readFileSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { pathToFileURL } = await import("node:url");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tollbooth-npx-")));
  const copy = join(base, "cache/agent402-tollbooth");
  mkdirSync(copy, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(ROOT, "tollbooth/package.json"), "utf8"));
  for (const f of ["package.json", ...pkg.files]) cpSync(join(ROOT, "tollbooth", f), join(copy, f), { recursive: true });
  const site = join(base, "site"); mkdirSync(join(site, "node_modules"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules/@x402"), join(site, "node_modules/@x402"), "dir");
  const empty = join(base, "empty"); mkdirSync(empty);
  const entry = pathToFileURL(join(copy, "index.js")).href;
  const runFrom = (cwd) => new Promise((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(entry)}); const x = await m.buildCliX402Middleware(process.env); console.log(typeof x === "function" ? "MW" : "NULL"); process.exit(0);`], {
      cwd, env: { PATH: process.env.PATH, TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC },
    });
    let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
    c.on("exit", (code) => resolve({ code, out }));
  });
  const here = await runFrom(site);
  ok(here.code === 0 && /^MW$/m.test(here.out), `a gate run from a copy outside the folder (npx) settles with the x402 packages installed in the working folder (exit ${here.code}: ${here.out.trim().slice(0, 300)})`);
  const none = await runFrom(empty);
  ok(none.code === 1 && none.out.includes("npm i @x402/express @x402/core @x402/evm") && none.out.includes(`Run this in ${empty}`) && /Refusing to start/.test(none.out), `with the packages in neither place the start is refused and the message gives the command and the folder to run it in (exit ${none.code}: ${none.out.trim().slice(0, 400)})`);
  const { loadPeers, X402_PEERS, X402_PEERS_INSTALL } = await import("../tollbooth/index.js");
  const own = await loadPeers(X402_PEERS, { cwd: empty });
  ok(own.from === "package" && own.modules.length === 3, "packages that resolve from the gate's own install are read there, whatever the working folder");
  const init = readFileSync(join(ROOT, "tollbooth/init.js"), "utf8");
  const readme = readFileSync(join(ROOT, "tollbooth/REFERENCE.md"), "utf8");
  const flow = readme.slice(readme.indexOf("## Set up a site in one command"), readme.indexOf("`init` writes"));
  ok(init.includes(X402_PEERS_INSTALL) && flow.includes(X402_PEERS_INSTALL) && flow.indexOf(X402_PEERS_INSTALL) < flow.indexOf("npx agent402-tollbooth --config"), "init's output and the README's one-command flow name the same install command, before the start command");
  rmSync(base, { recursive: true, force: true });
}

// ---- 2. the REAL CLI process, env only, no upstream ----
// PORT=0: the OS picks a free port and the CLI's banner names it. The test used
// to pick 40000-59999 at random, which sits INSIDE Linux's ephemeral range
// (32768-60999), so any outbound socket on the runner could already hold the
// number - the FIFTH occurrence (2026-08-27, run 33098814847) finally said so:
// "http server error: EADDRINUSE listen EADDRINUSE: address already in use
// :::42828", then "event loop drained ... listening=false". A bound listener
// cannot drain the loop; a listener that never bound can, which is the shape
// every earlier occurrence had and no earlier run recorded.
child = spawn(process.execPath, ["--trace-exit", join(ROOT, "tollbooth/index.js")], {
  cwd: ROOT,
  env: { PATH: process.env.PATH, PORT: "0", TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_MODE: "all", TOLLBOOTH_PRICE: "$0.001", TOLLBOOTH_ADMIN_TOKEN: "t" },
  stdio: ["ignore", "pipe", "pipe"],
});
let cliLog = "";
let childExit = null;
child.stdout.on("data", (d) => { cliLog += d; }); child.stderr.on("data", (d) => { cliLog += d; });
child.on("exit", (code, signal) => { childExit = { code, signal }; });
// `exit` fires BEFORE the child's stdio has drained; `close` fires after. The
// third CI-only occurrence (2026-08-26, run 32981192713) printed the banner and
// exited 0 with `--trace-exit` on and NO trace line in the log - consistent
// with the trace having been written to stderr after this test read the log
// at `exit`. Evidence is read at `close` now, so a fourth occurrence explains
// itself: an explicit process.exit() prints its stack, a drained loop prints
// nothing, and the two are finally distinguishable.
// FOURTH occurrence 2026-08-27 (run 33095727469): banner printed, exit 0, no
// signal, stdio drained, NO trace line - so it was a drained loop, not a
// process.exit(). The CLI now logs on `beforeExit` (the hook that fires exactly
// when the loop drains) with server.listening, its address and the live
// resource list, and on the server's own `close`/`error` events, so a fifth
// occurrence names which handle went away.
let childClosed = false;
child.on("close", () => { childClosed = true; });
const drained = async (ms = 3000) => { const t = Date.now() + ms; while (!childClosed && Date.now() < t) await new Promise((r) => setTimeout(r, 50)); };
let PORT = 0; // learned from the banner below
let B = "";
// SECOND OCCURRENCE 2026-08-22 (CI only, never locally): the child printed its
// boot banner - so `app.listen` had already called back - and then EXITED code=0
// with no signal, before the first stats fetch landed. A listening server keeps
// a ref'd handle, so a clean exit there is not an ordinary shutdown; the log
// below is the whole record we have. If this recurs, capture `child.pid`'s open
// handles (e.g. spawn with `--trace-exit`) rather than widening the timeout: the
// wait is not the problem, the child leaving is.
// Readiness is judged by an ANSWERED request, and an exhausted wait FAILS with
// evidence: the child's exit status and its full log. On 2026-08-19 a CI run
// died here with a bare `fetch failed ... ECONNREFUSED` two lines after the
// banner had been logged, and nothing recorded whether the child had exited,
// how, or what it printed - one occurrence, no mechanism. A test that can fail
// without evidence cannot be fixed; this one now names the child's fate.
let ready = false;
const deadline = Date.now() + 30_000;
while (Date.now() < deadline && !childExit) {
  if (!PORT) {
    const m = cliLog.match(/listening on :(\d+)/);
    if (m) { PORT = Number(m[1]); B = `http://127.0.0.1:${PORT}`; }
    else { await new Promise((r) => setTimeout(r, 100)); continue; }
  }
  try { await fetch(`${B}/__tollbooth/stats`); ready = true; break; } catch { await new Promise((r) => setTimeout(r, 100)); }
}
// PORT=0 must mean an OS-assigned port. `Number(PORT) || 4021` read 0 as unset
// and bound the fixed 4021, so this comment's premise was false until
// 2026-10-02 (truth audit) and two parallel runs could collide on 4021.
if (PORT) ok(PORT !== 4021, `PORT=0 binds an OS-assigned port, not the 4021 default (bound :${PORT})`);
if (childExit) await drained();
const childState = () => `child ${childExit ? `EXITED code=${childExit.code} signal=${childExit.signal} (stdio ${childClosed ? "drained" : "NOT drained"})` : `alive pid=${child.pid}`}; log:\n${cliLog.trim() || "(empty)"}`;
ok(ready, `CLI answered /__tollbooth/stats on :${PORT} within 30s (${childState()})`);
ok(/x402 \+ MPP \(USDC, settling via/.test(cliLog), `boot banner says it settles both wires (log: ${cliLog.trim().split("\n").pop()})`);
// Any later network failure against the CLI reports the child's fate too.
process.on("unhandledRejection", (e) => { fail(`unhandled: ${e?.message || e} (${childState()})`); });

const r402 = await fetch(`${B}/page`);
ok(r402.status === 402, "unpaid GET -> 402");
const pr = r402.headers.get("payment-required");
ok(!!pr && JSON.parse(Buffer.from(pr, "base64").toString("utf8")).accepts?.[0]?.payTo === PAYTO, "402 carries the middleware's PAYMENT-REQUIRED (stock x402 v2 clients can pay)");
ok(/^Payment /i.test(r402.headers.get("www-authenticate") || ""), "402 carries WWW-Authenticate: Payment (MPP on by default with x402)");
ok(facCalls.settle.length === 0, "issuing a 402 settled nothing");

// mppx native buy
const account = privateKeyToAccount(generatePrivateKey());
const mppFetch = MppFetch.from({ methods: [evm.charge({ account, currencies: [evm.assets.base.USDC], maxAmount: "1.00" })] });
const paid = await mppFetch(`${B}/page`);
ok(paid.status === 200, `stock mppx client buys through the CLI -> 200 (got ${paid.status})`);
const paidBody = await paid.json();
ok(paidBody?.ok === true && /Bare tollbooth gate/.test(paidBody.note || ""), "the bare gate's real response reached the buyer (no upstream configured)");
ok(paid.headers.get("x-tollbooth-paid") === "mpp", "X-Tollbooth-Paid: mpp");
const rc = paid.headers.get("payment-receipt");
ok(!!rc && Receipt.deserialize(rc).reference === TX, "Payment-Receipt carries the settle tx");
ok(facCalls.verify.length === 1 && facCalls.settle.length === 1, `MPP buy: one verify + ONE settle (got ${facCalls.verify.length}/${facCalls.settle.length})`);

// x402 v2 buy
const x402c = new x402Client(); registerExactEvmScheme(x402c, { signer: privateKeyToAccount(generatePrivateKey()) });
const payFetch = wrapFetchWithPayment(fetch, x402c);
const paidX = await payFetch(`${B}/page`);
ok(paidX.status === 200 && paidX.headers.get("x-tollbooth-paid") === "x402", `stock @x402/fetch client buys through the CLI -> 200, X-Tollbooth-Paid: x402 (got ${paidX.status})`);
ok(facCalls.settle.length === 2, `x402 buy settled too (settles=${facCalls.settle.length})`);

// PoW first, facilitator untouched
// Solved as the shipped client solves it, on a worker thread with this
// thread's event loop free (client/pow-solver.js). A search on this thread
// holds the loop for as long as it runs (18 bits by default, no upper bound),
// and past 6 s the server closes the kept connection (Node's 5 s keep-alive
// and its 1 s buffer; a server in this process does so in its first turn
// after the search), so the request that carries the solution is lost with
// it: "fetch failed" (scripts/test-tollbooth-runtime.js read it on 2026-12-28).
const solve = (challenge, difficulty) => solvePowAsync({ challenge, difficulty });
const q = await (await fetch(`${B}/page`)).json();
const sol = `${q.proofOfWork.token}:${await solve(q.proofOfWork.challenge, q.proofOfWork.difficulty)}`;
const before = { v: facCalls.verify.length, s: facCalls.settle.length };
const rp = await fetch(`${B}/page`, { headers: { "X-Pow-Solution": sol } });
ok(rp.status === 200 && rp.headers.get("x-tollbooth-paid") === "pow", "proof-of-work still passes free");
ok(facCalls.verify.length === before.v && facCalls.settle.length === before.s, "PoW never touches the facilitator");

// stats via the gated endpoint
const st = await (await fetch(`${B}/__tollbooth/stats`, { headers: { Authorization: "Bearer t" } })).json();
ok(st.mppPaid === 1 && st.x402Paid === 1 && st.powSolved === 1, `CLI stats attribute the wires: mppPaid=${st.mppPaid} x402Paid=${st.x402Paid} powSolved=${st.powSolved}`);

child.kill("SIGTERM");
// --- start-up refusals name their cause, before any banner --------------------
// A facilitator that does not settle the configured network
// is one error line and the site stays up; a replay store path the process cannot open names the path, not a
// missing SQLite driver. Control: the same facilitator on a network it
// settles starts.
{
  const { mkdtempSync, mkdirSync, chmodSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const runCli = (env, { waitListening = false } = {}) => new Promise((resolve) => {
    const c = spawn(process.execPath, [join(ROOT, "tollbooth/index.js")], { env: { ...process.env, PORT: "0", TOLLBOOTH_SECRET: SECRET, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += d; if (waitListening && /listening/.test(out)) c.kill("SIGTERM"); });
    c.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => c.kill("SIGKILL"), 20_000);
    c.on("exit", (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
  // Wrong network: people are served, nothing is offered for payment, one line says why.
  {
    const c = spawn(process.execPath, [join(ROOT, "tollbooth/index.js")], { env: { ...process.env, PORT: "0", TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_NETWORK: "arbitrum" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; });
    await waitUntil(() => /listening/.test(out) && /✖/.test(err), { deadlineMs: 20_000 });
    const lines = err.split("\n").filter((l) => l.startsWith("✖"));
    const at = `http://127.0.0.1:${(out.match(/:(\d{4,5})\b/) || [])[1]}/page`;
    const person = await fetch(at, { headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/143.0.0.0 Safari/537.36", accept: "text/html" } });
    const bot = await fetch(at, { headers: { "user-agent": "GPTBot/1.2" } });
    const body = await bot.json();
    c.kill("SIGKILL");
    ok(lines.length === 1 && /does not settle "exact" payments on arbitrum \(eip155:42161\)/.test(lines[0]) && lines[0].includes(FAC) && !/\n\s+at /.test(err),
      `a facilitator that does not settle the network is one error line naming both (${err.trim().slice(0, 400)})`);
    ok(person.status === 200 && bot.status === 402 && body.proofOfWork?.token, `and the site stays up: a person gets the page, a crawler the 402 with its proof-of-work (${person.status}, ${bot.status})`);
  }
  const rightNet = await runCli({ TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_NETWORK: "polygon" }, { waitListening: true });
  ok(/listening/.test(rightNet.out) && !/✖/.test(rightNet.err), `control: the same facilitator on a network it settles starts (${rightNet.out.trim().slice(0, 200)})`);
  const dir = mkdtempSync(join(tmpdir(), "tb-replay-"));
  const missing = await runCli({ TOLLBOOTH_REPLAY_SQLITE: join(dir, "no-such-folder", "replay.db") });
  ok(missing.code === 1 && /could not be opened/.test(missing.err) && /TOLLBOOTH_REPLAY_SQLITE/.test(missing.err) && !/no-such-folder/.test(missing.err) && !/no SQLite driver/.test(missing.err) && !/listening/.test(missing.out),
    `a replay store in a missing folder names the setting, not the driver (exit ${missing.code}: ${missing.err.trim().slice(0, 300)})`);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const locked = join(dir, "locked");
    mkdirSync(locked); chmodSync(locked, 0o500);
    const denied = await runCli({ TOLLBOOTH_REPLAY_SQLITE: join(locked, "replay.db") });
    chmodSync(locked, 0o700);
    ok(denied.code === 1 && /could not be opened/.test(denied.err) && !/no SQLite driver/.test(denied.err), `a replay store the process may not write names the setting, not the driver (exit ${denied.code}: ${denied.err.trim().slice(0, 300)})`);
  }
  const fine = await runCli({ TOLLBOOTH_REPLAY_SQLITE: join(dir, "replay.db") }, { waitListening: true });
  ok(/shared proof-of-work replay store: sqlite/.test(fine.out) && /listening/.test(fine.out), "control: a replay store in a writable folder opens");
  // The per-process replay warning: the proxy says it once in its own words
  // (the gate's line is not printed on top), names both ways out, and
  // TOLLBOOTH_REPLAY_STORE=memory states one process and silences it.
  const count = (text, re) => (text.match(re) || []).length;
  ok(count(rightNet.err, /No shared proof-of-work replay store/g) === 1 && count(rightNet.err, /recorded in this process's memory only/g) === 0 && /TOLLBOOTH_REPLAY_SQLITE=<path>/.test(rightNet.err) && /TOLLBOOTH_REPLAY_STORE=memory/.test(rightNet.err),
    `a stable secret with no shared store warns once at start, with both settings (${rightNet.err.trim().slice(0, 300)})`);
  const oneProcess = await runCli({ TOLLBOOTH_REPLAY_STORE: "memory" }, { waitListening: true });
  ok(/listening/.test(oneProcess.out) && !/replay store|process's memory/i.test(oneProcess.err), `TOLLBOOTH_REPLAY_STORE=memory starts with no replay warning (${oneProcess.err.trim().slice(0, 200)})`);
  ok(!/No shared proof-of-work replay store|process's memory/.test(fine.err), "a shared SQLite store starts with no replay warning");
  rmSync(dir, { recursive: true, force: true });
}
facilitator.close();
// --- a facilitator that accepts a connection and never answers ----------------
// The gate listens first, people are served, each call has a time limit; a
// check with no answer is "not charged", a settlement with no answer is never
// called that, and its payment sent again is served without a second charge.
{
  const mode = { supported: "ok", verify: "ok", settle: "ok" };
  const seen = { verify: 0, settle: 0 };
  const held = [];
  const slow = createServer((req, res) => {
    let body = ""; req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const what = req.url.slice(1);
      if (what in seen) seen[what]++;
      const j = body ? JSON.parse(body) : {};
      const payer = j.paymentPayload?.payload?.authorization?.from;
      const answer = () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(what === "supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }
          : what === "verify" ? { isValid: true, payer }
          : mode.settle === "refuse" ? { success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:8453", payer }
          : { success: true, transaction: TX, network: "eip155:8453", payer }));
      };
      if (mode[what] === "hang") { held.push(answer); return; }
      if (mode[what] === "drop") { req.socket.destroy(); return; }
      answer();
    });
  });
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  let originHits = 0;
  const origin = createServer((req, res) => { originHits++; if (req.url.startsWith("/missing")) res.statusCode = 404; res.end("the article"); });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const start = async () => {
    const t0 = Date.now();
    const c = spawn(process.execPath, [join(ROOT, "tollbooth/index.js")], { env: { ...process.env, PORT: "0", TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_REPLAY_STORE: "memory", TOLLBOOTH_ADMIN_TOKEN: "cli-hang-test-token", TOLLBOOTH_UPSTREAM: `http://127.0.0.1:${origin.address().port}`, TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: `http://127.0.0.1:${slow.address().port}`, TOLLBOOTH_VERIFY_TIMEOUT_MS: "500", TOLLBOOTH_SETTLE_TIMEOUT_MS: "500" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", () => {});
    await waitUntil(() => /listening/.test(out), { deadlineMs: 20_000 });
    const url = `http://127.0.0.1:${(out.match(/:(\d{4,5})\b/) || [])[1]}`;
    return { c, url, ms: Date.now() - t0, listening: /listening/.test(out) };
  };
  const person = (url) => fetch(`${url}/a`, { headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/143.0.0.0 Safari/537.36", accept: "text/html" } });
  const timed = async (p) => { const t = Date.now(); const r = await p; return { r, ms: Date.now() - t, body: await r.json().catch(() => null) }; };

  mode.supported = "hang";
  let g = await start();
  ok(g.listening && g.ms < 8000, `a facilitator that hangs at start: the gate is listening (${g.ms} ms)`);
  let t = await timed(person(g.url));
  ok(t.r.status === 200 && t.ms < 2000, `and a person has the page at once (${t.r.status}, ${t.ms} ms)`);
  t = await timed(fetch(`${g.url}/a`, { headers: { "user-agent": "GPTBot/1.2" } }));
  ok(t.r.status === 402 && t.body.proofOfWork?.token && t.r.headers.get("cache-control") === "no-store" && t.ms < 5000, `a crawler has its 402 and proof-of-work in time (${t.r.status}, ${t.ms} ms)`);
  g.c.kill("SIGKILL");

  mode.supported = "ok";
  g = await start();
  // A stock client signs one payment; the test keeps the header to send it again.
  const signed = async (path) => {
    let header = null;
    const client = new x402Client(); registerExactEvmScheme(client, { signer: privateKeyToAccount(generatePrivateKey()) });
    const f = wrapFetchWithPayment((input, init) => { const q = new Request(input, init); const h = q.headers.get("payment-signature"); if (h) { header = h; return Promise.resolve(new Response("{}", { status: 200 })); } return fetch(q); }, client);
    await f(`${g.url}${path}`, { headers: { "user-agent": "GPTBot/1.2" } });
    return () => timed(fetch(`${g.url}${path}`, { headers: { "user-agent": "GPTBot/1.2", "payment-signature": header } }));
  };
  let pay = await signed("/a?email=someone");
  mode.verify = "hang";
  let hits = originHits;
  t = await pay();
  ok(t.r.status === 503 && t.body.charged === false && t.r.headers.get("retry-after") === "30" && t.ms < 3000 && originHits === hits && seen.settle === 0, `a payment check that hangs: 503, not charged, in time (${t.r.status} ${t.ms} ms ${JSON.stringify(t.body).slice(0, 160)})`);
  mode.verify = "ok";
  t = await pay();
  ok(t.r.status === 200 && seen.settle === 1, `the same payment once the facilitator is back is served, settled once (${t.r.status}, settles ${seen.settle})`);

  pay = await signed("/b");
  mode.settle = "hang"; held.length = 0; seen.settle = 0;
  t = await pay();
  ok(t.r.status === 503 && t.body.charged === "unknown" && /may have been charged/.test(t.body.message) && !/not charged/i.test(t.body.message) && !t.r.headers.get("payment-response") && t.r.headers.get("cache-control") === "no-store" && t.ms < 3000,
    `a settlement that hangs: 503, outcome not known, never "not charged" (${t.r.status} ${t.ms} ms ${JSON.stringify(t.body).slice(0, 700)} ${t.r.headers.get("payment-response")})`);
  t = await pay();
  ok(t.r.status === 503 && t.body.charged === "unknown" && seen.settle === 1, `the same payment while it still runs is told to wait and is not settled again (${t.r.status}, settles ${seen.settle})`);
  held.forEach((f) => f()); mode.settle = "ok";
  await new Promise((r) => setTimeout(r, 150));
  t = await pay();
  ok(t.r.status === 200 && t.r.headers.get("x-tollbooth-paid") === "x402" && t.r.headers.get("payment-response") && seen.settle === 1, `once it landed the same payment is served with its receipt and no second settlement (${t.r.status}, settles ${seen.settle})`);

  pay = await signed("/c");
  mode.settle = "drop"; seen.settle = 0;
  t = await pay();
  ok(t.r.status === 503 && t.body.charged === "unknown", `a connection dropped during settlement is an unknown outcome too (${t.r.status})`);
  pay = await signed("/d");
  mode.settle = "refuse";
  t = await pay();
  ok(t.r.status === 402 && t.r.headers.get("cache-control") === "no-store", `control: a settlement the facilitator refuses is a 402 (${t.r.status})`);
  ok(t.r.headers.get("x-tollbooth-paid") === null, "and it is not marked paid");
  pay = await signed("/missing");
  mode.settle = "ok"; seen.settle = 0;
  t = await pay();
  ok(t.r.status === 404 && seen.settle === 0 && t.r.headers.get("x-tollbooth-paid") === null, `a page that is not there takes no payment and is not marked paid (${t.r.status}, settles ${seen.settle})`);
  ok((await person(g.url)).status === 200, "and people are served throughout");

  // The books: only what settled is paid, what is not known stands by itself, and each payment has a row.
  const books = await (await fetch(`${g.url}/__tollbooth/stats`, { headers: { authorization: "Bearer cli-hang-test-token" } })).json();
  ok(books.x402Paid === 2 && books.outcomeUnknown === 2 && books.outcomeResolved === 1, `two payments settled, one of them late, and one is still not known (${books.x402Paid} ${books.outcomeUnknown} ${books.outcomeResolved})`);
  ok(JSON.stringify(books.agents.paid) === '{"GPTBot":2}', `the agent that paid is counted by name (${JSON.stringify(books.agents.paid)})`);
  const rows = books.payments || [];
  ok(rows.map((r) => `${r.path} ${r.outcome}`).join("; ") === "/missing not taken; /d refused; /c unknown; /b settled; /a settled", `each payment has one row, the newest first, with no query (${rows.map((r) => `${r.path} ${r.outcome}`).join("; ")})`);
  ok(rows.every((r) => r.agent === "GPTBot" && r.amount === "0.001 USDC" && /^0x[0-9a-fA-F]{40}$/.test(r.payer) && r.network === "eip155:8453" && !Number.isNaN(Date.parse(r.at))) && rows.filter((r) => r.transaction === TX).length === 2, `a row has the time, agent, amount and paying wallet, and a settled one its transaction (${JSON.stringify(rows[0])})`);

  // Wrong tokens in a header are limited like the form's.
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await fetch(`${g.url}/__tollbooth/stats`, { headers: { authorization: `Bearer wrong-${i}` } })).status);
  ok(codes.slice(0, 5).every((c) => c === 401) && codes.slice(5).every((c) => c === 429), `five wrong Bearer tokens, then 429 (${codes.join()})`);

  // A port in use.
  const taken = new URL(g.url).port;
  const second = await new Promise((resolve) => {
    const c = spawn(process.execPath, [join(ROOT, "tollbooth/index.js")], { env: { ...process.env, PORT: taken, TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_REPLAY_STORE: "memory" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; });
    c.on("exit", (code) => resolve({ code, out, err }));
  });
  ok(second.code === 1 && !/listening/.test(second.out) && second.err.includes(`could not listen on port ${taken}`), `a port in use: the error, exit 1, no "listening" (exit ${second.code}: ${second.err.trim().slice(0, 200)})`);
  g.c.kill("SIGKILL");

  // Values that cannot be right stop the start, each named, no secret echoed.
  const KEY = `0x${"ab".repeat(32)}`;
  for (const [name, value, form] of [
    ["TOLLBOOTH_CHARGE_AGENTS", "Mozilla", /people/], ["TOLLBOOTH_CHARGE_AGENTS", "Chrome", /people/], ["TOLLBOOTH_UPSTREAM", "origin.example:8080", /http/],
    ["TOLLBOOTH_POW_BITS", "60", /1 to 32/], ["TOLLBOOTH_POW_BITS", "banana", /1 to 32/], ["TOLLBOOTH_PRICE", "abc", /0\.00/], ["TOLLBOOTH_PAYTO", "0xYourWallet", /40/], ["TOLLBOOTH_PAYTO", KEY, /40/], ["PORT", "abc", /65535/],
  ]) {
    const x = await new Promise((resolve) => {
      const c = spawn(process.execPath, [join(ROOT, "tollbooth/index.js")], { env: { ...process.env, PORT: "0", TOLLBOOTH_SECRET: SECRET, [name]: value }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; });
      const t = setTimeout(() => c.kill("SIGKILL"), 10_000);
      c.on("exit", (code) => { clearTimeout(t); resolve({ code, out, err }); });
    });
    const secret = value === KEY;
    ok(x.code === 1 && !/listening/.test(x.out) && x.err.includes(name) && form.test(x.err) && x.err.includes("✖") && !x.err.includes(JSON.stringify(value)) && !(x.out + x.err).includes(KEY.slice(2, 40)), `${name}=${secret ? "<a private key>" : value} stops the start, with the setting and the right form (exit ${x.code}: ${x.err.trim().split("\n")[0].slice(0, 220)})`);
  }
  slow.closeAllConnections?.(); slow.close(); origin.close();
}
// --- the bin symlink, which is the ONLY way to see this class of bug --------
// npm links the bin as .bin/agent402-tollbooth, so argv[1] is the symlink path
// while import.meta.url is the realpath. The published 0.10.0 compared those
// two directly, so `npx agent402-tollbooth` - the command five docs pages tell
// you to run - started nothing at all and exited 0. Every test here invoked
// index.js BY PATH, which is the one way to call it that cannot see the bug.
// Same defect as agent402-model-provider 0.1.0/0.1.1, and the same reason it hid.
{
  const { mkdtempSync, symlinkSync, rmSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawn } = await import("node:child_process");

  const dir = mkdtempSync(join(tmpdir(), "tb-symlink-"));
  mkdirSync(join(dir, "bin"));
  const link = join(dir, "bin", "agent402-tollbooth");
  symlinkSync(fileURLToPath(new URL("../tollbooth/index.js", import.meta.url)), link);

  const child = spawn(process.execPath, [link], { env: { ...process.env, PORT: "0", TOLLBOOTH_SECRET: "t" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const started = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 15_000);
    const tick = setInterval(() => { if (/listening/i.test(out)) { clearTimeout(t); clearInterval(tick); resolve(true); } }, 200);
    child.on("exit", () => { clearTimeout(t); clearInterval(tick); resolve(/listening/i.test(out)); });
  });
  child.kill();
  ok(started, "invoked through a bin symlink the CLI actually starts (the published 0.10.0 exited 0 and served nothing)");
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed`);
process.exit(0);
