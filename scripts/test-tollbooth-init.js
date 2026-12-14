// `npx agent402-tollbooth init` writes a config that boots, and a listed
// gate is something the seller index can read.
//
//   1. buildInitConfig refuses a bad address, a price that is not a dollar
//      amount, a payTo without a facilitator (a price nobody could pay), a
//      listing without settlement and a listed "/" (the index drops the root).
//   2. The real CLI: `init` writes the file 0600 with a fresh secret and admin
//      token, refuses to overwrite without --force, and the gate started with
//      `--config <file>` (PORT 0 from the file) boots: an AI crawler is
//      answered 402 with a proof-of-work challenge, a browser is proxied to
//      the upstream free, and a setting in the environment wins over the file.
//      `--force` over an existing 0644 file leaves it 0600 with the new
//      secrets; a symbolic link at the output path (dangling, or naming a file
//      elsewhere) is refused with or without --force and its target is left
//      untouched.
//   3. A listed config (payTo, a stub facilitator, --list /articles): the
//      gate serves /.well-known/x402 free, the index's own paywall probe and
//      router user-agents are answered 402 with the x402 challenge, a browser
//      still passes free, and the document read by the index's manifest reader
//      (src/x402-index.js normaliseManifestTools) yields a priced row at the
//      gate's payTo and network.
import "./lib/offline-stores.js";
import { waitUntil } from "./lib/wait-until.js";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildInitConfig, parseConfig, discoveryDocument, runInit, LISTING_AGENT_TOKENS, DISCOVERY_PATH } from "../tollbooth/init.js";
import { normaliseManifestTools } from "../src/x402-index.js";
import { PROBE_UA, ROUTER_UA } from "../src/user-agents.js";
import { oursMs } from "./lib/ours-clock.js";

const CLI = fileURLToPath(new URL("../tollbooth/index.js", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const PAYTO = "0x000000000000000000000000000000000000dEaD";
const BROWSER = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15", accept: "text/html,application/xhtml+xml" };

// ---------------------------------------------------------------- 1. validation
{
  const throws = (o) => { try { buildInitConfig(o); return null; } catch (e) { return e.message; } };
  ok(/--payto/.test(throws({ payto: "0x12" }) || ""), "a short address is refused");
  ok(/--price/.test(throws({ price: "free" }) || "") && /--price/.test(throws({ price: "$0" }) || ""), "a price that is not a dollar amount above zero is refused");
  ok(/--facilitator/.test(throws({ payto: PAYTO }) || ""), "a payTo without a facilitator is refused (it could only advertise a price nobody can pay)");
  ok(/--list needs --payto/.test(throws({ list: "/a" }) || ""), "a listing without settlement is refused");
  ok(/other than "\/"/.test(throws({ payto: PAYTO, facilitator: "https://f.example", list: "/" }) || ""), "listing the root alone is refused");
  const t = buildInitConfig({ payto: PAYTO, network: "base-sepolia" });
  ok(t.entries.some(([k, v]) => k === "TOLLBOOTH_FACILITATOR_URL" && /x402\.org/.test(v)), "base-sepolia defaults to the test facilitator");
  const a = buildInitConfig({}), b = buildInitConfig({});
  const sec = (c) => c.entries.find(([k]) => k === "TOLLBOOTH_SECRET")[1];
  ok(sec(a) !== sec(b) && /^[0-9a-f]{64}$/.test(sec(a)) && a.entries.some(([k]) => k === "TOLLBOOTH_ADMIN_TOKEN"), "every config gets its own secret and admin token");
  ok(parseConfig("# c\nTOLLBOOTH_PRICE=\"$0.002\"\nOTHER=1\nPORT=0\n").TOLLBOOTH_PRICE === "$0.002" && !("OTHER" in parseConfig("OTHER=1")), "the reader takes TOLLBOOTH_* and PORT, unquoted, and nothing else");
}

// Trailing slashes: every value init trims (--upstream, --public-url, the
// discovery origin, the working directory) loses exactly its trailing run of
// slashes, and a value of many slashes followed by one other character is
// trimmed in linear time (a `/\/+$/` regex retries from every slash: about
// quadratic, seconds at this length).
{
  const entry = (c, key) => c.entries.find(([k]) => k === key)?.[1];
  ok(entry(buildInitConfig({ upstream: " https://site.example/blog/// " }), "TOLLBOOTH_UPSTREAM") === "https://site.example/blog", "--upstream loses its trailing slashes and nothing else");
  ok(entry(buildInitConfig({ upstream: "https://site.example" }), "TOLLBOOTH_UPSTREAM") === "https://site.example", "--upstream without a trailing slash is unchanged");
  ok(entry(buildInitConfig({ "public-url": "https://gate.example/a/b/" }), "TOLLBOOTH_RESOURCE_BASE") === "https://gate.example/a/b", "--public-url loses its trailing slash");
  const doc = discoveryDocument({ base: "https://site.example//", paths: ["/articles"], price: "$0.001", network: "base", payTo: PAYTO });
  ok(doc.origin === "https://site.example" && doc.resources[0].resource === "https://site.example/articles", `the discovery origin loses its trailing slashes (${doc.origin})`);
  let wrote = null;
  runInit(["--out", "t.env"], { cwd: "/srv/site///", write: (p) => { wrote = p; }, exists: () => false });
  ok(wrote === "/srv/site/t.env", `a relative --out joins the working directory with one slash (${wrote})`);
  const N = 50_000, hostile = "/".repeat(N) + "x";
  const t0 = oursMs();
  const u = entry(buildInitConfig({ upstream: `https://site.example${hostile}` }), "TOLLBOOTH_UPSTREAM");
  const pu = entry(buildInitConfig({ "public-url": `https://gate.example${hostile}` }), "TOLLBOOTH_RESOURCE_BASE");
  const o = discoveryDocument({ base: hostile, paths: [], price: "$0.001", network: "base", payTo: PAYTO }).origin;
  let hw = null;
  runInit(["--out", "t.env"], { cwd: hostile, write: (p) => { hw = p; }, exists: () => false });
  const ms = oursMs() - t0;
  ok(u === `https://site.example${hostile}` && pu === `https://gate.example${hostile}` && o === hostile && hw === `${hostile}/t.env`, "a value ending in a non-slash after a long slash run is kept whole");
  ok(ms < 250, `${N} slashes then one character: all four trims run in linear time (${ms.toFixed(1)} ms, bound 250)`);
}

// Start the CLI and read the bound port from its banner.
async function start(args, env = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { out += c; });
  let m = null;
  await waitUntil(() => { m = /listening on :(\d+)/.exec(out); return !!m || child.exitCode !== null; }, { stepMs: 100 });
  if (m) return { child, port: Number(m[1]), out: () => out };
  child.kill("SIGKILL");
  throw new Error(`the gate did not start: ${out.slice(0, 600)}`);
}
const stop = async (c) => { if (!c) return; c.child.kill("SIGTERM"); await waitUntil(() => c.child.exitCode !== null, { deadlineMs: 5_000, stepMs: 50 }); if (c.child.exitCode === null) c.child.kill("SIGKILL"); };

const upstream = createServer((req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end(`upstream ${req.url}`); });
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const UP = `http://127.0.0.1:${upstream.address().port}`;
const dir = mkdtempSync(join(tmpdir(), "a402-tb-init-"));

// ---------------------------------------------------------------- 2. init, then boot
{
  const file = join(dir, "plain.env");
  const r = spawnSync(process.execPath, [CLI, "init", "--upstream", UP, "--port", "0", "--out", file], { encoding: "utf8" });
  ok(r.status === 0 && /wrote/.test(r.stdout) && /--config/.test(r.stdout), `init writes the file and says how to start it (exit ${r.status}${r.stderr ? `: ${r.stderr.trim()}` : ""})`);
  const text = readFileSync(file, "utf8");
  ok((statSync(file).mode & 0o777) === 0o600, `the file is 0600 (${(statSync(file).mode & 0o777).toString(8)})`);
  ok(/^TOLLBOOTH_UPSTREAM=http:\/\/127\.0\.0\.1:\d+$/m.test(text) && /^TOLLBOOTH_SECRET=[0-9a-f]{64}$/m.test(text) && /^PORT=0$/m.test(text), "it names the upstream, a secret and the port");
  const again = spawnSync(process.execPath, [CLI, "init", "--upstream", UP, "--out", file], { encoding: "utf8" });
  ok(again.status === 2 && /--force/.test(again.stderr) && readFileSync(file, "utf8") === text, "a second init without --force is refused and leaves the file");
  const bad = spawnSync(process.execPath, [CLI, "init", "--payto", PAYTO, "--out", join(dir, "x.env")], { encoding: "utf8" });
  ok(bad.status === 2 && /--facilitator/.test(bad.stderr), "init with a payTo and no facilitator exits 2 naming the flag");
  let g = null;
  try {
    g = await start(["--config", file]);
    ok(!/TOLLBOOTH_SECRET not set/.test(g.out()), "the gate read its secret from the file");
    const bot = await fetch(`http://127.0.0.1:${g.port}/page`, { headers: { "user-agent": "GPTBot/1.0" } });
    const bj = await bot.json().catch(() => null);
    ok(bot.status === 402 && bj?.proofOfWork, `an AI crawler is answered 402 with a proof-of-work challenge (${bot.status})`);
    const human = await fetch(`http://127.0.0.1:${g.port}/page`, { headers: BROWSER });
    ok(human.status === 200 && (await human.text()) === "upstream /page", "a browser is proxied to the upstream free");
  } catch (e) { ok(false, `the init config boots (${String(e?.message || e).slice(0, 300)})`); } finally { await stop(g); }
  // The environment wins over the file.
  let h = null;
  try {
    h = await start(["--config", file], { TOLLBOOTH_MODE: "all" });
    const human = await fetch(`http://127.0.0.1:${h.port}/page`, { headers: BROWSER });
    ok(human.status === 402, `TOLLBOOTH_MODE=all in the environment wins over the file's bots (${human.status})`);
  } catch (e) { ok(false, `env override boots (${String(e?.message || e).slice(0, 200)})`); } finally { await stop(h); }
  // --force over a file someone left world-readable: replaced and made 0600.
  const loose = join(dir, "loose.env");
  writeFileSync(loose, "OLD=1\n");
  chmodSync(loose, 0o644);
  const forced = spawnSync(process.execPath, [CLI, "init", "--upstream", UP, "--force", "--out", loose], { encoding: "utf8" });
  const looseText = readFileSync(loose, "utf8");
  ok(forced.status === 0 && (statSync(loose).mode & 0o777) === 0o600 && /^TOLLBOOTH_SECRET=[0-9a-f]{64}$/m.test(looseText) && !/OLD=1/.test(looseText), `--force over a 0644 file leaves it 0600 with fresh secrets (exit ${forced.status}, mode ${(statSync(loose).mode & 0o777).toString(8)}${forced.stderr ? `: ${forced.stderr.trim()}` : ""})`);
  // --force never rewrites the old file in place: a descriptor someone held
  // open on it (or its other owner) reads the old bytes, never the new secrets,
  // and the path now names a new file of this process's own.
  {
    const held = join(dir, "held.env");
    writeFileSync(held, "OLD=held\n");
    const before = statSync(held).ino;
    const fd = openSync(held, "r");
    try {
      const r = spawnSync(process.execPath, [CLI, "init", "--upstream", UP, "--force", "--out", held], { encoding: "utf8" });
      const buf = Buffer.alloc(4096);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const seenByOld = buf.subarray(0, n).toString("utf8");
      const now = statSync(held);
      ok(r.status === 0 && now.ino !== before && !/TOLLBOOTH_SECRET/.test(seenByOld) && /OLD=held/.test(seenByOld) && (now.mode & 0o777) === 0o600 && now.uid === process.getuid(), `--force replaces the file with a new one of its own: a descriptor on the old file reads no secret (exit ${r.status})`);
      ok(!readdirSync(dir).some((f) => /\.tmp$/.test(f)), "and leaves no temporary file behind");
    } finally { closeSync(fd); }
  }
  // A symbolic link at the output path, dangling or naming a file elsewhere.
  const target = join(dir, "elsewhere.txt");
  writeFileSync(target, "KEEP\n");
  chmodSync(target, 0o644);
  const dangling = join(dir, "dangling.env"), pointing = join(dir, "pointing.env"), gone = join(dir, "not-there.txt");
  symlinkSync(gone, dangling);
  symlinkSync(target, pointing);
  for (const [name, link] of [["a dangling link", dangling], ["a link to a file elsewhere", pointing]]) {
    for (const force of [false, true]) {
      const r = spawnSync(process.execPath, [CLI, "init", "--upstream", UP, ...(force ? ["--force"] : []), "--out", link], { encoding: "utf8" });
      ok(r.status === 2 && /symbolic link/.test(r.stderr) && lstatSync(link).isSymbolicLink(), `${name} at the output path is refused${force ? " with --force" : ""} and stays a link (exit ${r.status}: ${r.stderr.trim()})`);
    }
  }
  ok(!existsSync(gone) && readlinkSync(dangling) === gone, "nothing was created where the dangling link points");
  ok(readFileSync(target, "utf8") === "KEEP\n" && (statSync(target).mode & 0o777) === 0o644, "the linked file elsewhere is untouched (contents and mode)");
  const missing = spawnSync(process.execPath, [CLI, "--config", join(dir, "nope.env")], { encoding: "utf8", timeout: 20_000 });
  ok(missing.status === 1 && /could not be read/.test(missing.stderr), "a config file that cannot be read refuses to start");
}

// ---------------------------------------------------------------- 3. a listed gate
{
  const fac = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url === "/supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} } : {}));
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const file = join(dir, "listed.env");
  const r = spawnSync(process.execPath, [CLI, "init", "--upstream", UP, "--public-url", "https://site.example", "--payto", PAYTO, "--facilitator", `http://127.0.0.1:${fac.address().port}`, "--price", "$0.002", "--list", "/articles,/docs", "--port", "0", "--out", file], { encoding: "utf8" });
  ok(r.status === 0 && /api\/index\/register/.test(r.stdout) && /"origin":"https:\/\/site\.example"/.test(r.stdout), `init with --list prints the index registration for the public address (exit ${r.status})`);
  let g = null;
  try {
    g = await start(["--config", file]);
    const doc = await fetch(`http://127.0.0.1:${g.port}${DISCOVERY_PATH}`, { headers: { "user-agent": "GPTBot/1.0" } });
    const dj = await doc.json().catch(() => null);
    ok(doc.status === 200 && dj?.resources?.length === 2 && dj.resources[0].resource === "https://site.example/articles", `${DISCOVERY_PATH} is served free, even to a crawler, naming the listed paths at the public address`);
    for (const ua of [PROBE_UA, ROUTER_UA]) {
      const p = await fetch(`http://127.0.0.1:${g.port}/articles`, { headers: { "user-agent": ua } });
      ok(p.status === 402 && !!p.headers.get("payment-required"), `${ua.split(";")[1]?.trim() || ua}: answered 402 with the x402 challenge (${p.status})`);
    }
    ok(LISTING_AGENT_TOKENS.every((t) => PROBE_UA.includes(t) || ROUTER_UA.includes(t)), "the listing tokens are the index's own probe and router user-agents");
    const human = await fetch(`http://127.0.0.1:${g.port}/articles`, { headers: BROWSER });
    ok(human.status === 200, `a browser still passes free (${human.status})`);
    const rows = normaliseManifestTools(dj, "https://site.example");
    ok(rows.length === 2 && rows[0].route === "/articles" && rows[0].price === "$0.002" && rows[0].payToByNetwork?.["eip155:8453"] === PAYTO, `the index's manifest reader lists it: a priced row at the gate's payTo (${JSON.stringify(rows[0] || null).slice(0, 200)})`);
    // The published origin is the configured one whatever Host a caller sends,
    // and only that document is shared-cacheable.
    const forged = await fetch(`http://127.0.0.1:${g.port}${DISCOVERY_PATH}`, { headers: { "user-agent": "GPTBot/1.0", host: "attacker.example" } });
    const fj = await forged.json().catch(() => null);
    ok(forged.status === 200 && fj?.resources?.every((x) => x.resource.startsWith("https://site.example/")) && !JSON.stringify(fj).includes("attacker.example") && /public/.test(forged.headers.get("cache-control") || ""), `a forged Host header does not change the published origin (${forged.headers.get("cache-control")})`);
    // Without a configured public address the document names the host the
    // request reached, so it is never kept by a shared cache.
    const bare = join(dir, "listed-bare.env");
    writeFileSync(bare, readFileSync(file, "utf8").split("\n").filter((l) => !/^TOLLBOOTH_RESOURCE_BASE=/.test(l)).join("\n"));
    let h = null;
    try {
      h = await start(["--config", bare]);
      const d2 = await fetch(`http://127.0.0.1:${h.port}${DISCOVERY_PATH}`, { headers: { "user-agent": "GPTBot/1.0" } });
      ok(d2.status === 200 && d2.headers.get("cache-control") === "no-store" && /host/i.test(d2.headers.get("vary") || ""), `without a configured public address the document is no-store (${d2.headers.get("cache-control")}, vary ${d2.headers.get("vary")})`);
    } finally { await stop(h); }
  } catch (e) { ok(false, `the listed config boots (${String(e?.message || e).slice(0, 300)})`); } finally { await stop(g); fac.close(); }
  // Without settlement the document is not served.
  const pf = join(dir, "pow.env");
  writeFileSync(pf, "TOLLBOOTH_LIST_PATHS=/articles\nPORT=0\nTOLLBOOTH_SECRET=" + "ab".repeat(32) + "\n");
  let q = null;
  try {
    q = await start(["--config", pf]);
    const doc = await fetch(`http://127.0.0.1:${q.port}${DISCOVERY_PATH}`, { headers: BROWSER });
    ok(doc.status !== 200 || !(await doc.json().catch(() => null))?.resources, "a gate that does not settle serves no discovery document");
    ok(/not listable/.test(q.out()), "and says so at start");
  } catch (e) { ok(false, `pow-only listed config (${String(e?.message || e).slice(0, 200)})`); } finally { await stop(q); }
}

upstream.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
