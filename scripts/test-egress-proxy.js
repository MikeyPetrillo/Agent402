// F04 validating + pinning egress proxy. Chromium is launched through this
// proxy so it can't resolve/connect to a private, metadata, or
// *.railway.internal destination even under DNS rebinding — the proxy is the
// single resolver + connector and pins the validated IP. Offline: unit-tests the
// resolve/validate decision on IP literals (no DNS) and functionally proves the
// proxy REFUSES a CONNECT to a private/metadata target.
//
//   node scripts/test-egress-proxy.js
import http from "node:http";
import net from "node:net";
import { stubGuardResolver, stubGuardLookup, resolverError } from "./lib/guard-resolver-stub.js";
import { resolvePinned, startEgressProxy, parseConnectTarget } from "../worker/egress-proxy.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const blocked = async (host) => { try { await resolvePinned(host); return false; } catch { return true; } };

// --- 1. resolvePinned: IP-literal decisions (no DNS) --------------------------
{
  const pub = await resolvePinned("8.8.8.8");
  ok(pub.address === "8.8.8.8" && pub.family === 4, "a public IPv4 literal is allowed and pinned");
  ok(await blocked("127.0.0.1"), "loopback 127.0.0.1 is blocked");
  ok(await blocked("10.0.0.1"), "RFC1918 10.0.0.1 is blocked");
  ok(await blocked("192.168.1.1"), "RFC1918 192.168.1.1 is blocked");
  ok(await blocked("169.254.169.254"), "cloud metadata 169.254.169.254 is blocked");
  ok(await blocked("100.64.0.1"), "CGNAT 100.64.0.1 is blocked");
  ok(await blocked("::1"), "IPv6 loopback ::1 is blocked");
  ok(await blocked("fd00::1"), "IPv6 ULA fd00::1 (the *.railway.internal class) is blocked");
  ok(await blocked("fe80::1"), "IPv6 link-local fe80::1 is blocked");
}

// --- 1b. resolvePinned: names go through the fetch guard's resolver ----------
// (c-ares, every A and AAAA answer checked, the OS resolver only when the name
// server refuses a query at once), so the browser's egress refuses exactly the
// hosts the fetch path refuses. Stubbed: nothing leaves the process.
{
  const A = { "pub.egress.test": ["93.184.215.14"], "mixed.egress.test": ["93.184.215.14"], "refused.egress.test": null };
  const AAAA = { "mixed.egress.test": ["fd00::1"] };
  let lookups = 0;
  const restoreResolver = stubGuardResolver((h, family) => {
    if (h === "refused.egress.test" || h === "refused-priv.egress.test") return Promise.reject(resolverError("EREFUSED", h));
    if (h === "servfail.egress.test") return Promise.reject(resolverError("ESERVFAIL", h));
    const list = (family === 4 ? A : AAAA)[h];
    return list ? list : Promise.reject(resolverError(family === 4 && !(h in A) ? "ENOTFOUND" : "ENODATA", h));
  });
  // The OS resolver gives a private answer for every name: a proxy that asked
  // it first (getaddrinfo) would refuse the public name and pin the private one.
  const restoreLookup = stubGuardLookup((h) => { lookups++; return h === "refused.egress.test" ? [{ address: "93.184.215.15", family: 4 }] : [{ address: "10.0.0.9", family: 4 }]; });
  const pinned = await resolvePinned("pub.egress.test").catch((e) => e);
  ok(pinned?.address === "93.184.215.14" && pinned.family === 4 && lookups === 0, `a public name is pinned to the guard resolver's answer with no OS lookup (${JSON.stringify(pinned)}, ${lookups} lookups)`);
  ok(await blocked("mixed.egress.test"), "a public A beside a private AAAA is refused (every answer checked)");
  ok(await blocked("nothere.egress.test"), "a name that does not resolve is refused");
  ok(await blocked("servfail.egress.test") && lookups === 0, "a SERVFAIL is refused with no OS lookup");
  ok(await blocked("internal-db"), "a single-label name is refused before any lookup");
  const viaOs = await resolvePinned("refused.egress.test").catch((e) => e);
  ok(viaOs?.address === "93.184.215.15" && lookups === 1, `a REFUSED query takes the OS resolver once (${JSON.stringify(viaOs)})`);
  ok(await blocked("refused-priv.egress.test"), "the OS resolver's private answer is refused");
  restoreLookup(); restoreResolver();
}

// --- 2. Functional: the proxy refuses a CONNECT to a private/metadata target --
{
  const proxy = await startEgressProxy();
  const connectResult = (target) => new Promise((resolve) => {
    const s = net.connect(proxy.port, "127.0.0.1", () => {
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    let buf = "";
    s.on("data", (d) => { buf += d; if (buf.includes("\r\n\r\n") || buf.length > 200) { resolve(buf.split("\r\n")[0]); s.destroy(); } });
    s.on("error", () => resolve("ERROR"));
    setTimeout(() => { resolve(buf.split("\r\n")[0] || "TIMEOUT"); try { s.destroy(); } catch { /* */ } }, 4000);
  });

  ok(/403/.test(await connectResult("127.0.0.1:80")), "CONNECT to loopback is refused (403)");
  ok(/403/.test(await connectResult("10.0.0.1:5432")), "CONNECT to an RFC1918 host (e.g. an internal DB) is refused (403)");
  ok(/403/.test(await connectResult("169.254.169.254:80")), "CONNECT to the metadata endpoint is refused (403)");
  ok(/403/.test(await connectResult("[::1]:443")) && /403/.test(await connectResult("[fd00::1]:443")), "CONNECT to a bracketed private IPv6 literal is refused (403)");
  await proxy.close();
}

// --- 3. Any port reaches a public address; no port reaches an internal one ---
// The proxy carries what the fetch tools carry: any port, under the same
// address checks. A loopback fixture on a nonstandard port stands in for a
// public host (the test resolver answers its name, as the render suites do);
// through the real resolver the same fixture, and every internal address on
// every port, is refused.
{
  const t = (x) => JSON.stringify(parseConnectTarget(x));
  ok(t("a.example:8443") === '{"host":"a.example","port":8443}' && t("[2606:4700::1]:8080") === '{"host":"2606:4700::1","port":8080}' && t("a.example") === '{"host":"a.example","port":443}', "parseConnectTarget reads host:port, [v6]:port and a bare host (port 443)");
  ok(["a.example:", "a.example:0", "a.example:65536", "a:b:443", "[::1:443", "a.example:44x", ""].every((x) => parseConnectTarget(x) === null), "parseConnectTarget refuses a malformed target");
  const page = "<html><body>PUBLIC PAGE ON A NONSTANDARD PORT</body></html>";
  const fixture = http.createServer((_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(page); });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const fport = fixture.address().port;
  const raw = (proxy, line, host) => new Promise((done) => {
    const s = net.connect(proxy.port, "127.0.0.1", () => s.write(line));
    let buf = "";
    let tunneled = false;
    s.on("data", (d) => {
      buf += d;
      // Once a tunnel is up, ask the fixture for its page through it.
      if (!tunneled && /^HTTP\/1\.1 200/.test(buf) && buf.includes("\r\n\r\n") && line.startsWith("CONNECT")) { tunneled = true; buf = ""; s.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`); }
    });
    s.on("end", () => done(buf));
    s.on("error", () => done(buf || "ERROR"));
    setTimeout(() => { done(buf || "TIMEOUT"); try { s.destroy(); } catch { /* */ } }, 4000);
  });
  const publicName = "public-site.example";
  const resolve = async (h) => { if (h === publicName) return { address: "127.0.0.1", family: 4 }; throw new Error("unknown"); };
  const open = await startEgressProxy({ resolve });
  const viaTunnel = await raw(open, `CONNECT ${publicName}:${fport} HTTP/1.1\r\nHost: ${publicName}:${fport}\r\n\r\n`, `${publicName}:${fport}`);
  ok(viaTunnel.includes("PUBLIC PAGE ON A NONSTANDARD PORT"), `a CONNECT to a public address on a nonstandard port is allowed and carries the page (${viaTunnel.split("\r\n")[0] || viaTunnel})`);
  const viaHttp = await raw(open, `GET http://${publicName}:${fport}/ HTTP/1.1\r\nHost: ${publicName}:${fport}\r\nConnection: close\r\n\r\n`);
  ok(/^HTTP\/1\.1 200/.test(viaHttp) && viaHttp.includes("PUBLIC PAGE ON A NONSTANDARD PORT"), `a plain HTTP page at a public address on a nonstandard port is allowed (${viaHttp.split("\r\n")[0]})`);
  await open.close();
  // Other ports go on to the address check like 443 does (the resolver here
  // records the ask and refuses it, so nothing on this machine is dialed).
  const asked = [];
  const recording = await startEgressProxy({ resolve: async (h) => { asked.push(h); throw new Error("test: stop before connect"); } });
  for (const port of [22, 25, 6379, 8443, 443]) {
    asked.length = 0;
    await raw(recording, `CONNECT checked.example:${port} HTTP/1.1\r\nHost: checked.example:${port}\r\n\r\n`);
    ok(asked.length === 1 && asked[0] === "checked.example", `port ${port} is decided by the address check alone (${asked.length} lookup)`);
  }
  await recording.close();
  // Control: the real resolver refuses every internal address on every port,
  // the fixture's own address and port included, and never connects.
  const restoreResolver = stubGuardResolver((h, family) => (h === "internal.egress.test" ? (family === 4 ? ["10.1.2.3"] : ["fd00::9"]) : Promise.reject(resolverError("ENOTFOUND", h))));
  const strict = await startEgressProxy();
  let hitsBefore = 0;
  fixture.on("request", () => { hitsBefore++; });
  for (const target of [`127.0.0.1:${fport}`, "127.0.0.1:443", "10.0.0.1:22", "192.168.1.1:8080", "169.254.169.254:80", "100.100.100.200:8443", "[::1]:6379", "[fd00::1]:443", "[::ffff:127.0.0.1]:2222", "internal.egress.test:9000", "localhost:3000"]) {
    const got = await raw(strict, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    ok(/^HTTP\/1\.1 403/.test(got) && got.includes("blocked by the egress policy"), `control: CONNECT ${target.replace(String(fport), "<fixture>")} is refused (${got.split("\r\n")[0]})`);
  }
  const plain = await raw(strict, `GET http://127.0.0.1:${fport}/ HTTP/1.1\r\nHost: 127.0.0.1:${fport}\r\nConnection: close\r\n\r\n`);
  ok(!plain.includes("PUBLIC PAGE") && hitsBefore === 0, `control: a plain HTTP request to the internal fixture is refused and never reaches it (${plain.split("\r\n")[0]})`);
  await strict.close();
  restoreResolver();
  fixture.close();
}

// --- 4. A host with only IPv6 addresses is pinned to its checked AAAA ---------
{
  const restoreResolver = stubGuardResolver((h, family) => {
    if (h === "v6only.egress.test") return family === 6 ? ["2606:2800:21f:cb07:6820:80da:af6b:8b2c"] : Promise.reject(resolverError("ENODATA", h));
    if (h === "v6priv.egress.test") return family === 6 ? ["fd00::5"] : Promise.reject(resolverError("ENODATA", h));
    return Promise.reject(resolverError("ENOTFOUND", h));
  });
  const p6 = await resolvePinned("v6only.egress.test").catch((e) => e);
  ok(p6?.family === 6 && p6.address === "2606:2800:21f:cb07:6820:80da:af6b:8b2c", `an IPv6-only name is pinned to its AAAA (${JSON.stringify(p6)})`);
  ok(await blocked("v6priv.egress.test"), "an IPv6-only name with a private AAAA is refused");
  ok(await blocked("2001:4:112::1") && await blocked("192.175.48.6"), "the AS112 blocks are refused as literals");
  restoreResolver();
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
