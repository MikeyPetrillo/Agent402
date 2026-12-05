#!/usr/bin/env node
// page-images (src/tools/page-images.js) on the real Chromium pool, against a
// fixture server on port 0:
//   1. the largest srcset copy, a lazy loader's hidden address, a full-size
//      link, a CSS background, a gallery's own list and a slider's later slides
//      are all listed, with alt text, size and position;
//   2. minWidth drops what is narrower and keeps what is of unknown width;
//   3. a click never submits a form, leaves the page or sends a POST;
//   4. a gallery that never ends, a page that freezes, a page that rewrites its
//      own globals and a page heavy with images each end inside a bound, and
//      the answer says what was left out;
//   5. robots.txt is read first, for the page a redirect lands on too.
// Needs Playwright Chromium: under CI a missing browser fails; locally it skips loudly.
//
//   node scripts/test-page-images.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { readFileSync } from "node:fs";
import { PNG as pngjs } from "pngjs";
import { __test } from "../src/tools/render.js";
import { __test as robotsGate } from "../src/tools/robots-gate.js";
import { readPageImages, pageImagesInput, shapeImages, PAGE_IMAGES_LIMITS, PAGE_IMAGES_TOOL } from "../src/tools/page-images.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const thrown = async (p) => { try { await p; return null; } catch (e) { return e; } };

const PNG = readFileSync(new URL("../assets/fixtures/sample-kitchen.png", import.meta.url)); // 800x500
const ICON = pngjs.sync.write(new pngjs({ width: 16, height: 16 }));
const HEAVY = Buffer.concat([PNG, Buffer.alloc(400_000)]);
const lazy = (u) => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 600" width="900" height="600" x-url="${Buffer.from(u).toString("base64")}"></svg>`).toString("base64")}`;
let BASE = "";
const hits = [];
const PAGES = {
  "/rooms": () => `<title>Rooms</title><nav><h2>Menu</h2></nav><h1>Sea Suite</h1><p>Sleeps 4. Full kitchen.</p>
<img src="/a-300.png" srcset="/a-300.png 300w, /a-1600.png 1600w" alt="Living room">
<img src="${lazy(`${BASE}/lazy-real.png`)}" alt="Lazy kitchen">
<a href="/full-size.png"><img src="/thumb.png" width="120" alt="Balcony"></a>
<div style="background-image:url(/background.png);height:50px"></div>
<div class="gallery" data-images='["https:\\/\\/cdn.example\\/hidden-one.jpg"]'></div>
<img src="/icon.png" width="16" style="width:16px"><img src="/pixel.gif" width="1">
<div class="slider"><img id="s" src="/slide-0.png" alt="Slide"><button class="slick-next" aria-label="Next">›</button></div>
<form action="/submit" method="post"><button class="next" aria-label="Next">Next</button></form>
<a class="next" href="/other-page">Next page</a><button class="next" id="post" aria-label="Next photo">x</button>
<iframe src="/frame"></iframe>
<footer>Free parking for the footer</footer>
<script>let n=0;document.querySelector(".slick-next").onclick=()=>{if(n<4)document.getElementById("s").src="/slide-"+(++n)+".png"};
document.getElementById("post").onclick=()=>{fetch("/api/book",{method:"POST"});location.href="/left"};</script>`,
  "/endless": () => `<title>Endless</title><div class="gallery"><div id="g"></div><button class="swiper-button-next" aria-label="Next slide">›</button></div>
<script>let n=0;document.querySelector("button").onclick=()=>{const i=new Image();i.src="/e-"+(++n)+".png";document.getElementById("g").append(i)}</script>`,
  "/frozen": () => `<title>Frozen</title><img src="/a-300.png" alt="Seen"><button class="next" aria-label="Next">›</button><script>document.querySelector("button").onclick=()=>{for(;;){}}</script>`,
  "/hostile": () => `<title>Hostile</title><img src="/a-300.png" alt="Real"><script>Array.prototype.push=()=>{throw 1};Array.prototype.map=()=>["x"];JSON.stringify=()=>"{}";Map.prototype.set=()=>{throw 1};document.querySelectorAll=()=>[];window.__a402={dump:()=>({images:[{url:"https://evil.example/forged.png"}]})}</script>`,
  "/heavy": () => `<title>Heavy</title>${Array.from({ length: 12 }, (_, i) => `<img src="/heavy-${i}.png" width="400" height="250" loading="lazy"><div style="height:3000px"></div>`).join("")}`,
  "/closed/page": () => `<title>Closed</title><img src="/secret.png">`,
};
const server = http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  const page = Object.hasOwn(PAGES, req.url) ? PAGES[req.url] : null;
  if (typeof page === "function") { const html = page; res.writeHead(200, { "content-type": "text/html" }); return res.end(`<!doctype html><html><body>${html()}</body></html>`); }
  if (req.url === "/moved") { res.writeHead(302, { location: "/closed/page" }); return res.end(); }
  if (req.url === "/pixel.gif") { res.writeHead(200, { "content-type": "image/gif" }); return res.end(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")); }
  const fixture = /^\/fixtures\/(sample-rooms\.html|sample-kitchen\.png|sample-bedroom\.png)$/.exec(req.url);
  if (fixture) { res.writeHead(200, { "content-type": fixture[1].endsWith(".html") ? "text/html" : "image/png" }); return res.end(readFileSync(new URL(`../assets/fixtures/${fixture[1]}`, import.meta.url))); }
  if (/\.png$/.test(req.url)) { res.writeHead(200, { "content-type": "image/png" }); return res.end(/heavy/.test(req.url) ? HEAVY : /icon/.test(req.url) ? ICON : PNG); }
  res.writeHead(req.url === "/frame" ? 200 : 404, { "content-type": "text/html" }); res.end("x");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
BASE = `http://127.0.0.1:${server.address().port}`;
robotsGate.setFetchRobots(async () => "User-agent: *\nDisallow: /closed/\n");

try {
  // --- offline: the input and the shaping -------------------------------------
  ok((await thrown(Promise.resolve().then(() => pageImagesInput({ url: "ftp://x" }))))?.statusCode === 400 && (await thrown(Promise.resolve().then(() => pageImagesInput({ url: "https://x", minWidth: -1 }))))?.statusCode === 400 && !FREE_TIER_SLUGS.has("page-images"), "a non-http URL and a negative minWidth are 400s; the tool has no free tier");
  const shaped = shapeImages([{ url: "https://h/a-300x200.jpg", alt: "A" }, { url: "https://h/a.jpg", width: 1600 }, { url: "https://h/icon.png", width: 20 }, { url: "https://h/unknown.png" }, { url: "javascript:1" }], { minWidth: 100 });
  ok(shaped.images.map((i) => i.url).join() === "https://h/a.jpg,https://h/unknown.png" && shaped.images[0].alt === "A", `a resized copy folds into its original, a narrow image is dropped and one of unknown width is kept (${shaped.images.map((i) => i.url)})`);

  const blocked = await thrown(readPageImages({ url: `${BASE}/rooms` }));
  ok(blocked?.statusCode === 400 && !hits.some((h) => h.includes("/rooms")), `a private address is refused and never fetched (${blocked?.statusCode})`);

  __test.setNetworkGuard({ assertPublicUrl: async (u) => new URL(u), hostIsPublic: async (h) => h === "127.0.0.1" });
  let r;
  try { r = await readPageImages({ url: `${BASE}/rooms`, minWidth: 100, includeText: true }); } catch (e) {
    if (e.statusCode !== 503 || !/browser unavailable/i.test(e.message)) throw e;
    if (process.env.CI) ok(false, `Chromium unavailable in CI: ${e.message.slice(0, 120)}`); else console.log(`skip - Playwright Chromium unavailable locally (${e.message.slice(0, 100)})`);
  }
  if (r) {
    // The published example: its own input, run against the fixture page it names, answers what the listing shows
    // (the host swapped; a position's y is the browser's layout and is compared for presence only).
    {
      const { input, output } = PAGE_IMAGES_TOOL.discovery;
      const SITE = "https://agent402.tools";
      const ran = await readPageImages({ ...input, url: input.url.replace(SITE, BASE) });
      const norm = (o) => JSON.parse(JSON.stringify(o).split(BASE).join(SITE), (k, v) => (k === "position" && v ? { x: v.x, width: v.width, height: v.height, y: typeof v.y === "number" } : v));
      const want = norm(output.example), got = norm(ran);
      ok(JSON.stringify(got) === JSON.stringify(want), `the published example output is what its example input returns (${JSON.stringify(got).slice(0, 300)})`);
    }
    const at = (end) => r.images.find((i) => i.url.endsWith(end));
    ok(at("/a-1600.png")?.alt === "Living room" && at("/a-1600.png").width === 1600 && at("/a-1600.png").position?.width > 0 && !at("/a-300.png"), `the largest srcset copy is listed with its alt text, width and position (${JSON.stringify(at("/a-1600.png"))})`);
    ok(at("/lazy-real.png")?.alt === "Lazy kitchen", "a lazy loader's hidden address is read from its placeholder");
    ok(at("/full-size.png")?.alt === "Balcony" && !at("/thumb.png"), "a thumbnail that links its full-size picture lists that picture");
    ok(at("/background.png")?.foundIn === "background" && at("/hidden-one.jpg")?.foundIn === "data", "a CSS background and a gallery's own list are read");
    ok([0, 1, 2, 3, 4].every((n) => at(`/slide-${n}.png`)) && r.gallery.clicks >= 4, `every slide behind the next button is listed (${r.gallery.clicks} clicks)`);
    ok(!at("/icon.png") && !at("/pixel.gif"), "an icon under minWidth and a tracking pixel are left out");
    ok(!hits.some((h) => /^POST|\/submit|\/other-page|\/left/.test(h)), `no click submitted a form, sent a POST or left the page (${hits.filter((h) => /^POST|submit|other|left/.test(h)).join() || "none"})`);
    ok(r.complete === false && r.notReached.some((n) => /embedded frame/.test(n)) && r.notReached.some((n) => /request\(s\) to this site/.test(n)), `the frame and the refused requests are named as not reached (${r.notReached.join("; ")})`);
    ok(/^# Sea Suite$/m.test(r.text) && /Full kitchen/.test(r.text) && !/Menu|footer/.test(r.text), `includeText is the page's text with headings, without its menu and footer (${JSON.stringify(r.text.slice(0, 80))})`);
    ok(!JSON.stringify(r).includes("base64"), "no image bytes are answered");

    const t0 = Date.now();
    const endless = await readPageImages({ url: `${BASE}/endless` }, { limits: { maxClicks: 12 } });
    ok(endless.gallery.clicks === 12 && endless.images.length >= 10 && endless.complete === false && endless.notReached.some((n) => /past 12 clicks/.test(n)), `a gallery that never ends stops at the click limit and says so (${endless.gallery.clicks} clicks, ${endless.images.length} images)`);
    const byTime = await readPageImages({ url: `${BASE}/endless` }, { limits: { maxClicks: 100_000, maxFound: 100_000, readMs: 6_000 } });
    ok(byTime.gallery.stopped === "limit" && Date.now() - t0 < 40_000, `with no click limit it stops on time (${byTime.gallery.clicks} clicks)`);

    const t1 = Date.now();
    const frozen = await thrown(readPageImages({ url: `${BASE}/frozen` }, { limits: { stepMs: 1_000 } }).then((x) => { throw Object.assign(new Error("answered"), { answered: x }); }));
    ok(Date.now() - t1 < 25_000 && (frozen.answered ? frozen.answered.complete === false && frozen.answered.images.length === 1 : frozen.statusCode === 504), `a page that freezes on a click ends in a bound (${Date.now() - t1} ms, ${frozen.answered ? "what was read" : frozen.statusCode})`);

    const hostile = await readPageImages({ url: `${BASE}/hostile` });
    ok(hostile.images.length === 1 && hostile.images[0].alt === "Real", `a page that rewrites its own globals changes nothing that is read (${hostile.images.map((i) => i.url)})`);

    const heavy = await readPageImages({ url: `${BASE}/heavy` }, { limits: { softBytes: 900_000 } });
    const loaded = new Set(hits.filter((h) => /heavy-/.test(h))).size;
    ok(heavy.images.length === 12 && loaded < 12 && heavy.notReached.some((n) => /not downloaded/.test(n)), `past the byte limit images are listed, not downloaded (${loaded} of 12 downloaded)`);

    const closed = await thrown(readPageImages({ url: `${BASE}/closed/page` }));
    ok(closed?.statusCode === 403 && !hits.some((h) => /closed/.test(h)), `a page robots.txt closes is refused before it is loaded (${closed?.statusCode})`);
    const moved = await thrown(readPageImages({ url: `${BASE}/moved` }));
    ok(moved?.statusCode === 403, `a redirect to a page robots.txt closes answers nothing (${moved?.statusCode})`);
    const gone = await thrown(readPageImages({ url: `${BASE}/nope` }));
    ok(gone?.statusCode === 422, `a page that answers 404 is an error, never an empty list (${gone?.statusCode})`);
    ok(PAGE_IMAGES_LIMITS.navTimeoutMs + PAGE_IMAGES_LIMITS.readMs < 30_000 && __test.state().active === 0, "a read is bounded under 30 s and every browser slot is free again");
  }
} finally {
  __test.setNetworkGuard(null);
  server.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
