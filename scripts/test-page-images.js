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
//   5. robots.txt is read first, for the page a redirect lands on too;
//   6. only photos of the page are listed (src/page-status.js judgePhotos):
//      a beacon, a 1x1 pixel, a logo in the header, an icon, a sprite and an
//      off-host tracker are named in skipped with their reason, a CDN host that
//      serves most of the pictures is kept, allowHosts keeps more;
//   7. a lazy loader's real address is read from data-src, data-lazy-src,
//      data-srcset, data-original and a custom attribute (bv-img-url) while
//      src is a placeholder;
//   8. every page has a status: 403, 429 (Retry-After), 500, 503 with
//      Retry-After, 404 and a bot check page are errors naming it; polite
//      mode spaces reads of a host and stops at its first host-wide refusal
//      (429, Retry-After; a bot check on a polite read stops that page only; never a 401 or 403 on
//      one path), sending nothing; the room-types pack on a blocked page answers an error with
//      the status, before any photo is asked about (nothing to settle).
// Needs Playwright Chromium: under CI a missing browser fails; locally it skips loudly.
//
//   node scripts/test-page-images.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { readFileSync } from "node:fs";
import { PNG as pngjs } from "pngjs";
import { __test } from "../src/tools/render.js";
import { __test as robotsGate } from "../src/tools/robots-gate.js";
import { readPageImages, pageImagesInput, shapeImages, photoRows, PAGE_IMAGES_LIMITS, PAGE_IMAGES_TOOL, loadChallenged } from "../src/tools/page-images.js";
import { judgePhotos, siteOf, statusOfAnswer, statusOfLoadError, retryAfterSeconds, allowHostsInput, PAGE_STATUSES } from "../src/page-status.js";
import { POLITE, politeTurnFor, noteRefusal, __test as polite } from "../src/tools/polite-hosts.js";
import { toolErrorFields } from "../src/tool-error-fields.js";
import { stableErrorCode } from "../src/stable-error-code.js";
import { __test as runner } from "../src/tools/skill-runner.js";
import { ALL_SKILL_PACKS } from "../src/skills.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { isHost } from "./lib/url-host.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const thrown = async (p) => { try { await p; return null; } catch (e) { return e; } };

const PNG = readFileSync(new URL("../assets/fixtures/sample-kitchen.png", import.meta.url)); // 800x500
const ICON = pngjs.sync.write(new pngjs({ width: 16, height: 16 }));
const HEAVY = Buffer.concat([PNG, Buffer.alloc(400_000)]);
const lazy0 = () => `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 3"></svg>').toString("base64")}`;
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
  // A resort room page: the photos, and everything that is not one.
  "/resort/suite": () => `<title>Ocean Suite - Sample Resort</title>
<header><img src="/img/srrlogo.png" alt="Sample Resort"></header>
<nav><img src="/img/menu-photo.jpg" alt="Menu"></nav>
<h1>Ocean Suite</h1><p>Sleeps 4. Full kitchen with a dishwasher.</p>
<div class="gallery">
<img src="/rooms/kitchen.png" alt="Ocean Suite kitchen">
<img src="https://pics.resortcdn.example/rooms/bedroom.jpg" width="800" height="500" alt="Bedroom">
<img src="https://pics.resortcdn.example/rooms/bath.jpg" width="800" height="500" alt="Bath">
<img src="https://pics.resortcdn.example/rooms/balcony.jpg" width="800" height="500" alt="Balcony">
<img src="${lazy0()}" bv-img-url="https://pics.resortcdn.example/rooms/bv-living.jpg" alt="Living room">
<img src="/blank.gif" data-src="/rooms/ds-view.jpg" alt="View">
<img data-lazy-src="/rooms/dls-pool.jpg" alt="Pool">
<img src="${lazy0()}" data-srcset="/rooms/set-400.jpg 400w, /rooms/set-1200.jpg 1200w" alt="Dining">
<img src="${lazy0()}" data-original="/rooms/orig-lobby.jpg" alt="Lobby">
</div>
<img src="https://beacons.tracker.example/v1/star.gif?u=1&e=view" alt="">
<img src="/px.png" width="1" height="1">
<img src="https://ads.tracker.example/banner.jpg" width="600" alt="Sale">
<img src="/img/follow-icon.jpg" width="400" alt="Follow us">
<img src="/img/sheet.png" class="sprite sprite-arrows" width="400">`,
  "/s403": () => `<title>Forbidden</title><p>No.</p>`,
  "/s429": () => `<title>Slow down</title>`,
  "/s500": () => `<title>Oops</title>`,
  "/s503ra": () => `<title>Busy</title>`,
  "/challenge": () => `<title>Just a moment...</title><div id="challenge-running">Checking your browser</div>`,
};
const STATUS_OF = { "/s403": [403, {}], "/s429": [429, { "retry-after": "120" }], "/s500": [500, {}], "/s503ra": [503, { "retry-after": "30" }] };
const server = http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  const page = Object.hasOwn(PAGES, req.url) ? PAGES[req.url] : null;
  if (typeof page === "function") { const html = page; const [code, extra] = STATUS_OF[req.url] || [200, {}]; res.writeHead(code, { "content-type": "text/html", ...extra }); return res.end(`<!doctype html><html><body>${html()}</body></html>`); }
  if (req.url === "/moved") { res.writeHead(302, { location: "/closed/page" }); return res.end(); }
  if (req.url.startsWith("/go?to=")) { res.writeHead(302, { location: decodeURIComponent(req.url.slice(7)) }); return res.end(); }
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

  // --- offline: the photo judgment, the status words, polite mode ---------------
  {
    const row = (url, extra = {}) => ({ url, alt: null, width: null, height: null, position: null, inGallery: true, foundIn: "img", facts: {}, ...extra });
    const rows = [
      row("https://www.resort.example/rooms/kitchen.jpg"),
      row("https://img.resort.example/rooms/bath.jpg"),
      row("https://pics.resortcdn.example/a.jpg"), row("https://pics.resortcdn.example/b.jpg"), row("https://pics.resortcdn.example/c.jpg"),
      row("https://beacons.tracker.example/v1/star.gif?u=1"),
      row("https://www.resort.example/t/pixel.png", { facts: { naturalWidth: 1, naturalHeight: 1 } }),
      row("https://www.resort.example/img/tiny.png", { facts: { declaredWidth: 1 } }),
      row("https://www.resort.example/img/crrlogo.png"),
      row("https://www.resort.example/img/hero.jpg", { facts: { inChrome: true } }),
      row("https://www.resort.example/img/arrows.png", { facts: { cls: "ui sprite" } }),
      row("https://www.resort.example/img/badge.png", { alt: "Site icon" }),
      row("https://www.resort.example/rooms/iconic-view.jpg", { alt: "An iconic view" }),
      row("https://ads.tracker.example/banner.jpg"),
      row("https://www.resort.example/rooms/narrow.jpg", { width: 90 }),
      row("https://stats.tracker.example/collect/hit?x=1"),
    ];
    const j = judgePhotos(rows, { pageUrls: ["https://www.resort.example/rooms/suite"], minWidth: 100 });
    const reason = (u) => j.skipped.find((x) => x.url.endsWith(u))?.reason;
    ok(j.kept.map((x) => x.url.split("/").pop()).join() === "kitchen.jpg,bath.jpg,a.jpg,b.jpg,c.jpg,iconic-view.jpg" && JSON.stringify(j.cdnHosts) === '["pics.resortcdn.example"]',
      `the page's own site (any subdomain) and the CDN host serving most of its pictures are kept (${j.kept.map((x) => x.url)}; ${j.cdnHosts})`);
    ok(reason("star.gif?u=1") === "beacon" && reason("pixel.png") === "tracking_pixel" && reason("tiny.png") === "tracking_pixel" && reason("crrlogo.png") === "logo" && reason("hero.jpg") === "logo" && reason("arrows.png") === "logo" && reason("badge.png") === "logo" && reason("banner.jpg") === "off_host" && reason("narrow.jpg") === "below_min_width" && reason("hit?x=1") === "beacon",
      `a beacon, a pixel, a logo by name, by place and by class, an icon by alt, an off-host tracker and a narrow image are each named with their reason (${JSON.stringify(j.skipped.map((x) => [x.url.split("/").pop(), x.reason]))})`);
    ok(j.kept.length + j.skipped.length === rows.length, "nothing is dropped unsaid: every image is kept or named in skipped");
    const wide = judgePhotos(rows, { pageUrls: ["https://www.resort.example/"], allowHosts: allowHostsInput("tracker.example") });
    ok(wide.kept.some((x) => isHost(x.url, "ads.tracker.example")) && !wide.kept.some((x) => /star\.gif|collect\/hit/.test(x.url)), "allowHosts keeps a host's photos, never its beacons");
    ok(judgePhotos([row("https://a.example/x.jpg")], { pageUrls: ["https://b.example/"], allowHosts: ["*"] }).kept.length === 1 && judgePhotos([row("https://a.example/x.jpg")], { pageUrls: ["https://b.example/"] }).skipped[0]?.reason === "off_host", '"*" keeps every host; one lone image on another site is off_host');
    ok(siteOf("www.hotel.co.uk") === "hotel.co.uk" && siteOf("cdn.hotel.com") === "hotel.com" && siteOf("127.0.0.1") === "127.0.0.1", "a host's site: two labels, three under a country's second level, an address is its own");
    ok((await thrown(Promise.resolve().then(() => allowHostsInput([{}]))))?.statusCode === 400 && (await thrown(Promise.resolve().then(() => pageImagesInput({ url: "https://x", allowHosts: "bad host!" }))))?.statusCode === 400, "a bad allowHosts is a 400");
    const pr = photoRows([{ url: "https://h.example/a-300x200.jpg" }, { url: "https://h.example/a.jpg", width: 1600 }, { url: "https://h.example/logo.png", width: 500 }], { pageUrls: ["https://h.example/p"] });
    ok(pr.images.length === 1 && pr.images[0].url === "https://h.example/a.jpg" && !("facts" in pr.images[0]) && pr.skipped.length === 1 && pr.skippedPartial.complete === true, `resized copies fold before the judgment and no fact rides out (${JSON.stringify(pr)})`);

    ok(statusOfAnswer(403) === "blocked" && statusOfAnswer(401) === "blocked" && statusOfAnswer(429) === "rate_limited" && statusOfAnswer(503, { retryAfter: 30 }) === "rate_limited" && statusOfAnswer(500) === "server_error" && statusOfAnswer(404) === "not_found" && statusOfAnswer(410) === "not_found" && statusOfAnswer(200, { challenge: true }) === "blocked" && statusOfAnswer(200) === "ok" && statusOfAnswer(418) === "http_error",
      "each HTTP answer has its word");
    ok(statusOfLoadError(new Error("net::ERR_NAME_NOT_RESOLVED at https://x")) === "dns" && statusOfLoadError(new Error("page.goto: Timeout 12000ms exceeded")) === "timeout" && statusOfLoadError(new Error("net::ERR_CONNECTION_REFUSED")) === "unreachable" && statusOfLoadError({ robotsDisallowed: true }) === "blocked" && statusOfLoadError(new Error("other")) === null,
      "a load that failed before an answer has its word");
    ok(retryAfterSeconds("120") === 120 && retryAfterSeconds(new Date(Date.now() + 60_000).toUTCString()) >= 58 && retryAfterSeconds("99999999") === 3600 && retryAfterSeconds("soon") === null, "Retry-After reads seconds or a date, capped at an hour");
    ok(toolErrorFields(Object.assign(new Error("x"), { statusCode: 422, pageStatus: "blocked" })).pageStatus === "blocked" && !("pageStatus" in toolErrorFields(Object.assign(new Error("x"), { pageStatus: "made-up" }))) && PAGE_STATUSES.includes("dns"), "pageStatus rides an error's fields, from its fixed vocabulary only");

    // Polite mode, on a test clock: no read here waits on a real timer.
    polite.clear();
    let now = 1_000_000;
    polite.setNow(() => now);
    const gone = new AbortController(); gone.abort();
    const first = await thrown(politeTurnFor("https://p.example/1"));
    const second = await thrown(politeTurnFor("https://p.example/2", gone.signal)); // its turn is reserved, then the caller left
    const third = await thrown(politeTurnFor("https://p.example/3", gone.signal));
    const fourth = await thrown(politeTurnFor("https://p.example/4"));
    ok(first === null && second?.statusCode === 499 && third?.statusCode === 499 && fourth?.statusCode === 429 && fourth.hint === "polite-wait" && fourth.retryAfter === Math.ceil((3 * POLITE.gapMs) / 1000),
      `reads of one host are spaced ${POLITE.gapMs} ms apart; a turn past ${POLITE.maxWaitMs} ms is answered at once (${fourth?.statusCode} ${fourth?.message})`);
    ok((await thrown(politeTurnFor("https://other.example/"))) === null, "another host has its own turns");
    // The changelog says what stops what: the host on a rate limit or a
    // Retry-After, only the page on a bot check.
    for (const rel of ["../CHANGELOG.md", "../src/changelog.js"]) {
      const text = readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\s*\n\s*/g, " ");
      ok(!/stops them only on a rate limit, a Retry-After or a bot check/.test(text) && /stops reads of the host only on a rate limit or a Retry-After; a bot check stops only that page/.test(text),
        `${rel} says a bot check stops only that page, the host only on a rate limit or a Retry-After`);
    }
    // Only a host-wide signal stops a host: a 401 or 403 on one path is that
    // path's answer (any caller can ask for a closed path), so it stops nobody.
    noteRefusal(["q.example"], "blocked", 403, null);
    noteRefusal(["q.example"], "blocked", 401, null, { polite: true });
    noteRefusal(["q.example"], "blocked", 403, null, { challenge: true });
    ok((await thrown(politeTurnFor("https://q.example/room-2"))) === null && !polite.host("q.example")?.stopUntil, "a 401 or 403 on one path, or a bot check on a read that was not polite, stops no polite read of the host");
    // A bot check met on a polite read stops that page only, keyed on its
    // full address (origin, path and query): any caller picks the page (a
    // contact form's captcha widget, a title echoing a query), so it never
    // stops the host's other pages or the same path with another query.
    now += POLITE.gapMs;
    noteRefusal(["q.example"], "blocked", 403, null, { challenge: true, polite: true, urls: ["https://q.example/contact?x=1"] });
    ok(!polite.host("q.example")?.stopUntil && (await thrown(politeTurnFor("https://q.example/room-2"))) === null, "a bot check on one polite page leaves the host's other pages served");
    const stopped = await thrown(politeTurnFor("https://q.example/contact?x=1"));
    now += POLITE.gapMs;
    const otherQuery = await thrown(politeTurnFor("https://q.example/contact?y=2"));
    ok(otherQuery === null, `a bot check on one polite page leaves the same path with another query served (${otherQuery?.message || "read"})`);
    ok(stopped?.statusCode === 422 && stopped.pageStatus === "blocked" && stopped.hint === "polite-stop" && stopped.retryAfter === POLITE.stopMs / 1000 && toolErrorFields(stopped).pageStatus === "blocked", `after a bot check on a polite read, a polite read of that page stops at once, with its status (${stopped?.message})`);
    now += POLITE.stopMs;
    ok((await thrown(politeTurnFor("https://q.example/contact"))) === null, "the page's stop ends after POLITE.stopMs");
    noteRefusal(["s.example"], "blocked", 403, 60);
    const told = await thrown(politeTurnFor("https://s.example/"));
    ok(told?.hint === "polite-stop" && told.retryAfter === 60, "a 403 that carries a Retry-After stops the host for that long");
    noteRefusal(["t.example"], "blocked", null, 45);
    const toldBare = await thrown(politeTurnFor("https://t.example/"));
    ok(toldBare?.hint === "polite-stop" && /\(a Retry-After\)/.test(toldBare.message) && !/bot check/.test(toldBare.message), `a host stop with no status names the Retry-After that set it (${toldBare?.message})`);
    noteRefusal(["r.example"], "rate_limited", 429, 30);
    const slow = await thrown(politeTurnFor("https://r.example/"));
    now += 31_000;
    ok(slow?.pageStatus === "rate_limited" && slow.retryAfter === 30 && (await thrown(politeTurnFor("https://r.example/"))) === null, "a 429's Retry-After is how long reads of it stop");
    polite.setNow(null); polite.clear();
  }

  const blocked = await thrown(readPageImages({ url: `${BASE}/rooms` }));
  ok(blocked?.statusCode === 400 && !hits.some((h) => h.includes("/rooms")), `a private address is refused and never fetched (${blocked?.statusCode})`);

  __test.setNetworkGuard({ assertPublicUrl: async (u) => new URL(u), hostIsPublic: async (h) => h === "127.0.0.1" });
  let r;
  try { r = await readPageImages({ url: `${BASE}/rooms`, minWidth: 100, includeText: true, allowHosts: ["cdn.example"] }); } catch (e) {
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
    const why = (end, list = r.skipped) => list.find((x) => x.url.endsWith(end))?.reason;
    ok(why("/icon.png") === "below_min_width" && why("/pixel.gif") === "tracking_pixel" && r.pageStatus === "ok", `each one left out is named with its reason (${JSON.stringify(r.skipped)})`);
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

    // --- 6 and 7: a resort page's photos, its lazy ones, and what is not a photo ----
    const resort = await readPageImages({ url: `${BASE}/resort/suite`, minWidth: 100 });
    const got = (end) => resort.images.find((i) => i.url.endsWith(end));
    const left = (end) => resort.skipped.find((x) => x.url.endsWith(end))?.reason;
    ok(["/rooms/kitchen.png", "/rooms/bedroom.jpg", "/rooms/bath.jpg", "/rooms/balcony.jpg"].every(got) && JSON.stringify(resort.cdnHosts) === '["pics.resortcdn.example"]',
      `the page's own photos and its CDN host's are listed (${resort.images.map((i) => i.url.replace(BASE, ""))}; cdn ${resort.cdnHosts})`);
    ok(got("/rooms/bv-living.jpg")?.alt === "Living room", "a placeholder's real address in a custom attribute (bv-img-url) is read");
    ok(got("/rooms/ds-view.jpg") && got("/rooms/dls-pool.jpg") && got("/rooms/set-1200.jpg") && !got("/rooms/set-400.jpg") && got("/rooms/orig-lobby.jpg") && !got("/blank.gif"),
      "data-src behind a blank gif, data-lazy-src, data-srcset (its largest copy) and data-original are read");
    ok(left("/img/srrlogo.png") === "logo" && left("/img/menu-photo.jpg") === "logo" && left("star.gif?u=1&e=view") === "beacon" && left("/px.png") === "tracking_pixel" && left("/banner.jpg") === "off_host" && left("/img/follow-icon.jpg") === "logo" && left("/img/sheet.png") === "logo",
      `the logo in the header, an image in the navigation, the beacon, the 1x1 pixel, the off-host tracker, the icon and the sprite are each named in skipped (${JSON.stringify(resort.skipped.map((x) => [x.url.replace(BASE, ""), x.reason]))})`);
    ok(!resort.images.some((i) => /tracker|logo|icon|sprite|px\.png|menu-photo/.test(i.url)), "none of them is listed as a photo");

    // --- 8: a status for every page --------------------------------------------
    const statusCase = async (path, want, extra = () => true) => {
      const before = hits.length;
      const e = await thrown(readPageImages({ url: `${BASE}${path}` }));
      ok(e?.statusCode === 422 && e.pageStatus === want && toolErrorFields(e).pageStatus === want && extra(e) && hits.length > before, `${path}: an error with pageStatus ${want}, never an empty list (${e?.statusCode} ${e?.pageStatus} ${e?.message?.slice(0, 80)})`);
    };
    await statusCase("/s403", "blocked", (e) => e.upstreamStatus === 403);
    await statusCase("/s429", "rate_limited", (e) => e.retryAfter === 120 && toolErrorFields(e).retryAfterSeconds === 120);
    await statusCase("/s500", "server_error");
    await statusCase("/s503ra", "rate_limited", (e) => e.retryAfter === 30);
    await statusCase("/challenge", "blocked", (e) => e.hint === "bot-challenge");
    await statusCase("/nope", "not_found");

    // Polite mode stops at the host's first host-wide refusal (here a 429
    // with no Retry-After): no request is sent.
    polite.clear();
    noteRefusal(["127.0.0.1"], "rate_limited", 429, null, { polite: true });
    const beforeStop = hits.length;
    const stoppedRead = await thrown(readPageImages({ url: `${BASE}/resort/suite`, polite: true }));
    ok(stoppedRead?.pageStatus === "rate_limited" && stoppedRead.hint === "polite-stop" && hits.length === beforeStop, `a polite read of a host that refused one sends nothing and names the status (${stoppedRead?.message})`);
    // A bot check on one polite page stops that page, never the host's others.
    polite.clear();
    const checked = await thrown(readPageImages({ url: `${BASE}/challenge`, polite: true }));
    const beforeOther = hits.length;
    const other = await thrown(readPageImages({ url: `${BASE}/resort/suite`, polite: true }));
    ok(checked?.hint === "bot-challenge" && !polite.host("127.0.0.1")?.stopUntil && other?.hint !== "polite-stop" && hits.length > beforeOther, `a bot check on one polite page leaves the host's other polite reads served (${other?.message || "read"})`);
    const beforeAgain = hits.length;
    const again = await thrown(readPageImages({ url: `${BASE}/challenge`, polite: true }));
    ok(again?.hint === "polite-stop" && again.pageStatus === "blocked" && hits.length === beforeAgain, `a polite read of the page that answered a bot check sends nothing (${again?.message})`);
    // One caller's 403 on one path stops nobody's polite reads of the host.
    polite.clear();
    const pathClosed = await thrown(readPageImages({ url: `${BASE}/s403`, polite: true }));
    const beforeNext = hits.length;
    const next = await thrown(readPageImages({ url: `${BASE}/resort/suite`, polite: true }));
    ok(pathClosed?.pageStatus === "blocked" && next?.hint !== "polite-stop" && hits.length > beforeNext, `a 403 on one path leaves the host's other polite reads served (${next?.message || "read"})`);
    ok((await readPageImages({ url: `${BASE}/resort/suite` })).pageStatus === "ok", "a read without polite mode is not stopped");
    polite.clear();
    // A host-wide refusal seen by a read without polite mode (a 429) still
    // marks the host for polite reads; a 403 on one path does not.
    await thrown(readPageImages({ url: `${BASE}/s403` }));
    ok(!polite.host("127.0.0.1")?.stopUntil, "a 403 seen by a read without polite mode marks nothing");
    await thrown(readPageImages({ url: `${BASE}/s429` }));
    ok(polite.host("127.0.0.1")?.pageStatus === "rate_limited", "a 429 seen by any read stops later polite reads of the host");
    polite.clear();
    // A redirect to another host that answers 429 stops that host only: the
    // host that redirected never refused, so its polite reads go on.
    __test.setNetworkGuard({ assertPublicUrl: async (u) => new URL(u), hostIsPublic: async (h) => h === "127.0.0.1" || h === "localhost" });
    const away = `http://localhost:${server.address().port}/s429`;
    const redirected = await thrown(readPageImages({ url: `${BASE}/go?to=${encodeURIComponent(away)}` }));
    const beforeVictim = hits.length;
    const victim = await thrown(readPageImages({ url: `${BASE}/resort/suite`, polite: true }));
    ok(redirected?.pageStatus === "rate_limited" && polite.host("localhost")?.stopUntil > 0 && !polite.host("127.0.0.1")?.stopUntil && victim?.hint !== "polite-stop" && hits.length > beforeVictim,
      `a 429 reached through a redirect stops the host that answered it, never the host that redirected (${victim?.message || "read"})`);
    __test.setNetworkGuard({ assertPublicUrl: async (u) => new URL(u), hostIsPublic: async (h) => h === "127.0.0.1" });
    polite.clear();

    // --- the room-types pack on a blocked page: an error, nothing asked, nothing settled --
    {
      const calls = [];
      const inlineHandlers = {
        "page-images": (input) => { calls.push("page-images"); return PAGE_IMAGES_TOOL.handler(input); },
        "html-meta": () => { calls.push("html-meta"); return { jsonLd: [] }; },
        "image-describe": () => { calls.push("image-describe"); return { results: [], overall: null }; },
      };
      const ctx = { packIndex: new Map(ALL_SKILL_PACKS.map((p) => [p.slug, p])), catalog: {}, inlineHandlers };
      const e = await thrown(runner.runPack("room-types", { url: `${BASE}/s403`, question: "Is there a dishwasher?" }, ctx));
      const fields = e ? toolErrorFields(e) : {};
      ok(e?.statusCode >= 400 && e.statusCode < 500 && fields.failedSteps?.[0]?.slug === "page-images" && fields.failedSteps[0].pageStatus === "blocked" && fields.failedSteps[0].upstreamStatus === 403 && calls.join() === "page-images",
        `a blocked page: the pack answers ${e?.statusCode} (x402 settles nothing under a 4xx) with pageStatus blocked, and no photo is asked about (${calls.join()}; ${JSON.stringify(fields.failedSteps)})`);
      polite.clear();
      calls.length = 0;
      const okRun = await runner.runPack("room-types", { url: `${BASE}/resort/suite`, question: "Is there a dishwasher?" }, ctx);
      const pi = okRun.steps.find((st) => st.slug === "page-images");
      // html-meta's own read of this test host is refused by the address guard: a partial answer.
      const meta = okRun.steps.find((st) => st.slug === "html-meta");
      ok(pi?.ok && pi.result.pageStatus === "ok" && meta && !meta.ok && calls.join() === "page-images,image-describe", `some steps failing: the 200 carries the page's status and each failed step (${pi?.result?.pageStatus}; ${calls.join()}; html-meta ${meta?.statusCode})`);
    }

    const closed = await thrown(readPageImages({ url: `${BASE}/closed/page` }));
    ok(closed?.statusCode === 403 && closed.pageStatus === "blocked" && !hits.some((h) => /closed/.test(h)), `a page robots.txt closes is refused before it is loaded, with pageStatus blocked (${closed?.statusCode})`);
    const moved = await thrown(readPageImages({ url: `${BASE}/moved` }));
    ok(moved?.statusCode === 403, `a redirect to a page robots.txt closes answers nothing (${moved?.statusCode})`);
    // The robots refusal reads blocked, robots_txt: errorCode blocked, never
    // invalid_input, on the direct route and in the room-types pack.
    for (const [label, err] of [["closed", closed], ["redirected", moved]]) {
      const f = toolErrorFields(err);
      ok(f.pageStatus === "blocked" && f.blockedReason === "robots_txt" && stableErrorCode(err.statusCode, f) === "blocked", `the ${label} robots refusal reads pageStatus blocked, blockedReason robots_txt, errorCode blocked (${JSON.stringify({ ps: f.pageStatus, br: f.blockedReason, code: stableErrorCode(err.statusCode, f) })})`);
    }
    {
      const ctx = { packIndex: new Map(ALL_SKILL_PACKS.map((p) => [p.slug, p])), catalog: {}, inlineHandlers: { "page-images": (input) => PAGE_IMAGES_TOOL.handler(input), "html-meta": () => ({ jsonLd: [] }), "image-describe": () => ({ results: [], overall: null }) } };
      const e = await thrown(runner.runPack("room-types", { url: `${BASE}/closed/page`, question: "Is there a dishwasher?" }, ctx));
      const f = e ? toolErrorFields(e) : {};
      ok(e?.statusCode === 422 && f.pageStatus === "blocked" && f.blockedReason === "robots_txt" && stableErrorCode(e.statusCode, f) === "blocked", `the room-types pack on a page robots.txt closes answers blocked, robots_txt, never invalid_input (${e?.statusCode} ${f.pageStatus} ${f.blockedReason} ${e ? stableErrorCode(e.statusCode, f) : ""})`);
    }
    const gone = await thrown(readPageImages({ url: `${BASE}/nope` }));
    ok(gone?.statusCode === 422 && gone.pageStatus === "not_found", `a page that answers 404 is an error, never an empty list (${gone?.statusCode})`);
    ok(PAGE_IMAGES_LIMITS.navTimeoutMs + PAGE_IMAGES_LIMITS.readMs < 30_000 && __test.state().active === 0, "a read is bounded under 30 s and every browser slot is free again");
  }
} finally {
  __test.setNetworkGuard(null);
  server.close();
}
// A bot check by the navigation's own headers (the rule the fetch helper reads),
// with no live browser: the browser hands over a lower-cased header record.
{
  for (const h of [{ "cf-mitigated": "challenge" }, { "x-vercel-mitigated": "challenge" }, { "x-amzn-waf-action": "captcha" }]) ok(loadChallenged({ headers: h }) === true, `a navigation with ${JSON.stringify(h)} is a bot check`);
  ok(loadChallenged({ shown: true }) === true, "the page's own check still counts");
  // The browser read decides by this function on the navigation's headers (its
  // live path needs a browser, so the wiring is read from the source).
  const src = (await import("node:fs")).readFileSync(new URL("../src/tools/page-images.js", import.meta.url), "utf8");
  ok(/challenge = loadChallenged\(\{ shown: challenge, headers: navHeaders \}\);/.test(src) && /navHeaders = r\.headers\(\)/.test(src), "the browser read judges its bot check by loadChallenged on the navigation's own headers");
  ok(loadChallenged({ headers: { server: "cloudflare", "cf-ray": "x" } }) === false && loadChallenged({ headers: { "cf-mitigated": "none" } }) === false && loadChallenged({ headers: null }) === false && loadChallenged() === false, "controls: other headers, other values and no headers are no bot check");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
