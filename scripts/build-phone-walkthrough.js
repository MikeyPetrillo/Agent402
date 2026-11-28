#!/usr/bin/env node
// Builds the /start phone walkthrough (assets/media/phone-walkthrough.*):
// a screen recording of this server's own public pages at phone width, made
// in headless Chromium, so the repo states where every frame came from.
//
//   BASE_URL=https://agent402.tools FREE_MODE=true PORT=3000 node src/server.js
//   TARGET_URL=http://127.0.0.1:3000 node scripts/build-phone-walkthrough.js
//
// BASE_URL makes the pages print the public connector address. The run
// records /start (the phone card: Copy address, the test prompt and the
// answer it looks for) and /tools (the Works on phone filter), never another
// site, then encodes a VP9 WebM and an H.264 MP4 with ffmpeg, takes the
// poster from the phone card, and writes the WebVTT captions from the times
// each step began.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.TARGET_URL || "http://127.0.0.1:3000";
const OUT = fileURLToPath(new URL("../assets/media/", import.meta.url));
const W = 390, H = 844;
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

await page.goto(`${BASE}/start`, { waitUntil: "load" });
cue("Open the Start here page on your phone.");
await wait(1800);
await glide("#phone"); await wait(1200);
cue("Tap Add to Claude to open the connector dialog in claude.ai, then choose Continue and Add.");
poster = (Date.now() - t0) / 1000;
await wait(3200);
await glide("#phone .st-url", "center"); await wait(900);
cue("Or tap Copy address and paste it under Customize, then Connectors.");
await page.locator("#phone .st-copy").tap(); await wait(2600);
await glide('#phone .ml-code[data-name="the first prompt"]', "center"); await wait(900);
cue("In the Claude app, copy and ask the test prompt.");
await page.locator('#phone .ml-code[data-name="the first prompt"] .ml-code-copy').tap(); await wait(2600);
cue("It works when Claude answers with a hash that starts with 2cf24dba.");
await glide("#phone [data-st-success]", "center"); await wait(3000);
cue("On the tools page, tap Works on phone to list the tools that run from your phone.");
await page.goto(`${BASE}/tools`, { waitUntil: "load" }); await wait(500);
await glide("#filter"); await wait(1000);
await page.locator('.tl-filter input[name="phone"]').tap(); await wait(2200);
await page.mouse.wheel(0, 500); await wait(2000);
cues[cues.length - 1].end = (Date.now() - t0) / 1000;
const video = page.video();
await ctx.close();
const raw = join(work, "raw.webm");
renameSync(await video.path(), raw);
await browser.close();

const ff = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
const scale = "fps=15";
ff(["-i", raw, "-vf", scale, "-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-row-mt", "1", "-deadline", "good", "-an", join(OUT, "phone-walkthrough.webm")]);
ff(["-i", raw, "-vf", scale, "-c:v", "libx264", "-preset", "slow", "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", join(OUT, "phone-walkthrough.mp4")]);
ff(["-ss", poster.toFixed(2), "-i", raw, "-frames:v", "1", "-q:v", "5", join(OUT, "phone-walkthrough.jpg")]);
const ts = (s) => { const ms = Math.round(s * 1000); const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, sec = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`; };
writeFileSync(join(OUT, "phone-walkthrough.vtt"), `WEBVTT\n\n${cues.map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join("\n")}`);
rmSync(work, { recursive: true, force: true });
console.log(`wrote ${cues.length} captions, poster at ${poster.toFixed(2)} s`);
