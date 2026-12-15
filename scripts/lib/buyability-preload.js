// Preload for scripts/test-every-route-buyable.js (never loaded in production).
//
//   node --import ./scripts/lib/buyability-preload.js src/server.js
//
// The server under test is offline: every name lookup and every socket to a
// host that is not loopback is refused (scripts/offline-egress-preload.js),
// and fetch is held to loopback with the model aggregator, the embeddings
// host and the card processor answered by the suite's local stubs
// (scripts/lib/paid-wires-preload.js). It refuses to load unless
// BUYABILITY_TEST=1, so it can never ride a real boot.
//
// A route's handler still runs for every paid call. A handler that cannot
// answer offline is answered by its own published example instead, and only
// then: each catalog handler runs inside a scope that records every outbound
// attempt the preloads refused (a fetch, a name lookup, a socket), and when
// the handler throws after one, or throws a 5xx (an upstream or key this
// offline boot does not have, a pacer with no room), its answer is the tool's
// published `discovery.output.example` (what /openapi.json and the tool page
// show). A handler that refuses its input (a 4xx with no refused attempt)
// fails the call as it would in production: that is a published example or a
// keep-alive input a buyer cannot buy. Every gate, settlement, receipt, job
// and replay store around the handler runs as it does in production.
//
// The stand-ins are counted per slug; GET /__buyability/stand-ins on the
// server's own port answers them (loopback only, this process only).
import "../offline-egress-preload.js";
import "./paid-wires-preload.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { registerHooks } from "node:module";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import dns from "node:dns";
import net from "node:net";
import http from "node:http";
import { isMainThread } from "node:worker_threads";

// A worker thread the server starts carries the same --import flag with a
// stripped environment (threadEnv): it is still inside the test and keeps the
// offline preloads; only the main thread is held to the switch.
if (isMainThread && process.env.BUYABILITY_TEST !== "1") throw new Error("buyability preload: refusing to load outside its test (set BUYABILITY_TEST=1)");

const SERVER_URL = pathToFileURL(join(process.cwd(), "src") + sep + "server.js").href;
// The catalog is read once the server module has evaluated: one statement is
// appended to its text (no line moves), handing this preload the live map.
registerHooks({
  load(url, context, nextLoad) {
    const r = nextLoad(url, context);
    if (url !== SERVER_URL || r.format !== "module" || r.source == null) return r;
    const text = typeof r.source === "string" ? r.source : Buffer.from(r.source).toString("utf8");
    return { ...r, source: `${text}\n;globalThis.__buyabilityCatalog?.(CATALOG);\n` };
  },
});

const scope = new AsyncLocalStorage();
const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\]|::1|0\.0\.0\.0|::ffff:127\.0\.0\.1)$/i;
const stubbed = new Set(["openrouter.ai", "api.openai.com", "api.stripe.com", ...String(process.env.UPSTREAM_STUB_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)]);
const note = (host) => {
  const h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!h || LOCAL.test(h) || stubbed.has(h) || h.endsWith(".openrouter.ai")) return;
  // Every enclosing scope hears it: a bundle or pack whose leg was refused
  // (and stood in) was itself unable to answer offline.
  for (let s = scope.getStore(); s; s = s.parent) s.refused.add(h);
};

const innerFetch = globalThis.fetch;
globalThis.fetch = function buyabilityFetch(input, init) {
  try { note(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || String(input)).hostname); } catch { /* not a URL */ }
  return innerFetch.call(this, input, init);
};
for (const fn of ["lookup", "resolve", "resolve4", "resolve6", "resolveMx", "resolveTxt", "resolveCname", "resolveNs", "resolveSoa", "resolveCaa", "resolveSrv", "resolveAny"]) {
  const wrap = (orig) => function (host, ...a) { note(host); return orig.call(this, host, ...a); };
  if (typeof dns[fn] === "function") dns[fn] = wrap(dns[fn]);
  if (dns.promises && typeof dns.promises[fn] === "function") dns.promises[fn] = wrap(dns.promises[fn]);
  if (typeof dns.Resolver?.prototype?.[fn] === "function") dns.Resolver.prototype[fn] = wrap(dns.Resolver.prototype[fn]);
  if (typeof dns.promises?.Resolver?.prototype?.[fn] === "function") dns.promises.Resolver.prototype[fn] = wrap(dns.promises.Resolver.prototype[fn]);
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) {
  let o = a[0];
  if (Array.isArray(o)) o = o[0];
  if (o && typeof o === "object" && !o.path) note(o.host ?? o.hostname);
  else if (typeof o === "number" && typeof a[1] === "string") note(a[1]);
  return connect.apply(this, a);
};

const standIns = new Map(); // slug -> { count, hosts: Set }
// The URL guard's own verdict that a name did not resolve
// (src/tools/fetch-guard.js): offline, no public name resolves, and the guard
// keeps a verdict a few seconds, so a call inside that window is refused with
// no lookup of its own to record. Read once the server has loaded it.
let unresolved = null;
const guardVerdictOf = async () => {
  if (unresolved === null) {
    try { unresolved = (await import(pathToFileURL(join(process.cwd(), "src", "tools", "fetch-guard.js")).href)).UNRESOLVED_OR_PRIVATE || ""; } catch { unresolved = ""; }
  }
  return unresolved;
};
const isGuardVerdict = (message) => !!unresolved && String(message || "").startsWith(unresolved);
const exampleOf = (def) => {
  const ex = def?.discovery?.output?.example;
  return ex !== undefined && ex !== null ? ex : undefined;
};
let liveCatalog = null;
const noteStandIn = (slug, hosts) => {
  const row = standIns.get(slug) || { count: 0, hosts: new Set() };
  row.count++;
  for (const h of hosts) row.hosts.add(h);
  standIns.set(slug, row);
};
globalThis.__buyabilityCatalog = (catalog) => {
  liveCatalog = catalog;
  void guardVerdictOf();
  for (const def of Object.values(catalog || {})) {
    if (!def || typeof def.handler !== "function" || def.__buyabilityWrapped) continue;
    const real = def.handler;
    def.handler = async function buyabilityHandler(input, req) {
      const outer = scope.getStore();
      if (outer) outer.viaCatalog = true;
      const s = { refused: new Set(), parent: outer };
      try {
        return await scope.run(s, () => real.call(this, input, req));
      } catch (e) {
        const example = exampleOf(def);
        const status = Number(e?.statusCode ?? e?.status);
        const inputRefusal = status >= 400 && status < 500;
        // A bundle or pack whose leg was answered by its example (a refused
        // read, an upstream this boot lacks) may refuse what that example
        // carries: it was itself unable to answer offline.
        await guardVerdictOf();
        if (isGuardVerdict(e?.message)) s.refused.add("(a name the URL guard did not resolve)");
        if (example === undefined || (inputRefusal && !s.refused.size && !s.innerStandIn)) throw e;
        for (let p = outer; p; p = p.parent) p.innerStandIn = true;
        noteStandIn(def.slug, s.refused);
        return structuredClone(example);
      }
    };
    def.__buyabilityWrapped = true;
  }
};

// The stand-in counts, on the server's own port, for the suite.
const realEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function buyabilityEmit(event, req, res) {
  if (event === "request" && req?.url === "/__buyability/stand-ins" && LOCAL.test(String(req.socket?.remoteAddress || "").replace(/^::ffff:/, ""))) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Object.fromEntries([...standIns].map(([k, v]) => [k, { count: v.count, hosts: [...v.hosts].sort() }]))));
    return true;
  }
  if (event !== "request" || !req || !res) return realEmit.call(this, event, req, res);
  // The bespoke content routes (extract, meta, render, screenshot, pdf) answer
  // from their own route function, not a catalog handler: the same rule is
  // applied to their error answer. A request whose route function answers 400
  // or above after a refused outbound attempt, outside any catalog handler, is
  // answered its tool's published example with 200 instead; every gate around
  // it (the paywall's settle on a 200 included) runs as it does in production.
  const s = { refused: new Set(), viaCatalog: false };
  Object.defineProperty(res, "json", {
    configurable: true,
    writable: true,
    value: function buyabilityJson(body) {
      const json = Object.getPrototypeOf(this).json;
      const status = this.statusCode;
      if (status >= 400 && isGuardVerdict(body?.error)) s.refused.add("(a name the URL guard did not resolve)");
      if (status >= 400 && status !== 402 && status !== 429 && s.refused.size && !s.viaCatalog && !s.stood) {
        let path = "";
        try { path = new URL(req.originalUrl || req.url, "http://x").pathname; } catch { /* unparsed */ }
        const def = liveCatalog?.[`${req.method} ${path}`];
        const example = exampleOf(def);
        if (example !== undefined) {
          s.stood = true;
          noteStandIn(def.slug, s.refused);
          this.statusCode = 200;
          return json.call(this, structuredClone(example));
        }
      }
      return json.call(this, body);
    },
  });
  return scope.run(s, () => realEmit.call(this, event, req, res));
};
