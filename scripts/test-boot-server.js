// scripts/lib/boot-server.js: a PORT=0 boot reads back the port the kernel
// assigned, two servers booted at once land on two ports and both answer, stop()
// ends the child, and a child that dies before listening rejects with its log
// tail instead of hanging until the deadline.
//
//   node scripts/test-boot-server.js
import "./lib/offline-stores.js";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createNetServer, connect } from "node:net";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const env = { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off" };

// A PORT=0 boot listens where its URL points, on 127.0.0.1 alone. A wildcard
// listener is dual-stack, and on macOS the kernel can give it a port another
// process holds on 127.0.0.1, which then takes every request to the URL (two
// full-suite boots waited 180 s on a port a desktop app held; the same hazard
// scripts/test-port-hygiene.js names for a test's own stubs). Read from
// outside: a wildcard listener also answers on the IPv6 loopback, a
// 127.0.0.1 one does not.
async function holdsLoopbackOnly(port) {
  const reached = await new Promise((resolve) => {
    const sock = connect({ host: "::1", port });
    sock.setTimeout(2000, () => { sock.destroy(); resolve(false); });
    sock.once("connect", () => { sock.destroy(); resolve(true); });
    sock.once("error", () => resolve(false));
  });
  return !reached;
}

const [a, b] = await Promise.all([bootServer({ env, stores: "boot-a" }), bootServer({ env, stores: "boot-b" })]);
try {
  ok(a.port > 0 && b.port > 0 && a.port !== b.port, "two concurrent boots read back two distinct kernel-assigned ports");
  ok(a.url === `http://127.0.0.1:${a.port}`, "url is built from the bound port");
  ok(await holdsLoopbackOnly(a.port) && await holdsLoopbackOnly(b.port), "each PORT=0 boot holds its port on 127.0.0.1, the address its URL names, not on the wildcard");
  const [ra, rb] = await Promise.all([fetch(`${a.url}/health`), fetch(`${b.url}/health`)]);
  ok(ra.status === 200 && rb.status === 200, "both servers answer /health");
  ok(/listening on :\d+/.test(a.log()) && !/listening on :0\b/.test(a.log()), "the listening line names the bound port, not 0");
  // A PORT=0 boot with no BASE_URL knows its own address from the start: no
  // surface prints the port it asked with.
  const surfaces = {};
  for (const path of ["/.well-known/x402", "/openapi.json", "/llms.txt", "/api/pricing", "/sitemap.xml", "/robots.txt", "/"]) surfaces[path] = await (await fetch(a.url + path)).text();
  const zero = Object.entries(surfaces).filter(([, text]) => /127\.0\.0\.1:0(?!\d)/.test(text)).map(([p]) => p);
  const manifest = JSON.parse(surfaces["/.well-known/x402"]);
  ok(zero.length === 0 && manifest.homepage === a.url && manifest.resources.length > 400 && manifest.resources.every((u) => u.startsWith(`${a.url}/`)) && surfaces["/sitemap.xml"].includes(`<loc>${a.url}/`), `every surface names the bound port (${zero.join(", ") || `homepage ${manifest.homepage}`})`);
  const other = JSON.parse(await (await fetch(`${b.url}/.well-known/x402`)).text());
  ok(other.homepage === b.url && other.homepage !== manifest.homepage, "and two boots name two addresses, each its own");
} finally {
  await Promise.all([a.stop(), b.stop()]);
}
ok(a.exited() !== null && b.exited() !== null, "stop() waits for the child to exit");
let refused = 0;
try { await fetch(`${a.url}/health`, { signal: AbortSignal.timeout(2000) }); } catch { refused++; }
ok(refused === 1, "nothing answers on the port after stop()");

// A boot given a BASE_URL keeps it (it listens once everything is mounted, as
// before), and a fixed PORT is listened on as asked.
{
  const c = await bootServer({ env: { ...env, BASE_URL: "http://named.test" }, stores: "boot-c" });
  try {
    const m = await (await fetch(`${c.url}/.well-known/x402`)).json();
    ok(m.homepage === "http://named.test" && c.port > 0, `a boot with a BASE_URL names that one (${m.homepage})`);
    ok(await holdsLoopbackOnly(c.port), "a PORT=0 boot with a BASE_URL holds its port on 127.0.0.1, not on the wildcard");
  } finally { await c.stop(); }
}
// The listener bound early (src/early-listener.js): which boots take it, what
// it answers before the app is attached, and that the app takes every request after.
{
  const { wantsEarlyListener, bindEarlyListener, adoptEarlyListener } = await import("../src/early-listener.js");
  ok(wantsEarlyListener({ PORT: "0" }) && wantsEarlyListener({ PORT: " 0 ", BASE_URL: " " }) && !wantsEarlyListener({ PORT: "0", BASE_URL: "http://x.test" }) && !wantsEarlyListener({ PORT: "3000" }) && !wantsEarlyListener({}) && !wantsEarlyListener({ PORT: "" }), "only a PORT=0 boot with no BASE_URL binds early");
  const server = await bindEarlyListener();
  try {
    const port = server.address().port;
    ok(server.address().address === "127.0.0.1", `the early listener binds 127.0.0.1 (${server.address().address})`);
    {
      // Control: the probe tells the two binds apart (a host with no IPv6
      // loopback fails here rather than passing every boot unread).
      const wild = createNetServer();
      await new Promise((r) => wild.listen(0, "::", r));
      const loop = createNetServer();
      await new Promise((r) => loop.listen(0, "127.0.0.1", r));
      ok(!await holdsLoopbackOnly(wild.address().port) && await holdsLoopbackOnly(loop.address().port), "control: the probe reads a wildcard listener as not loopback-only, and a 127.0.0.1 one as loopback-only");
      await Promise.all([wild, loop].map((x) => new Promise((r) => x.close(r))));
    }
    const before = await fetch(`http://127.0.0.1:${port}/health`);
    const body = await before.json();
    ok(port > 0 && before.status === 503 && before.headers.get("retry-after") === "1" && before.headers.get("x-content-type-options") === "nosniff" && Boolean(before.headers.get("strict-transport-security")) && Boolean(before.headers.get("referrer-policy")) && body.error === "starting", `before the app is attached a request is answered 503 with Retry-After and the always-on headers (${before.status})`);
    let called = 0;
    const adopted = adoptEarlyListener(server, (req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("app"); }, () => { called++; });
    ok(adopted === server && called === 0, "the listening callback runs on a later turn, once the caller holds the server");
    await new Promise((r) => setImmediate(r));
    const after = await fetch(`http://127.0.0.1:${port}/health`);
    ok(called === 1 && after.status === 200 && await after.text() === "app" && server.address().port === port && server.listenerCount("request") === 1, "after it the app answers every request on the same port");
  } finally { await new Promise((r) => { server.closeAllConnections?.(); server.close(r); }); }
}

// A child that exits before it listens rejects fast, with its log in the error.
const dir = mkdtempSync(join(tmpdir(), "a402-boot-crash-"));
const crash = join(dir, "crash.js");
writeFileSync(crash, 'console.error("boom: planted crash"); process.exit(3);\n');
const t0 = Date.now();
let err = null;
try { await bootServer({ entry: crash, stores: false, timeoutMs: 30_000 }); } catch (e) { err = e; }
ok(err && /exited before listening/.test(err.message) && /boom: planted crash/.test(err.message), "a child that dies before listening rejects with its log tail");
ok(Date.now() - t0 < 10_000, "the rejection comes from the exit, not the deadline");

// `unset` leaves a name the parent holds out of the child's environment, and
// never PORT; a name it does not list still arrives. The child prints what it
// sees, then exits, so the rejection carries its log.
{
  const peek = join(dir, "peek.js");
  writeFileSync(peek, 'console.log("seen " + JSON.stringify({ gone: process.env.BOOT_TEST_GONE ?? null, kept: process.env.BOOT_TEST_KEPT ?? null, port: process.env.PORT ?? null })); process.exit(4);\n');
  process.env.BOOT_TEST_GONE = "parent-value";
  process.env.BOOT_TEST_KEPT = "parent-kept";
  let seen = null;
  try { await bootServer({ entry: peek, stores: false, timeoutMs: 30_000, unset: ["BOOT_TEST_GONE", "PORT"] }); } catch (e) { seen = JSON.parse((/seen (\{.*\})/.exec(e.message) || [])[1] || "null"); }
  delete process.env.BOOT_TEST_GONE; delete process.env.BOOT_TEST_KEPT;
  ok(seen && seen.gone === null && seen.kept === "parent-kept" && seen.port === "0", `unset leaves a listed name out of the child's environment, keeps the rest, and never removes PORT (${JSON.stringify(seen)})`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
