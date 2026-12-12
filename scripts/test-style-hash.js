#!/usr/bin/env node
// The page policy's style-src names 'self' and a hash of each stylesheet this
// server wrote, never 'unsafe-inline' (src/style-hash.js, src/security-headers.js):
//   - hashMarkedStyles strips the per-process mark and hashes each marked
//     <style> element's text exactly as a browser reads it; an unmarked one,
//     or one carrying a guessed mark, is not named;
//   - through the middleware, a page's policy names one hash per stylesheet
//     in its body and nothing else, the mark never leaves, the same page is
//     the same bytes twice (its ETag holds), an API path's HTML answer is
//     covered too, and a route's own policy gains the hashes in its style-src;
//   - no policy the server sets allows inline style ('unsafe-inline' in a
//     style-src), outside the sandboxed eval route;
//   - every <style> a served page module writes opens with STYLE_OPEN (a
//     template that writes a bare <style> would ship a stylesheet the browser
//     refuses); tool code that builds documents for a headless browser or a
//     buyer's own site is named, with its reason;
//   - no page script under assets/js writes a style attribute (into markup or
//     with setAttribute): the policy refuses it; a script sets el.style.
// The browser half (every page loaded, every refusal read) is
// scripts/test-csp-violations.js.
//
// Offline: an in-process Express app on port 0.
//   node scripts/test-style-hash.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import express from "express";
import { STYLE_OPEN, STYLE_MARK_NAME, styleTag, hashMarkedStyles, withStyleSources } from "../src/style-hash.js";
import { securityHeaders, contentSecurityPolicy } from "../src/security-headers.js";
import { ledgerShell } from "../src/ledger-chrome.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sha = (t) => `'sha256-${createHash("sha256").update(t, "utf8").digest("base64")}'`;
const styleSrc = (policy) => (String(policy).split(";").find((p) => /^\s*style-src\b/.test(p)) || "").trim();
const styleTexts = (html) => [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);

// The module.
{
  const css = "p{color:var(--ink)}\n.a>b{content:\"x\"}";
  const { html, hashes } = hashMarkedStyles(`<head>${styleTag(css)}<style>q{}</style><style ${STYLE_MARK_NAME}="guess">r{}</style>${STYLE_OPEN}${css}</style ></head>`);
  ok(hashes.length === 1 && hashes[0] === sha(css), `a marked stylesheet is hashed over its text, two equal ones named once (${hashes.join(" ")})`);
  ok(!html.includes(STYLE_OPEN) && html.startsWith(`<head><style>${css}</style><style>q{}</style><style ${STYLE_MARK_NAME}="guess">`), "the mark is stripped; an unmarked stylesheet and a guessed mark pass through, unnamed");
  ok(hashMarkedStyles("<p>no style</p>").hashes.length === 0, "a page with no marked stylesheet gains no hash");
  ok(STYLE_OPEN !== `<style ${STYLE_MARK_NAME}="">` && /^<style data-own-style="[A-Za-z0-9_-]{20,}">$/.test(STYLE_OPEN), "the mark is random bytes drawn at start");
  ok(withStyleSources("default-src 'self'; style-src 'self'; img-src 'self'", ["'sha256-a'"]) === "default-src 'self'; style-src 'self' 'sha256-a'; img-src 'self'", "withStyleSources adds to the style-src directive only");
  ok(withStyleSources("default-src 'none'; sandbox", ["'sha256-a'"]) === "default-src 'none'; sandbox", "a policy with no style-src is left as it is");
}

// No policy allows inline style.
{
  for (const p of [contentSecurityPolicy(), contentSecurityPolicy({ analytics: true }), contentSecurityPolicy({ rum: false })]) {
    ok(styleSrc(p) === "style-src 'self'", `the site policy's style-src is 'self' alone before hashes (${styleSrc(p)})`);
  }
  const offenders = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith(".js")) { const s = readFileSync(p, "utf8"); for (const m of s.matchAll(/style-src[^;"`]*'unsafe-inline'/g)) offenders.push(`${p.slice(ROOT.length + 1)}: ${m[0]}`); } } };
  walk(join(ROOT, "src"));
  // The headless browser's own documents (render.js) are not served by this server.
  const served = offenders.filter((o) => !o.startsWith("src/tools/render.js"));
  ok(served.length === 0, `no policy in src/ allows inline style${served.length ? ` - ${served.join(" | ")}` : ""}`);
  ok(offenders.length >= 1, `control: the scan reads a style-src that allows inline style (${offenders.length}, the headless browser's own)`);
}

// Through the middleware.
{
  const app = express();
  app.use(securityHeaders());
  const page = ledgerShell({ title: "t", description: "d", canonical: "https://x.test/p", baseUrl: "https://x.test", body: '<p style="color:var(--accent)">x</p>' });
  app.get("/p", (req, res) => res.type("html").send(page));
  app.get("/buf", (req, res) => res.type("html").send(Buffer.from(page)));
  app.get("/api/page", (req, res) => res.type("html").send(page));
  app.get("/own", (req, res) => { res.set("Content-Security-Policy", "default-src 'self'; style-src 'self'; frame-ancestors 'none'"); res.type("html").send(page); });
  app.get("/plain", (req, res) => res.type("html").send("<!doctype html><p>x</p>"));
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const a = await fetch(`${base}/p`); const body = await a.text();
    const csp = a.headers.get("content-security-policy");
    const want = [...new Set(styleTexts(body).map(sha))];
    ok(want.length >= 2, `control: the shell's page carries its stylesheets (${want.length})`);
    ok(styleSrc(csp) === `style-src 'self' ${want.join(" ")}`, "the page's style-src names exactly the hash of each stylesheet in its body");
    ok(!body.includes(STYLE_MARK_NAME) && !/<style [^>]/.test(body), "the mark never leaves");
    const b = await fetch(`${base}/p`); await b.text();
    ok(a.headers.get("etag") && a.headers.get("etag") === b.headers.get("etag") && b.headers.get("content-security-policy") === csp, "the same page is the same bytes and policy twice (its ETag holds)");
    const buf = await fetch(`${base}/buf`); const bufBody = await buf.text();
    ok(styleSrc(buf.headers.get("content-security-policy")) === styleSrc(csp) && !bufBody.includes(STYLE_MARK_NAME), "a page sent as a Buffer is hashed the same way");
    const api = await fetch(`${base}/api/page`); await api.text();
    ok(styleSrc(api.headers.get("content-security-policy")) === styleSrc(csp), "an HTML answer on an API path gets the page policy with its hashes");
    const own = await fetch(`${base}/own`); await own.text();
    ok(own.headers.get("content-security-policy") === `default-src 'self'; style-src 'self' ${want.join(" ")}; frame-ancestors 'none'`, "a route's own policy gains the hashes in its style-src and keeps the rest");
    const plain = await fetch(`${base}/plain`); await plain.text();
    ok(styleSrc(plain.headers.get("content-security-policy")) === "style-src 'self'", "a page with no stylesheet of ours names no hash");
  } finally {
    srv.close();
  }
}

// Every served <style> opens with STYLE_OPEN.
{
  // Tool code that builds a document for the headless browser or a buyer's
  // own site, never served as one of this server's pages; and text that names
  // the element in prose or a pattern.
  const NOT_SERVED = new Map([
    ["src/tools/render.js", "documents set into the headless browser"],
    ["src/tools/site-from-data-kit.js", "a buyer's generated site, returned as data"],
    ["src/skills.js", "a skill pack's instruction text names the element in prose"],
  ]);
  const bare = [];
  let seen = 0;
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith(".js")) {
    const rel = p.slice(ROOT.length + 1);
    if (rel === "src/style-hash.js" || NOT_SERVED.has(rel)) continue;
    const s = readFileSync(p, "utf8");
    seen += (s.match(/\$\{STYLE_OPEN\}|\$\{BRAND_FONT_STYLE\}|\$\{FONT_STYLE\(\)\}/g) || []).length;
    // A <style> opening anywhere but a comment (a template line of its own included).
    for (const line of s.split("\n")) {
      const at = line.search(/<style[\s>]/);
      if (at < 0 || /^\s*(\/\/|\*|\/\*)/.test(line) || line.slice(0, at).includes("//")) continue;
      bare.push(`${rel}: ${line.trim().slice(0, 100)}`);
    }
  } } };
  walk(join(ROOT, "src"));
  ok(seen >= 6, `control: the scan reads the templates that write STYLE_OPEN (${seen})`);
  ok(bare.length === 0, `no served template writes a bare <style>${bare.length ? ` - ${bare.join(" | ")}` : ""}`);
}

// No page script writes a style attribute.
{
  const found = [];
  const dir = join(ROOT, "assets", "js");
  let files = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".js")) continue;
    files++;
    const s = readFileSync(join(dir, f), "utf8");
    s.split("\n").forEach((line, i) => {
      if (/<[a-zA-Z][^<>]*\sstyle\s*=/.test(line) || /setAttribute\(\s*['"]style['"]/.test(line)) found.push(`assets/js/${f}:${i + 1}`);
    });
  }
  ok(files > 10, `control: the scan reads the page scripts (${files})`);
  ok(found.length === 0, `no page script writes a style attribute${found.length ? ` - ${found.join(", ")}` : ""}`);
  const probe = ["x='<i style=\"a\">'", "n.setAttribute('style', s)"].filter((l) => /<[a-zA-Z][^<>]*\sstyle\s*=/.test(l) || /setAttribute\(\s*['"]style['"]/.test(l));
  ok(probe.length === 2, "control: the scan's patterns read a style attribute in markup and in setAttribute");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
