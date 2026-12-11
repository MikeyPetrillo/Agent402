// Locks the hamburger menu aria-label fix (2026-08-16 audit): a402ToggleMenu()
// already correctly toggled aria-expanded, but never touched aria-label,
// which stayed "Open menu" permanently even while the menu was open - a
// screen reader user activating it never heard confirmation the menu opened,
// and had no way to know the SAME control now closes it.
//
// Verified via a real browser (Playwright) clicking the actual button, not a
// static check that both label strings exist somewhere in the source.
//
// Requires a booted server (same TARGET_URL convention as other page tests):
//   FREE_MODE=true PORT=3000 node src/server.js
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-burger-aria-label.js
import { chromium } from "playwright";

const BASE = process.env.TARGET_URL || "http://127.0.0.1:3000";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } }); // burger only shows below the collapse breakpoint
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });

  const burger = page.locator(".ml-burger");
  ok(await burger.count() === 1, "the hamburger button is present at mobile width");

  const before = await burger.evaluate((el) => ({ label: el.getAttribute("aria-label"), expanded: el.getAttribute("aria-expanded") }));
  ok(before.label === "Open menu", `closed state: aria-label is "Open menu" (got "${before.label}")`);
  ok(before.expanded === "false", `closed state: aria-expanded is "false" (got "${before.expanded}")`);

  await burger.click();
  const opened = await burger.evaluate((el) => ({ label: el.getAttribute("aria-label"), expanded: el.getAttribute("aria-expanded") }));
  ok(opened.label === "Close menu", `open state: aria-label flips to "Close menu" (got "${opened.label}")`);
  ok(opened.expanded === "true", `open state: aria-expanded flips to "true" (got "${opened.expanded}")`);

  await burger.click();
  const closed = await burger.evaluate((el) => ({ label: el.getAttribute("aria-label"), expanded: el.getAttribute("aria-expanded") }));
  ok(closed.label === "Open menu", `closed again: aria-label flips back to "Open menu" (got "${closed.label}")`);
  ok(closed.expanded === "false", `closed again: aria-expanded flips back to "false" (got "${closed.expanded}")`);

  // Escape closes the open menu and returns focus to the burger; a tap
  // outside the menu closes it; the page under the open menu does not scroll
  // (DESIGN.md "Controls and focus").
  const st = () => page.evaluate(() => { const b = document.querySelector(".ml-burger"); return { expanded: b.getAttribute("aria-expanded"), label: b.getAttribute("aria-label"), focused: document.activeElement === b, overflow: getComputedStyle(document.body).overflow, controls: b.getAttribute("aria-controls"), menu: !!document.getElementById(b.getAttribute("aria-controls") || "-") }; });
  const s0 = await st();
  ok(s0.controls === "ml-mobile-menu" && s0.menu, `the burger names the menu it opens (aria-controls ${s0.controls})`);
  ok(s0.overflow !== "hidden", `closed: the page scrolls (body overflow ${s0.overflow})`);
  await burger.click();
  const s1 = await st();
  ok(s1.expanded === "true" && s1.overflow === "hidden", `open: the page under the menu holds still (body overflow ${s1.overflow})`);
  await page.locator("#ml-mobile-menu a[href]").first().focus();
  await page.keyboard.press("Escape");
  const s2 = await st();
  ok(s2.expanded === "false" && s2.label === "Open menu" && s2.focused && s2.overflow !== "hidden", `Escape closes it, returns focus to the burger and lets the page scroll (${JSON.stringify(s2)})`);
  await page.keyboard.press("Escape");
  const s3 = await st();
  ok(s3.expanded === "false", "Escape with the menu closed leaves it closed");
  await burger.click();
  // The open menu can fill the screen under the bar, so the tap lands on the page's main region directly.
  await page.evaluate(() => document.getElementById("main").dispatchEvent(new MouseEvent("click", { bubbles: true })));
  const s4 = await st();
  ok(s4.expanded === "false", `a tap outside the menu closes it (${JSON.stringify(s4)})`);
  await burger.click();
  await page.locator("#ml-mobile-menu .ml-mm-h").first().click();
  const s5 = await st();
  ok(s5.expanded === "true", `a tap inside the menu leaves it open (${JSON.stringify(s5)})`);
  // A group heading is a disclosure: the tap above opened the first group. Every
  // row and heading is a 44px touch target, with every group open.
  const firstOpen = await page.evaluate(() => document.querySelector("#ml-mobile-menu details.ml-mm-d").open);
  ok(firstOpen, "a tap on a group heading opens that group (<details>)");
  const short = await page.evaluate(() => { document.querySelectorAll("#ml-mobile-menu details").forEach((d) => { d.open = true; }); return [...document.querySelectorAll("#ml-mobile-menu a[href], #ml-mobile-menu summary")].filter((el) => el.getBoundingClientRect().height > 0).map((el) => [el.textContent.trim().slice(0, 30), Math.round(el.getBoundingClientRect().height)]).filter(([, h]) => h < 44); });
  ok(short.length === 0, `every tap-menu row and group heading is at least 44px tall (short: ${JSON.stringify(short)})`);
} finally {
  await browser.close();
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
