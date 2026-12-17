#!/usr/bin/env node
// The blog posts that read a switch (src/blog.js shownWhen):
//
//   node scripts/test-blog-switched-posts.js
//
// Card in Claude reads credits sales plus the connector sign-in (MCP_OAUTH);
// weather and many calls reads the public MPP session offer and credits sales;
// the Lightning post reads all three Lightning wires (any one off hides it),
// and its signed-receipt clause reads receiptsServed().
// While a post's switch is off it is not in /blog, /blog.xml or the sitemap,
// and /blog/<slug> answers exactly as an unknown post. While on, it is listed
// in all three and its page prints the shared notice and data credit, read
// from their modules, never typed.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { stripScripts, stripTags, decodeEntities } from "./lib/html-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const { CLAUDE_NAME_NOTICE } = await import("../src/mark-notices.js");
const { ATTRIBUTIONS, OPEN_METEO_SITE_URL, CC_BY_4_URL, GEONAMES_SITE_URL } = await import("../src/data-attribution.js");
const { BLOG_POSTS } = await import("../src/blog.js");

const CARD = "pay-per-call-by-card-in-claude";
const WEATHER = "weather-for-agents-and-many-calls";
const LIGHTNING = "pay-in-bitcoin-over-lightning";
const text = (html) => decodeEntities(stripTags(stripScripts(html))).replace(/\s+/g, " ");
const BASE_ENV = { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" };
const CREDITS_ON = { CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_GUARDS_FILE: join(ROOT, "docs/example-credits-guards.json"), CREDITS_GUARDS_JSON: "" };
const SESSION_ON = { TEMPO_API_KEY: "test-key", TEMPO_RECIPIENT_ADDRESS: "0x000000000000000000000000000000000000dEaD", MPP_SECRET_KEY: randomBytes(16).toString("hex"), TEMPO_SESSION_OPERATOR_KEY: `0x${randomBytes(32).toString("hex")}`, MPP_SESSION_STORE: "memory" };
// The three Lightning wires on a test wallet held in memory; the floor is set
// off its default so the post is seen to read it.
const LIGHTNING_ON = { MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${randomBytes(6).toString("hex")}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "90000", MPP_SECRET_KEY: randomBytes(16).toString("hex"), LIGHTNING_MIN_PRICE_USD: "0.007" };
const SWITCH_KEYS = [...Object.keys(CREDITS_ON), ...Object.keys(SESSION_ON), ...Object.keys(LIGHTNING_ON), "MPP_SESSIONS", "TEMPO_SETTLEMENT", "TEMPO_CURRENCY"];

ok([CARD, WEATHER, LIGHTNING].every((slug) => BLOG_POSTS.some((p) => p.slug === slug && typeof p.shownWhen === "function")), "offline: every switched post carries its switch");

// The Lightning post's signed-receipt clause reads receiptsServed(): a key
// loaded AND the signer mounted. Neither alone prints it.
{
  const { generateKeyPairSync } = await import("node:crypto");
  const { resetReceiptKeys } = await import("../src/receipt-signing.js");
  const { markGateMounted } = await import("../src/gate-mounts.js");
  const post = BLOG_POSTS.find((p) => p.slug === LIGHTNING);
  const CLAUSE = "signed receipt";
  resetReceiptKeys({});
  ok(!post.body.includes(CLAUSE) && post.body.includes("at the current rate.</p>"), "offline, receipts off: the Lightning post drops the signed-receipt clause and keeps its sentence whole");
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  resetReceiptKeys({ RECEIPT_SIGNING_KEY: Buffer.from(pem).toString("base64"), RECEIPT_SIGNING_KEY_ID: "blog-test" });
  ok(!post.body.includes(CLAUSE), "offline, key loaded but signer not mounted: no signed-receipt clause");
  markGateMounted("receiptSigner");
  ok(post.body.includes("at the current rate, and a successful direct call carries the same signed receipt.</p>"), "offline, receipts served: the Lightning post carries the signed-receipt clause");
  resetReceiptKeys({});
}

async function listed(url) {
  const index = await (await fetch(`${url}/blog`)).text();
  const feed = await (await fetch(`${url}/blog.xml`)).text();
  const idx = await (await fetch(`${url}/sitemap.xml`)).text();
  const subs = [...idx.matchAll(/<loc>([^<]+sitemap-[^<]+\.xml)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
  const sitemap = idx + (await Promise.all(subs.map(async (p) => (await fetch(`${url}${p}`)).text()))).join("\n");
  return (slug) => ({ index: index.includes(`href="/blog/${slug}"`), feed: feed.includes(`/blog/${slug}</link>`), sitemap: sitemap.includes(`/blog/${slug}</loc>`) });
}
const all = (o) => o.index && o.feed && o.sitemap;
const none = (o) => !o.index && !o.feed && !o.sitemap;
async function servedLikeUnknown(url, slug) {
  const r = await fetch(`${url}/blog/${slug}`);
  const u = await fetch(`${url}/blog/no-such-post-${randomBytes(3).toString("hex")}`);
  const [a, b] = [await r.text(), await u.text()];
  return r.status === u.status && r.status === 404 && text(a).replace(new RegExp(slug, "g"), "") === text(b).replace(/no-such-post-[0-9a-f]+/g, "");
}

// ---------------------------------------------------------------- OFF
{
  const srv = await bootServer({ stores: "blog-switched-off", env: BASE_ENV, unset: SWITCH_KEYS });
  try {
    const on = await listed(srv.url);
    ok(none(on(CARD)) && none(on(WEATHER)) && none(on(LIGHTNING)), "off: no switched post is in /blog, /blog.xml or the sitemap");
    ok(await servedLikeUnknown(srv.url, LIGHTNING), "off: the Lightning post's page answers as an unknown post");
    ok(await servedLikeUnknown(srv.url, CARD), "off: the card post's page answers as an unknown post");
    ok(await servedLikeUnknown(srv.url, WEATHER), "off: the weather post's page answers as an unknown post");
    ok(all(on(BLOG_POSTS.find((p) => !p.shownWhen).slug)), "off, control: a post with no switch is listed everywhere");
  } finally { await srv.stop(); }
}

// ------------------------------------------- credits on, sessions off
{
  const srv = await bootServer({ stores: "blog-switched-credits", env: { ...BASE_ENV, ...CREDITS_ON }, unset: [...Object.keys(SESSION_ON), "MPP_SESSIONS"] });
  try {
    const on = await listed(srv.url);
    ok(all(on(CARD)), "credits on: the card post is in /blog, /blog.xml and the sitemap");
    ok(none(on(WEATHER)) && await servedLikeUnknown(srv.url, WEATHER), "sessions off: the weather post is listed nowhere and answers as an unknown post");
    const r = await fetch(`${srv.url}/blog/${CARD}`);
    const html = await r.text();
    const t = text(html);
    ok(r.status === 200 && t.includes(CLAUDE_NAME_NOTICE), "credits on: the card post answers 200 and prints the shared name notice");
    ok(/<code>https:\/\/agent402\.tools\/mcp\/credits<\/code>/.test(html) && html.includes('href="/credits"') && html.includes('href="/start"'), "credits on: the connector address is code and /credits and /start are links");
  } finally { await srv.stop(); }
}

// ------------------------------------------------- credits and sessions on
{
  const srv = await bootServer({ stores: "blog-switched-on", env: { ...BASE_ENV, ...CREDITS_ON, ...SESSION_ON } });
  try {
    const on = await listed(srv.url);
    ok(all(on(CARD)) && all(on(WEATHER)), "on: both switched posts are in /blog, /blog.xml and the sitemap");
    const r = await fetch(`${srv.url}/blog/${WEATHER}`);
    const html = await r.text();
    // Tags read as spaces and outbound links carry a hidden arrow: the credit is
    // compared without the arrow, with link text joined back to its punctuation.
    const joined = text(html.replace(/<span class="ml-out"[^>]*>[^<]*<\/span>/g, "")).replace(/\(\s+/g, "(").replace(/\s+([).,])/g, "$1");
    ok(r.status === 200 && joined.includes(ATTRIBUTIONS["open-meteo-copernicus-geonames"]), "on: the weather post prints the weather tools' data credit, read from its module");
    ok(html.includes(`href="${OPEN_METEO_SITE_URL}"`) && html.includes(`href="${CC_BY_4_URL}"`) && html.includes(`href="${GEONAMES_SITE_URL}"`), "on: the credit links Open-Meteo, the licence and GeoNames");
    ok(html.includes('href="/pricing"') && html.includes('href="/weather"'), "on: /pricing and /weather are links");
  } finally { await srv.stop(); }
}

// ------------------------------------- Lightning: all three wires, then one off
{
  const srv = await bootServer({ stores: "blog-switched-ln-on", env: { ...BASE_ENV, ...LIGHTNING_ON } });
  try {
    const on = await listed(srv.url);
    ok(all(on(LIGHTNING)), "all three Lightning wires on: the Lightning post is in /blog, /blog.xml and the sitemap");
    const r = await fetch(`${srv.url}/blog/${LIGHTNING}`);
    const html = await r.text();
    const t = text(html);
    ok(r.status === 200 && t.includes("Most of our own tools priced $0.007 or more now take bitcoin in sats over Lightning") && !t.includes("$0.005"), "all on: the post's floor is the LIGHTNING_MIN_PRICE_USD setting, not a typed price");
    ok(html.includes('href="/lightning"'), "all on: /lightning is a link");
    ok(!t.includes("signed receipt"), "all on, FREE_MODE (no receipt signer mounted): the served post carries no signed-receipt clause");
  } finally { await srv.stop(); }
}
for (const off of ["MPP_LIGHTNING", "X402_LNBTC", "L402"]) {
  const env = { ...BASE_ENV, ...LIGHTNING_ON };
  delete env[off];
  const srv = await bootServer({ stores: `blog-switched-ln-${off.toLowerCase()}`, env, unset: [off] });
  try {
    const on = await listed(srv.url);
    ok(none(on(LIGHTNING)) && await servedLikeUnknown(srv.url, LIGHTNING), `${off} off, the other two wires on: the Lightning post is listed nowhere and answers as an unknown post`);
  } finally { await srv.stop(); }
}

console.log(`\ntest-blog-switched-posts: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
