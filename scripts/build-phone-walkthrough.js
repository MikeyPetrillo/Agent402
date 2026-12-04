#!/usr/bin/env node
// Builds the /start phone walkthrough (assets/media/phone-walkthrough.*):
// a screen recording of this server's own public pages at phone width, made
// in headless Chromium, so the repo states where every frame came from.
//
//   BASE_URL=https://agent402.tools FREE_MODE=true PORT=3000 node src/server.js
//   TARGET_URL=http://127.0.0.1:3000 node scripts/build-phone-walkthrough.js
//   CREDITS=on TARGET_URL=... node scripts/build-phone-walkthrough.js   # phone-credits.*, the card while credits are sold
//
// BASE_URL makes the pages print the public connector address. The run
// records /start's phone card only (Add to Claude, Copy address, the test
// prompt and the answer it looks for), never another site, then encodes a VP9
// WebM and an H.264 MP4 with ffmpeg, takes the poster from the phone card, and
// writes the WebVTT captions from the times each step began.
//
// NO FIGURE IN A FRAME: a recording keeps what it shows, so a tool count, a
// price or a floor figure in a frame would go stale with the catalog. The
// page is never changed for the recording; instead the run starts with the
// phone card already in view, and at every step it reads the text inside the
// viewport and stops the build when it holds a count, a price or a floor
// figure (FIGURE_RE).
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startPage } from "../src/start-page.js";

const BASE = process.env.TARGET_URL || "http://127.0.0.1:3000";
const OUT = fileURLToPath(new URL("../assets/media/", import.meta.url));
const W = 390, H = 844;
const CREDITS = process.env.CREDITS === "on", NAME = CREDITS ? "phone-credits" : "phone-walkthrough";
const work = mkdtempSync(join(tmpdir(), "a402-walkthrough-"));

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, colorScheme: "light", permissions: ["clipboard-read", "clipboard-write"], recordVideo: { dir: work, size: { width: W, height: H } } });
const page = await ctx.newPage();
const t0 = Date.now();
const cues = [];
const cue = (text) => { const at = (Date.now() - t0) / 1000; if (cues.length) cues[cues.length - 1].end = at; cues.push({ start: at, end: null, text }); };
const wait = (ms) => page.waitForTimeout(ms);
const glide = (sel, block = "start") => page.locator(sel).first().evaluate((e, b) => e.scrollIntoView({ behavior: "smooth", block: b }), block);
let poster = 0;
// A count, a price or a floor figure: "500+ tools", "187", "$0.001", "floor".
const FIGURE_RE = /\$\s?\d|\b\d[\d,]*\+?\s+(?:tools?|routes?|packs?|sellers?)\b|\bfloor\b|\b\d{3,}\b/i;
const inView = () => page.evaluate(() => {
  const out = [];
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const t = n.textContent.trim();
    if (!t) continue;
    const r = document.createRange(); r.selectNodeContents(n);
    const b = r.getBoundingClientRect();
    const el = n.parentElement;
    if (!el || b.width === 0 || b.height === 0 || b.bottom <= 0 || b.top >= innerHeight) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") continue;
    out.push(t);
  }
  return out.join(" ");
});
const noFigure = async (step) => {
  // The address, the hash and the name SHA-256 are not figures.
  const text = (await inView()).replace(/https?:\/\/\S+/g, " ").replace(/\bSHA-256\b/gi, " ").replace(/\b[0-9a-f]{8,}\b/gi, " ");
  const m = text.match(FIGURE_RE);
  if (m) { await browser.close(); throw new Error(`a frame at "${step}" shows a figure: "${m[0]}" (choose another region; the page is never changed for the recording)`); }
};

// The page as a server that sells credits renders it.
if (CREDITS) await page.route((u) => u.pathname === "/start", (r) => r.fulfill({ contentType: "text/html", body: startPage("https://agent402.tools", [], { credits: true, connector: true, storefront: true }) }));
// The end of the credits film: a chat drawn here, in no app's look, marked as an
// illustration. The photo came from our own image tool.
const PHOTO = CREDITS ? readFileSync(new URL("./fixtures/phone-credits-photo.jpg", import.meta.url)).toString("base64") : "";
const SCENE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
*{box-sizing:border-box}body{margin:0;background:#f1f3f4;color:#111;font:17px/1.45 -apple-system,"Segoe UI",Roboto,sans-serif;height:100vh;display:flex;flex-direction:column}
header{display:flex;align-items:center;justify-content:space-between;padding:18px 20px;background:#fff;border-bottom:1px solid #dfe3e5;font-weight:600}header span{font-size:13px;font-weight:500;color:#56616a;border:1px solid #cfd6d9;border-radius:999px;padding:3px 10px}
main{flex:1;padding:22px 18px;display:flex;flex-direction:column;gap:14px}.b{max-width:82%;border-radius:16px;padding:12px 15px;opacity:0;transform:translateY(8px);transition:.35s}.on{opacity:1;transform:none}.me{align-self:flex-end;background:#0f1a1e;color:#fff}.app{background:#fff;border:1px solid #dfe3e5}.s{font-size:15px;color:#56616a}
img{display:block;width:100%;border-radius:10px;margin:8px 0 6px}footer{padding:16px 20px;color:#56616a;font-size:14px;text-align:center}</style>
<header>Your work chat<span>Illustration</span></header><main><div class="b me">Make a photo of ripe tomatoes in a garden for our company blog.</div><div class="b app s">Using Agent402 to make the photo</div><div class="b app">Here is your photo.<img alt="" src="data:image/jpeg;base64,${PHOTO}"><span class="s">Paid from your company's card credits. AI-generated.</span></div></main>`;
if (CREDITS) await page.route((u) => u.pathname === "/scene", (r) => r.fulfill({ contentType: "text/html", body: SCENE }));
await page.goto(`${BASE}/start#phone`, { waitUntil: "load" });
await glide("#phone"); await wait(300);
cue("Open the Start here page on your phone, at its phone card.");
await noFigure("phone card"); await wait(1500);
cue("Tap Add to Claude to open the connector dialog in claude.ai, then choose Continue, then Confirm and add.");
poster = (Date.now() - t0) / 1000;
await noFigure("Add to Claude"); await wait(3200);
await glide("#phone .st-url", "center"); await wait(900);
cue("Or tap Copy address and paste it under Customize, then Connectors.");
await page.locator("#phone .st-copy").tap(); await noFigure("Copy address"); await wait(2600);
if (CREDITS) {
  await glide("#phone .st-url", "center"); await wait(400);
  cue("Then tap Connect and sign in with your email. Paid tools use your card credits.");
  await noFigure("sign in"); await wait(2600);
}
if (CREDITS) {
  await page.goto(`${BASE}/scene`); await wait(500);
  const show = (n) => page.locator(".b").nth(n).evaluate((e) => e.classList.add("on"));
  cue("At work, ask your AI app for a photo.");
  await show(0); await noFigure("the question"); await wait(1900);
  await show(1); await wait(2000);
  cue("It uses Agent402, and your company's card credits pay for it. The photo is AI-generated.");
  await show(2); await noFigure("the photo"); await wait(4600);
} else {
  await glide('#phone .ml-code[data-name="the first prompt"]', "center"); await wait(900);
  cue("In the Claude app, copy and ask the test prompt.");
  await page.locator('#phone .ml-code[data-name="the first prompt"] .ml-code-copy').tap(); await noFigure("test prompt"); await wait(2600);
  cue("It works when Claude answers with a hash that starts with 2cf24dba.");
  await glide("#phone [data-st-success]", "center"); await wait(900); await noFigure("success"); await wait(2400);
}
cues[cues.length - 1].end = (Date.now() - t0) / 1000;
const video = page.video();
await ctx.close();
const raw = join(work, "raw.webm");
renameSync(await video.path(), raw);
await browser.close();

const ff = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
const scale = "fps=15";
ff(["-i", raw, "-vf", scale, "-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-row-mt", "1", "-deadline", "good", "-an", join(OUT, `${NAME}.webm`)]);
ff(["-i", raw, "-vf", scale, "-c:v", "libx264", "-preset", "slow", "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", join(OUT, `${NAME}.mp4`)]);
ff(["-ss", poster.toFixed(2), "-i", raw, "-frames:v", "1", "-q:v", "5", join(OUT, `${NAME}.jpg`)]);
const ts = (s) => { const ms = Math.round(s * 1000); const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, sec = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`; };
writeFileSync(join(OUT, `${NAME}.vtt`), `WEBVTT\n\n${cues.map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join("\n")}`);
rmSync(work, { recursive: true, force: true });
console.log(`wrote ${cues.length} captions, poster at ${poster.toFixed(2)} s`);
