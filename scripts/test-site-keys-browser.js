// Keyboard shortcuts (assets/js/site-keys.js) and the /start credits key panel
// (assets/js/credits-setup.js), in a real browser against a server this suite
// boots itself (FREE_MODE, credits on sale with a random guards table, port 0).
//
// Shortcuts: "/" and Ctrl-K or Cmd-K open the tool search, "?" the shortcuts
// sheet; each is a modal dialog named by its heading, Tab stays inside it,
// Escape closes it and focus returns where it was. A key typed in a field is
// never taken (control: the same key outside a field opens the search).
// Panel: a pasted key fills the command and the state block, a malformed one
// is named and leaves the command as it was, and typing makes no request.
// Previews: a card's literal answer keeps its lines.
// WebMCP: a browser without the model-context API never asks for the page tools.
import "./lib/offline-stores.js";
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";
import { makeGuardsTable } from "./lib/credits-guards-table.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const srv = await bootServer({ stores: "site-keys", env: { FREE_MODE: "true", REDIS_URL: "", CREDITS_SALES: "on", CREDITS_GUARDS_JSON: JSON.stringify(makeGuardsTable()), X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const asked = [];
  page.on("request", (r) => asked.push(r.url()));
  await page.goto(`${srv.url}/`, { waitUntil: "load" });
  const openId = () => page.evaluate(() => document.querySelector("dialog[open]")?.id || "");
  const active = () => page.evaluate(() => ({ id: document.activeElement?.id || "", inDialog: !!document.activeElement?.closest("dialog[open]"), tag: document.activeElement?.tagName }));

  ok((await openId()) === "", "no sheet is open on load");
  await page.keyboard.press("/");
  ok((await openId()) === "ml-ks-search", "/ opens the tool search");
  ok((await active()).id === "ml-ks-q", "focus lands in the search field");
  const named = await page.evaluate(() => { const d = document.getElementById("ml-ks-search"); const h = document.getElementById(d.getAttribute("aria-labelledby")); return { h: h?.textContent, label: document.querySelector('label[for="ml-ks-q"]')?.textContent, modal: d.matches(":modal") }; });
  ok(named.h === "Search tools" && !!named.label && named.modal, `the search is a modal dialog named by its heading, its field labeled (${JSON.stringify(named)})`);
  await page.keyboard.type("sha256 hash");
  await page.waitForSelector("#ml-ks-list a", { timeout: 10_000 }).catch(() => {});
  const rows = await page.locator("#ml-ks-list a").count();
  ok(rows > 0, `typing searches the tools (${rows} results)`);
  await page.keyboard.press("ArrowDown");
  const first = await page.evaluate(() => document.activeElement?.closest("#ml-ks-list") ? document.activeElement.getAttribute("href") : null);
  ok(/^\/tools\//.test(first || ""), `ArrowDown moves to the first result (${first})`);
  for (let i = 0; i < 12; i++) await page.keyboard.press("Tab");
  ok((await active()).inDialog, "Tab stays inside the open search");
  await page.keyboard.press("Escape");
  ok((await openId()) === "", "Escape closes the search");
  // Escape from the field while it holds text closes too (a search field's own Escape only clears it).
  await page.keyboard.press("/");
  await page.keyboard.type("qr");
  await page.keyboard.press("Escape");
  ok((await openId()) === "", "Escape in the search field with text in it closes the search");

  // Focus returns where it was: focus a link, open, close.
  await page.locator("main a[href]").first().focus();
  const before = await page.evaluate(() => document.activeElement?.getAttribute("href"));
  await page.keyboard.press("?");
  ok((await openId()) === "ml-ks-help", "? opens the shortcuts sheet");
  const sheet = await page.evaluate(() => [...document.querySelectorAll("#ml-ks-help dd")].map((d) => d.textContent));
  ok(sheet.includes("Search tools") && sheet.includes("Show these shortcuts"), `the sheet lists the shortcuts (${sheet.join(", ")})`);
  for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
  ok((await active()).inDialog, "Tab stays inside the shortcuts sheet");
  await page.keyboard.press("Escape");
  const after = await page.evaluate(() => document.activeElement?.getAttribute("href"));
  ok((await openId()) === "" && after === before, `Escape closes the sheet and focus returns to ${before} (${after})`);

  for (const combo of ["Control+k", "Meta+k"]) {
    await page.keyboard.press(combo);
    ok((await openId()) === "ml-ks-search", `${combo} opens the tool search`);
    await page.keyboard.press("Escape");
  }
  // The close button closes it too.
  await page.keyboard.press("/");
  await page.locator("#ml-ks-search .ml-dlg-close").click();
  ok((await openId()) === "", "the Close button closes the search");

  // Never taken while typing: /tools' own search field receives "/" and "?".
  await page.goto(`${srv.url}/tools`, { waitUntil: "load" });
  await page.locator("#cat-search").focus();
  await page.keyboard.type("a/b?c");
  ok((await openId()) === "" && (await page.inputValue("#cat-search")) === "a/b?c", "/ and ? typed in a field stay in the field");
  await page.keyboard.press("Control+k");
  ok((await openId()) === "", "Ctrl-K in a field is left to the field");
  await page.locator("h1").click();
  await page.keyboard.press("/");
  ok((await openId()) === "ml-ks-search", "control: the same / outside the field opens the search");
  await page.keyboard.press("Escape");

  ok(!asked.some((u) => u.includes("/api/page-tools")), "a browser without the model-context API never asks for the page tools");

  // A preview card's literal answer keeps its lines after the page's wrap passes (data-wrap="off").
  await page.goto(`${srv.url}/free-tools`, { waitUntil: "load" });
  await page.waitForFunction(() => document.documentElement.getAttribute("data-wrap-passes") === "done", null, { timeout: 15_000 }).catch(() => {});
  const jsonLines = await page.evaluate(() => document.querySelector('[data-preview="json-format"] .tpv-pre')?.innerText.split("\n").length || 0);
  ok(jsonLines === 4, `/free-tools: the formatted JSON preview keeps its four lines (${jsonLines})`);

  // The credits key panel.
  await page.goto(`${srv.url}/start`, { waitUntil: "load" });
  ok(await page.locator("#credits-key").count() === 1, "/start shows the credits key panel while credits are on sale");
  const cmd = () => page.locator("#credits-key [data-st-cmd] pre").textContent();
  const state = () => page.locator("[data-st-keystate]").textContent();
  const start = await cmd();
  ok(/AGENT402_CREDITS_KEY=a402_YOUR_KEY/.test(start), `step 1's command marks the key's place (${start})`);
  const n0 = asked.length;
  await page.locator("#st-key").fill("not-a-key");
  ok((await cmd()) === start && (await page.getAttribute("#st-key", "aria-invalid")) === "true" && /a402_/.test(await page.locator("#st-key-err").textContent()), "a malformed key is named and the command is unchanged");
  const key = `a402_ck_${"A1b2-_".repeat(8)}`;
  await page.locator("#st-key").fill(` ${key} `);
  const filled = await cmd();
  ok(filled.includes(`AGENT402_CREDITS_KEY=${key} `) && !filled.includes("a402_YOUR_KEY"), "a pasted key takes the placeholder's place in the command");
  ok((await state()) === "Most are paid from your key" && (await page.getAttribute("[data-st-keystate]", "class")) === "is-set", `the state block says the command holds a key (${await state()})`);
  ok((await page.getAttribute("#st-key", "aria-invalid")) === "false", "the field reads valid");
  await page.waitForTimeout(300);
  const sent = asked.slice(n0).filter((u) => !/\/js\/|\/fonts\/|\.png|\.svg|\.jpg/.test(u));
  ok(sent.length === 0 && !asked.some((u) => u.includes(key)), `typing the key makes no request (${sent.join(", ") || "none"})`);
  ok(await page.evaluate((k) => !document.cookie.includes(k) && !JSON.stringify({ ...localStorage }).includes(k) && !JSON.stringify({ ...sessionStorage }).includes(k), key), "the key is in no cookie or web storage");
  await page.locator("#st-key").fill("");
  ok((await cmd()) === start, "clearing the field puts the placeholder back");

  // A phone: the sheet fits the screen.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await phone.goto(`${srv.url}/`, { waitUntil: "load" });
  await phone.keyboard.press("/");
  const box = await phone.locator("#ml-ks-search").boundingBox();
  ok(box && box.x >= 0 && box.x + box.width <= 390, `the search fits a 390px screen (${box && Math.round(box.width)}px)`);
  await phone.close();
} finally {
  await browser.close();
  await srv.stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
