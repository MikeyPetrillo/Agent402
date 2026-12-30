#!/usr/bin/env node
// Read-only check that the CDN never mixes the homepage's HTML with its markdown, JSON or text
// (src/home-markdown.js). It sends GETs of `/` and nothing else.
//
//   node scripts/check-home-markdown.js --rule-only   the CDN rule is changed, HOME_MARKDOWN still off
//   node scripts/check-home-markdown.js               HOME_MARKDOWN is on
//   ... --base https://other.example                  another address
import { fileURLToPath } from "node:url";

const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const has = (value, word) => String(value || "").toLowerCase().split(",").some((w) => w.trim() === word);

export async function checkHome({ base, ruleOnly = false, rounds = 4, waitMs = 1000, fetchImpl = fetch, log = console.log }) {
  let bad = 0;
  const ok = (c, m) => { if (!c) bad++; log(`${c ? "ok" : "FAIL"} - ${m}`); };
  const read = async (accept) => {
    const r = await fetchImpl(`${base.replace(/\/+$/, "")}/`, { headers: { accept }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
    const body = await r.text();
    if (waitMs) await new Promise((done) => setTimeout(done, waitMs));
    const h = (n) => r.headers.get(n);
    return { status: r.status, type: h("content-type") || "", vary: h("vary"), cc: h("cache-control"), age: h("age"), cdn: h("cf-cache-status") || "none", html: /^\s*<!doctype html/i.test(body), md: /^(?:---\n[\s\S]*?\n---\n\n?)?# /.test(body), body };
  };
  const show = (a) => `${a.status}, ${a.type}, CDN ${a.cdn}, age ${a.age ?? "none"}, cache-control ${a.cc}, vary ${a.vary}`;
  const isHtml = (a) => a.status === 200 && a.html && a.type.startsWith("text/html");
  const wantHtml = (a, who) => ok(isHtml(a) && (ruleOnly || has(a.vary, "accept")), `${who} is answered in HTML (${show(a)})`);
  const uncached = (a) => a.cdn === "DYNAMIC" && a.age === null;

  for (let i = 1; i <= rounds; i++) {
    wantHtml(await read(BROWSER), `round ${i}: a browser`);
    const m = await read("text/markdown");
    ok(uncached(m), `round ${i}: the CDN passes a markdown request through uncached (${show(m)})`);
    if (ruleOnly) ok(isHtml(m), `round ${i}: with the switch off its answer is still the HTML`);
    else ok(m.status === 200 && m.md && m.type === "text/markdown; charset=utf-8" && has(m.vary, "accept") && has(m.cc, "private") && has(m.cc, "no-store"), `round ${i}: a markdown client is answered in markdown that no cache keeps`);
  }
  for (const [accept, type, reads] of [
    ["application/json", "application/json; charset=utf-8", (a) => { try { const j = JSON.parse(a.body); return Boolean(j.name) && !("error" in j); } catch { return false; } }],
    ["text/plain", "text/plain; charset=utf-8", (a) => !a.html && a.body.length > 100],
  ]) {
    const a = await read(accept);
    ok(uncached(a), `the CDN passes a request for ${accept} through uncached (${show(a)})`);
    if (ruleOnly) ok(isHtml(a), `with the switch off, ${accept} is still answered in HTML`);
    else ok(a.status === 200 && a.type === type && reads(a) && has(a.vary, "accept") && has(a.cc, "private") && has(a.cc, "no-store"), `a client that asks for ${accept} is answered in it, and no cache keeps it`);
  }
  const mixed = await read("text/html, Text/Markdown;q=0.1");
  wantHtml(mixed, "a client that names markdown but prefers HTML");
  ok(uncached(mixed), `the CDN passes it through uncached, whatever the letter case (${mixed.cdn})`);
  wantHtml(await read("*/*"), "a client that accepts anything");
  const again = [];
  for (let i = 0; i < 4; i++) again.push(await read(BROWSER));
  ok(again.every(isHtml) && again.some((a) => a.cdn === "HIT"), `the HTML is still kept by the CDN, and every kept copy is HTML (${again.map((a) => a.cdn).join(", ")})`);
  log(bad ? `${bad} failed: leave HOME_MARKDOWN off` : "all passed");
  return bad;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--base");
  process.exit(await checkHome({ base: at >= 0 ? args[at + 1] : "https://agent402.tools", ruleOnly: args.includes("--rule-only") }) ? 1 : 0);
}
