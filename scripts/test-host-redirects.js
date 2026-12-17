// src/host-redirects.js: the www twin and the platform hostname redirect on
// the Host header the request was sent with. A client's X-Forwarded-Host is
// never read, with trust proxy set as production sets it (one hop), so a
// forged one cannot make a page redirect (and an edge cache keep that redirect).
// Drives the real middleware in a throwaway Express app.
//
//   node scripts/test-host-redirects.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { request as httpRequest } from "node:http";
import { requestHostName, platformHostRedirect, wwwHostRedirect } from "../src/host-redirects.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const BASE = "https://agent402.tools";
const app = express();
app.set("trust proxy", 1);
app.use(platformHostRedirect(BASE));
app.use(wwwHostRedirect(BASE, "agent402.tools"));
app.all("/{*rest}", (req, res) => res.json({ served: true, hostname: req.hostname }));
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const PORT = server.address().port;

const send = (path, headers, method = "GET", body) => new Promise((resolve, reject) => {
  const r = httpRequest({ host: "127.0.0.1", port: PORT, path, method, headers }, (res) => {
    let text = ""; res.setEncoding("utf8"); res.on("data", (d) => { text += d; }); res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location, text }));
  });
  r.on("error", reject); if (body) r.write(body); r.end();
});

try {
  // The forged header: names the www twin or the platform host, sent to the apex.
  for (const xfh of ["www.agent402.tools", "WWW.AGENT402.TOOLS:443", "agent402-production.up.railway.app", "www.agent402.tools, agent402.tools"]) {
    const r = await send("/?q=1", { host: "agent402.tools", "x-forwarded-host": xfh });
    ok(r.status === 200 && JSON.parse(r.text).served === true, `a forged X-Forwarded-Host "${xfh}" on the apex changes nothing: served 200 (${r.status} ${r.location || ""})`);
  }
  // Express does read it (the reason this module decides on Host): the control that the forgery reached req.hostname.
  {
    const r = await send("/", { host: "agent402.tools", "x-forwarded-host": "www.agent402.tools" });
    ok(JSON.parse(r.text).hostname === "www.agent402.tools", "control: with trust proxy, req.hostname does read the forged header");
  }
  // Controls: the real hosts still redirect, with the method rule kept.
  {
    const r = await send("/press?x=1", { host: "www.agent402.tools" });
    ok(r.status === 301 && r.location === `${BASE}/press?x=1`, `the www twin (Host) still 301s to the apex (${r.status} ${r.location})`);
    const p = await send("/api/hash", { host: "www.agent402.tools:443", "content-type": "application/json" }, "POST", "{}");
    ok(p.status === 308 && p.location === `${BASE}/api/hash`, `a POST to the www twin is a 308, body kept (${p.status})`);
    const paid = await send("/api/hash", { host: "www.agent402.tools", "payment-signature": "x" }, "POST", "{}");
    ok(paid.status === 200, `a paid call to the www twin is answered where it was sent (${paid.status})`);
    const plat = await send("/x?y=2", { host: "agent402-production.up.railway.app" });
    ok(plat.status === 301 && plat.location === `${BASE}/x?y=2`, `the platform hostname (Host) still 301s to the apex (${plat.status} ${plat.location})`);
    const platPost = await send("/api/hash", { host: "agent402-production.up.railway.app", "x-forwarded-host": "agent402.tools" }, "POST", "{}");
    ok(platPost.status === 308, `the platform hostname redirects whatever X-Forwarded-Host says (${platPost.status})`);
    const apex = await send("/", { host: "agent402.tools" });
    ok(apex.status === 200, "control: the apex itself is served");
  }
  // requestHostName: lower case, no port, an IPv6 literal kept whole.
  ok(requestHostName({ headers: { host: "WWW.Agent402.tools:8443" } }) === "www.agent402.tools", "requestHostName drops the port and lower-cases");
  ok(requestHostName({ headers: { host: "[::1]:3000" } }) === "[::1]", "requestHostName keeps an IPv6 literal whole");
  ok(requestHostName({ headers: {} }) === "" && requestHostName({ headers: { host: ["a"] } }) === "" && requestHostName(null) === "", "requestHostName reads nothing from a missing or odd Host");
} finally {
  server.close();
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
