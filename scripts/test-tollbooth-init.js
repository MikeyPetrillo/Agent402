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
import { randomBytes } from "node:crypto";
import * as tbSettings from "../tollbooth/settings.js";
import { whoIsWho } from "../tollbooth/bots.js";
import { createTollbooth } from "../tollbooth/index.js";
import { fileURLToPath } from "node:url";
import { buildInitConfig, parseConfig, discoveryDocument, runInit, robotsAllowedAgents, robotsConflicts, robotsAdvice, readRobots, LISTING_AGENT_TOKENS, DISCOVERY_PATH } from "../tollbooth/init.js";
import { normaliseManifestTools } from "../src/x402-index.js";
import { PROBE_UA, ROUTER_UA } from "../src/user-agents.js";
import { oursMs } from "./lib/ours-clock.js";

const CLI = fileURLToPath(new URL("../tollbooth/index.js", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const PAYTO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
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

// A key typed in the wrong place is not printed, by the command, init or
// payments; an option of plain letters still is, with the nearest real one.
{
  const key = `0x${"a7c3".repeat(16)}`, sol = "5Kd3NBUAdUnhyzenEwVLy9pBKxSwXvE9FMPyR4UKZvpe6E".repeat(2).slice(0, 88);
  const home = mkdtempSync(join(tmpdir(), "a402-tb-typed-"));
  const cli = (args, env = {}) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: home, env: { PATH: process.env.PATH, HOME: home, ...env }, timeout: 20_000 }); return { status: r.status, text: `${r.stdout}${r.stderr}` }; };
  const leaks = (text) => [key, sol].some((k) => text.includes(k.slice(2, 14)));
  const shown = [];
  for (const before of [[], ["init"], ["payments"]]) for (const typed of [key, sol, `-${key}`, `--${key}`, `--payto=${key}`, `--config=${sol}`, `--private-key=${key}`]) {
    const r = cli([...before, typed]);
    if (r.status !== 2 || leaks(r.text)) shown.push(`${before.join("")} ${typed.slice(0, 12)} (exit ${r.status})`);
  }
  for (const args of [["--upstream", sol], ["--upstream", key], ["--public-url", sol], ["--price", key], ["--price", sol], ["--payto", sol + sol, "--network", "base"], ["--payto", PAYTO, "--facilitator", sol], ["--payto", PAYTO, "--facilitator", "https://f.example", "--list", sol]]) {
    const r = cli(["init", ...args]);
    if (r.status !== 2 || leaks(r.text)) shown.push(`init ${args[0]} (exit ${r.status})`);
  }
  if (leaks(cli(["payments", "--url", sol]).text)) shown.push("payments --url");
  ok(shown.length === 0, `a key typed where no key goes is refused and not printed (${shown.join("; ") || "none printed"})`);
  // Every form a secret takes, in every option and setting that is read: the
  // option or the setting is named, its value never.
  const WORDS = "zebra quantum velvet oxygen jungle kitten walnut yogurt puzzle fabric lizard hockey";
  const secrets = [key, key.slice(2), sol, randomBytes(64).toString("base64"), `sk_live_${randomBytes(12).toString("hex")}`, WORDS, WORDS.replace(/ /g, ","), `S${"ABCDEFGH234567".repeat(4)}`.slice(0, 56), "hunter2pw"];
  const repeats = (text, v) => v.split(/[ ,]/).some((w) => text.includes(w.slice(0, 12)));
  const printed = [], silent = [], refusing = new Set();
  for (const v of secrets) {
    for (const [flag, more] of [["upstream", {}], ["public-url", {}], ["price", {}], ["port", {}], ["network", { payto: PAYTO, facilitator: "https://f.example" }], ["payto", { facilitator: "https://f.example" }], ["preset", {}], ["mode", {}], ["facilitator", { payto: PAYTO }], ["list", { payto: PAYTO, facilitator: "https://f.example" }], ["free-paths", {}]]) {
      let said = null;
      try { buildInitConfig({ ...more, [flag]: v }); } catch (e) { said = e.message; }
      if (said === null) silent.push(flag); else if (repeats(said, v)) printed.push(`--${flag}: ${said}`); else if (!said.includes(`--${flag}`)) printed.push(`--${flag} is not named: ${said}`);
    }
    for (const [fn, read] of Object.entries(tbSettings).filter(([n, f]) => /^read/.test(n) && n !== "readObserve" && typeof f === "function")) {
      let said = "";
      try { read(v, "TOLLBOOTH_X", fn === "readWhole" ? { min: 1, max: 9 } : undefined); } catch (e) { said = e.message; }
      if (repeats(said, v) || (said && !said.includes("TOLLBOOTH_X"))) printed.push(`${fn}: ${said}`); else if (said) refusing.add(fn);
    }
    const env = (name) => ({ TOLLBOOTH_ALLOW_UNKNOWN: "true", TOLLBOOTH_UPSTREAM: "http://127.0.0.1:9", PORT: "0", [name]: v });
    if (v === key || v === "hunter2pw") for (const name of ["TOLLBOOTH_UPSTREAM", "TOLLBOOTH_RESOURCE_BASE", "TOLLBOOTH_PRICE", "TOLLBOOTH_PRESET", "TOLLBOOTH_MODE", "PORT", "TOLLBOOTH_PAYTO", "TOLLBOOTH_TRUST_PROXY", "TOLLBOOTH_UPSTREAM_HOST", "TOLLBOOTH_FREE_PATHS", "TOLLBOOTH_POW_BITS", "TOLLBOOTH_CONFIG", ...(v === key ? ["TOLLBOOTH_STATS_FILE", "TOLLBOOTH_REPLAY_SQLITE"] : [])]) {
      const r = cli([], env(name));
      if (repeats(r.text, v) || r.status !== 1 || !r.text.includes(name)) printed.push(`${name} (exit ${r.status}): ${r.text.slice(0, 200)}`);
    }
    const o = tbSettings.readObserve(undefined, { TOLLBOOTH_OBSERVE: v });
    if (!o.note || repeats(o.note, v)) printed.push(`TOLLBOOTH_OBSERVE: ${o.note}`);
  }
  // The start lines name the owner's own agents, but none that reads as a key.
  const line = (agents) => JSON.stringify(whoIsWho({ agents: { charged: [], free: [], preset: "training", ...agents }, charges: () => true })) + JSON.stringify(whoIsWho({ agents: { charged: [], free: [], preset: "training", ...agents }, charges: (h) => !/text\/html/.test(h.accept) }));
  for (const v of [...secrets.slice(0, -1), "https://rpc.example/v2/Ab12Cd34Ef56"]) { const list = v.split(/[ ,]/); for (const k of ["charged", "free"]) { const said = line({ [k]: list }); if (list.some((w) => said.includes(w))) printed.push(`${k}: ${said.slice(0, 300)}`); } }
  ok(/the agents you added \(SomeNewBot, one not shown, in case it is a key\)/.test(line({ charged: ["SomeNewBot", key] })) && /SomeNewBot/.test(line({ free: ["SomeNewBot"] })), "an agent's own name is still shown");
  const gateSaid = (() => { try { createTollbooth({ statsFile: key }); return ""; } catch (e) { return e.message; } })();
  ok(/^statsFile \(TOLLBOOTH_STATS_FILE\): the value set is not a file path: it reads as a key or an address/.test(gateSaid) && !existsSync(key) && !readdirSync(home).some((n) => n.startsWith(key.slice(0, 20)) || n.startsWith(sol.slice(0, 20))), `no file is made under a key's name (${gateSaid})`);
  const proxies = (() => { try { tbSettings.readTrustProxy(`loopback,${key}`, "TOLLBOOTH_TRUST_PROXY"); return ""; } catch (e) { return e.message; } })();
  ok(/^TOLLBOOTH_TRUST_PROXY: entry 2 is not an address of a proxy\./.test(proxies), `a bad proxy is named by its place (${proxies})`);
  ok(printed.length === 0 && silent.length === 0 && refusing.size >= 10, `no option and no setting repeats what it was given (${[...printed, ...silent].slice(0, 3).join("; ") || `none repeated, ${refusing.size} readers refuse`})`);
  const ignored = cli([key, "--payto=" + key, "--help-me"], { TOLLBOOTH_ALLOW_UNKNOWN: "true", PORT: "not-a-port" });
  ok(!leaks(ignored.text) && /\(not shown\) is not something this command reads \(ignored\)/.test(ignored.text) && /--payto is not something/.test(ignored.text), "with TOLLBOOTH_ALLOW_UNKNOWN the ignored argument is not printed either");
  ok(/unknown flag: --observ \(did you mean --observe\?\)/.test(cli(["--observ"]).text) && /unexpected argument: \(not shown\) \(did you mean init\?\)/.test(cli(["inti"]).text) && /unknown flag: --unknwon \(did you mean --unknown\?\)/.test(cli(["payments", "--unknwon"]).text), "an option of plain letters is named, with the nearest one the command has");
  ok(/--payto is written without "=" \(a value goes after a space\)/.test(cli(["init", `--payto=${key}`]).text) && /--config is written without "="/.test(cli(["--config=x"]).text), "a known flag written with = says how to write it");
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
  const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ["ignore", "pipe", "pipe"] });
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
  // Who pays, without code: init writes the two lists, the gate reads them, a
  // start-up flag wins over the file, and a list that cannot be read is refused.
  {
    const agentsFile = join(dir, "agents.env");
    const ri = spawnSync(process.execPath, [CLI, "init", "--upstream", UP, "--port", "0", "--charge-agents", "SomeNewBot, OtherBot", "--free-agents", "GPTBot", "--out", agentsFile], { encoding: "utf8" });
    const at = ri.status === 0 ? readFileSync(agentsFile, "utf8") : "";
    ok(/^TOLLBOOTH_CHARGE_AGENTS=SomeNewBot,OtherBot$/m.test(at) && /^TOLLBOOTH_FREE_AGENTS=GPTBot$/m.test(at), `init --charge-agents and --free-agents write the two settings (exit ${ri.status}${ri.stderr ? `: ${ri.stderr.trim()}` : ""})`);
    const short = spawnSync(process.execPath, [CLI, "init", "--free-agents", "a", "--out", join(dir, "short.env")], { encoding: "utf8" });
    ok(short.status === 2 && /too short/.test(short.stderr) && !existsSync(join(dir, "short.env")), "init refuses a token too short to mean anything and writes no file");
    const hit = async (port, ua) => (await fetch(`http://127.0.0.1:${port}/page`, { headers: { "user-agent": ua } })).status;
    let a1 = null;
    try {
      a1 = await start(["--config", agentsFile]);
      ok(await hit(a1.port, "SomeNewBot/1.0") === 402 && await hit(a1.port, "GPTBot/1.2") === 200 && await hit(a1.port, "ClaudeBot/1.0") === 402 && await hit(a1.port, "ThirdBot/1.0") === 200,
        "the gate charges the added agents, lets the exempt one through, and treats every other agent as before");
      ok(/who pays: .*the agents you added \(SomeNewBot, OtherBot\)/.test(a1.out()) && /who is free: people, search engines, link previews, uptime monitors, .*assistants .*the agents you named \(GPTBot\)/.test(a1.out()), "the banner names what was added and who is exempt");
    } catch (e) { ok(false, `the agents config boots (${String(e?.message || e).slice(0, 300)})`); } finally { await stop(a1); }
    let a2 = null;
    try {
      a2 = await start(["--config", agentsFile, "--free-agents", "ClaudeBot", "--charge-agents", "ThirdBot"]);
      ok(await hit(a2.port, "ClaudeBot/1.0") === 200 && await hit(a2.port, "GPTBot/1.2") === 402 && await hit(a2.port, "ThirdBot/1.0") === 402 && await hit(a2.port, "SomeNewBot/1.0") === 200,
        "--free-agents and --charge-agents at start win over the file");
    } catch (e) { ok(false, `the flags boot (${String(e?.message || e).slice(0, 300)})`); } finally { await stop(a2); }
    const refused = spawnSync(process.execPath, [CLI, "--config", agentsFile], { encoding: "utf8", env: { PATH: process.env.PATH, TOLLBOOTH_FREE_AGENTS: "zz" }, timeout: 20_000 });
    ok(refused.status === 1 && /TOLLBOOTH_FREE_AGENTS/.test(refused.stderr) && /Refusing to start/.test(refused.stderr), `TOLLBOOTH_FREE_AGENTS with a two-character token refuses the start (exit ${refused.status})`);
    const noValue = spawnSync(process.execPath, [CLI, "--free-agents"], { encoding: "utf8", env: { PATH: process.env.PATH }, timeout: 20_000 });
    ok(noValue.status === 2 && /--free-agents needs a value/.test(noValue.stderr), "--free-agents with no value exits 2");
  }
  // Presets, and the robots.txt advice init prints.
  {
    const throws = (o) => { try { buildInitConfig(o); return null; } catch (e) { return e.message; } };
    ok(/--preset is training, training\+search or all/.test(throws({ preset: "search" }) || "") && buildInitConfig({ preset: "Training+Search" }).entries.some(([k, v]) => k === "TOLLBOOTH_PRESET" && v === "training+search")
      && buildInitConfig({}).entries.some(([k, v]) => k === "TOLLBOOTH_PRESET" && v === "training+search") && buildInitConfig({ preset: "all" }).entries.some(([k, v]) => k === "TOLLBOOTH_PRESET" && v === "all"),
      "--preset writes TOLLBOOTH_PRESET and refuses an unknown name; a new config with none given charges training crawlers and AI search indexers (training+search)");
    const ROBOTS = [
      "# who may crawl", "User-agent: Googlebot", "User-agent: GPTBot", "Allow: /", "",
      "User-agent: OAI-SearchBot", "Disallow: /private", "",
      "User-agent: ChatGPT-User", "Disallow:", "",
      "User-agent: Bytespider", "Disallow: /", "",
      "User-agent: Applebot", "Allow: /", "",
      "User-agent: <script>alert(1)</script>", "Allow: /", "",
      "User-agent: *", "Allow: /", "",
    ].join("\n");
    ok(JSON.stringify(robotsAllowedAgents(ROBOTS)) === '["Googlebot","GPTBot","OAI-SearchBot","ChatGPT-User","Applebot"]',
      `robots.txt: the agents allowed by name are read; "*", a group closed with Disallow: / and a name that is not a product token are left out (${robotsAllowedAgents(ROBOTS).join(",")})`);
    ok(robotsConflicts(ROBOTS).join() === "GPTBot,OAI-SearchBot" && robotsConflicts(ROBOTS, { preset: "all" }).join() === "GPTBot,OAI-SearchBot,ChatGPT-User" && robotsConflicts(ROBOTS, { preset: "training" }).join() === "GPTBot" && robotsConflicts(ROBOTS, { preset: "training+search" }).join() === "GPTBot,OAI-SearchBot",
      "robots.txt: the default leaves the invited user-triggered fetcher free, preset all charges all three; classic indexers (Googlebot, Applebot) are never named");
    ok(robotsConflicts(ROBOTS, { freeAgents: "GPTBot,OAI-SearchBot,ChatGPT-User" }).length === 0 && robotsConflicts(ROBOTS, { mode: "all", freeAgents: "Googlebot" }).join() === "GPTBot,OAI-SearchBot,ChatGPT-User,Applebot" && robotsConflicts(ROBOTS, { chargeAgents: "Applebot" }).includes("Applebot"),
      "robots.txt: the free list clears a conflict, mode all charges every invited agent not on it, and an added agent counts");
    const site = createServer((req, res) => { if (req.url === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end(ROBOTS); } res.writeHead(200); res.end("page"); });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    const SITE = `http://127.0.0.1:${site.address().port}`;
    // Asynchronous: the site answering /robots.txt lives in this process.
    const run = (args) => new Promise((resolve) => {
      const c = spawn(process.execPath, [CLI, "init", "--port", "0", "--force", "--out", join(dir, "advice.env"), ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      c.stdout.on("data", (d) => { stdout += d; });
      c.stderr.on("data", (d) => { stderr += d; });
      c.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    let r = await run(["--upstream", SITE]);
    ok(r.status === 0 && /^wrote /m.test(r.stdout) && /warning: http:\/\/127\.0\.0\.1:\d+\/robots\.txt allows these agents by name, and this gate charges them: GPTBot, OAI-SearchBot$/m.test(r.stdout)
      && /--free-agents "GPTBot,OAI-SearchBot"/.test(r.stdout) && /--preset training \(still charges 1 of them\)/.test(r.stdout) && !/script/.test(r.stdout),
      `init warns, exit 0, when the gate would charge an agent robots.txt allows by name, and says how to leave them free (exit ${r.status}: ${r.stdout.split("\n").slice(3, 5).join(" | ").slice(0, 200)})`);
    // The advice keeps what the owner already freed: following it must not
    // start charging an agent that was free before.
    r = await run(["--upstream", SITE, "--preset", "all", "--free-agents", "Applebot-Extended,GPTBot"]);
    ok(r.status === 0 && /this gate charges them: OAI-SearchBot, ChatGPT-User$/m.test(r.stdout) && /--free-agents "Applebot-Extended,GPTBot,OAI-SearchBot,ChatGPT-User"/.test(r.stdout),
      `the suggested --free-agents list keeps the entries already given and adds the new ones (${(/--free-agents "[^"]*"/.exec(r.stdout) || ["none"])[0]})`);
    r = await run(["--upstream", SITE, "--observe"]);
    const observed = readFileSync(join(dir, "advice.env"), "utf8");
    ok(r.status === 0 && /^TOLLBOOTH_OBSERVE=true$/m.test(observed) && /^TOLLBOOTH_PRESET=training\+search$/m.test(observed) && /observe mode: this config counts and charges nothing/.test(r.stdout),
      "init --observe writes an observe-mode config and says so");
    ok(/who pays: training crawlers and AI search indexers/.test(r.stdout) && /--preset all/.test(r.stdout) && /sign in with the TOLLBOOTH_ADMIN_TOKEN/.test(r.stdout) && /Authorization: Bearer/.test(r.stdout),
      "init says who a new config charges, how to change it, and both ways into the dashboard");
    ok(/no --public-url was given/.test(r.stdout), "init says what the 402 names when no --public-url is given");
    r = await run(["--upstream", SITE, "--observ"]);
    ok(r.status === 2 && /--observ\b/.test(r.stderr) && /did you mean --observe\?/.test(r.stderr), `init --observ is refused and names --observe (exit ${r.status})`);
    r = await run(["--upstream", SITE, "--payment-required", "--no-robots-check"]);
    ok(r.status === 2 && /--payment-required needs --payto/.test(r.stderr), "init --payment-required without a way to take a payment is refused");
    r = await run(["--upstream", SITE, "--free-paths", "/robots.txt,/feeds/*", "--stats-file", join(dir, "stats.json"), "--no-robots-check"]);
    const extra = readFileSync(join(dir, "advice.env"), "utf8");
    ok(r.status === 0 && /^TOLLBOOTH_FREE_PATHS=\/robots\.txt,\/feeds\/\*$/m.test(extra) && /^TOLLBOOTH_STATS_FILE=.*stats\.json$/m.test(extra), "init --free-paths and --stats-file write their settings");
    r = await run(["--upstream", SITE, "--preset", "training", "--free-agents", "GPTBot"]);
    ok(r.status === 0 && !/warning:/.test(r.stdout) && /^TOLLBOOTH_PRESET=training$/m.test(readFileSync(join(dir, "advice.env"), "utf8")), "with a preset and a free list that clear every conflict, init prints no warning");
    r = await run(["--upstream", UP, "--public-url", SITE]);
    ok(r.status === 0 && /warning: .*robots\.txt allows/.test(r.stdout), "the public address, when given, is the site whose robots.txt is read");
    r = await run(["--upstream", SITE, "--public-url", "http://127.0.0.1:9"]);
    ok(r.status === 0 && /warning: .*robots\.txt allows/.test(r.stdout), "a public address that does not answer: the upstream's robots.txt is read in its place");
    r = await run(["--upstream", SITE, "--no-robots-check"]);
    ok(r.status === 0 && !/robots/.test(r.stdout), "--no-robots-check skips the read");
    await new Promise((res) => site.close(res));
    r = await run(["--upstream", SITE]);
    ok(r.status === 0 && /^wrote /m.test(r.stdout) && /note: could not read http:\/\/127\.0\.0\.1:\d+\/robots\.txt \(.+\), so the check of who it allows by name was skipped/.test(r.stdout) && !/warning:/.test(r.stdout),
      `a site that cannot be reached is one note, the file is still written and the exit code is 0 (exit ${r.status})`);
    const advice404 = await robotsAdvice([["TOLLBOOTH_UPSTREAM", "https://site.example"]], { fetchImpl: async () => new Response("no", { status: 404 }) });
    const advice500 = await robotsAdvice([["TOLLBOOTH_UPSTREAM", "https://site.example"]], { fetchImpl: async () => new Response("no", { status: 503 }) });
    const adviceNone = await robotsAdvice([["TOLLBOOTH_SECRET", "x"]], { fetchImpl: async () => { throw new Error("must not be called"); } });
    ok(advice404.length === 0 && advice500.length === 1 && /HTTP 503/.test(advice500[0]) && adviceNone.length === 0, "no robots.txt (404) is no line, a server error is one note, and a config with no site reads nothing");
    const big = await readRobots("https://site.example", { fetchImpl: async () => new Response("User-agent: GPTBot\nAllow: /\n" + "#".repeat(2_000_000)) });
    ok(big.text.length <= 512 * 1024 && robotsAllowedAgents(big.text).join() === "GPTBot", `a huge robots.txt is read up to a bound (${big.text.length} characters kept)`);
  }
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
