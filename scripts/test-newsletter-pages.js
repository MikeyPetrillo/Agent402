#!/usr/bin/env node
// Where the newsletter form is drawn, on two booted servers: with the
// newsletter on, one form per page (footer, changelog, blog, its own page, the
// thanks page and the balance page, the last two with an unticked box); with
// it off, no form, no script and no styles anywhere. No signup is posted.
import "./lib/offline-stores.js";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const BASE = { FREE_MODE: "true", POW_SECRET: "newsletter-pages-secret", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", CREDITS_SALES: "on", CREDITS_BALANCE_MAX_USD: "50", CREDITS_DAILY_MAX_USD: "1000", STRIPE_SECRET_KEY: "sk_test_x" };
const ON = { ...BASE, NEWSLETTER: "on", EMAIL_FROM: "news@example.test", RESEND_API_KEY: "rk_test_unused", COMPANY_POSTAL_ADDRESS: "1 Test Road", NEWSLETTER_SECRET: "newsletter-pages-secret-0123456789abcdef" };
const PAGES = { "/": "footer", "/pricing": "footer", "/tools": "footer", "/privacy": "footer", "/changelog": "changelog", "/changelog/archive": "changelog", "/blog": "blog", "/newsletter": "page", "/credits/thanks?session=cs_test_1": "thanks", "/credits/account": "balance" };
const [on, off] = await Promise.all([bootServer({ stores: "newsletter-on", env: ON }), bootServer({ stores: "newsletter-off", env: { ...ON, NEWSLETTER: "" } })]);
const get = async (s, p) => { const r = await fetch(s.url + p); return { status: r.status, html: await r.text(), h: r.headers }; };
try {
  for (const [p, src] of Object.entries(PAGES)) {
    const a = await get(on, p), forms = a.html.match(/<form class="nl[\s\S]*?<\/form>/g) || [];
    ok(a.status === 200 && forms.length === 1 && forms[0].includes(`name="source" value="${src}"`), `${p}: one form, source ${src} (${a.status}, ${forms.length})`);
    ok((a.html.match(/src="\/js\/newsletter\.js/g) || []).length === 1, `${p}: its script once`);
    ok(forms[0]?.includes('type="checkbox"') === ["thanks", "balance"].includes(src) && !/checked/.test(forms[0] || ""), `${p}: ${["thanks", "balance"].includes(src) ? "an unticked box" : "no box"}`);
    ok(["Havok Holdings LLC", "1 Test Road", "help@agent402.tools", "offers from us"].every((w) => forms[0]?.includes(w)), `${p}: the form names the sender, its postal address, a contact and the offers`);
    const b = await get(off, p);
    ok(!/newsletter|class="nl/i.test(b.html), `${p}: nothing of it while off`);
  }
  ok((await get(off, "/newsletter")).status === 404, "/newsletter does not exist while off");
  const own = await get(on, "/newsletter");
  ok(/noindex/.test(own.h.get("x-robots-tag") || ""), "/newsletter is not for search engines");
  const js = await get(on, "/js/newsletter.js");
  ok(js.status === 200 && !/posthog|gtag|dataLayer/.test(js.html), "the script is served and hands nothing to a counter");
  const bad = await get(on, "/newsletter/unsubscribe?id=nl_aaaaaaaaaaaa&k=x"), badOff = await get(off, "/newsletter/unsubscribe?id=nl_aaaaaaaaaaaa&k=x");
  ok(bad.status === 400 && badOff.status === 400, "the unsubscribe page answers whether on or off");
  const cross = await fetch(`${on.url}/api/newsletter`, { method: "POST", headers: { "content-type": "application/json", origin: "https://elsewhere.test" }, body: '{"email":"a@example.com"}' });
  ok(cross.status === 403, "a post from another site is refused");
  const none = await fetch(`${on.url}/api/newsletter`, { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, body: '{"email":"nope"}' });
  ok(none.status === 400, "a bad address is a 400");
  ok((await get(on, "/__operator/newsletter.json")).status === 404, "the operator's routes are closed to visitors");
} finally { on.child.kill("SIGKILL"); off.child.kill("SIGKILL"); }
console.log(`\ntest-newsletter-pages: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
