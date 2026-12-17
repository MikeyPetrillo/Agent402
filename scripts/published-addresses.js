#!/usr/bin/env node
// Published-address check: every address this server publishes for a person
// or an agent to open, opened the way that reader opens it.
//
//   TARGET_URL=http://127.0.0.1:3000 node scripts/published-addresses.js
//   TARGET_URL=https://agent402.tools node scripts/published-addresses.js   (by hand)
//
// test-link-integrity.js reads the sitemap and crawls the site's own pages for
// broken links. This check reads the other doors: an address can be published
// without being in the sitemap (the AWS listing's endpoint was registered with
// AWS and answered a browser 405 while every sitemap check passed). It collects:
//   - every <loc> in /sitemap.xml;
//   - every same-host link in /llms.txt and /llms-full.txt;
//   - /openapi.json: each server URL, and each GET path with no path template;
//   - the /.well-known documents (every /.well-known path the source names) and
//     every same-host URL those documents name;
//   - the AWS gate: /aws (the registered endpoint), /aws/start, /aws/openapi.json,
//     the JWKS, every link on /aws/start, and the GET operations of its document;
//   - the referral copies (/ref/<slug>, REFERRAL_SLUGS when the caller names
//     them) and the setup address their 402 names;
//   - /mcp as a browser opens it, and as a client reads it (JSON);
//   - the links on /, /docs and /how-to-pay.
// A page (anything not a document) is opened as a browser: GET, Accept
// text/html. A document is opened with its documented type (JSON, text, XML).
// Same-host redirects are followed (each hop is a request); an off-host
// redirect ends the address. A 4xx or 5xx fails unless one rule below names it
// as the address's documented answer (ALLOWED, each with its reason). External
// addresses are opened only against a non-loopback target (CI has no egress).
//
// Pacing: against loopback, 8 at a time and up to LOCAL_MAX_REQUESTS. Against
// any other host (production), one at a time, at most PROD_RATE_PER_SECOND
// requests a second and at most PROD_MAX_REQUESTS in all, every request
// counted (collection reads, redirect hops and the one retry a 429 gets); the
// budget can be lowered (PUBLISHED_MAX_REQUESTS), never raised. A run that
// reaches its budget before every address was opened fails and says so.
//
// Output: one line per failure, then one summary line. Exit 1 on any failure.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { referralSlugsOf } from "../src/referral-slugs.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PROD_RATE_PER_SECOND = 2;
export const PROD_MAX_REQUESTS = 2600;
export const LOCAL_MAX_REQUESTS = 20_000;
const LOCAL_CONCURRENCY = 8;
// The AWS gate quotes 60 unpaid requests a minute per client by default: its
// and the referral copies' quotes are spaced under that against production.
const SLOW_GAP_MS = 1500;
const isMetered = (path) => /^\/(?:aws|ref)\/[^/]+$/.test(String(path).split("?")[0]) || String(path).split("?")[0] === "/aws";
const TIMEOUT_MS = 30_000;

/** Every /.well-known path the source names (a literal "/.well-known/<name>"). */
export function wellKnownPathsInSource(root = ROOT) {
  const out = new Set();
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== "generated") walk(p); continue; }
      if (!name.endsWith(".js")) continue;
      for (const m of readFileSync(p, "utf8").matchAll(/["'`](\/\.well-known\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)["'`]/g)) out.add(m[1]);
    }
  };
  walk(join(root, "src"));
  return [...out].sort();
}

const isLoopback = (host) => /^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?$/i.test(host);
const DOC_EXT = /\.(?:json|txt|xml|md|yaml|yml|jsonl)$/i;
/** How a reader opens a path: "page" (a browser) or the document type. */
export function kindOf(path) {
  const p = String(path).split("?")[0];
  if (/\.json$|^\/\.well-known\/|^\/api\/|^\/v1\/|^\/aws\/(?!start$)[a-z0-9-]+$|^\/ref\//i.test(p) && !/\.(?:txt|xml)$/i.test(p)) return "json";
  if (/\.xml$/i.test(p)) return "xml";
  if (DOC_EXT.test(p)) return "text";
  return "page";
}
const ACCEPT = { page: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", json: "application/json", text: "text/plain, text/markdown;q=0.9, */*;q=0.5", xml: "application/xml, text/xml;q=0.9" };

// The answers that are an address's documented answer, by rule. Each names why.
export const ALLOWED = Object.freeze([
  {
    rule: "paid-route",
    reason: "a paid route answers an unpaid request 402 with its payment challenge: that is how an agent learns the price",
    test: ({ status, headers, json }) => status === 402 && (headers.has("payment-required") || /^\s*(?:Payment|L402)\b/i.test(headers.get("www-authenticate") || "") || (Number.isInteger(json?.x402Version) && Array.isArray(json?.accepts) && json.accepts.length > 0)),
  },
  {
    rule: "switch-off-document",
    reason: "a /.well-known document the source can serve exists only while its switch is on; one no published surface names and that answers 404 is a switch that is off (a named one must answer)",
    test: ({ status, source, named }) => status === 404 && source === "well-known-source" && !named,
  },
  {
    rule: "stateless-mcp-get",
    reason: "an MCP endpoint takes POST JSON-RPC; a client's GET (no session, no event stream) is answered 405 with Allow: POST and a JSON-RPC error, as the transport specifies; a browser's GET of the same address is opened as a page and must not fail",
    test: ({ status, kind, headers, json }) => status === 405 && kind === "json" && /\bPOST\b/.test(headers.get("allow") || "") && json?.jsonrpc === "2.0",
  },
  {
    rule: "bare-request-refusal",
    reason: "an API address a document names, opened with no input or credential, answers a JSON refusal saying what it needs; it is admitted only when its error differs from the server's own answer for a path that does not exist under the same prefix and method (a live control), so a missing route is never admitted, and never for a page",
    test: ({ status, kind, json, control, fromDocument }) => fromDocument && kind === "json" && [400, 401, 404, 405, 422].includes(status) && json && typeof json === "object" && json.error !== undefined && control !== undefined && JSON.stringify(json.error) !== JSON.stringify(control),
  },
  {
    rule: "protocol-endpoint",
    reason: "an endpoint a metadata document names under an *_endpoint key (OAuth authorization server metadata) is called with the protocol's parameters; a bare request is refused 400 or 401 by design, in a page or JSON of its own that is not the server's not-found answer (the live control); the sign-in flow itself is driven end to end by scripts/test-mcp-oauth.js",
    test: ({ status, viaKey, json, control }) => /_endpoint$/.test(viaKey) && [400, 401].includes(status) && control !== undefined && JSON.stringify(json?.error ?? null) !== JSON.stringify(control),
  },
]);

/** A request budget and pace for one run. */
export function makeBudget({ base, max, ratePerSecond }) {
  const prod = !isLoopback(new URL(base).host);
  const cap = prod ? Math.min(PROD_MAX_REQUESTS, max > 0 ? max : PROD_MAX_REQUESTS) : (max > 0 ? max : LOCAL_MAX_REQUESTS);
  const rate = prod ? Math.min(PROD_RATE_PER_SECOND, ratePerSecond > 0 ? ratePerSecond : PROD_RATE_PER_SECOND) : 0;
  let used = 0, next = 0, nextSlow = 0;
  return {
    prod, cap, rate, get used() { return used; },
    // `slow`: a request the server meters per client per minute (an /aws or
    // /ref quote): spaced at least SLOW_GAP_MS from the last such request.
    async take(slow = false) {
      if (used >= cap) return false;
      used++;
      if (rate > 0) {
        const now = Date.now();
        let at = Math.max(now, next);
        if (slow) { at = Math.max(at, nextSlow); nextSlow = at + SLOW_GAP_MS; }
        next = at + Math.ceil(1000 / rate);
        if (at > now) await new Promise((r) => setTimeout(r, at - now));
      }
      return true;
    },
  };
}

class BudgetSpent extends Error {}

/** One GET through the budget, same-host redirects followed. */
async function open(base, budget, path, kind, { method = "GET", body, fetchFn = fetch } = {}) {
  let url = new URL(path, base);
  const origin = new URL(base).origin;
  let retried = false;
  for (let hop = 0; hop < 6; hop++) {
    if (!await budget.take(isMetered(url.pathname))) throw new BudgetSpent();
    let r;
    const headers = { accept: ACCEPT[kind] || "*/*", "user-agent": "agent402-published-address-check" };
    if (body !== undefined) headers["content-type"] = "application/json";
    try { r = await fetchFn(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) }); }
    catch (e) { return { status: `ERR:${String(e?.cause?.code || e?.message || e).slice(0, 60)}`, headers: new Headers(), text: "", url: url.href }; }
    // A rate limit is waited out once (its Retry-After, at most 65 s), then judged.
    if (r.status === 429 && budget.prod && !retried) {
      retried = true;
      const wait = Math.min(65, Number(r.headers.get("retry-after")) || 30);
      await r.arrayBuffer().catch(() => {});
      await new Promise((res) => setTimeout(res, wait * 1000));
      continue;
    }
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      await r.arrayBuffer().catch(() => {});
      const to = new URL(r.headers.get("location"), url);
      if (to.origin !== origin) return { status: r.status, headers: r.headers, text: "", url: url.href, offHost: to.href };
      url = to;
      method = "GET"; body = undefined;
      continue;
    }
    const text = await r.text().catch(() => "");
    return { status: r.status, headers: r.headers, text, url: url.href };
  }
  return { status: "ERR:redirect-loop", headers: new Headers(), text: "", url: url.href };
}

/**
 * Same-host paths (path + query) and external URLs in a text. In a text
 * document only absolute URLs are links (a bare path in a sentence is prose);
 * a URL that is a template (ends in "=", or runs into "<" or "{") or a client
 * setting (after "base_url" or "base URL") names no address to open.
 */
export function linksIn(text, base, { html = false } = {}) {
  const own = new Set([new URL(base).host.toLowerCase(), "agent402.tools", "www.agent402.tools"]);
  const out = { own: new Set(), external: new Set(), skipped: 0 };
  const raw = [];
  if (html) for (const m of String(text).matchAll(/<a\b[^>]*\bhref="([^"]+)"/gi)) raw.push(m[1].replace(/&amp;/g, "&"));
  else {
    const t = String(text);
    for (const m of t.matchAll(/https?:\/\/[^\s)<>"'`\]{}|\\]+/g)) {
      const url = m[0].replace(/[.,;:!?*]+$/, "");
      const after = t.charAt(m.index + url.length);
      const before = t.slice(Math.max(0, m.index - 12), m.index);
      if (/=$/.test(url) || after === "<" || after === "{" || /base[_ ]?url[\s:=]*$/i.test(before)) { out.skipped++; continue; }
      raw.push(url);
    }
  }
  for (const h of raw) {
    if (!h || h.startsWith("#") || h.startsWith("//")) continue;
    if (h.startsWith("/")) { out.own.add(h.split("#")[0]); continue; }
    let u; try { u = new URL(h); } catch { continue; }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (own.has(u.host.toLowerCase())) out.own.add((u.pathname + u.search) || "/");
    else out.external.add(u.href.split("#")[0]);
  }
  return out;
}

/** Every URL string inside a JSON value, with the key that holds it. */
function urlsInJson(value, key = "", acc = []) {
  if (typeof value === "string") { if (/^https?:\/\/\S+$/.test(value)) acc.push({ url: value, key }); }
  else if (Array.isArray(value)) for (const v of value) urlsInJson(v, key, acc);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) urlsInJson(v, k, acc);
  return acc;
}
const parseJson = (t) => { try { return JSON.parse(t); } catch { return null; } };
const isTemplated = (p) => { let d = p; try { d = decodeURIComponent(p); } catch { /* keep */ } return /[{}<>*]|\/:\w/.test(d.split("?")[0]) || /=$|=[{<]/.test(d); };
const CONTROL_SEGMENT = "__published-address-check-missing";

/**
 * Collect and open every published address.
 * @returns {Promise<{ failures: object[], counts: object, allowed: object }>}
 */
export async function checkPublishedAddresses({ base, max = 0, ratePerSecond = 0, refSlugs = [], fetchFn = fetch } = {}) {
  base = String(base).replace(/\/+$/, "");
  const ownOrigin = new URL(base).origin;
  const isOwn = (u) => u.origin === ownOrigin || u.host === "agent402.tools" || u.host === "www.agent402.tools";
  const budget = makeBudget({ base, max, ratePerSecond });
  const targets = new Map(); // "METHOD kind path" -> { path, kind, source, method, fromDocument }
  const external = new Map(); // url -> source
  const named = new Set(); // paths some published surface names
  let notOpenable = 0;
  const add = (path, source, kind = kindOf(path), extra = {}) => {
    if (!path) return;
    if (isTemplated(path)) { notOpenable++; return; }
    const k = `${extra.method || "GET"} ${kind} ${path}`;
    if (!targets.has(k)) targets.set(k, { path, kind, source, method: "GET", fromDocument: false, ...extra });
  };
  const addExternal = (url, source) => { if (!external.has(url)) external.set(url, source); };
  const results = new Map();
  const read = async (path, kind, opts = {}) => {
    const k = `${opts.method || "GET"} ${kind} ${path}`;
    if (!results.has(k)) results.set(k, await open(base, budget, path, kind, { ...opts, fetchFn }));
    return results.get(k);
  };
  const absorb = (links, source, { fromDocument = false } = {}) => {
    notOpenable += links.skipped || 0;
    for (const p of links.own) { add(p, source, kindOf(p), { fromDocument }); named.add(p.split("?")[0]); }
    for (const u of links.external) addExternal(u, source);
  };
  // The server's own answer for a path that does not exist, per prefix and method (the live control).
  const controls = new Map();
  const controlFor = async (path, method) => {
    const prefix = (/^\/[^/?]+/.exec(path) || ["/"])[0];
    const k = `${method} ${prefix}`;
    if (!controls.has(k)) {
      const r = await read(`${prefix === "/" ? "" : prefix}/${CONTROL_SEGMENT}`, "json", method === "GET" ? {} : { method, body: {} });
      controls.set(k, r.status === 404 ? parseJson(r.text)?.error : undefined);
    }
    return controls.get(k);
  };
  let spent = false;
  try {
    // Sitemap.
    add("/sitemap.xml", "sitemap", "xml");
    const sm = await read("/sitemap.xml", "xml");
    for (const m of sm.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
      let u; try { u = new URL(m[1]); } catch { continue; }
      if (!isOwn(u)) { addExternal(u.href, "sitemap"); continue; }
      add(u.pathname + u.search, "sitemap"); named.add(u.pathname);
    }
    // llms.txt and llms-full.txt.
    for (const p of ["/llms.txt", "/llms-full.txt"]) {
      add(p, "llms", "text");
      absorb(linksIn((await read(p, "text")).text, base), p, { fromDocument: true });
    }
    // OpenAPI: its servers, and each GET path with its documented query example.
    add("/openapi.json", "openapi", "json");
    const oa = parseJson((await read("/openapi.json", "json")).text) || {};
    for (const s of oa.servers || []) {
      let u; try { u = new URL(s.url, base); } catch { continue; }
      if (isOwn(u)) add(u.pathname || "/", "openapi-server", "page");
      else addExternal(u.href, "openapi-server");
    }
    for (const [p, item] of Object.entries(oa.paths || {})) {
      const get = item?.get;
      if (!get) continue;
      const query = new URLSearchParams();
      let missing = false;
      for (const prm of get.parameters || []) {
        if (prm?.in !== "query" || !prm.required) continue;
        const ex = prm.example ?? prm.schema?.example ?? (prm.examples ? Object.values(prm.examples)[0]?.value : undefined);
        if (ex === undefined) { missing = true; break; }
        query.set(prm.name, typeof ex === "string" ? ex : JSON.stringify(ex));
      }
      // A required input with no example cannot be opened without inventing one.
      if (missing) { notOpenable++; continue; }
      add(query.size ? `${p}?${query}` : p, "openapi-get", "json", { fromDocument: true });
    }
    // The /.well-known documents and the URLs they name (an agent reads those as documents).
    for (const p of wellKnownPathsInSource()) add(p, "well-known-source", kindOf(p));
    for (const t of [...targets.values()].filter((x) => x.path.startsWith("/.well-known/"))) {
      const r = await read(t.path, t.kind);
      if (typeof r.status !== "number" || r.status >= 400) continue;
      const j = parseJson(r.text);
      const urls = j ? urlsInJson(j) : [...linksIn(r.text, base).own].map((p) => ({ url: `${base}${p}`, key: "" })).concat([...linksIn(r.text, base).external].map((url) => ({ url, key: "" })));
      for (const { url: u, key } of urls) {
        let x; try { x = new URL(u); } catch { continue; }
        if (!isOwn(x)) { addExternal(x.href, `named by ${t.path}`); continue; }
        const p = x.pathname + x.search;
        add(p, `named by ${t.path}`, j ? "json" : kindOf(p), { fromDocument: true, viaKey: key });
        named.add(x.pathname);
      }
    }
    // The AWS gate. /aws is the endpoint registered with AWS: a person opens it in a browser.
    const awsDoc = await read("/aws/openapi.json", "json");
    if (awsDoc.status === 200) {
      add("/aws", "aws-endpoint", "page");
      add("/aws", "aws-endpoint", "json", { method: "POST" });
      add("/aws/start", "aws", "page");
      add("/aws/openapi.json", "aws", "json");
      add("/aws/.well-known/jwks.json", "aws", "json");
      const doc = parseJson(awsDoc.text) || {};
      for (const s of doc.servers || []) { try { const u = new URL(s.url); if (isOwn(u)) add(u.pathname, "aws-openapi-server", "json", { method: "POST" }); } catch { /* not a URL */ } }
      for (const [p, item] of Object.entries(doc.paths || {})) {
        const m = String(Object.keys(item || {})[0] || "get").toUpperCase();
        add(`/aws${p}`, "aws-openapi", "json", { method: m });
      }
      absorb(linksIn((await read("/aws/start", "page")).text, base, { html: true }), "/aws/start");
    }
    // The referral copies, opened as the marketplace's agents call them.
    for (const slug of refSlugs) add(`/ref/${slug}`, "referral", "json", { method: "POST" });
    // /mcp: a person's browser and a client.
    add("/mcp", "mcp", "page");
    add("/mcp", "mcp", "json");
    // The links on the home, /docs and /how-to-pay pages.
    for (const p of ["/", "/docs", "/how-to-pay"]) {
      add(p, "seed", "page");
      absorb(linksIn((await read(p, "page")).text, base, { html: true }), p);
    }
  } catch (e) { if (e instanceof BudgetSpent) spent = true; else throw e; }

  // Open every address and judge its answer.
  const failures = [];
  const allowed = {};
  const offDocuments = [];
  let opened = 0;
  const judge = async (t) => {
    let r;
    const asBody = t.method !== "GET" ? { method: t.method, body: {} } : {};
    try {
      r = await read(t.path, t.kind, asBody);
      opened++;
      // An address a document names that GET does not serve (the server's
      // own not-found answer) is opened once with POST and no input: a
      // document may name a POST endpoint by its URL alone.
      if (t.method === "GET" && t.fromDocument && t.kind === "json" && (r.status === 404 || r.status === 405)) {
        const control = await controlFor(t.path, "GET");
        if (control !== undefined && JSON.stringify(parseJson(r.text)?.error) === JSON.stringify(control)) {
          r = await read(t.path, t.kind, { method: "POST", body: {} });
          t = { ...t, method: "POST" };
        }
      }
    } catch (e) { if (e instanceof BudgetSpent) { spent = true; return; } throw e; }
    // The referral 402 names the network's setup address.
    if (t.source === "referral" && r.status === 402) {
      const req = parseJson(Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8")) || parseJson(r.text);
      const setup = req?.extensions?.setup_url;
      if (typeof setup === "string") { try { const u = new URL(setup); if (isOwn(u)) add(u.pathname + u.search, "referral-setup"); else addExternal(u.href, "referral-setup"); } catch { /* not a URL */ } }
    }
    const status = r.status;
    if (typeof status === "number" && status < 400) return;
    const json = parseJson(r.text);
    let control;
    if (typeof status === "number" && t.fromDocument && t.kind === "json") {
      try { control = await controlFor(t.path, t.method); } catch (e) { if (e instanceof BudgetSpent) spent = true; else throw e; }
    }
    const ctx = { status, headers: r.headers, path: t.path, kind: t.kind, source: t.source, named: named.has(t.path.split("?")[0]), json, control, fromDocument: t.fromDocument, viaKey: t.viaKey || "" };
    const rule = typeof status === "number" ? ALLOWED.find((a) => a.test(ctx)) : null;
    if (rule) { allowed[rule.rule] = (allowed[rule.rule] || 0) + 1; if (rule.rule === "switch-off-document") offDocuments.push(t.path); return; }
    failures.push({ path: t.path, kind: t.kind, method: t.method, status, source: t.source, detail: String(r.text || "").replace(/\s+/g, " ").slice(0, 120) });
  };
  const done = new Set();
  const runAll = async () => {
    const items = [...targets.entries()].filter(([k]) => !done.has(k));
    for (const [k] of items) done.add(k);
    if (budget.prod) { for (const [, t] of items) { if (spent) break; await judge(t); } }
    else {
      const queue = items.map(([, t]) => t);
      await Promise.all(Array.from({ length: LOCAL_CONCURRENCY }, async () => { while (queue.length && !spent) await judge(queue.shift()); }));
    }
    return items.length;
  };
  // Opening may add addresses (a referral 402's setup address): open until none is new.
  while (!spent && await runAll() > 0) { /* next round */ }

  // External addresses an agent is sent to (named by a /.well-known or AWS
  // document, or a referral setup address): opened only against a
  // non-loopback target. A 404 or 410, or no answer, fails.
  let externalOpened = 0;
  const externalChecked = [...external].filter(([, source]) => /^named by \/(?:\.well-known|aws)|^referral-setup$|^\/aws\/start$/.test(source));
  if (budget.prod) {
    for (const [u, source] of externalChecked) {
      if (spent) break;
      if (!await budget.take()) { spent = true; break; }
      let status;
      try { const r = await fetchFn(u, { method: "GET", headers: { accept: "*/*", "user-agent": "agent402-published-address-check" }, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) }); status = r.status; await r.arrayBuffer().catch(() => {}); }
      catch (e) { status = `ERR:${String(e?.cause?.code || e?.message || e).slice(0, 60)}`; }
      externalOpened++;
      if (typeof status !== "number" || status === 404 || status === 410) failures.push({ path: u, kind: "external", method: "GET", status, source });
    }
  }
  if (spent) failures.push({ path: "(budget)", kind: "-", method: "-", status: `the request budget (${budget.cap}) ran out before every address was opened`, source: "budget" });
  return {
    failures,
    allowed,
    offDocuments: offDocuments.sort(),
    counts: { addresses: targets.size, opened, notOpenable, external: externalChecked.length, externalOpened, requests: budget.used, cap: budget.cap, prod: budget.prod },
  };
}

export function summaryLine({ failures, allowed, counts }) {
  const a = Object.entries(allowed).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  return `published addresses: ${failures.length ? "FAIL" : "ok"} - ${counts.opened} of ${counts.addresses} opened, ${failures.length} failed, allowed by rule: ${a}; ${counts.notOpenable} templates not opened; external ${counts.externalOpened} of ${counts.external} opened; ${counts.requests} requests (cap ${counts.cap}${counts.prod ? `, ${PROD_RATE_PER_SECOND}/s` : ""})`;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const base = process.env.TARGET_URL || "http://127.0.0.1:3000";
  const refSlugs = referralSlugsOf(process.env).filter((s) => /^[a-z0-9-]+$/.test(s));
  const res = await checkPublishedAddresses({ base, max: Number(process.env.PUBLISHED_MAX_REQUESTS) || 0, refSlugs });
  for (const f of res.failures) console.error(`FAIL ${f.method} ${f.path} (${f.kind}): ${f.status} [from ${f.source}]${f.detail ? ` ${f.detail}` : ""}`);
  console.log(summaryLine(res));
  process.exit(res.failures.length ? 1 : 0);
}
