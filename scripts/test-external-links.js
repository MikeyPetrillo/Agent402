#!/usr/bin/env node
// External links in page bodies (DESIGN.md "Controls and focus"; the spec's
// content rule 4): a link that leaves this site carries the arrow (↗) and
// rel="noopener", and a link on this site never carries the arrow. The menus
// and the footer are held to it by test-nav-chains.js; this reads the page
// bodies, which every module writes on its own, so the shell marks them in
// one pass (markExternalLinks in src/ledger-chrome.js).
//
//   1. The pass itself: an off-site link gains rel and the arrow, an existing
//      rel keeps its words, a link that shows the arrow or is an image gets
//      rel alone, a trailing on-site arrow (→) is traded for ↗, and an on-site
//      link (the page's own origin, agent402.tools) and a link in a code
//      block are left as written (controls).
//   2. Through the shell: a page module that writes a bare off-site link is
//      served with both.
//   3. Rendered pages: boots FREE_MODE on port 0 and reads every page in the
//      sitemap outside the generated families plus a sample of each family;
//      every off-site link in <main> has rel="noopener" and the arrow, and no
//      on-site link shows the arrow.
//
//   node scripts/test-external-links.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { oursMs } from "./lib/ours-clock.js";
import { markExternalLinks, ledgerShell } from "../src/ledger-chrome.js";
import { stripElements, stripTags } from "./lib/html-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// 1. The pass.
{
  const base = "http://127.0.0.1:3000";
  const one = (html) => markExternalLinks(html, base);
  ok(one(`<a href="https://x.org/a">docs</a>`) === `<a rel="noopener" href="https://x.org/a">docs<span class="ml-out" aria-hidden="true">&#160;↗</span></a>`, "an off-site link gains rel=noopener and the arrow");
  ok(/rel="nofollow noopener"/.test(one(`<a rel="nofollow" href="https://x.org">x</a>`)), "an existing rel keeps its words and gains noopener");
  // The rebuilt rel holds only plain tokens: nothing with a bracket, an entity or a dollar sign is carried into it.
  ok(one(`<a rel="nofollow <b> &quot;x $& ugc" href="https://x.org">x</a>`).startsWith(`<a rel="nofollow ugc noopener" href="https://x.org">`) && one(`<a rel="  " href="https://x.org">x</a>`).startsWith(`<a rel="noopener" href="https://x.org">`) && one(`<a rel="$1 $&" href="https://x.org">x</a>`).startsWith(`<a rel="noopener" href="https://x.org">`), "a rebuilt rel keeps only letter-and-hyphen tokens, and a dollar sign in it is not read as a pattern");
  ok(one(`<a href="https://x.org" rel="noopener">x ↗</a>`) === `<a href="https://x.org" rel="noopener">x ↗</a>`, "a link that already shows the arrow and has noopener is unchanged");
  ok(one(`<a href="https://x.org"><img src="/b.svg" alt="badge"></a>`) === `<a rel="noopener" href="https://x.org"><img src="/b.svg" alt="badge"></a>`, "an image link gains rel alone");
  ok(one(`<a href="https://x.org">Read the spec →</a>`) === `<a rel="noopener" href="https://x.org">Read the spec<span class="ml-out" aria-hidden="true">&#160;↗</span></a>`, "a trailing on-site arrow is traded for the off-site one");
  const controls = [`<a href="/tools">Tools →</a>`, `<a href="${base}/x">here</a>`, `<a href="https://agent402.tools/pricing">pricing</a>`, `<pre><a href="https://x.org">x</a></pre>`, `<a href="mailto:a@b.c">mail</a>`];
  ok(controls.every((c) => one(c) === c), "controls: an on-site link (relative, the page's origin, agent402.tools), a link in a code block and a mailto are left as written");
  ok(/live\.agent402\.tools[^>]*>live<span class="ml-out"/.test(one(`<a href="https://live.agent402.tools">live</a>`)), "a subdomain (the live view) is another site");
  const big = `<p>${'<a href="/t">t</a> '.repeat(20000)}<a href="https://x.org">x</a></p>`;
  const t0 = oursMs(); const r = one(big); const ms = oursMs() - t0;
  ok(/x<span class="ml-out"/.test(r) && ms < 500, `a page of 20,000 links is read in one pass (${ms.toFixed(0)} ms)`);
}

// 2. Through the shell.
{
  const html = ledgerShell({ title: "t", description: "d", canonical: "https://x/", baseUrl: "https://x", activePath: "/pricing", body: `<section><h1>T</h1><p>Read <a href="https://example.org/spec">the spec</a> or <a href="/docs">our docs</a>.</p></section>` });
  const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
  ok(/<a rel="noopener" href="https:\/\/example\.org\/spec">the spec<span class="ml-out" aria-hidden="true">&#160;↗<\/span><\/a>/.test(main) && /<a href="\/docs">our docs<\/a>/.test(main), "a module's bare off-site link is served with rel and the arrow; its on-site link is not touched");
}

// 3. Rendered pages.
const FAMILIES = [/^\/tools\/category\//, /^\/tools\//, /^\/skills\//, /^\/docs\//, /^\/guides\//, /^\/blog\//, /^\/reports\/[a-z]+\//, /^\/integrations\//, /^\/learn\//];
const SAMPLE = 4;
const decode = (s) => s.replace(/&amp;/g, "&");
let srv = null;
try {
  srv = await bootServer({ stores: "external-links", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" } });
  const own = new Set(["agent402.tools", "www.agent402.tools", new URL(srv.url).hostname]);
  const xml = await (await fetch(`${srv.url}/sitemap.xml`)).text();
  const listed = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname).filter((p) => !/\.(txt|md|json|xml|png|svg)$/i.test(p));
  const taken = new Map();
  const pages = listed.filter((p) => { const fam = FAMILIES.find((re) => re.test(p)); if (!fam) return true; const n = taken.get(fam) || 0; taken.set(fam, n + 1); return n < SAMPLE; });
  ok(pages.length >= 60, `pages to read: ${pages.length} of ${listed.length} in the sitemap`);
  const noArrow = [], noRel = [], internalArrow = [];
  let external = 0, read = 0;
  for (const path of pages) {
    const res = await fetch(`${srv.url}${path}`);
    if (res.status !== 200) continue;
    const html = await res.text();
    const at = html.indexOf("<main"), end = html.lastIndexOf("</main>");
    if (at < 0 || end < 0) continue;
    read++;
    const main = stripElements(html.slice(at, end), ["script", "style", "pre", "textarea"], "");
    for (const m of main.matchAll(/<a\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/a>/gi)) {
      const href = decode((m[1].match(/\shref="([^"]*)"/i) || [, ""])[1]);
      let host = "";
      try { host = /^https?:\/\//i.test(href) ? new URL(href).hostname.toLowerCase() : ""; } catch { /* not a URL */ }
      const arrow = /↗/.test(m[2]);
      if (host && !own.has(host)) {
        external++;
        if (!/\srel="[^"]*\bnoopener\b/i.test(m[1])) noRel.push(`${path} ${href.slice(0, 60)}`);
        if (!arrow && !/<img\b|<svg\b/i.test(m[2]) && stripTags(m[2], "").trim()) noArrow.push(`${path} ${href.slice(0, 60)}`);
      } else if (arrow) internalArrow.push(`${path} ${href.slice(0, 60)}`);
    }
  }
  ok(read >= 60 && external >= 50, `read ${read} pages holding ${external} off-site links`);
  ok(noRel.length === 0, `every off-site body link has rel="noopener" (${noRel.length} without: ${noRel.slice(0, 8).join("; ") || "none"})`);
  ok(noArrow.length === 0, `every off-site body link shows the arrow (${noArrow.length} without: ${noArrow.slice(0, 8).join("; ") || "none"})`);
  ok(internalArrow.length === 0, `no on-site body link shows the arrow (${internalArrow.length}: ${internalArrow.slice(0, 8).join("; ") || "none"})`);
} catch (e) {
  ok(false, `rendered pages: ${String(e && e.stack || e).slice(0, 400)}`);
} finally {
  if (srv) await srv.stop().catch(() => {});
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
