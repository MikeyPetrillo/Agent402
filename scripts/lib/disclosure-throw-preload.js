// Test preload for scripts/test-error-disclosure-sweep.js (loaded with
// `node --import`, beside scripts/lib/paid-wires-preload.js, which keeps every
// socket on loopback):
//
//   1. A handler that throws what a real fault throws. The hash tool's digest
//      (node:crypto createHash) throws, for a text holding one of the THROW
//      markers below, an Error whose message and stack carry what a
//      dependency's fault carries: this tree's absolute path, a package path
//      under node_modules with a dependency's name and version, a file URL, a
//      private network host with its port (a name, a unique-local IPv6 and a
//      shared-address-space address), a data store's connection URL with its
//      userinfo, a SQL statement and a setting's name. The tool itself is
//      unchanged for every other text.
//   2. Every name lookup fails at once (promise and callback forms, every
//      record type), so no answer depends on the machine's resolver and no
//      query leaves it.
import crypto from "node:crypto";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const [depName, depRange] = Object.entries(pkg.dependencies || {}).find(([, v]) => /\d+\.\d+\.\d+/.test(String(v))) || ["dep", "1.0.0"];
const depVersion = String(depRange).match(/\d+\.\d+\.\d+/)[0];
const depFile = join(ROOT, "node_modules", depName, "lib", "index.js");
// What each marker's fault says (the sweep imports nothing from here; it reads
// the same markers from its own copy).
const host = ["state-db", "railway", "internal"].join(".");
const FAULTS = {
  "THROW-FS": () => `ENOENT: no such file or directory, open '${join(ROOT, "data", "state.json")}'`,
  "THROW-DEP": () => `Cannot find module '${depFile}' (${depName}@${depVersion}) imported from file://${join(ROOT, "src", "server.js")}`,
  "THROW-NET": () => `connect ECONNREFUSED ${host}:5432 (STATE_DATABASE_URL)`,
  "THROW-SQL": () => `syntax error at or near "FROM" in SELECT payer, amount FROM sales WHERE payer = $1`,
  "THROW-URL": () => `Reached the max retries per request limit (which is 20) for ${["redis", "//default:disclosure-pw@cache"].join(":")}:6379 and ${["postgres", "//app:disclosure-pw@db"].join(":")}:5432/app`,
  "THROW-V6": () => `connect ECONNREFUSED fd12:3456:789a:1::5:6379`,
  "THROW-CGNAT": () => `connect ETIMEDOUT 100.64.12.7:5432`,
  "THROW-STACK": () => `TypeError: x is not a function\n    at handler (${join(ROOT, "src", "tools", "kit.js")}:212:7)\n    at ${depFile}:44:11\n    at node:internal/process/task_queues:95:5`,
};
const faultOf = (data) => {
  const s = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "";
  if (!s.includes("THROW-")) return null;
  for (const [mark, msg] of Object.entries(FAULTS)) if (s.includes(mark)) return msg();
  return null;
};

const realCreateHash = crypto.createHash;
crypto.createHash = function disclosureCreateHash(...args) {
  const h = realCreateHash.apply(this, args);
  const realUpdate = h.update;
  h.update = function disclosureUpdate(data, ...rest) {
    const msg = faultOf(data);
    if (msg) {
      const e = new Error(msg);
      e.stack = `Error: ${msg}\n    at Hash.update (${depFile}:10:3)\n    at handler (${join(ROOT, "src", "tools", "kit.js")}:220:30)`;
      throw e;
    }
    return realUpdate.call(this, data, ...rest);
  };
  return h;
};

// --- 2. name lookups -------------------------------------------------------
const LOCAL = new Set(["localhost", "127.0.0.1", "::1"]);
const refused = (host) => Object.assign(new Error(`queryA ENOTFOUND ${host}`), { code: "ENOTFOUND", hostname: String(host) });
const RESOLVE = Object.keys(dnsPromises).filter((k) => /^resolve/.test(k) || k === "reverse");
for (const k of RESOLVE) {
  if (typeof dnsPromises[k] === "function") dnsPromises[k] = (h) => Promise.reject(refused(h));
  if (typeof dnsPromises.Resolver?.prototype?.[k] === "function") dnsPromises.Resolver.prototype[k] = (h) => Promise.reject(refused(h));
  if (typeof dns[k] === "function") dns[k] = (h, ...a) => { const cb = a.pop(); process.nextTick(() => cb(refused(h))); };
  if (typeof dns.Resolver?.prototype?.[k] === "function") dns.Resolver.prototype[k] = (h, ...a) => { const cb = a.pop(); process.nextTick(() => cb(refused(h))); };
}
const realLookupP = dnsPromises.lookup;
dnsPromises.lookup = (h, ...a) => (LOCAL.has(String(h)) ? realLookupP(h, ...a) : Promise.reject(refused(h)));
const realLookup = dns.lookup;
dns.lookup = (h, ...a) => { if (LOCAL.has(String(h))) return realLookup(h, ...a); const cb = a.pop(); process.nextTick(() => cb(refused(h))); };
syncBuiltinESMExports();

// --- 3. the route table ------------------------------------------------------
// With DISCLOSURE_ROUTES_TOKEN set, GET /__disclosure-sweep/routes carrying it
// in X-Disclosure-Routes answers the app's own route table read from its
// router (scripts/lib/app-routes.js, the walk src/operator-routes.js makes),
// so the sweep drives every route the app registered without a list anyone
// keeps. Unset (every other run), nothing here is reachable.
const routesToken = String(process.env.DISCLOSURE_ROUTES_TOKEN || "");
if (routesToken.length >= 16) {
  const { default: express } = await import("express");
  const { appRoutesOf } = await import("./app-routes.js");
  const realHandle = express.application.handle;
  express.application.handle = function disclosureHandle(req, res, next) {
    if (req.url === "/__disclosure-sweep/routes" && req.headers["x-disclosure-routes"] === routesToken) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(appRoutesOf(this)));
      return;
    }
    return realHandle.call(this, req, res, next);
  };
}
