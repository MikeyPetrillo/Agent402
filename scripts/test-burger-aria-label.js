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

// A finger drag, as touch events (start, moves, end) sent to the page: the
// browser turns them into a scroll as it does a reader's finger. A synthesized
// touch scroll gesture never scrolls any page in headless Chromium on Linux
// (the CI runner), so the controls below would read nothing there.
async function touchDrag(cdp, x, y, up) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let i = 1; i <= 10; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - (up * i) / 10 }] });
  // The finger rests before it lifts, so the drag ends with no fling and the
  // page stops where the drag left it (a later scrollTo is not overridden).
  await new Promise((r) => setTimeout(r, 200));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - up }] });
  await new Promise((r) => setTimeout(r, 200));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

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
  const st = () => page.evaluate(() => { const b = document.querySelector(".ml-burger"); return { expanded: b.getAttribute("aria-expanded"), label: b.getAttribute("aria-label"), focused: document.activeElement === b, overflow: getComputedStyle(document.documentElement).overflow, controls: b.getAttribute("aria-controls"), menu: !!document.getElementById(b.getAttribute("aria-controls") || "-") }; });
  const s0 = await st();
  ok(s0.controls === "ml-mobile-menu" && s0.menu, `the burger names the menu it opens (aria-controls ${s0.controls})`);
  ok(s0.overflow !== "hidden", `closed: the page scrolls (root overflow ${s0.overflow})`);
  await burger.click();
  const s1 = await st();
  ok(s1.expanded === "true" && s1.overflow === "hidden", `open: the page under the menu holds still (root overflow ${s1.overflow})`);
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
  await page.close();

  // The page under the open menu holds still for a wheel and a touch drag, on a
  // long page and on a short one whose open menu leaves the page in view below
  // it; the backdrop covers the viewport under the bar; closing gives the
  // reader back the same scroll position.
  const touchCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  for (const path of ["/", "/reports/fund"]) {
    const p = await touchCtx.newPage();
    await p.goto(`${BASE}${path}`, { waitUntil: "load" });
    const room = await p.evaluate(() => document.documentElement.scrollHeight - innerHeight);
    ok(room > 200, `${path}: the page is taller than the screen, so a scroll could move it (${room}px of room)`);
    await p.evaluate(() => window.scrollTo(0, 120));
    await p.waitForFunction(() => Math.round(scrollY) === 120);
    // Control: with the menu closed the same wheel and drag do move the page.
    await p.mouse.move(195, 780);
    await p.mouse.wheel(0, 300);
    await p.waitForFunction(() => Math.round(scrollY) !== 120, null, { timeout: 5000 }).catch(() => {});
    const moved = await p.evaluate(() => Math.round(scrollY));
    ok(moved !== 120, `${path}: control, a wheel over the closed page scrolls it (scrollY ${moved})`);
    // And a touch drag, before the menu has ever opened: the gesture itself
    // moves this page (the same drag under the open menu must not).
    const cdp = await touchCtx.newCDPSession(p);
    await p.evaluate(() => window.scrollTo(0, 120));
    await p.waitForFunction(() => Math.round(scrollY) === 120);
    await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await touchDrag(cdp, 195, 700, 300);
    await p.waitForFunction(() => Math.round(scrollY) !== 120, null, { timeout: 5000 }).catch(() => {});
    const dragged = await p.evaluate(() => Math.round(scrollY));
    ok(dragged !== 120, `${path}: control, a touch drag on the page before the menu opens scrolls it (scrollY ${dragged})`);
    await p.evaluate(() => window.scrollTo(0, 120));
    await p.waitForFunction(() => Math.round(scrollY) === 120);
    await p.locator(".ml-burger").click();
    // The open menu joins the sticky bar's flow, and scroll anchoring keeps the
    // page's content where it was on screen: read the position it settles at.
    await p.waitForTimeout(200);
    const held = await p.evaluate(() => Math.round(scrollY));
    const shade = await p.evaluate(() => {
      const menu = document.getElementById("ml-mobile-menu").getBoundingClientRect();
      const y = Math.max(4, Math.min(innerHeight - 4, Math.round(menu.bottom) + 20));
      const hit = document.elementFromPoint(195, y);
      const cover = getComputedStyle(document.body, "::after");
      return { menuBottom: Math.round(menu.bottom), y, hitBody: hit === document.body, position: cover.position, top: cover.top, bottom: cover.bottom, bg: cover.backgroundColor };
    });
    ok(shade.menuBottom < 844 - 40, `${path}: the open menu leaves part of the screen below it (bottom ${shade.menuBottom})`);
    ok(shade.position === "fixed" && shade.top === "0px" && shade.bottom === "0px" && shade.hitBody && !/rgba\(0, 0, 0, 0\)|transparent/.test(shade.bg), `${path}: a backdrop covers the viewport under the open menu (${JSON.stringify(shade)})`);
    await p.mouse.move(195, shade.y);
    await p.mouse.wheel(0, 400);
    await p.waitForTimeout(400);
    const afterWheel = await p.evaluate(() => Math.round(scrollY));
    ok(afterWheel === held, `${path}: a wheel under the open menu leaves the page still (scrollY ${afterWheel}, held at ${held})`);
    await touchDrag(cdp, 195, shade.y, 300);
    await p.waitForTimeout(400);
    const afterTouch = await p.evaluate(() => Math.round(scrollY));
    ok(afterTouch === held, `${path}: a touch drag under the open menu leaves the page still (scrollY ${afterTouch}, held at ${held})`);
    await p.keyboard.press("Escape");
    const back = await p.evaluate(() => ({ y: Math.round(scrollY), open: document.documentElement.classList.contains("ml-menu-open"), focused: document.activeElement === document.querySelector(".ml-burger") }));
    ok(!back.open && back.focused && back.y === 120, `${path}: Escape closes it at the same scroll position, focus on the burger (${JSON.stringify(back)})`);
    // Control: once closed, a touch drag scrolls the page again. The drag is
    // sent after the closed page has rendered two frames (the root's lock is
    // lifted by a class change, and the compositor takes the unlocked root on
    // its next frame; a reader's next touch comes long after it), and the
    // scroll is read when it lands, up to 5 s.
    await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await touchDrag(cdp, 195, 700, 300);
    await p.waitForFunction(() => Math.round(scrollY) !== 120, null, { timeout: 5000 }).catch(() => {});
    const freed = await p.evaluate(() => Math.round(scrollY));
    ok(freed !== 120, `${path}: control, a touch drag on the closed page scrolls it (scrollY ${freed})`);
    await p.close();
  }
  await touchCtx.close();
} finally {
  await browser.close();
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
