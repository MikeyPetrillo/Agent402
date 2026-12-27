// What a self-hosted copy must not say as its own: the hosted company's name,
// mailboxes, phone, accounts, wallet and app id, the addresses of the hosted
// service and every link to it, its promises about refunds, and a code sample that would call it. One reader for scripts/check-own-copy.js (a running server) and
// scripts/test-own-copy.js (a boot).

/** What to look for, with the setting that puts the operator's own in place. */
export const HOSTED_TEXT = Object.freeze([
  { what: "the hosted company's name", re: /Havok Holdings|CardHavok/g, set: "OPERATOR_NAME" },
  { what: "a hosted mailbox", re: /[a-z]+@(?:agent402\.tools|havok\.holdings)/g, set: "OPERATOR_CONTACT_EMAIL and SECURITY_CONTACT_EMAIL" },
  { what: "the hosted X account", re: /(?:x\.com\/|@)Agent402Tools/g, set: "" },
  { what: "the hosted wallet name", re: /agent402\.base\.eth/g, set: "WALLET_ENS" },
  { what: "the hosted Base app id", re: /6a3dd86ca341d86b910769fb/g, set: "" },
  { what: "the hosted company's phone or registration number", re: /313-8483|7043138483|142233542/g, set: "" },
  { what: "the hosted wallet", re: /0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0/gi, set: "WALLET_ADDRESS", seller: true },
  { what: "the hosted service's name as this server's", re: /Agent402\.Tools\b|"brand":\s?\{\s?"@type":\s?"Brand",\s?"name":\s?"Agent402"/g, set: "OPERATOR_SITE_NAME", seller: true },
  { what: "the software's name as this server's", re: /(?:paid to|[Oo]perated and tested by) Agent402\b(?! software)|\bAgent402 runs this index/g, set: "OPERATOR_SITE_NAME" },
  { what: "a promise the hosted company makes", re: /reviewed within \d+ days|[Aa]uto-refunded if a report fails|unspent balance (?:is )?refunded on request/gi, set: "OPERATOR_REFUND_URL" },
  { what: "the hosted live view allowed in a header", re: /(?:connect|frame)-src[^;\n]*https:\/\/live\.agent402\.tools/g, set: "" },
  // A client in a code sample with no address calls the hosted service.
  { what: "a code sample that calls the hosted service", re: /\bnew Agent402\((?![^)]{0,600}\bbaseUrl\b)[^)\n]{0,60}|\bagent402(?:Tools|ToolSpecs|Toolkit|Worker|ActionProvider)\((?![^)]{0,600}\bbaseUrl\b)[^)\n]{0,60}|\b(?:Agent402Toolkit|agent402_(?:tool_specs|worker_config|function_specs))\((?![^)]{0,600}\bbase_url\b)[^)\n]{0,60}/g, set: "BASE_URL" },
  { what: "an install line that calls the hosted service", re: /(?<!AGENT402_URL=[^\s<"]{1,200} |-- )\bnpx (?:-y )?agent402-mcp(?:@\d[\w.]*)?(?= (?:setup|init)\b|<|`|\n|$)|\bmcp add agent402(?![^\n<]{0,300}AGENT402_URL=)[^\n<]{0,300} -- npx (?:-y )?agent402-mcp/g, set: "BASE_URL" },
  { what: "an MCP configuration that calls the hosted service", re: /(?:args|command)(?:"|&quot;)?\s?[:=]\s?\[[^\]]{0,120}agent402-mcp(?:@\d[\w.]*)?[^\]]{0,12}\](?![\s\S]{0,60}AGENT402_URL)/g, set: "BASE_URL" },
  { what: "a model proxy that calls the hosted service", re: /(?<!AGENT402_UPSTREAM=[^\s<"]{1,200} )\bnpx agent402-model-provider (?:setup|start|proxy)\b/g, set: "BASE_URL" },
  // Any other address of the hosted service or of its guide site: a link, a
  // command, a sample input. The notices below are the one place it is named.
  { what: "a link, command or address of the hosted service", re: /(?<![\w@.-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:agent402\.tools|ask402\.ai)(?![\w-]|\.\w)(?:\/[^\s"'<>`)\]\\]*)?/g, set: "BASE_URL", seller: true, afterNotices: true },
]);

// The sentences that say what this server is not: the footer, the operator
// notices, the docs' own note and the manifest name the hosted service there,
// as the license and TRADEMARKS.md ask. Only the name in the sentence is left
// out, so a link or a command beside it is still found.
const NOTICE = /\b(?:the|that) hosted service at agent402\.tools(?![\w/-]|\.\w)|\bpublished at agent402\.tools(?![\w/-]|\.\w)/gi;
// The hosted company's own publications: a copy sends an old link to one there
// (src/operator-identity.js companyPublicationRedirect), and links none.
const PUBLICATION = /^\/(?:changelog|blog|transparency)(?:[/.?]|$)/;

// Where the open index is shown: the hosted service can be one of the outside
// sellers listed there, under its own name, wallet and addresses.
const MARKET = /^\/(?:marketplace|leaderboard|best|search|api\/(?:index|route|leaderboard|marketplace|find)|base|solana|polygon|arbitrum|stellar|algorand|robinhood|avalanche|sei|arc|ink|bnb|world|monad)(?:[/?]|$)/;
const BLOCK = 160; // how much of a found line a report prints

/** [{ what, text, set }] for one body, each distinct text once. `path` leaves
 *  out, on a market page, what a listed outside seller may be named by. */
export function hostedTextIn(body, path = "") {
  const market = MARKET.test(path), plain = String(body).replace(NOTICE, ""), sent = PUBLICATION.test(path);
  return HOSTED_TEXT.filter((h) => !(market && h.seller) && !(sent && h.afterNotices)).flatMap(({ what, re, set, afterNotices }) => [...new Set(((afterNotices ? plain : String(body)).match(re) || []).map((m) => m.trim().slice(0, BLOCK)))].map((text) => ({ what, text, set })));
}

/** The machine documents that carry this server's name. */
export const NAMED_DOCUMENTS = Object.freeze([
  ["/.well-known/agent-card.json", (d) => d.name],
  ["/openapi.json", (d) => d.info?.title],
  ["/.well-known/x402", (d) => d.name],
  ["/api/pricing", (d) => d.name],
  ["/api/stats", (d) => d.service],
  ["/api/status", (d) => d.service],
  ["/api/reliability", (d) => d.service],
  ["/api/index", (d) => d.sellers?.find((x) => x.origin === "self")?.displayName],
]);

/** Documents and pages every server answers, beside what its sitemap lists. */
export const FIXED_PATHS = Object.freeze([
  "/", "/demo.js", "/llms.txt", "/llms-full.txt", "/agents.md", "/SKILL.md", "/openapi.json", "/robots.txt", "/manifest.webmanifest",
  "/.well-known/x402", "/.well-known/agent-card.json", "/.well-known/agent-registration.json", "/.well-known/security.txt",
  "/.well-known/agent402-refund-terms.json", "/.well-known/agent402-conformance.json",
  "/api/pricing", "/api/index", "/api/route", "/api/stats", "/api/status", "/api/reliability", "/api/rails", "/v1/models",
  "/terms", "/privacy", "/refunds", "/accessibility", "/company", "/security", "/trust", "/support", "/status", "/proof", "/no-such-page",
]);

/** The page addresses a server's sitemap lists, as paths on that server. */
export async function sitemapPaths(origin, { all = false, get = fetch } = {}) {
  const locs = async (p) => [...(await (await get(origin + p)).text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => { try { const u = new URL(m[1]); return u.pathname + u.search; } catch { return null; } }).filter(Boolean);
  const out = new Set();
  for (const p of await locs("/sitemapindex.xml").catch(() => [])) {
    if (!all && !/sitemap-(?:pages|guides|learn)/.test(p)) continue;
    for (const q of await locs(p).catch(() => [])) out.add(q);
  }
  for (const m of (await (await get(`${origin}/docs`)).text()).matchAll(/href="(\/docs\/[A-Za-z0-9-]+)/g)) { out.add(m[1]); }
  return [...out];
}

// What a page links that is worth reading: pages and documents of this server.
// Left out: files that are pictures or scripts, a checkout, the operator's own
// pages, and the paid routes (openapi.json lists those; a page about each is
// read, and calling one is not).
const NOT_READ = /\.(?:png|svg|js|css|woff2?|webp|jpe?g|ico|gif|mp4|webm|wav|mp3|pdf|zip|docx|xlsx)$|^\/(?:__|admin|api\/buy|api\/subscribe|credits\/account|m\/|r\/)/;
const QUERIES_PER_PAGE = 4; // a list page has a link per sort and per page
function linkedPaths(body, bases) {
  const out = [];
  for (const m of String(body).matchAll(/href="([^"#\s]+)|(https?:\/\/[^\s"'<>)\\`#{}]+)/g)) {
    const raw = (m[1] || m[2].split(/&(?:quot|lt|gt);/)[0].replace(/[.,;:]+$/, "")).replaceAll("&amp;", "&");
    try { const u = new URL(raw, bases[0]); if (bases.includes(u.origin)) out.push(u); } catch { /* not an address */ }
  }
  return out;
}
/** The address a server prints as its own (BASE_URL), read from its API description. */
async function printedOrigin(origin, get) {
  try { return new URL((await (await get(`${origin}/openapi.json`)).json()).servers[0].url).origin; } catch { return origin; }
}

/** Read each path; [{ path, what, text, set }] and the count read. With
 *  `follow`, every page and document they link on this server is read too, up
 *  to `max`. A 429 is waited out twice, then counted as not read. */
export async function checkOwnCopy(origin, { paths, get = fetch, parallel = 4, follow = false, max = 20_000, onRead = null } = {}) {
  const found = [];
  let read = 0, busy = 0;
  const failed = [];
  const queue = [...new Set(paths)];
  const seen = new Set(queue);
  const variants = new Map();
  let bases = [origin], priced = new Set();
  if (follow) {
    bases = [origin, await printedOrigin(origin, get)];
    try { priced = new Set(Object.keys((await (await get(`${origin}/openapi.json`)).json()).paths)); } catch { /* read as a page below */ }
  }
  const add = (u) => {
    if (NOT_READ.test(u.pathname) || priced.has(u.pathname) || seen.size >= max) return;
    const p = u.pathname + u.search;
    if (seen.has(p)) return;
    if (u.search) { const n = (variants.get(u.pathname) || 0) + 1; if (n > QUERIES_PER_PAGE) return; variants.set(u.pathname, n); }
    seen.add(p);
    queue.push(p);
  };
  const readOne = async (p) => {
    for (let attempt = 0; ; attempt++) {
      const r = await get(origin + p, { redirect: "manual" });
      if (r.status !== 429 || attempt === 2) return r.status === 429 ? Promise.reject(new Error("429, too many requests")) : r;
      await r.text();
      await new Promise((done) => setTimeout(done, Math.min(60, Number(r.headers.get("retry-after")) || 5) * 1000));
    }
  };
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (;;) {
      const p = queue.shift();
      if (p === undefined) { if (!busy) return; await new Promise((done) => setTimeout(done, 20)); continue; }
      busy++;
      try {
        const r = await readOne(p);
        const body = await r.text(), headers = [...r.headers].map((h) => h.join(": ")).join("\n");
        read++;
        if (r.status === 500) failed.push({ path: p, error: `answers ${r.status}` });
        onRead?.(p, body);
        for (const h of [...hostedTextIn(body, p), ...hostedTextIn(headers, p)]) found.push({ path: p, ...h });
        const named = NAMED_DOCUMENTS.find(([q]) => q === p);
        if (named) { let name = null; try { name = named[1](JSON.parse(body)); } catch { /* not JSON: nothing to read */ } if (/^agent402(?:\.tools)?(?: \(|$)/i.test(String(name || ""))) found.push({ path: p, what: "the software's name as this server's", text: name, set: "OPERATOR_SITE_NAME" }); }
        if (follow && r.status < 400) {
          const to = r.headers.get("location");
          if (to) try { const u = new URL(to, bases[0]); if (bases.includes(u.origin)) add(u); } catch { /* not an address */ }
          for (const u of linkedPaths(body, bases)) add(u);
        }
      } catch (e) { failed.push({ path: p, error: e?.message || String(e) }); } finally { busy--; }
    }
  }));
  return { read, found, failed };
}
