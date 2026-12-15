#!/usr/bin/env node
// /lightning, the page for paying in bitcoin over Lightning, reads the rail's
// switches (src/lightning-page.js):
//
//   node scripts/test-lightning-page.js
//
// OFF (FREE_MODE boot, no Lightning settings): /lightning answers exactly as
// an unknown path does, and the sitemap, /llms-full.txt and /start name no
// /lightning page.
// ON (FREE_MODE boot with the three wires on, the test wallet and a fixed
// rate): the page is served with its title and one h1; it says the home
// page's paid-before-the-run sentence word for word; every dollar figure on it
// is the rail's floor or the example route's catalog price (read from
// /api/pricing), and the floor is the rail's own setting; it lists each route
// kind Lightning is not offered on, a client for each wire and the refund
// claim; it links /pricing, the wiki page and /start; the sitemap and
// /llms-full.txt (where the pages are listed) list it; /start links it in its
// Lightning line; and the page carries the security header set of a page.
// Offline: a server with one wire on shows that wire's client alone, and a
// floor set by LIGHTNING_MIN_PRICE_USD is the floor the page prints.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { stripScripts, stripTags, decodeEntities } from "./lib/html-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { LIGHTNING_CHARGE_NOTE } = await import("../src/lightning-rail.js");
const { lightningNotOfferedPlain, LIGHTNING_NOT_OFFERED, LIGHTNING_NOT_OFFERED_PLAIN, LIGHTNING_EXAMPLE_SLUG, LIGHTNING_DOCS_PATH, usdText } = await import("../src/lightning-pay-copy.js");
const { lightningMinPriceUsd } = await import("../src/lightning-config.js");
const { lightningPage, LIGHTNING_PAGE_PATH, LIGHTNING_PAGE_TITLE } = await import("../src/lightning-page.js");

const text = (html) => decodeEntities(stripTags(stripScripts(html))).replace(/\s+/g, " ");
const dollars = (t) => [...t.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
const sitemapText = async (url) => {
  const idx = await (await fetch(`${url}/sitemap.xml`)).text();
  const subs = [...idx.matchAll(/<loc>([^<]+sitemap-[^<]+\.xml)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
  return idx + (await Promise.all(subs.map(async (p) => (await fetch(`${url}${p}`)).text()))).join("\n");
};

const WIRES_ON = {
  MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet",
  LIGHTNING_WALLET_MNEMONIC: `test-fake:${randomBytes(6).toString("hex")}`, LIGHTNING_MEMORY_STORE: "on",
  LIGHTNING_TEST_RATE_USD: "100000", MPP_SECRET_KEY: randomBytes(16).toString("hex"),
};
const LN_KEYS = [...Object.keys(WIRES_ON), "LIGHTNING_WALLET_URL", "LIGHTNING_WALLET_SECRET", "LIGHTNING_MIN_PRICE_USD"];

// ---------------------------------------------------------------- offline
{
  const saved = Object.fromEntries(LN_KEYS.map((k) => [k, process.env[k]]));
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  for (const k of LN_KEYS) delete process.env[k];
  const catalog = { [`GET /api/${LIGHTNING_EXAMPLE_SLUG}`]: { slug: LIGHTNING_EXAMPLE_SLUG, price: "$0.005" } };
  ok(lightningPage("https://example.test", catalog) === null, "offline: every wire off, the page is null");
  Object.assign(process.env, { ...WIRES_ON, X402_LNBTC: "", L402: "" });
  const one = lightningPage("https://example.test", catalog) || "";
  ok(/mppx/.test(one) && !/PAYMENT-SIGNATURE/.test(one) && !/L402 macaroon/.test(one), "offline: with MPP lightning alone on, the page shows that wire's client and no other");
  process.env.LIGHTNING_MIN_PRICE_USD = "0.02";
  const floored = text(lightningPage("https://example.test", catalog) || "");
  ok(floored.includes(`priced ${usdText(0.02)} or more`) && usdText(lightningMinPriceUsd()) === "$0.02", "offline: the floor printed is the rail's setting (LIGHTNING_MIN_PRICE_USD)");
  ok(LIGHTNING_NOT_OFFERED.every((k) => k in LIGHTNING_NOT_OFFERED_PLAIN) && lightningNotOfferedPlain().length === LIGHTNING_NOT_OFFERED.filter((k) => LIGHTNING_NOT_OFFERED_PLAIN[k] !== null).length, "offline: every route kind Lightning is not offered on has a sentence or is stated otherwise (the floor as a price; scripts/test-lightning-not-offered.js holds the list to the rail's reasons)");
  restore();
}

// ---------------------------------------------------------------- OFF
{
  const srv = await bootServer({ stores: "ln-page-off", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" }, unset: LN_KEYS });
  try {
    const page = await fetch(`${srv.url}${LIGHTNING_PAGE_PATH}`);
    const unknown = await fetch(`${srv.url}/lightning-not-a-page`);
    const [pb, ub] = [await page.text(), await unknown.text()];
    ok(page.status === 404 && page.status === unknown.status && page.headers.get("content-type") === unknown.headers.get("content-type") && pb === ub, `off: ${LIGHTNING_PAGE_PATH} answers as an unknown path (${page.status})`);
    ok(!pb.includes(LIGHTNING_PAGE_TITLE), "off: the not-found answer carries none of the page");
    ok(!(await sitemapText(srv.url)).includes(`${LIGHTNING_PAGE_PATH}<`), "off: the sitemap does not list the page");
    ok(!(await (await fetch(`${srv.url}/llms-full.txt`)).text()).includes(`${LIGHTNING_PAGE_PATH})`), "off: /llms-full.txt (where the pages are listed) does not list the page");
    const start = await (await fetch(`${srv.url}/start`)).text();
    ok(!/data-st-lightning/.test(start) && !start.includes(`href="${LIGHTNING_PAGE_PATH}"`), "off: /start has no Lightning line");
  } finally { await srv.stop(); }
}

// ---------------------------------------------------------------- ON
{
  const srv = await bootServer({ stores: "ln-page-on", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", ...WIRES_ON } });
  try {
    const r = await fetch(`${srv.url}${LIGHTNING_PAGE_PATH}`);
    const html = await r.text();
    const t = text(html);
    ok(r.status === 200 && /text\/html/.test(r.headers.get("content-type") || ""), `on: ${LIGHTNING_PAGE_PATH} is served (${r.status})`);
    ok(new RegExp(`<title>[^<]*${LIGHTNING_PAGE_TITLE}`).test(html) && (html.match(/<h1[\s>]/g) || []).length === 1, "on: its title names it and it has one h1");
    ok(t.includes(LIGHTNING_CHARGE_NOTE), "on: it says the home page's paid-before-the-run sentence word for word");
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const rows = pricing.tools || pricing.catalog || pricing.routes || Object.values(pricing).find(Array.isArray) || [];
    const example = rows.find((x) => x && x.slug === LIGHTNING_EXAMPLE_SLUG);
    const examplePrice = example ? Number(String(example.priceUsd ?? example.price ?? "").replace(/[^0-9.]/g, "")) : NaN;
    const floor = lightningMinPriceUsd({ ...process.env, ...WIRES_ON });
    const shownFloor = /data-ln-floor>\$([\d.]+)</.exec(html);
    const shownPrice = /data-ln-price>\$([\d.]+)</.exec(html);
    ok(shownFloor && Number(shownFloor[1]) === floor, `on: the floor shown (${shownFloor?.[1]}) is the rail's floor (${floor})`);
    ok(Number.isFinite(examplePrice) && shownPrice && Number(shownPrice[1]) === examplePrice, `on: the example route's price shown (${shownPrice?.[1]}) is its catalog price on /api/pricing (${examplePrice})`);
    const figures = dollars(t);
    const stray = figures.filter((n) => n !== floor && n !== examplePrice);
    ok(figures.length >= 2 && stray.length === 0, `on: every dollar figure on the page is the floor or the catalog price (${figures.length} read${stray.length ? `; not a price: ${stray.join(", ")}` : ""})`);
    ok(lightningNotOfferedPlain().every((s) => t.includes(s)), "on: every route kind Lightning is not offered on is listed in words");
    ok(/mppx/.test(html) && /PAYMENT-SIGNATURE/.test(html) && /L402 macaroon/.test(html) && /refund-claim/.test(html), "on: a client for each wire and the refund claim are shown");
    ok(["/pricing", LIGHTNING_DOCS_PATH, "/start"].every((h) => html.includes(`href="${h}"`)), "on: it links /pricing, the wiki page and /start");
    ok(r.headers.get("x-content-type-options") === "nosniff" && /frame-ancestors/.test(r.headers.get("content-security-policy") || "") && !!r.headers.get("strict-transport-security"), "on: it carries a page's security headers");
    ok((await sitemapText(srv.url)).includes(`${LIGHTNING_PAGE_PATH}<`), "on: the sitemap lists the page");
    ok((await (await fetch(`${srv.url}/llms-full.txt`)).text()).includes(`${LIGHTNING_PAGE_PATH})`), "on: /llms-full.txt lists the page with the other pages");
    const start = await (await fetch(`${srv.url}/start`)).text();
    const line = /<p[^>]*data-st-lightning[^>]*>([\s\S]*?)<\/p>/.exec(start);
    ok(line && line[1].includes(`href="${LIGHTNING_PAGE_PATH}"`) && /bitcoin/.test(line[1]) && text(line[1]).includes(`priced ${usdText(floor)} or more`), "on: /start's Lightning line names bitcoin and the floor and links the page");
  } finally { await srv.stop(); }
}

console.log(`\ntest-lightning-page: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
