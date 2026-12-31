#!/usr/bin/env node
// The homepage as markdown, JSON or text (src/home-markdown.js): which Accept headers ask for
// each, what the page says, the CDN gate, and booted servers behind a stand-in
// CDN that keeps `/` keyed on its address alone, with and without the exclusion.
//
//   node scripts/test-home-markdown.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { stripTags } from "./lib/html-text.js";
import { waitUntil } from "./lib/wait-until.js";
import { isHost } from "./lib/url-host.js";
import http from "node:http";
import { bootServer } from "./lib/boot-server.js";
import { checkHome } from "./check-home-markdown.js";
import { createHomeMarkdownGate, homeForm, homeJson, homeMarkdown, homeMarkdownOn, homeProbeAccept, homeText, HOME_FORMS, HOME_PROBE_FRESH_MS } from "../src/home-markdown.js";
import { LEAD_FRESH, LEAD_TITLE, LEAD_WHAT } from "../src/positioning.js";
import { stripFrontMatter } from "../src/markdown-negotiation.js";
import { ledgerHomePage } from "../src/ledger-home.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,*/*;q=0.8";

ok(!homeMarkdownOn({}) && !homeMarkdownOn({ HOME_MARKDOWN: "true" }) && homeMarkdownOn({ HOME_MARKDOWN: " On " }), "off unless the switch says on");

const formOf = (accept) => homeForm({ headers: accept === undefined ? {} : { accept } });
const FORMS = {
  markdown: ["text/markdown", "Text/Markdown", "text/markdown, text/html", "text/markdown, text/html, */*", "text/markdown, */*", "*/*, text/markdown", "text/markdown;q=0.4, text/html;q=0.3, */*", "text/html;q=0, text/markdown;q=0.001", "text/markdown;charset=utf-8;q=0.9, text/html;q=0.8", "application/json;q=0.5, text/markdown"],
  json: ["application/json", "Application/JSON", "application/json, text/html, */*", "application/json, text/plain, */*", "text/html;q=0.5, application/json", "application/json;q=0.9, text/markdown;q=0.8"],
  text: ["text/plain", "text/plain, text/html", "text/plain, */*;q=0.5", "text/html;q=0.1, text/plain;q=0.2"],
  html: [undefined, "", "*/*", "text/*", "text/html", BROWSER, `${BROWSER},application/json`, "text/html, text/markdown", "text/html, text/markdown, */*", "text/html, application/json, */*", "text/html, text/plain", "text/html, text/markdown;q=0.9", "text/markdown;q=0.5, text/html;q=0.5, text/html", "text/markdown;q=0.5, text/html;q=1.0", "text/markdown;q=0", "application/json;q=0", "text/markdown;q=0.5, */*", "application/json;q=0.5, */*", "text/markdown;q=0.5, text/*;q=0.6", "text/markdown;q=2", "text/html;q=x, text/markdown;q=x", "text/markdownx", "application/jsonp", "application/xml", "image/avif,image/webp,*/*;q=0.8"],
};
for (const [form, list] of Object.entries(FORMS)) {
  const wrong = list.filter((a) => (formOf(a) || "html") !== form);
  ok(wrong.length === 0, `${form} is answered to each Accept that prefers it (${wrong.map((a) => `${a} -> ${formOf(a)}`).join(" | ") || `all ${list.length}`})`);
}

const md = homeMarkdown("https://agent402.tools");
const home = ledgerHomePage("https://agent402.tools", {}, {}, null, [], {});
const plain = stripTags(home, "").replace(/&#39;/g, "'").replace(/\s+/g, " ");
ok(md.startsWith(`# ${LEAD_TITLE}\n`) && home.includes(`<title>${LEAD_TITLE}`), "its title is the homepage's own");
ok(md.includes(`${LEAD_WHAT} ${LEAD_FRESH}`) && plain.includes(LEAD_FRESH), "its lead is the homepage's own");
ok(!/\d/.test(md.replace(/Agent402|agent402|x402|HTTP 402/g, "")), "it states no figure");
ok(["/llms.txt", "/agents.md", "/.well-known/api-catalog", "/docs", "/terms", "/api/find", "/tools", "/how-to-pay"].every((p) => md.includes(`https://agent402.tools${p}`)), "it links the index, the agent guide, the API catalog, the docs, the terms and where to find a tool");
ok(!process.env.CREDITS_SALES && !/\bcard\b/i.test(md) && /Pay per call from a wallet over x402 and MPP\./.test(md), "with card sales off it offers no card");
ok(!homeMarkdown("https://x.example", { mpp: false }).includes("MPP"), "with MPP off it offers no MPP");

const j = homeJson("https://agent402.tools"), txt = homeText("https://agent402.tools");
ok(!("error" in j) && j.title === LEAD_TITLE && j.description === `${LEAD_WHAT} ${LEAD_FRESH}` && Object.values(j.links).every((u) => isHost(u, "agent402.tools", { scheme: "https" })), "the JSON has the same title and lead, its addresses, and no top-level error");
ok(txt.startsWith(`${LEAD_TITLE}\n`) && !/^#|`/m.test(txt) && txt.includes("https://agent402.tools/llms.txt"), "the text is the markdown's words without its marks");

// The gate.
const quietLog = { log() {}, warn() {} };
let clock = 1_000, says = "DYNAMIC", status = 200, sent = null;
const gate = createHomeMarkdownGate({ baseUrl: "https://a.example/", now: () => clock, log: quietLog, fetchImpl: async (url, init) => { sent = { url, init }; if (says === "throw") throw new Error("down"); return new Response("x", { status, headers: says ? { "cf-cache-status": says } : {} }); } });
ok(!gate.open(), "closed before the first reading");
await gate.check();
ok(gate.open() && sent.url === "https://a.example/" && sent.init.headers.accept === homeProbeAccept("markdown") && !sent.init.method, "a GET the CDN calls DYNAMIC opens it");
ok(Object.entries(HOME_FORMS).every(([form, type]) => formOf(homeProbeAccept(form)) === null && Object.values(HOME_FORMS).filter((t) => homeProbeAccept(form).includes(t)).join() === type), "each form's reading names that form alone and is answered in HTML");
clock += HOME_PROBE_FRESH_MS;
ok(!gate.open(), "an old reading closes it");
const shut = [];
for (const word of ["HIT", "MISS", "EXPIRED", "BYPASS", "REVALIDATED", "", "throw"]) { says = "DYNAMIC"; await gate.check(); if (!gate.open()) shut.push("control"); says = word; await gate.check(); if (gate.open()) shut.push(word); }
says = "DYNAMIC"; status = 403; await gate.check(); if (gate.open()) shut.push("403");
ok(shut.length === 0, `any other word, none, an error or a refusal closes it (${shut.join(", ") || "all"})`);

// A stand-in CDN: keeps every GET of `/` by address alone and ignores the
// origin's Cache-Control, the worst rule there is; `excluded` leaves out the
// requests that name one of the given types.
async function cdn({ excluded }) {
  let origin = null, ready;
  const known = new Promise((r) => { ready = r; });
  const kept = new Map(), state = { excluded };
  const server = http.createServer(async (req, res) => {
    await known;
    const eligible = req.method === "GET" && req.url === "/" && !(state.excluded || []).some((t) => (req.headers.accept || "").toLowerCase().includes(t));
    const send = (a, word) => { res.writeHead(a.status, { ...a.headers, "cf-cache-status": word, ...(word === "HIT" ? { age: "1" } : {}) }); res.end(a.body); };
    if (eligible && kept.has(req.url)) return send(kept.get(req.url), "HIT");
    http.request(`${origin}${req.url}`, { method: req.method, headers: { ...(req.headers.accept ? { accept: req.headers.accept } : {}) } }, (up) => {
      const parts = []; up.on("data", (d) => parts.push(d)).on("end", () => {
        const { connection: _c, "transfer-encoding": _t, "keep-alive": _k, ...headers } = up.headers;
        const a = { status: up.statusCode, headers, body: Buffer.concat(parts) };
        if (eligible && a.status === 200) kept.set(req.url, a);
        send(a, eligible ? "MISS" : "DYNAMIC");
      });
    }).on("error", () => res.writeHead(502).end()).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, to: (u) => { origin = u; ready(); }, state, kept, stop: () => { server.closeAllConnections(); server.close(); } };
}
const raw = (base, { accept, method = "GET" } = {}) => new Promise((done, no2) => http.request(`${base}/`, { method, headers: accept === undefined ? {} : { accept } }, (r) => { const b = []; r.on("data", (d) => b.push(d)).on("end", () => done({ status: r.statusCode, h: r.headers, body: Buffer.concat(b).toString() })); }).on("error", no2).end());
const until = (f) => waitUntil(f, { stepMs: 100 });
const quiet = { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", X402_SYNC_ON_START: "false" };
const varies = (a) => /(?:^|,)\s*accept\s*(?:,|$)/i.test(a.h.vary || "");
const isHtml = (a) => a.status === 200 && a.h["content-type"] === "text/html; charset=utf-8" && /^<!doctype html/i.test(a.body);
const PUBLIC = "public, max-age=60, stale-while-revalidate=300";

const ALL = Object.values(HOME_FORMS);
for (const mode of ["off", "excluded", "markdown-only", "covered"]) {
  const edge = await cdn({ excluded: mode === "excluded" ? ALL : mode === "markdown-only" ? [HOME_FORMS.markdown] : null });
  // The first reading runs as the server starts listening, before this file
  // knows its port: the stand-in holds that request until it is told.
  const srv = await bootServer({ stores: `home-markdown-${mode}`, env: { ...quiet, BASE_URL: edge.url, HOME_MARKDOWN: mode === "off" ? "" : "on" } });
  edge.to(srv.url);
  try {
    if (mode === "off") {
      const all = [await raw(srv.url), await raw(srv.url, { accept: BROWSER }), await raw(srv.url, { accept: "text/markdown" })];
      ok(all.every((a) => isHtml(a) && a.body === all[0].body && !varies(a) && a.h["cache-control"] === PUBLIC), "switch off: every client gets the same HTML and the headers it always had");
      ok(await checkHome({ base: edge.url, waitMs: 0, log() {} }) > 0, "switch off: the production check says so");
      edge.state.excluded = ALL; edge.kept.clear();
      ok(await checkHome({ base: edge.url, waitMs: 0, ruleOnly: true, log() {} }) === 0, "switch off, rule changed: the rule-only check passes");
      edge.state.excluded = null; edge.kept.clear();
      ok(await checkHome({ base: edge.url, waitMs: 0, ruleOnly: true, log() {} }) > 0, "switch off, rule not changed: the rule-only check fails");
    } else if (mode === "excluded") {
      ok(await until(async () => /markdown/.test((await raw(srv.url, { accept: "text/markdown" })).h["content-type"])), "switch on, rule in place: markdown is answered");
      const m = await raw(srv.url, { accept: "text/markdown" });
      ok(m.status === 200 && m.h["content-type"] === "text/markdown; charset=utf-8" && varies(m) && m.h["cache-control"] === "private, no-store" && m.h["cdn-cache-control"] === "no-store" && stripFrontMatter(m.body) === homeMarkdown(edge.url, { mpp: /MPP/.test(m.body) }) && /^---\ntitle: "[^"\n]+"\ncanonical: "[^"\n]+\/"\nagent:\n/.test(m.body), "it is 200 text/markdown, varies on Accept and is kept by no cache");
      for (const [accept, type, body] of [["application/json", "application/json; charset=utf-8", /^\{"name":/], ["application/json, text/html, */*", "application/json; charset=utf-8", /^\{"name":/], ["text/plain", "text/plain; charset=utf-8", /^[A-Z]/]]) {
        ok(await until(async () => (await raw(srv.url, { accept })).h["content-type"] === type), `${accept}: answered as ${type}`);
        const a = await raw(edge.url, { accept });
        ok(a.status === 200 && a.h["content-type"] === type && body.test(a.body) && varies(a) && a.h["cache-control"] === "private, no-store" && a.h["cdn-cache-control"] === "no-store", `${accept}: 200, varies on Accept, kept by no cache`);
      }
      const hd = await raw(srv.url, { accept: "text/markdown", method: "HEAD" });
      ok(hd.status === 200 && hd.body === "" && hd.h["content-type"] === m.h["content-type"] && hd.h["cache-control"] === m.h["cache-control"], "HEAD answers the same headers and no body");
      const html = [await raw(srv.url), await raw(srv.url, { accept: "*/*" }), await raw(srv.url, { accept: BROWSER }), await raw(srv.url, { accept: "text/html, text/markdown, */*" })];
      ok(html.every((a) => isHtml(a) && a.body === html[0].body && varies(a) && a.h["cache-control"] === PUBLIC), "no Accept, any type, a browser and a client that prefers HTML get the HTML, cached as before and varying on Accept");
      const other = await fetch(`${srv.url}/pricing`, { headers: { accept: "text/markdown" } });
      ok((other.headers.get("content-type") || "").startsWith("text/html"), "no other page is changed (/pricing)");
      const post = await fetch(`${srv.url}/`, { method: "POST", headers: { accept: "text/markdown" } });
      ok(!/markdown/.test(post.headers.get("content-type") || ""), "only GET and HEAD");
      ok(await checkHome({ base: edge.url, waitMs: 0, log() {} }) === 0, "the production check passes through the stand-in CDN");
      edge.state.excluded = null; edge.kept.clear();
      await raw(edge.url, { accept: "text/markdown" });
      ok(await checkHome({ base: edge.url, waitMs: 0, log() {} }) > 0, "control: once the rule is lost, the production check fails");
    } else if (mode === "markdown-only") {
      ok(await until(() => ["json", "text"].every((f) => srv.log().includes(`the CDN's word for a ${f} request is`)) && /markdown is answered/.test(srv.log())), "a rule that leaves out markdown alone: each form has its own reading");
      const a = [];
      for (let i = 0; i < 3; i++) for (const accept of ["application/json", "text/plain", BROWSER]) a.push(await raw(edge.url, { accept }), await raw(srv.url, { accept }));
      ok(a.every(isHtml) && /^text\/markdown/.test((await raw(edge.url, { accept: "text/markdown" })).h["content-type"]), "JSON and text stay HTML, so that CDN is never given either to keep, and markdown is answered");
    } else {
      ok(await until(() => /\[home-markdown\] the CDN's word for a markdown request is MISS: HTML only/.test(srv.log())), "switch on, rule missing: the reading says HTML only");
      const a = [];
      for (let i = 0; i < 5; i++) a.push(await raw(edge.url, { accept: "text/markdown" }), await raw(edge.url, { accept: BROWSER }), await raw(srv.url, { accept: "text/markdown" }));
      ok(a.every(isHtml), "switch on, rule missing: a CDN that keeps everything is never given markdown to keep");
    }
  } finally { await srv.stop(); edge.stop(); }
}

console.log(`\ntest-home-markdown: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
