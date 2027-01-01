// What a site owner relies on, driven through the real CLI and library:
// a mistake or an outage never takes the site from people or charges anyone by
// surprise, one payment buys one page, and the counts add up.
//
//   node scripts/test-tollbooth-owner.js
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../tollbooth/index.js", import.meta.url));
let pass = 0;
const kids = new Set(), servers = new Set();
const dir = mkdtempSync(join(tmpdir(), "tb-owner-"));
const done = (code) => { for (const k of kids) k.kill("SIGKILL"); for (const s of servers) { s.closeAllConnections?.(); s.close(); } rmSync(dir, { recursive: true, force: true }); process.exit(code); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); done(1); } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await pause(20); } };
const listen = async (handler) => { const s = createServer(handler); servers.add(s); await new Promise((r) => s.listen(0, "127.0.0.1", r)); return { s, url: `http://127.0.0.1:${s.address().port}` }; };
/** Run `fn` with console.warn and console.error kept: { value, said }. */
const listenTo = async (fn) => { const o = { w: console.warn, e: console.error }; const said = []; console.warn = console.error = (...a) => said.push(a.join(" ")); try { return { value: await fn(), said: said.join("\n") }; } finally { console.warn = o.w; console.error = o.e; } };

const BOT = { "user-agent": "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)" };
const PERSON = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/126 Safari/537.36", accept: "text/html" };
const SECRET = "owner-test-secret-0123456789abcdef";
const TOKEN = "owner-test-admin-token";

/** The CLI: { url, out(), stats(), stop() }, or { code, out() } when it did not start. */
async function cli(env = {}, args = []) {
  const c = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: "0", TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_REPLAY_STORE: "memory", TOLLBOOTH_ADMIN_TOKEN: TOKEN, ...env }, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  kids.add(c);
  let out = "", code = null;
  c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
  c.on("exit", (n) => { code = n ?? -1; kids.delete(c); });
  const port = await until(() => (/listening on :(\d+)/.exec(out) || [])[1] || code !== null, 60_000);
  if (code !== null) return { code, out: () => out, stop: async () => {} };
  await pause(50); // the lines after "listening" are written in the same tick
  const url = `http://127.0.0.1:${port}`;
  return {
    url, out: () => out,
    stats: async () => (await fetch(`${url}/__tollbooth/stats`, { headers: { authorization: `Bearer ${TOKEN}` } })).json(),
    stop: async (signal = "SIGTERM") => { c.kill(signal); await until(() => code !== null); },
  };
}
const { url: SITE } = await listen((req, res) => { res.setHeader("content-type", "text/html"); res.end(`<h1>page ${req.url}</h1>`); });
const status = async (url, headers) => { const r = await fetch(url, { headers }); await r.arrayBuffer(); return r.status; };

// ---- 1. A setting set to nothing ------------------------------------------------
for (const value of ["", "   "]) {
  const g = await cli({ TOLLBOOTH_UPSTREAM: value });
  ok(g.code === 1 && /TOLLBOOTH_UPSTREAM is set but empty/.test(g.out()) && !/listening/.test(g.out()), `an empty TOLLBOOTH_UPSTREAM (${JSON.stringify(value)}) stops the start: ${g.out().trim().split("\n")[0].slice(0, 120)}`);
}
{
  const g = await cli({ TOLLBOOTH_CONFIG: "" });
  ok(g.code === 1 && /TOLLBOOTH_CONFIG is set but empty/.test(g.out()), "an empty TOLLBOOTH_CONFIG stops the start: the file's settings would be missed");
  writeFileSync(join(dir, "blank.env"), "TOLLBOOTH_UPSTREAM=\n");
  const f = await cli({}, ["--config", "blank.env"]);
  ok(f.code === 1 && /TOLLBOOTH_UPSTREAM is set but empty/.test(f.out()), "so does an empty line in the config file");
  writeFileSync(join(dir, "good.env"), `TOLLBOOTH_UPSTREAM=${SITE}\n`);
  const h = await cli({ TOLLBOOTH_UPSTREAM: " " }, ["--config", "good.env"]);
  ok(await status(h.url, PERSON) === 200 && /proxying/.test(h.out()), "control: a blank variable does not hide the file's address");
  await h.stop();
}
{
  const g = await cli();
  ok(/NO SITE IS BEHIND THIS GATE/.test(g.out()) && (await g.stats()).notices.some((n) => /No site is behind this gate/.test(n)), "with no upstream at all the start says loudly that no site is behind the gate, and so does the dashboard");
  await g.stop();
}
{
  const g = await cli({ TOLLBOOTH_UPSTREAM: SITE, TOLLBOOTH_HEALTH_PATHS: "", TOLLBOOTH_FREE_PATHS: " ", TOLLBOOTH_MODE: "", TOLLBOOTH_PRICE: "", TOLLBOOTH_SHUTDOWN_GRACE_MS: "", TOLLBOOTH_ADMIN_TOKEN: "  ", TOLLBOOTH_STATS_FILE: " ", TOLLBOOTH_PAYTO: "" });
  ok(await status(`${g.url}/healthz`, { "user-agent": "" }) === 200, "an empty TOLLBOOTH_HEALTH_PATHS keeps the health checks free (a load balancer would take the site down)");
  ok(await status(`${g.url}/robots.txt`, BOT) === 200 && await status(`${g.url}/a`, BOT) === 402 && await status(`${g.url}/a`, PERSON) === 200, "an empty TOLLBOOTH_FREE_PATHS keeps robots.txt free; an empty mode is the default one");
  const line = g.out().split("\n").find((l) => /set but empty/.test(l)) || "";
  ok(["HEALTH_PATHS", "FREE_PATHS", "PRICE", "SHUTDOWN_GRACE_MS", "ADMIN_TOKEN", "STATS_FILE", "PAYTO"].every((n) => line.includes(`TOLLBOOTH_${n}`)) && /no money is taken/.test(line), `one line names every empty setting and what it means (${line.slice(0, 160)})`);
  ok(!readdirSync(dir).some((f) => !f.trim()), "an empty stats file name writes no file");
  await g.stop();
  ok(/waiting up to 10000 ms/.test(g.out()), "an empty grace period is the default one, not zero");
}

// ---- 3. The start says who pays and who is free -----------------------------------
{
  const { runInit } = await import("../tollbooth/init.js");
  runInit(["--upstream", SITE, "--port", "0", "--no-robots-check", "--out", join(dir, "init.env")]);
  const g = await cli({}, ["--config", "init.env"]);
  await until(() => /who is free: .*\n/.test(g.out()));
  ok(/who pays: AI training crawlers, AI search indexers/.test(g.out()) && /who is free: people, search engines, link previews, uptime monitors, assistants/.test(g.out()), "with the config init writes, the start says who pays and who is free");
  await g.stop();
  const seen = async (env) => { const x = await cli({ TOLLBOOTH_UPSTREAM: SITE, ...env }); await x.stop(); return x.out(); };
  let out = await seen({ TOLLBOOTH_PRESET: "all", TOLLBOOTH_OBSERVE: "true" });
  ok(/who would pay: .*assistants/.test(out) && !/who is free: .*assistants/.test(out), "preset all: assistants are among those who would pay, in observe mode's words");
  out = await seen({ TOLLBOOTH_MODE: "all" });
  ok(/who pays: EVERY client, people/.test(out) && /who is free: nobody/.test(out), "mode all: everyone pays, nobody is free");
  out = await seen({ TOLLBOOTH_MODE: "strict", TOLLBOOTH_PRESET: "training" });
  ok(/who pays: AI training crawlers, any other client that is not a browser/.test(out) && /who is free: .*AI search indexers/.test(out), "strict mode and the training preset are described as they behave");
}

// ---- 6. observe in code is read as the CLI reads it --------------------------------
{
  const { createTollbooth } = await import("../tollbooth/index.js");
  for (const [given, watches, noted] of [["ture", true, true], ["", true, true], ["  ", true, true], [{}, true, true], ["false", false, false], ["off", false, false], ["true", true, false], [true, true, false], [false, false, false], [undefined, false, false]]) {
    const { value: gate, said } = await listenTo(() => createTollbooth({ observe: given, powDifficulty: 8 }));
    const { url } = await listen((req, res) => gate(req, res, () => res.end("x")));
    const got = await status(url, BOT);
    ok(got === (watches ? 200 : 402) && gate.stats().observe === watches && gate.observe === watches && /charges nobody/.test(said) === noted, `observe: ${JSON.stringify(given)} ${watches ? "watches" : "charges"}, and the stats say the same${noted ? "; it is in the log" : ""} (${got})`);
  }
  process.env.TOLLBOOTH_OBSERVE = "ture";
  const { value: gate, said } = await listenTo(() => createTollbooth());
  delete process.env.TOLLBOOTH_OBSERVE;
  ok(gate.observe === true && /TOLLBOOTH_OBSERVE: the value set is not true or false/.test(said), "so is the variable, when the library reads it");
  const { value: blank, said: named } = await listenTo(() => createTollbooth({ mode: "", healthPaths: "", freePaths: "", powSecret: " ", price: "" }));
  ok(blank.mode === "bots" && blank.freePaths.includes("/robots.txt") && /mode, healthPaths, freePaths, powSecret, price: set to nothing/.test(named), "an option set to nothing in code is read as not given, and named");
}

// ---- 2. A stats file that cannot be read is never written over ----------------------
{
  const { createTollbooth } = await import("../tollbooth/index.js");
  const use = async (file) => {
    const { value: gate, said } = await listenTo(() => createTollbooth({ statsFile: file, powDifficulty: 8 }));
    const { url } = await listen((req, res) => gate(req, res, () => res.end("x")));
    await status(url, BOT);
    const { said: later } = await listenTo(() => gate.flush());
    return { gate, said: said + later };
  };
  const broken = '{"v":1,"counters":{"x402Paid":7},"payments":[{"at":"2026-01-01T00:00:00Z","outcome":"settled","trans';
  let home = mkdtempSync(join(dir, "stats-")), file = join(home, "stats.json");
  for (const [name, text] of [["damaged", broken], ["a later version's", '{"v":9,"payments":[1]}'], ["damaged again", "not json"]]) {
    writeFileSync(file, text);
    const { said } = await use(file);
    const aside = (/moved to (\S+unread-\d{8}T\d{6}Z(?:-\d+)?),/.exec(said) || [])[1];
    ok(aside && readFileSync(aside, "utf8") === text, `${name} file is moved aside under a dated name with everything in it (${aside && aside.split("/").pop()})`);
    ok(JSON.parse(readFileSync(file, "utf8")).counters.charged === 1 && !/memory only/.test(said), "and a new file is started, as the log says");
  }
  if (process.getuid?.() !== 0) {
    home = mkdtempSync(join(dir, "locked-")); file = join(home, "stats.json");
    writeFileSync(file, broken); chmodSync(file, 0o000);
    let r = await use(file);
    const aside = (/moved to (\S+),/.exec(r.said) || [])[1];
    chmodSync(aside, 0o600);
    ok(/EACCES/.test(r.said) && readFileSync(aside, "utf8") === broken, "a file this user may not read is moved aside too");
    writeFileSync(file, broken); chmodSync(home, 0o500);
    r = await use(file);
    chmodSync(home, 0o700);
    ok(/in memory only/.test(r.said) && /left as it is/.test(r.said) && readFileSync(file, "utf8") === broken && r.gate.stats().charged === 1, "where it cannot be moved it is left alone, the counts are in memory only, and the log says that");
    await r.gate.flush();
    ok(readFileSync(file, "utf8") === broken, "and it is still left alone once the folder can be written again");
    file = join(home, "new.json");
    chmodSync(home, 0o500);
    const { value: gate, said: first } = await listenTo(() => createTollbooth({ statsFile: file, powDifficulty: 8 }));
    const { url } = await listen((req, res) => gate(req, res, () => res.end("x")));
    await status(url, BOT);
    const { said: second } = await listenTo(() => gate.flush());
    chmodSync(home, 0o700);
    await status(url, BOT);
    const { said: then } = await listenTo(() => gate.flush());
    ok(/could not be written/.test(first) && /until the file can be written/.test(first) && !/could not/.test(second) && /written again/.test(then) && JSON.parse(readFileSync(file, "utf8")).counters.charged === 2, "a file that cannot be written yet is said once, at the start, and so is its return");
  }
  file = join(mkdtempSync(join(dir, "dir-")), "folder.json"); mkdirSync(file);
  ok(/in memory only/.test((await use(file)).said), "a folder of that name is not moved");
  file = join(home, "empty.json"); writeFileSync(file, "");
  const blank = await use(file);
  ok(!blank.said && JSON.parse(readFileSync(file, "utf8")).counters.charged === 1, "control: an empty file is simply used");
}

// ---- 9. Sitemaps are free, and nothing else becomes free with them ------------------
{
  const { makeFreePathMatcher, sitemapPaths } = await import("../tollbooth/bots.js");
  const free = makeFreePathMatcher();
  for (const p of ["/sitemap.xml", "/sitemap_index.xml", "/sitemaps/news.xml", "/sitemaps/2026-01.xml.gz", "/sitemap/posts.xml", "/sitemap.txt", "/news-sitemap.xml"]) ok(free(p), `${p} is free`);
  for (const p of ["/sitemaps/", "/sitemaps/article", "/sitemaps/article.html", "/sitemaps/a/b.xml", "/article/sitemaps/x.xml", "/article.php/sitemap.xml", "/sitemaps/../article.xml", "/sitemaps/..%2farticle.xml", "/sitemaps/..;/article.xml", "/.well-known/..;/article", "/sitemaps//x.xml", "/sitemap.xml/article", "/feeds/all.xml"]) ok(!free(p), `${p} is not`);
  ok(JSON.stringify(sitemapPaths("User-agent: *\nSitemap: https://a.example/maps/one.xml\nsitemap:https://a.example/two.xml.gz\nSitemap: https://a.example/?sitemap=1\nSitemap: https://a.example/article\nSitemap: /three.xml\nSitemap: https://a.example/%61.xml")) === '["/maps/one.xml","/two.xml.gz"]', "a robots.txt names sitemap files only: no page, no query, no escape");
  const site = await listen((req, res) => res.end(req.url === "/robots.txt" ? "Sitemap: https://site.example/maps/all.xml\n" : "ok"));
  let g = await cli({ TOLLBOOTH_UPSTREAM: site.url });
  ok(await until(async () => await status(`${g.url}/maps/all.xml`, BOT) === 200) && await status(`${g.url}/maps/other.xml`, BOT) === 402, "the proxy frees the sitemap the site's robots.txt names, and only that one");
  await g.stop();
  g = await cli({ TOLLBOOTH_UPSTREAM: site.url, TOLLBOOTH_FREE_PATHS: "/robots.txt" });
  await pause(300);
  ok(await status(`${g.url}/maps/all.xml`, BOT) === 402, "control: an owner's own list is the whole list");
  await g.stop();
}

// ---- 11. A config line that would be missed stops the start ---------------------------------
{
  const run = async (text, env = {}) => { writeFileSync(join(dir, "c.env"), text); const g = await cli({ TOLLBOOTH_UPSTREAM: SITE, ...env }, ["--config", "c.env"]); const r = { code: g.code, out: g.out(), bot: g.url ? await status(g.url, BOT) : 0 }; await g.stop(); return r; };
  let r = await run("\uFEFF# mine\n\nexport TOLLBOOTH_OBSERVE=true\nexport  TOLLBOOTH_PRICE = \"$0.002\"\nNODE_ENV=production\nexport OTHER_THING=1\n");
  ok(r.bot === 200 && /observing only/.test(r.out), `"export TOLLBOOTH_OBSERVE=true" is read: the gate watches (${r.bot})`);
  for (const [line, says] of [
    ["TOLLBOOTH_OBSERVE: true", /line 2 is not read as a setting. Write it as TOLLBOOTH_OBSERVE=value/],
    ["TOLLBOOTH_OBSERVE", /line 2 .*TOLLBOOTH_OBSERVE=value/],
    ["export TOLLBOOTH_OBSERVE", /line 2 .*TOLLBOOTH_OBSERVE=value/],
    ["TOLLBOTH_OBSERVE=true", /line 2: no setting is named TOLLBOTH_OBSERVE \(did you mean TOLLBOOTH_OBSERVE\?\)/],
    ["tollbooth_observe=true", /line 2: .*did you mean TOLLBOOTH_OBSERVE/],
    ["TOLLBOOTH-OBSERVE=true", /line 2: .*did you mean TOLLBOOTH_OBSERVE/],
    ["TOLL_BOOTH_OBSERVE=true", /line 2: .*did you mean TOLLBOOTH_OBSERVE/],
    ["TOLLBOOTH_OBSERV=true", /line 2: .*did you mean TOLLBOOTH_OBSERVE/],
    ["TOLLBOOTH_ZZZZZZZZZZZZZZZ=true", /line 2: no setting is named TOLLBOOTH_ZZZZZZZZZZZZZZZ/],
    ["port=80", /line 2: .*did you mean PORT/],
    ["{\"TOLLBOOTH_OBSERVE\": true}", /line 2 is not NAME=value/],
  ]) {
    r = await run(`TOLLBOOTH_PRICE=$0.001\n${line}\n`);
    ok(r.code === 1 && says.test(r.out) && /c\.env/.test(r.out) && /Refusing to start/.test(r.out), `${line} stops the start, with the line and the name: ${r.out.trim().split("\n")[0].slice(0, 140)}`);
  }
  r = await run("TOLLBOOTH_ADMIN_TOKEN: very-secret-token\nTOLLBOOTH_OBSERV=true\n");
  ok(!/very-secret/.test(r.out) && /line 1/.test(r.out) && /line 2/.test(r.out), "every such line is named at once, and no value is printed");
  r = await run("OBSERVE=true\n");
  ok(r.code === undefined && /OBSERVE is not read.*TOLLBOOTH_OBSERVE/.test(r.out), "a name without the prefix may be another program's: it is pointed out, and the gate starts");
  r = await run("TOLLBOOTH_ALLOW_UNKNOWN=true\nTOLLBOOTH_FROM_LATER=1\n");
  ok(r.code === undefined && /no setting is named TOLLBOOTH_FROM_LATER/.test(r.out), "TOLLBOOTH_ALLOW_UNKNOWN=true in the file makes an unknown name a warning");
  for (const name of ["TOLLBOTH_OBSERVE", "tollbooth_observe"]) { const g = await cli({ TOLLBOOTH_UPSTREAM: SITE, [name]: "true" }); ok(g.code === 1 && g.out().includes(`${name} (did you mean TOLLBOOTH_OBSERVE?)`), `${name} in the environment stops the start too`); await g.stop(); }
  const { unknownEnv } = await import("../tollbooth/settings.js");
  ok(unknownEnv({ TOOLBOX_HOME: "1", TOLL_FREE: "1", TMPDIR: "/", TABLE_PRICE: "1", PORT: "1", OBSERVE: "1" }).length === 0, "names that are other programs' are left alone");
}

// ---- 12. Values that are none are named ----------------------------------------------------------
for (const [name, value] of [["TOLLBOOTH_REPLAY_STORE", "redis"], ["TOLLBOOTH_AGENT_TOP_N", "x"], ["TOLLBOOTH_AGENT_TOP_N", "-1"], ["TOLLBOOTH_ADAPTIVE_PER_BIT", "x"], ["TOLLBOOTH_ADAPTIVE_PER_BIT", "0"], ["TOLLBOOTH_ALLOW_UNKNOWN", "maybe"], ["TOLLBOOTH_MPP_NETWORKS", "base"], ["TOLLBOOTH_ERROR_PAGE", "https://a.example/x.html"], ["TOLLBOOTH_ERROR_PAGE", "/nowhere/sorry.html"]]) {
  const g = await cli({ TOLLBOOTH_UPSTREAM: SITE, [name]: value });
  ok(g.code === 1 && g.out().includes(name) && (value.length < 5 || value === "redis" || !g.out().includes(value)) && !new RegExp(`${name}[=:] ?"?${value.split("/").pop()}`).test(g.out()) && /Refusing to start/.test(g.out()), `${name}=${value}: ${g.out().trim().split("\n")[0].slice(0, 150)}`);
}
{
  const { createTollbooth } = await import("../tollbooth/index.js");
  const { createEdgeTollbooth } = await import("../tollbooth/edge.js");
  for (const make of [createTollbooth, (o) => createEdgeTollbooth({ secret: SECRET, ...o })]) for (const o of [{ free: "/about" }, { charge: true }]) {
    let said = ""; try { make(o); } catch (e) { said = e.message; }
    ok(new RegExp(`^${Object.keys(o)[0]} is a function`).test(said), `${JSON.stringify(o)} in code is refused: ${said.slice(0, 90)}`);
  }
  let said = ""; try { createTollbooth({ agentTopN: "many" }); } catch (e) { said = e.message; }
  ok(/agentTopN/.test(said), "so is agentTopN: \"many\"");
}

// ---- 13. The site behind the gate is down ----------------------------------------------------------
{
  writeFileSync(join(dir, "sorry.html"), "<h1>Back soon, says the owner</h1>");
  const down = "http://127.0.0.1:1"; // nothing listens there
  let g = await cli({ TOLLBOOTH_UPSTREAM: down });
  let r = await fetch(`${g.url}/a`, { headers: PERSON }), text = await r.text();
  ok(r.status === 502 && /^text\/html/.test(r.headers.get("content-type")) && /<h1>The site is not answering<\/h1>/.test(text) && !/tollbooth|\{"error/i.test(text) && r.headers.get("cache-control") === "no-store", "a person sees a plain page, not JSON, and it is not cached");
  r = await fetch(`${g.url}/a`, { headers: { ...PERSON, accept: "*/*" } });
  ok(r.status === 502 && /did not answer/.test((await r.json()).error), "any other client reads the reason as JSON");
  await g.stop();
  g = await cli({ TOLLBOOTH_UPSTREAM: down, TOLLBOOTH_ERROR_PAGE: "sorry.html" });
  r = await fetch(`${g.url}/a`, { headers: PERSON });
  ok(r.status === 502 && await r.text() === "<h1>Back soon, says the owner</h1>", "TOLLBOOTH_ERROR_PAGE: the owner's own page, with the true status");
  await g.stop();
  const worker = (await import("../tollbooth/worker.js")).default;
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("connect refused"); };
  let page, json;
  try {
    const env = { TOLLBOOTH_UPSTREAM: "https://origin.example", TOLLBOOTH_OBSERVE: "true", TOLLBOOTH_SECRET: SECRET };
    page = await listenTo(() => worker.fetch(new Request("https://site.example/a", { headers: PERSON }), env, {}));
    json = await listenTo(() => worker.fetch(new Request("https://site.example/a", { headers: { ...PERSON, accept: "*/*" } }), env, {}));
  } finally { globalThis.fetch = real; }
  ok(page.value.status === 502 && /<h1>/.test(await page.value.text()) && /did not answer/.test((await json.value.json()).error), "the Worker answers the same way");
}

// ---- 14. A stats file that cannot be used is said once, plainly, and on the dashboard --------------------
{
  const folder = join(dir, "afolder.json"); mkdirSync(folder);
  for (const [what, file] of [["a folder", folder], ["a missing folder", join(dir, "nowhere", "s.json")]]) {
    const g = await cli({ TOLLBOOTH_UPSTREAM: SITE, TOLLBOOTH_STATS_FILE: file });
    const s = await g.stats();
    ok(!/counts kept in/.test(g.out()) && /in memory only/.test(g.out()) && s.notices.some((n) => n.startsWith("The stats file") && n.includes(file)) && await status(g.url, PERSON) === 200, `${what} as the stats file: the log does not say the counts are kept, and the dashboard says they are not`);
    await g.stop();
  }
  const bad = join(dir, "damaged.json"); writeFileSync(bad, "{oops");
  let g = await cli({ TOLLBOOTH_UPSTREAM: SITE, TOLLBOOTH_STATS_FILE: bad });
  ok((await g.stats()).notices.some((n) => /moved to .*unread/.test(n)), "a damaged one that was moved aside is on the dashboard, with where it went");
  await g.stop();
  g = await cli({ TOLLBOOTH_UPSTREAM: SITE, TOLLBOOTH_STATS_FILE: folder, TOLLBOOTH_ADMIN_TOKEN: "" });
  const open = await (await fetch(`${g.url}/__tollbooth/stats`)).json();
  ok(open.notices.some((n) => /stats file has a problem/.test(n)) && !JSON.stringify(open).includes(folder), "a page anyone can read names no path on the machine");
  await g.stop();
  const { dashboardHtml } = await import("../tollbooth/dashboard.js");
  ok((dashboardHtml({ signedIn: true }).match(/curl -s -H 'Authorization: Bearer &lt;your TOLLBOOTH_ADMIN_TOKEN&gt;' &lt;origin&gt;\/__tollbooth\/stats/g) || []).length === 2 && !/Bearer/.test(dashboardHtml()), "a private dashboard's curls have a place for the token, an open one's need none");
}

// ---- 15. The owner looks an unknown payment up, and says what became of it ---------------------------------
{
  const { createTollbooth } = await import("../tollbooth/index.js");
  const file = join(dir, "looked-up.json");
  const TO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", FROM = "0x52908400098527886E0F7030069857D2E4169EE7";
  const header = (nonce) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "eip155:8453", payTo: TO, amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, payload: { signature: `0x${"ab".repeat(65)}`, authorization: { from: FROM, to: TO, value: "1000", validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce: `0x${nonce.repeat(64)}` } } })).toString("base64");
  const headers = { a: header("a"), b: header("b"), c: header("c") };
  const { value: gate } = await listenTo(() => createTollbooth({ payTo: TO, verifyX402: async () => { throw new Error("fetch failed"); }, resourceBaseUrl: "https://site.example", statsFile: file, replayStore: "memory", powSecret: SECRET }));
  const { url } = await listen((req, res) => gate(req, res, () => res.end("the page")));
  for (const h of Object.values(headers)) await status(`${url}/x?q=1`, { ...BOT, "payment-signature": h });
  await gate.close();
  const ids = gate.payments().map((p) => p.id);
  ok(ids.length === 3 && ids.every((i) => /^[0-9a-f]{12}$/.test(i)) && gate.payments().every((p) => p.outcome === "unknown"), `each payment has an id of its own (${ids.join()})`);
  const cmd = async (args, env = {}) => { const g = await cli({ TOLLBOOTH_PAYTO: TO, ...env }, ["payments", ...args]); return { code: g.code, out: g.out() }; };
  const idOf = async (h) => { const { paymentIdentity } = await import("../tollbooth/payment-id.js"); return paymentIdentity(h).id.slice(0, 12); };
  const [A, B, C] = [await idOf(headers.a), await idOf(headers.b), await idOf(headers.c)];
  // Stopped: the file is read, and written.
  const closed = await listen(() => {}); await new Promise((r2) => closed.s.close(r2)); // a port nothing answers at
  const stopped = { TOLLBOOTH_STATS_FILE: file, PORT: new URL(closed.url).port };
  let r = await cmd(["--unknown"], stopped);
  ok(r.code === 0 && r.out.includes(A) && r.out.includes(`https://basescan.org/address/${FROM}`) && r.out.includes(TO) && /3 payments whose outcome is not known/.test(r.out) && /this is the stats file/.test(r.out), `with the gate stopped it lists them from the file, with where to look (${r.code} ${r.code ? r.out : ""})`);
  r = await cmd(["mark", A, "settled"], stopped);
  ok(r.code === 0 && /marked: .*settled/.test(r.out), "and marks one");
  // Running: the gate is asked.
  const g = await cli({ TOLLBOOTH_UPSTREAM: SITE, TOLLBOOTH_STATS_FILE: file });
  const port = new URL(g.url).port;
  r = await cmd([], { PORT: port });
  ok(r.code === 0 && !/this is the stats file/.test(r.out) && /3 payments, 2 of them/.test(r.out), "a running gate is asked, and knows of it");
  r = await cmd(["mark", B, "not-taken"], { PORT: port });
  const rows = (await g.stats()).payments;
  ok(r.code === 0 && rows.find((p) => p.id === B).outcome === "not taken" && /by the owner/.test(rows.find((p) => p.id === B).note) && rows.find((p) => p.id === A).outcome === "settled", "a mark is in the running gate's record at once");
  r = await cmd(["mark", B, "settled"], { PORT: port });
  ok(r.code === 1 && /already not taken/.test(r.out), "one that is not unknown cannot be marked");
  r = await cmd(["mark", "ffffffffffff", "settled"], { PORT: port });
  ok(r.code === 1 && /no payment in the record/.test(r.out), "nor one that is not there");
  r = await cmd(["mark", C, "settled"], { PORT: port, TOLLBOOTH_ADMIN_TOKEN: "wrong-token" });
  ok(r.code === 1 && /does not take this TOLLBOOTH_ADMIN_TOKEN/.test(r.out) && (await g.stats()).payments.find((p) => p.id === C).outcome === "unknown", "the wrong token changes nothing");
  const signIn = await fetch(`${g.url}/__tollbooth/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `token=${TOKEN}` });
  const session = await fetch(`${g.url}/__tollbooth/payments`, { method: "POST", headers: { cookie: String(signIn.headers.get("set-cookie")).split(";")[0], "content-type": "application/json" }, body: JSON.stringify({ id: C, outcome: "settled" }) });
  ok(signIn.status === 303 && session.status === 401, "nor does a browser's session, so no page can do it");
  await g.stop();
  ok((await cmd([], { PORT: stopped.PORT, TOLLBOOTH_STATS_FILE: "" })).code === 1 && (await cmd(["mark", A], stopped)).code === 2 && (await cmd(["--unknwon"], stopped)).code === 2, "with nothing to read, or a command half said, it says so");
  const bare = await cli({ TOLLBOOTH_UPSTREAM: SITE, TOLLBOOTH_ADMIN_TOKEN: "" });
  ok((await fetch(`${bare.url}/__tollbooth/payments`)).status === 401, "a gate with no token does not offer the record to anyone");
  await bare.stop();
  // What a mark means for the client that paid.
  const { value: next } = await listenTo(() => createTollbooth({ payTo: TO, verifyX402: async () => false, resourceBaseUrl: "https://site.example", statsFile: file, replayStore: "memory", powSecret: SECRET }));
  const { url: back } = await listen((req, res) => next(req, res, () => res.end("the page")));
  const ask = (h) => status(`${back}/x?q=1`, { ...BOT, "payment-signature": h });
  next.markPayment(C, "settled");
  ok(next.stats().x402Paid === 2 && next.stats().outcomeUnknown - next.stats().outcomeResolved === 0, "the counts follow the marks");
  ok(await ask(headers.c) === 200 && await ask(headers.c) === 402 && await ask(headers.a) === 200, "marked settled: the same payment gets its page, once, though the payment check says no");
  ok(await ask(headers.b) === 402, "marked not taken: it is judged by the payment check again");
}

// ---- 16. A buyer who paid and a gate that remembers nothing: the owner still sees it --------------------------------
const FAC_NONCES = new Map(); // nonce -> how it answers
const fac = await listen((req, res) => {
  let body = ""; req.on("data", (c) => { body += c; }); req.on("end", () => {
    res.setHeader("content-type", "application/json");
    const net = "eip155:8453", what = req.url.slice(1);
    if (what === "supported") return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: net }], extensions: [], signers: {} }));
    const a = JSON.parse(body).paymentPayload.payload.authorization, b = FAC_NONCES.get(a.nonce) || {};
    if (what === "verify") return res.end(JSON.stringify(b.used ? { isValid: false, invalidReason: "invalid_exact_evm_nonce_already_used", payer: a.from } : { isValid: true, payer: a.from }));
    FAC_NONCES.set(a.nonce, { ...b, used: true });
    if (b.lose) return req.socket.destroy();
    return res.end(JSON.stringify({ success: true, transaction: `0x${"cd".repeat(32)}`, network: net, payer: a.from }));
  });
});
const WALLET = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const PAYS = { TOLLBOOTH_UPSTREAM: SITE, TOLLBOOTH_PAYTO: WALLET, TOLLBOOTH_FACILITATOR_URL: fac.url, TOLLBOOTH_RESOURCE_BASE: "https://site.example" };
let count = 0;
const payment = (state = {}) => {
  const nonce = `0x${(++count).toString(16).padStart(64, "0")}`;
  FAC_NONCES.set(nonce, state);
  return Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: WALLET, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }, payload: { signature: `0x${"ab".repeat(65)}`, authorization: { from: "0x52908400098527886E0F7030069857D2E4169EE7", to: WALLET, value: "1000", validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce } } })).toString("base64");
};
const send = async (g, header, path = "/a", method = "GET") => { const r = await fetch(g.url + path, { method, headers: { ...BOT, "payment-signature": header } }); const text = await r.text(); let body = null; try { body = JSON.parse(text); } catch { /* a page */ } return { status: r.status, text, body, headers: r.headers }; };
/** The price as asked with no payment, once the payment service has been read. */
const terms = async (g) => until(async () => { const r = await fetch(`${g.url}/a`, { headers: BOT }); const b = await r.json(); return r.headers.get("payment-required") ? { header: JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString()), body: b } : null; });
for (const [what, env] of [["no stats file", {}], ["a stats file that cannot be written", { TOLLBOOTH_STATS_FILE: join(dir, "nowhere", "s.json") }]]) {
  const pay = payment({ lose: true });
  let g = await cli({ ...PAYS, ...env });
  await terms(g);
  ok((await send(g, pay)).status === 503, `${what}: the money moves and the answer is lost`);
  await g.stop("SIGKILL");
  g = await cli({ ...PAYS, ...env });
  await terms(g);
  const again = await send(g, pay), s = await g.stats();
  ok(again.status === 402 && again.body.payment.charged === "unknown" && s.payments.length === 1 && s.payments[0].outcome === "unknown" && s.payments[0].unproven === "yes" && /not proven/.test(s.payments[0].note) && s.payments[0].payer.startsWith("0x5290"), "after a restart the owner sees the payment, as not proven");
  ok(s.paymentUsedBefore === 1 && s.paymentRefused === 0 && s.x402Paid === 0 && s.outcomeUnknown === 0 && s.uncounted === 0, "it is counted by itself: not as refused, and not as a payment");
  await send(g, pay);
  ok((await g.stats()).payments.length === 1, "sent again it is the same row");
  const port = new URL(g.url).port, env2 = { PORT: port }, id = s.payments[0].id;
  const run = async (...a) => { const r = await cli(env2, ["payments", ...a]); return r.out(); };
  ok(/NOT PROVEN/.test(await run("--unknown")) && /settled/.test(await run("mark", id, "settled")), "the owner finds it with payments --unknown, looks it up and marks it");
  ok(/taken back/.test(await run("mark", id, "undo")) && (await g.stats()).x402Paid === 0 && (await g.stats()).payments[0].unproven === "yes", "undo puts it back as it was, counts too");
  ok(/not by a mark of yours/.test(await run("mark", id, "undo")), "there is nothing more to undo");
  await run("mark", id, "settled");
  ok((await send(g, pay)).text.includes("page /a") && (await send(g, pay)).status === 402 && (await g.stats()).x402Paid === 1, "marked settled, the same payment gets its page, once");
  ok(/bought its page/.test(await run("mark", id, "undo")), "and then the mark stays");
  for (let i = 0; i < 70; i++) await send(g, payment({ used: true }), "/junk");
  const full = await g.stats();
  ok(full.payments.filter((p) => p.unproven).length === 50 && full.payments.some((p) => p.id === id && p.outcome === "settled") && full.paymentUsedBefore >= 72, "copies of used payments fill at most 50 rows and push no real one out");
  await g.stop();
}
{
  const { createTollbooth, buildCliX402Middleware } = await import("../tollbooth/index.js");
  const file = join(dir, "undo.json");
  const { value: gate } = await listenTo(() => createTollbooth({ payTo: WALLET, verifyX402: async () => { throw new Error("fetch failed"); }, resourceBaseUrl: "https://site.example", statsFile: file, replayStore: "memory", powSecret: SECRET }));
  const { url } = await listen((req, res) => gate(req, res, () => res.end("the page")));
  await status(`${url}/a`, { ...BOT, "payment-signature": payment() });
  const id = gate.payments()[0].id, same = (s) => s.outcomeUnknown === 1 && s.outcomeResolved === 0 && s.x402Paid === 0 && !Object.keys(s.agents.paid).length;
  for (const mark of ["settled", "not taken"]) { gate.markPayment(id, mark); gate.markPayment(id, "unknown"); ok(same(gate.stats()) && gate.payments()[0].outcome === "unknown", `"${mark}" can be taken back, and every count with it`); }

  // ---- 17. One price, in the header and in the body ------------------------------------------------------------------
  const mw = await buildCliX402Middleware({ TOLLBOOTH_PAYTO: WALLET, TOLLBOOTH_FACILITATOR_URL: fac.url, TOLLBOOTH_PRICE: "$0.05" });
  for (const [price, noted] of [["$0.001", true], [undefined, false], ["$0.05", false], ["0.050", false]]) {
    const { value: two } = await listenTo(() => createTollbooth({ payTo: WALLET, ...(price ? { price } : {}), x402: mw, replayStore: "memory", powSecret: SECRET }));
    const { url: at } = await listen((req, res) => two(req, res, () => res.end("the page")));
    let t; await listenTo(async () => { t = await terms({ url: at }); });
    ok(t.header.accepts[0].amount === "50000" && t.body.accepts.length === 1 && Number(t.body.accepts[0].maxAmountRequired.replace("$", "")) === 0.05 && t.body.accepts[0].network === "base" && t.body.accepts[0].asset === "USDC" && t.body.accepts[0].payTo === WALLET, `price ${price}, middleware $0.05: the body says ${t.body.accepts[0].maxAmountRequired}, as the header does`);
    ok(two.stats().notices.some((n) => /asked \$0\.05/.test(n)) === noted, noted ? "and the owner is told that the two differ" : "with nothing to say of it");
  }
}

// ---- 18. A HEAD request buys nothing, and uses nothing up ----------------------------------------------------------------
{
  const g = await cli(PAYS), pay = payment();
  await terms(g);
  const head = await send(g, pay, "/a", "HEAD");
  ok(head.status === 402 && head.headers.get("payment-required") && (await g.stats()).payments.length === 0, "a paid HEAD is answered with the terms, and no payment is taken");
  ok((await send(g, pay)).text.includes("page /a"), "the same payment then buys the page");
  await g.stop();
}

// ---- 19. Two gates on one stats file ------------------------------------------------------------------------------------------
{
  const file = join(dir, "shared.json"), env = { ...PAYS, TOLLBOOTH_STATS_FILE: file };
  const [lost, other, third] = [payment({ lose: true }), payment({ lose: true }), payment()];
  const a = await cli(env);
  await terms(a);
  await send(a, lost);
  const b = await cli(env);
  ok(/IS IN USE BY ANOTHER GATE \(process \d+ on /.test(b.out()) && !/counts kept in/.test(b.out()) && await status(b.url, PERSON) === 200 && (await b.stats()).notices.some((n) => /in use by another gate/.test(n)), "a second gate on the file serves the site, says so loudly, and shows it on its dashboard");
  await terms(b);
  await send(b, other);
  await send(b, third);
  ok(await until(async () => (await a.stats()).notices.some((n) => /Another gate was started/.test(n)), 5000), "the first one is told too");
  await b.stop("SIGKILL");
  const saved = () => JSON.parse(readFileSync(file, "utf8"));
  ok(saved().open.length === 1 && saved().payments.length === 1, "the first one's unknown payment is still in the file");
  const c = await cli(env);
  await terms(c);
  await send(c, other);
  const before = (await c.stats()).requests + (await a.stats()).requests;
  await a.stop("SIGKILL");
  ok(await until(async () => !(await c.stats()).notices.some((n) => /stats file/.test(n)), 10_000), "when the first one is killed, the second takes the file over");
  const s = await c.stats();
  ok(s.payments.length === 2 && s.outcomeUnknown === 1 && s.requests === before && s.uncounted === 0 && /added its own counts/.test(c.out()), `with both records and both counts (${s.requests} requests)`);
  ok((await send(c, lost)).text.includes("page /a"), "and the first one's buyer gets the page from it");
  await c.stop();
  ok(!readdirSync(dir).some((f) => f.startsWith("shared.json.lock")) && saved().payments.length === 2, "a gate that stops leaves no lock behind");
  const d = await cli(env); await d.stop("SIGKILL");
  const e = await cli(env);
  ok(/counts kept in/.test(e.out()) && !/IN USE/.test(e.out()), "a lock left by kill -9 does not hold the next start up");
  await e.stop();
  writeFileSync(`${file}.lock`, JSON.stringify({ pid: 1, host: "another-host", id: "x" }));
  const f = await cli(env);
  ok(/IN USE/.test(f.out()) && await until(() => /is free again/.test(f.out()), 15_000), "one left on another host is taken once nobody has renewed it for a few seconds");
  await f.stop();
}

// ---- 19b. What is at the lock's name is no lock ------------------------------------------------------------------------------------
{
  const own = join(dir, "not-ours.txt"); writeFileSync(own, "keep me\n");
  const kinds = { "a link": (l) => symlinkSync(own, l), "a link to nothing": (l) => symlinkSync(join(dir, "gone"), l), "a pipe": (l) => execFileSync("mkfifo", [l]), "a folder": (l) => mkdirSync(l) };
  for (const [what, make] of Object.entries(kinds)) {
    const file = join(dir, `odd-${what.replace(/ /g, "-")}.json`), lock = `${file}.lock`;
    make(lock);
    const g = await cli({ ...PAYS, TOLLBOOTH_STATS_FILE: file });
    ok(/IS NOT USED: .*a link, a pipe or a folder/.test(g.out()) && await status(g.url, PERSON) === 200 && (await g.stats()).notices.some((n) => /not a file this gate made/.test(n)), `${what} at the lock's name: the gate starts, serves the site and says so`);
    ok(readFileSync(own, "utf8") === "keep me\n" && !existsSync(join(dir, "gone")) && !existsSync(file), "it follows nothing and writes nothing there");
    rmSync(lock, { recursive: true });
    ok(await until(() => /is free again/.test(g.out()), 10_000), "once it is removed the file is used");
    await g.stop();
  }
  const pipe = join(dir, "pipe.json"); execFileSync("mkfifo", [pipe]);
  const g = await cli({ ...PAYS, TOLLBOOTH_STATS_FILE: pipe });
  ok(await status(g.url, PERSON) === 200 && /in memory only/.test(g.out()), "a pipe named as the stats file does not hold the start up either");
  await g.stop();
}

// ---- 19c. Many addresses guessing do not lock the owner out --------------------------------------------------------------------------
{
  const { createAdminAuth } = await import("../tollbooth/admin-auth.js");
  const a = createAdminAuth({ admin: "the-right-token-0123456789" }), h = (t) => (n) => (n === "authorization" ? `Bearer ${t}` : "");
  const form = (t, client) => a.login({ body: `token=${t}`, client, contentType: "application/x-www-form-urlencoded" });
  for (let i = 0; i < 50; i++) await a.authorize(h(`junk${i}`), `2001:db8::${i}`);
  ok((await a.authorize(h("the-right-token-0123456789"), "198.51.100.7")).scope === "admin" && (await form("the-right-token-0123456789", "198.51.100.7")).status === 303, "after fifty wrong tokens from fifty addresses the owner's token opens the dashboard, in a header and in the form");
  ok((await a.authorize(h("junk"), "198.51.100.8")).retryAfter > 0 && (await form("junk", "198.51.100.8")).status === 429, "while a wrong one from a new address is told to wait");
  for (const [how, ask] of Object.entries({ "in a header": (x, t, c) => x.authorize(h(t), c).then((r) => (r.scope === "admin" ? "in" : r.retryAfter > 0 ? "wait" : "no")), "in the form": (x, t, c) => x.login({ body: `token=${t}`, client: c, contentType: "application/x-www-form-urlencoded" }).then((r) => ({ 303: "in", 429: "wait" })[r.status] || "no") })) {
    const x = createAdminAuth({ admin: "the-right-token-0123456789" });
    for (let i = 0; i < 50; i++) await ask(x, `junk${i}`, `2001:db8::${i}`);
    const guesses = new Set();
    for (let i = 0; i < 5000; i++) guesses.add(await ask(x, `guess${i}`, "198.51.100.66"));
    const guesser = await ask(x, "the-right-token-0123456789", "198.51.100.66"), owner = await ask(x, "the-right-token-0123456789", "198.51.100.7");
    ok([...guesses].join() === "wait" && guesser === "wait" && owner === "in", `wrong tokens told to wait count too, ${how}: 5,000 of them and then the right one does not sign in, and the owner does from another address (${[...guesses, guesser, owner].join()})`);
  }
  const told = [], b = createAdminAuth({ admin: "the-right-token-0123456789", onHeldUp: (c) => told.push(c) });
  for (let i = 0; i < 5; i++) await b.authorize(h("junk"), "198.51.100.9");
  ok((await b.authorize(h("the-right-token-0123456789"), "198.51.100.9")).retryAfter > 0, "and one address that guessed five times waits, whatever it sends next");
  ok(told.join() === "198.51.100.9", "and that is told once");
  for (const TOLLBOOTH_TRUST_PROXY of [undefined, "10.0.0.0/8"]) {
    const g = await cli({ ...PAYS, TOLLBOOTH_ADMIN_TOKEN: "the-right-token-0123456789", ...(TOLLBOOTH_TRUST_PROXY ? { TOLLBOOTH_TRUST_PROXY } : {}) });
    for (let i = 0; i < 6; i++) await (await fetch(`${g.url}/__tollbooth/stats`, { headers: { authorization: `Bearer junk${i}` } })).text();
    await until(() => /Five wrong dashboard tokens/.test(g.out()));
    ok(/Five wrong dashboard tokens/.test(g.out()) && /name it in TOLLBOOTH_TRUST_PROXY/.test(g.out()) === !TOLLBOOTH_TRUST_PROXY, `the log says so, ${TOLLBOOTH_TRUST_PROXY ? "with nothing to set when the proxy is named" : "and that a proxy in front has to be named to tell visitors apart"}`);
    await g.stop();
  }
}

// ---- 20. A line twice, and init's stats file ---------------------------------------------------------------------------------------
{
  writeFileSync(join(dir, "twice.env"), "TOLLBOOTH_OBSERVE=true\nTOLLBOOTH_PRICE=$0.001\n\nexport TOLLBOOTH_OBSERVE=false\n");
  const g = await cli({ TOLLBOOTH_UPSTREAM: SITE }, ["--config", "twice.env"]);
  ok(g.code === 1 && /line 4 sets TOLLBOOTH_OBSERVE again: line 1 sets it too/.test(g.out()), "a setting on two lines stops the start, with both lines named");
  const { buildInitConfig, readConfig } = await import("../tollbooth/init.js");
  for (const [end, what] of [["\r", "CR"], ["\r\n", "CRLF"], ["\n", "LF"]]) {
    const { values, problems } = readConfig(["# my gate", "TOLLBOOTH_OBSERVE=true", "TOLLBOOTH_PRICE=$0.002", ""].join(end));
    ok(!problems.length && values.TOLLBOOTH_OBSERVE === "true" && values.TOLLBOOTH_PRICE === "$0.002", `a config file with ${what} line ends is read whole`);
  }
  const has = (o) => buildInitConfig(o).entries.find(([k]) => k === "TOLLBOOTH_STATS_FILE")?.[1];
  ok(has({}) === "tollbooth-stats.json" && has({ "stats-file": "/var/x.json" }) === "/var/x.json" && has({ "stats-file": "off" }) === undefined, "init writes a stats file, the one named, or none with off");
  for (const [name, value, says] of [["TOLLBOOTH_PAYTO", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", /contract of a token \(USDC\)/], ["TOLLBOOTH_PAYTO", "0x000000000000000000000000000000000000dEaD", /burn address/], ["TOLLBOOTH_TEMPO_RECIPIENT", "0x20C000000000000000000000b9537d11c60E8b50", /contract of a token/], ["TOLLBOOTH_CHARGE_AGENTS", "bot", /search engines \(Googlebot/], ["TOLLBOOTH_CHARGE_KNOWN_FREE", "maybe", /TOLLBOOTH_CHARGE_KNOWN_FREE/]]) {
    const w = await cli({ TOLLBOOTH_UPSTREAM: SITE, [name]: value });
    ok(w.code === 1 && says.test(w.out()) && /Refusing to start/.test(w.out()), `${name}=${value} stops the start`);
  }
  const yes = await cli({ TOLLBOOTH_UPSTREAM: SITE }, ["--charge-agents", "bot", "--charge-known-free"]);
  await until(() => /who pays:/.test(yes.out()));
  ok(/who pays: .*some search engines \(Googlebot/.test(yes.out()) && await status(yes.url, { "user-agent": "Googlebot/2.1" }) === 402, "with --charge-known-free they are charged, and the start line says it");
  await yes.stop();
  const worker = (await import("../tollbooth/edge.js")).edgeGateFromEnv;
  const { value: w } = await listenTo(() => worker({ TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_CHARGE_AGENTS: "bot" }));
  ok(w.observe === true && w.stats().notices.some((n) => /search engines/.test(n)), "a Worker cannot refuse to start, so it only watches and says why");
}

console.log(`\n${pass} passed`);
done(0);
