// Every test that boots a server must choose its port in a way that cannot
// collide with something already on the runner:
//   - `getFreePort()` / `getFreePorts()` from scripts/lib/free-port.js (OS-assigned), or
//   - a literal below 32768 (outside Linux's ephemeral range 32768-60999), or
//   - PORT=0 with the bound port read back from the child's log, or
//   - an env-provided port.
// Forbidden: pid-derived or random numbers, and any literal >= 32768. Five
// CI-only "silent exit 0" runs of the tollbooth CLI test (2026-08-19..27) were
// a random 40000-59999 port meeting an ephemeral socket (EADDRINUSE).
//
//   node scripts/test-port-hygiene.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";

const DIR = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// `x.port` where this file assigns x from `await bootServer(...)`: the port the child bound.
const bootedReadBack = (expr, src) => { const b = expr.match(/^([A-Za-z_$][\w$]*)\.port$/); return !!b && new RegExp(`\\b${b[1]}\\s*=\\s*await\\s+bootServer\\(`).test(src); };

// The file binds a server to port 0 (the port the OS picks), in either spelling.
const BINDS_PORT_ZERO = /\.listen\(\s*(?:0\b|\{[^}]*\bport:\s*0\b)/;
// `<server>.address().port` counts as a read-back only in a file that binds port 0.
const ownReadBack = (expr, src) => /\.address\(\)\.port\b/.test(expr) && BINDS_PORT_ZERO.test(src);
// Literals at or above 32768 handed to listen() or set as a child's PORT.
const ephemeralLiterals = (src) => [
  ...[...src.matchAll(/\.listen\(\s*(\d+)\b/g)].filter((m) => Number(m[1]) >= 32768).map((m) => `listen(${m[1]})`),
  ...[...src.matchAll(/\.listen\(\s*\{[^}]*\bport:\s*(\d+)\b/g)].filter((m) => Number(m[1]) >= 32768).map((m) => `listen({ port: ${m[1]} })`),
  ...[...src.matchAll(/(?<![A-Za-z0-9_])PORT\d*:\s*(?:String\()?["'`]?(\d+)\b/g)].filter((m) => Number(m[1]) >= 32768).map((m) => `PORT: ${m[1]}`),
];
const files = readdirSync(DIR).filter((f) => /^test-.*\.js$/.test(f) && f !== "test-port-hygiene.js");
const offenders = [];
let assignments = 0;
for (const f of files) {
  const src = readFileSync(join(DIR, f), "utf8");
  // Identifiers that ARE a port: PORT, PORT2, FAC_PORT, WORKER_PORT ... (a whole
  // identifier ending in PORT/PORT<n>, not REPORT/SUPPORT) or a destructured
  // pair of them.
  for (const m of src.matchAll(/\b(?:const|let)\s+(?:(?:[A-Z0-9]+_)?PORT\d*|\[\s*(?:[A-Z0-9]+_)?PORT\d*\s*(?:,\s*(?:[A-Z0-9]+_)?PORT\d*\s*)*\])\s*=\s*([^;\n]+)/g)) {
    const expr = m[1].trim();
    assignments++;
    if (/getFreePorts?\(/.test(expr)) continue;
    // Read back from a server the test itself bound: only where the file binds port 0.
    if (/\.address\(\)\.port\b/.test(expr)) { if (!ownReadBack(expr, src)) offenders.push(`${f}: ${expr} (a port read back, but no listen(0) in the file)`); continue; }
    if (bootedReadBack(expr, src)) continue; // read back from a bootServer() child (PORT=0)
    if (/process\.env\./.test(expr)) {
      // env-provided with a literal fallback: the fallback must be sane too
      const lit = expr.match(/\|\|\s*(\d+)/);
      if (lit && Number(lit[1]) >= 32768) offenders.push(`${f}: ${expr} (fallback in the ephemeral range)`);
      continue;
    }
    if (/^"?0"?$/.test(expr) || /^String\(0\)$/.test(expr)) continue;
    if (/^\d+$/.test(expr)) { if (Number(expr) >= 32768) offenders.push(`${f}: ${expr} (literal in the ephemeral range)`); continue; }
    if (/^\d+\s*\+\s*\d+$/.test(expr)) { const n = expr.split("+").reduce((s, x) => s + Number(x), 0); if (n >= 32768) offenders.push(`${f}: ${expr}`); continue; }
    if (/Math\.random|process\.pid/.test(expr)) { offenders.push(`${f}: ${expr} (random/pid-derived)`); continue; }
    // Derived from another PORT symbol (PORT + 1 etc.) is allowed only when the base is free-port based; flag for a human.
    if (/PORT/.test(expr)) continue;
    offenders.push(`${f}: ${expr} (unrecognized port expression)`);
  }
}
// A literal handed straight to listen() or to a child's PORT is a port choice
// too, whatever the variable beside it is called.
for (const f of files) {
  const src = readFileSync(join(DIR, f), "utf8");
  for (const lit of ephemeralLiterals(src)) offenders.push(`${f}: ${lit} (literal in the ephemeral range)`);
}
ok(assignments >= 30, `found ${assignments} port assignments across ${files.length} test files (the scan sees the fleet)`);
{
  ok(ownReadBack("srv.address().port", "await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const PORT = srv.address().port;") && !ownReadBack("srv.address().port", "srv.listen(PICKED); const PORT = srv.address().port;") && !ownReadBack("cfg.port", "srv.listen(0)"), "control: a port read back from address() is accepted only where the file binds port 0");
  ok(BINDS_PORT_ZERO.test("srv.listen(0, '127.0.0.1', r)") && BINDS_PORT_ZERO.test("server.listen({ host: '127.0.0.1', port: 0 })") && !BINDS_PORT_ZERO.test("srv.listen(40123)") && !BINDS_PORT_ZERO.test("srv.listen(PORT)"), "control: a port-0 bind is told from a bind to a named or literal port");
  ok(ephemeralLiterals("a.listen(45000); b.listen( 32768, h); spawn(x, { env: { PORT: \"51000\" } }); c.listen({ port: 60999 })").length === 4 && ephemeralLiterals("a.listen(0); b.listen(3097); c.listen(32767); env = { PORT: \"3131\", REPORT: \"45000\" }; d.listen(port)").length === 0, "control: a literal in the ephemeral range is seen in listen() and in a child's PORT, and a lower one is not");
}
ok(offenders.length === 0, `no test derives its port from pid/random or picks one in the ephemeral range${offenders.length ? `:\n  ${offenders.join("\n  ")}` : ""}`);

// A server.js boot on a RESERVED port is the narrower hazard the rules above
// still allow: getFreePort() hands back a port that is free only when picked,
// and a test that boots a second server minutes later leaves that port open to
// another lane's outbound socket. Every test boots the server through
// scripts/lib/boot-server.js (PORT=0, port read back): no test names the
// server entry beside a reserved port, in either spelling. A test that must
// know a port before anything binds it (a stub that starts late) reserves
// that one port and still boots the server through the helper.
const BOOTS_SERVER = /["'`]src\/server\.js["'`]/;
// The same entry spelled as path parts: join(ROOT, "src", "server.js").
const BOOTS_SERVER_JOINED = /["'`]src["'`]\s*,\s*["'`]server\.js["'`]/;
const RESERVES = /\bgetFreePorts?\(/;
const reserving = files.filter((f) => { const src = readFileSync(join(DIR, f), "utf8"); return (BOOTS_SERVER.test(src) || BOOTS_SERVER_JOINED.test(src)) && RESERVES.test(src); });
ok(reserving.length === 0, `no test boots src/server.js on a reserved port (use bootServer from scripts/lib/boot-server.js)${reserving.length ? `:\n  ${reserving.join("\n  ")}` : ""}`);
ok(BOOTS_SERVER_JOINED.test('spawn(process.execPath, [join(ROOT, "src", "server.js")])') && BOOTS_SERVER_JOINED.test("path.join(ROOT, 'src','server.js')") && !BOOTS_SERVER_JOINED.test('join(ROOT, "src", "pages.js")') && !BOOTS_SERVER.test('join(ROOT, "src", "server.js")'), "control: a planted joined-form boot is seen by the joined scan and not by the literal one");
ok(!existsSync(join(DIR, "port-reservation-baseline.json")), "the reserved-port baseline is gone and stays gone (no file is excused)");
{
  const accepts = bootedReadBack;
  ok(accepts("srv.port", "const srv = await bootServer({});") && !accepts("srv.port", "const srv = { port: 40000 };") && !accepts("cfg.port", "const srv = await bootServer({});"), "control: a .port read is accepted only from a bootServer() result");
}
ok(BOOTS_SERVER.test('spawn(process.execPath, ["src/server.js"])') && RESERVES.test("const [PORT] = await getFreePorts(1);"), "control: a planted reserved-port boot would be seen");

// A stub bound to port 0 with no host listens on every address (`::`), and
// the kernel can hand it a port another process holds on 127.0.0.1 alone (a
// VM's forwarded SSH port, for one): the test then dials 127.0.0.1 and reaches
// that process instead. Every test names the host it dials.
const BARE_LISTEN = /\.listen\(\s*0\s*(?:\)|,(?!\s*\\?["'`]))/;
const bareListens = files.filter((f) => BARE_LISTEN.test(readFileSync(join(DIR, f), "utf8")));
ok(bareListens.length === 0, `no test binds port 0 without a host (listen(0, "127.0.0.1", ...))${bareListens.length ? `:\n  ${bareListens.join("\n  ")}` : ""}`);
ok(BARE_LISTEN.test("app.listen(0);") && BARE_LISTEN.test("s.listen(0, r)") && BARE_LISTEN.test("s.listen(0, () => r())") && !BARE_LISTEN.test('s.listen(0, "127.0.0.1", r)') && !BARE_LISTEN.test('"app.listen(0, \\"127.0.0.1\\");"'), "control: a bare port-0 bind is seen and a host-bound one is not");

// Two suites that bind the same literal port collide when their lanes run
// side by side (a local full run starts every lane at once): the second
// bind fails with EADDRINUSE, or a client of the second suite reaches the
// first suite's server (test-settle-preference's stub on 3971 met
// test-supported-guard's server on 3971). A literal port below 32768 is
// allowed above, but only one suite may bind it; the rest bind port 0
// (a stub: listen(0, "127.0.0.1") and read address().port; the server:
// bootServer). The package suites are read too, since a local run starts them
// beside these.
const PORT_ID = String.raw`(?<![A-Za-z0-9_.])(?:[A-Z0-9]+_)?PORT\d*`;
const boundLiterals = (text) => {
  // Comment lines name ports in usage notes (PORT=3000 node src/server.js); they bind nothing.
  const src = text.split("\n").filter((l) => !/^\s*(?:\/\/|\*)/.test(l)).join("\n");
  const out = new Set();
  const add = (n) => { const v = Number(n); if (v >= 1024 && v < 32768) out.add(v); };
  // A listen() inside a quoted string is a snippet the suite reads, not a bind.
  const code = src.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
  for (const m of code.matchAll(/\.listen\(\s*(\d{4,5})\b/g)) add(m[1]);
  for (const m of code.matchAll(/\.listen\(\s*\{[^}]*\bport:\s*(\d{4,5})\b/g)) add(m[1]);
  for (const m of src.matchAll(new RegExp(`(?:\\b(?:const|let|var)\\s+|,\\s*)${PORT_ID}\\s*=\\s*(\\d{4,5})\\b`, "g"))) add(m[1]);
  for (const m of src.matchAll(new RegExp(`${PORT_ID}:\\s*(?:String\\()?["'\`]?(\\d{4,5})\\b`, "g"))) add(m[1]);
  // A local helper whose first parameter is the port: stub(3971), boot(3970, {...}).
  const takers = [...src.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(\s*port\b|\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(\s*port\b/g)].map((m) => m[1] || m[2]);
  for (const name of new Set(takers)) for (const m of src.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\(\\s*(\\d{4,5})\\b`, "g"))) add(m[1]);
  return out;
};
{
  const ROOT = join(DIR, "..");
  const suites = files.map((f) => ["scripts/" + f, join(DIR, f)]);
  const walk = (rel) => {
    let ents; try { ents = readdirSync(join(ROOT, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r);
      else if (/(?:^test[\w.-]*|\.test)\.m?js$/.test(e.name)) suites.push([r, join(ROOT, r)]);
    }
  };
  for (const d of ["adapters", "client", "facilitator", "mcp", "openclaw", "services", "tollbooth", "workers"]) walk(d);
  // A literal that reads like a bind and is not one (the argument of a pure function under test).
  const NOT_A_BIND = new Set(["scripts/test-boot-server.js 3000"]);
  const holders = new Map();
  for (const [rel, abs] of suites) for (const port of boundLiterals(readFileSync(abs, "utf8"))) if (!NOT_A_BIND.has(`${rel} ${port}`)) holders.set(port, [...(holders.get(port) || []), rel]);
  const shared = [...holders].filter(([, fs]) => fs.length > 1).map(([port, fs]) => `${port}: ${fs.join(", ")}`);
  ok(suites.length > files.length, `the shared-port scan reads the package suites too (${suites.length - files.length} beside scripts/)`);
  ok(shared.length === 0, `no literal port is bound by two suites (bind port 0 instead)${shared.length ? `:\n  ${shared.join("\n  ")}` : ""}`);
  const seen = (src) => [...boundLiterals(src)].sort().join(",");
  ok(seen('function stubFacilitator(port, fee) {} await stubFacilitator(3971, A); const PORT = 3973, FAC_PORT = 3088; s.listen(3090); env = { PORT: String(3091) }; const boot = async (port) => 0; boot(3970);') === "3088,3090,3091,3970,3971,3973"
    && seen('s.listen(0, "127.0.0.1"); const REPORT = 3080; x.PORT = 3081; stub(3082); const PORT = Number(process.env.PORT) || 3083;\n// FREE_MODE=true PORT=3084 node src/server.js\nconst re = /PORT=3085 node/; t = "app.listen(3086);";') === "", "control: a literal bound through listen, a PORT name, a child's PORT or a port-taking helper is seen, and port 0, a REPORT name, a helper that takes no port, a comment, a pattern and a quoted snippet are not");
}

// A suite that reads a server at a fixed local address when TARGET_URL is
// unset (`process.env.TARGET_URL || "http://localhost:3000"`) reads whatever
// answers there: nothing on a developer's machine, so the suite fails for want
// of a server, or another lane's server in a local full run. Such a suite is
// given TARGET_URL on every line CI runs it with (its lane's own server, the
// port run-test-job.js rewrites), or it boots its own server on port 0 when
// TARGET_URL is unset (scripts/lib/target-or-boot.js). A fallback to port 0
// names no server and is not read. (test-third-party-reports and
// test-chain-namespace fell back to :3000 from a lane line with no TARGET_URL.)
const FIXED_FALLBACK = /(?:\|\||\?\?)\s*["'`]https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(?!0["'`/])\d+/;
const ciLinesOf = (wfLines, f) => wfLines.filter((l) => new RegExp(`\\bnode\\s+(?:--\\S+\\s+)*scripts/${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`).test(l));
const unaddressed = (wfLines, f) => ciLinesOf(wfLines, f).filter((l) => !/\bTARGET_URL=/.test(l));
{
  const wfLines = expandedDeployWorkflow().split("\n");
  const implicit = [];
  let fallbacks = 0;
  for (const f of files) {
    if (!FIXED_FALLBACK.test(readFileSync(join(DIR, f), "utf8"))) continue;
    fallbacks++;
    const bare = unaddressed(wfLines, f);
    if (bare.length) implicit.push(`${f}: ${bare.length} CI line(s) with no TARGET_URL (${bare[0].trim().slice(0, 80)})`);
  }
  ok(fallbacks >= 10, `the fixed-fallback scan sees the suites that read TARGET_URL (${fallbacks})`);
  ok(implicit.length === 0, `no suite falls back to a fixed local address on a CI line that gives it no TARGET_URL (give it TARGET_URL, or boot through targetOrBoot)${implicit.length ? `:\n  ${implicit.join("\n  ")}` : ""}`);
  ok(FIXED_FALLBACK.test('const T = process.env.TARGET_URL || "http://localhost:3000";') && FIXED_FALLBACK.test("const B = (process.env.TARGET_URL ?? 'http://127.0.0.1:3000').replace(x);")
    && !FIXED_FALLBACK.test('const base = srv?.url || "http://127.0.0.1:0";') && !FIXED_FALLBACK.test('const target = await targetOrBoot("x");'), "control: a fixed local fallback is seen, and a port-0 placeholder or a targetOrBoot read is not");
  const planted = ["    TARGET_URL=http://127.0.0.1:3000 t node scripts/test-a.js", "    t node scripts/test-b.js", "    t node scripts/test-b.json.js"];
  ok(unaddressed(planted, "test-a.js").length === 0 && unaddressed(planted, "test-b.js").length === 1 && ciLinesOf(planted, "test-b.js").length === 1, "control: a CI line with no TARGET_URL is seen, one with it is not, and a longer name is not the suite");
}

// The scan must be able to see an offender at all.
const planted = "const PORT = 40000 + Math.floor(Math.random() * 20000);";
ok(/Math\.random|process\.pid/.test(planted.match(/=\s*([^;\n]+)/)[1]), "control: a planted random port would be flagged");

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
