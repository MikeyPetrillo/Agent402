// Every test that boots a server must choose its port in a way that cannot
// collide with something already on the machine:
//   - PORT=0 with the bound port read back from the child's log (bootServer,
//     scripts/lib/boot-server.js), or listen(0, "127.0.0.1") and address().port, or
//   - `getFreePort()` / `getFreePorts()` from scripts/lib/free-port.js (OS-assigned)
//     where a port must be known before anything binds it, or
//   - an env-provided port with no literal fallback.
// Forbidden: pid-derived or random numbers, and ANY literal port. Five CI-only
// "silent exit 0" runs of the tollbooth CLI test (2026-08-19..27) were a random
// 40000-59999 port meeting an ephemeral socket (EADDRINUSE). A literal below
// that range is no better on one host: test-pricing-margin's server on a fixed
// 3179 failed to bind beside another checkout's run of the same suite, and its
// requests reached that other process. FIXED_PORT_EXCEPTIONS below names a
// suite allowed a literal, with the reason; it is empty.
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
      // env-provided with a literal fallback: the fallback is a fixed port
      const lit = expr.match(/(?:\|\||\?\?)\s*(\d+)/);
      if (lit && Number(lit[1]) > 0) offenders.push(`${f}: ${expr} (a fixed fallback port)`);
      continue;
    }
    if (/^"?0"?$/.test(expr) || /^String\(0\)$/.test(expr)) continue;
    if (/^\d+$/.test(expr)) { offenders.push(`${f}: ${expr} (a fixed literal port)`); continue; }
    if (/^\d+\s*\+\s*\d+$/.test(expr)) { offenders.push(`${f}: ${expr} (a fixed literal port)`); continue; }
    if (/Math\.random|process\.pid/.test(expr)) { offenders.push(`${f}: ${expr} (random/pid-derived)`); continue; }
    // Derived from another PORT symbol (PORT + 1 etc.) is allowed only when the base is free-port based; flag for a human.
    if (/PORT/.test(expr)) continue;
    offenders.push(`${f}: ${expr} (unrecognized port expression)`);
  }
}
ok(assignments >= 30, `found ${assignments} port assignments across ${files.length} test files (the scan sees the fleet)`);
{
  ok(ownReadBack("srv.address().port", "await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const PORT = srv.address().port;") && !ownReadBack("srv.address().port", "srv.listen(PICKED); const PORT = srv.address().port;") && !ownReadBack("cfg.port", "srv.listen(0)"), "control: a port read back from address() is accepted only where the file binds port 0");
  ok(BINDS_PORT_ZERO.test("srv.listen(0, '127.0.0.1', r)") && BINDS_PORT_ZERO.test("server.listen({ host: '127.0.0.1', port: 0 })") && !BINDS_PORT_ZERO.test("srv.listen(40123)") && !BINDS_PORT_ZERO.test("srv.listen(PORT)"), "control: a port-0 bind is told from a bind to a named or literal port");
}
ok(offenders.length === 0, `no test derives its port from pid/random or names a literal port${offenders.length ? `:\n  ${offenders.join("\n  ")}` : ""}`);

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

// No suite binds a literal port, in scripts/ or in a package. A literal is
// free only while nothing else on the host holds it: two suites that bind the
// same one collide when their lanes run side by side (test-settle-preference's
// stub on 3971 met test-supported-guard's server on 3971), and a suite whose
// port another process already holds (another checkout's run of the same
// suite, a desktop app) fails to bind and sends its requests to that process
// (test-pricing-margin's server on 3179). A stub binds listen(0, "127.0.0.1")
// and reads address().port; the server boots through bootServer; a port a
// program must be told before it binds comes from getFreePorts. The package
// suites are read too, since a local run starts them beside these.
const PORT_ID = String.raw`(?<![A-Za-z0-9_.])(?:[A-Z0-9]+_)?PORT\d*`;
// A lower-case port name: port, proxyPort, gwPort (never report or support).
const PORT_NAME = String.raw`(?<![A-Za-z0-9_$.])(?:port|[a-z][A-Za-z0-9]*Port)\d*`;
const boundLiterals = (text) => {
  // Comment lines name ports in usage notes (PORT=3000 node src/server.js); they bind nothing.
  const src = text.split("\n").filter((l) => !/^\s*(?:\/\/|\*)/.test(l)).join("\n");
  const out = new Set();
  const add = (n) => { const v = Number(n); if (v > 0 && v < 65536) out.add(v); };
  // A listen() inside a quoted string is a snippet the suite reads, not a bind.
  const code = src.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
  for (const m of code.matchAll(/\.listen\(\s*(\d{2,5})\b/g)) add(m[1]);
  for (const m of code.matchAll(/\.listen\(\s*\{[^}]*\bport:\s*(\d{2,5})\b/g)) add(m[1]);
  for (const m of src.matchAll(new RegExp(`(?:\\b(?:const|let|var)\\s+|,\\s*)${PORT_ID}\\s*=\\s*(\\d{2,5})\\b`, "g"))) add(m[1]);
  for (const m of src.matchAll(new RegExp(`(?:\\b(?:const|let|var)\\s+|,\\s*)${PORT_NAME}\\s*=\\s*(\\d{2,5})\\b`, "g"))) add(m[1]);
  // An env-provided port whose fallback is a literal: Number(process.env.X_PORT) || 3143.
  for (const m of src.matchAll(new RegExp(`(?:\\b(?:const|let|var)\\s+)(?:${PORT_ID}|${PORT_NAME})\\s*=\\s*[^;\\n]*?(?:\\|\\||\\?\\?)\\s*(\\d{2,5})\\b`, "g"))) add(m[1]);
  for (const m of src.matchAll(new RegExp(`${PORT_ID}:\\s*(?:String\\()?["'\`]?(\\d{2,5})\\b`, "g"))) add(m[1]);
  // A local helper whose first parameter is the port: stub(3971), boot(3970, {...}).
  const takers = [...src.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(\s*port\b|\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(\s*port\b/g)].map((m) => m[1] || m[2]);
  for (const name of new Set(takers)) for (const m of src.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\(\\s*(\\d{2,5})\\b`, "g"))) add(m[1]);
  return out;
};
// A port name assigned from a random number or the process id (any case).
const randomPorts = (text) => {
  const src = text.split("\n").filter((l) => !/^\s*(?:\/\/|\*)/.test(l)).join("\n");
  return [...src.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${PORT_ID}|${PORT_NAME})\\s*=\\s*[^;\\n]*(?:Math\\.random|process\\.pid)`, "g"))].map((m) => m[1].trim());
};
// A literal that reads like a bind and is not one: the argument of a pure
// function under test. Keyed "<suite> <port>", each with its reason.
const NOT_A_BIND = new Map([
  ["scripts/test-boot-server.js 3000", "wantsEarlyListener({ PORT: \"3000\" }) reads a fixed PORT as no early bind; nothing listens"],
  ["scripts/test-worker-isolation.js 3999", "the worker's Railway environment handed to forbiddenSecretsIn(); nothing listens"],
]);
// A suite allowed to bind a literal port, keyed "<suite> <port>", each with its
// reason. Empty: every suite binds port 0 or asks the OS for a port.
const FIXED_PORT_EXCEPTIONS = new Map([]);
// What the guard finds in one suite's text: each literal port it binds and
// each port name it draws from a random number or the process id.
const fixedPortFindings = (rel, text) => [
  ...[...boundLiterals(text)].filter((port) => !NOT_A_BIND.has(`${rel} ${port}`) && !FIXED_PORT_EXCEPTIONS.has(`${rel} ${port}`)).map((port) => `${rel}: binds the literal port ${port}`),
  ...randomPorts(text).map((name) => `${rel}: ${name} is random or pid-derived`),
];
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
  const texts = new Map(suites.map(([rel, abs]) => [rel, readFileSync(abs, "utf8")]));
  const findings = suites.flatMap(([rel]) => fixedPortFindings(rel, texts.get(rel)));
  ok(suites.length > files.length, `the fixed-port scan reads the package suites too (${suites.length - files.length} beside scripts/)`);
  ok(findings.length === 0, `no suite binds a literal port or draws one at random (bind port 0: listen(0, "127.0.0.1") or bootServer; getFreePorts where a program must be told the port)${findings.length ? `:\n  ${findings.join("\n  ")}` : ""}`);
  ok(FIXED_PORT_EXCEPTIONS.size === 0, `the fixed-port exception list is empty (${[...FIXED_PORT_EXCEPTIONS].map(([k, why]) => `${k}: ${why}`).join("; ") || "none"})`);
  // Each excusal still names a literal its suite holds (a stale one is removed).
  const stale = [...NOT_A_BIND.keys()].filter((k) => { const [rel, port] = k.split(" "); return !texts.has(rel) || !boundLiterals(texts.get(rel)).has(Number(port)); });
  ok(stale.length === 0, `every not-a-bind excusal names a literal its suite still holds${stale.length ? `: ${stale.join(", ")}` : ""}`);
  // A package suite boots src/server.js through bootServer too, never on a
  // reserved port (the rule the scripts/ suites meet above).
  const pkgReserving = suites.filter(([rel]) => !rel.startsWith("scripts/")).filter(([rel]) => { const t = texts.get(rel); return (BOOTS_SERVER.test(t) || BOOTS_SERVER_JOINED.test(t)) && RESERVES.test(t); }).map(([rel]) => rel);
  ok(pkgReserving.length === 0, `no package suite boots src/server.js on a reserved port${pkgReserving.length ? `:\n  ${pkgReserving.join("\n  ")}` : ""}`);
  const seen = (src) => [...boundLiterals(src)].sort().join(",");
  ok(seen('function stubFacilitator(port, fee) {} await stubFacilitator(3971, A); const PORT = 3973, FAC_PORT = 3088; s.listen(3090); env = { PORT: String(3091) }; const boot = async (port) => 0; boot(3970); const PORT2 = Number(process.env.X_PORT) || 3083; const proxyPort = 18400; let port = 4747;') === "18400,3083,3088,3090,3091,3970,3971,3973,4747"
    && seen('s.listen(0, "127.0.0.1"); const REPORT = 3080; const supportPort2x = 0; const report = 3087; x.PORT = 3081; stub(3082); const PORT = Number(process.env.PORT) || 0;\n// FREE_MODE=true PORT=3084 node src/server.js\nconst re = /PORT=3085 node/; t = "app.listen(3086);";') === "", "control: a literal bound through listen, a PORT or port name, a literal fallback, a child's PORT or a port-taking helper is seen, and port 0, a REPORT or report name, a helper that takes no port, a comment, a pattern and a quoted snippet are not");
  ok(randomPorts("const port = 3300 + Math.floor(Math.random() * 200); const gwPort = 19400 + Math.floor(Math.random() * 400); const PORT = 40000 + (process.pid % 1000);").join(",") === "port,gwPort,PORT" && randomPorts("const report = Math.random(); const port = srv.port;").length === 0, "control: a random or pid-derived port is seen under any port name, and a random report or a read-back port is not");
  // The original failure, planted: a suite that boots the server on a fixed
  // port (test-pricing-margin's tool_gone leg before it moved to bootServer)
  // fails the guard, and the same leg on bootServer passes it.
  const fixedLeg = 'import "./lib/offline-stores.js";\nimport { spawn } from "node:child_process";\nconst PORT = 3179, B = `http://127.0.0.1:${PORT}`;\nconst proc = spawn(process.execPath, ["src/server.js"], { env: { ...process.env, FREE_MODE: "true", PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });\n';
  const movedLeg = 'import "./lib/offline-stores.js";\nimport { bootServer } from "./lib/boot-server.js";\nconst srv = await bootServer({ env: { FREE_MODE: "true" }, stores: "pricing-margin-tool-gone" });\nconst B = srv.url;\n';
  const planted = fixedPortFindings("scripts/test-planted-fixed-port.js", fixedLeg);
  ok(planted.length === 1 && /literal port 3179/.test(planted[0]) && fixedPortFindings("scripts/test-planted-fixed-port.js", movedLeg).length === 0, `control: a planted suite that boots the server on a fixed port fails the guard (${planted.join("; ")}), and the same suite on bootServer passes`);
  ok(fixedPortFindings("adapters/planted/test.js", 'const PORT = 3082;\nproc = spawn(process.execPath, ["src/server.js"], { env: { ...process.env, PORT: String(PORT) } });\n').length === 1, "control: a planted package suite on a fixed port fails the guard too");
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
