// Picture input (src/tools/picture-input.js) and the image edit route that
// reads it (`POST /v1/images/edits`, src/tools/llm-images-fast-kit.js)
// - offline: the picture's URL is answered by an undici MockAgent behind the
// real SSRF dispatcher, the guard's name lookups are stubbed
// (scripts/lib/guard-resolver-stub.js), and the Image API is a stub on
// globalThis.fetch, so nothing leaves the process.
//
// Pins: an https URL is read through the guard and sent on as a data URL at
// its original size; MCP image blocks, embedded resources and https resource
// links are read; http, file: and other schemes, a private address, a
// redirect to one, a gzip body that decodes past the cap, a header that
// declares a huge canvas, a second header and HTML are refused 4xx with no
// upstream call (so nothing is bought or settled); the edit's description
// tells an app to send the original or a URL.
//
//   node scripts/test-picture-input.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.OPENROUTER_API_KEY = "test-key";
import { createServer } from "node:http";
import { gzipSync, deflateSync, crc32 } from "node:zlib";
import { MockAgent, Dispatcher, Dispatcher1Wrapper } from "undici";
const P = await import("../src/tools/picture-input.js");
const K = await import("../src/tools/llm-images-fast-kit.js");
const { examplePngBase64 } = await import("../src/tools/image-size.js");
const { runAsRouteCall } = await import("../src/not-charged.js");
const { stubGuardResolver, oneV4, GUARD_PUBLIC_STAND_IN } = await import("./lib/guard-resolver-stub.js");
// The edit link needs A bound (the private table's, or a stand-in); no rate is checked here.
const { costsOrStandInFromCatalog } = await import("./lib/stand-in-costs.js");
await costsOrStandInFromCatalog("test-picture-input");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const edit = K.IMAGES_FAST_TOOLS.find((t) => t.slug === "v1-images-edit");

// ---- pictures, built from pixels (no binary in the source) ----
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
};
const ihdr = (w, h) => { const b = Buffer.alloc(13); b.writeUInt32BE(w, 0); b.writeUInt32BE(h, 4); b[8] = 8; b[9] = 2; return chunk("IHDR", b); };
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngDeclaring = (w, h, { twoHeaders = false } = {}) => Buffer.concat([SIG, ihdr(w, h), ...(twoHeaders ? [ihdr(300, 300)] : []), chunk("IDAT", deflateSync(Buffer.alloc(64))), chunk("IEND", Buffer.alloc(0))]);
const SQUARE = Buffer.from(examplePngBase64(), "base64"); // 300 x 300
// A large original: 2400 x 1800, the size a phone photo keeps and a chat app's shrunken copy loses.
const LARGE = pngDeclaring(2400, 1800);

// ---- the Image API stub; any other URL goes to the real fetch ----
const realFetch = globalThis.fetch;
const upstream = [];
const IMAGES_URL = K.OPENROUTER_IMAGES_URL;
const fetchSeen = [];
const mock = new MockAgent();
mock.disableNetConnect();
const mockV1 = new Dispatcher1Wrapper(mock);
const PUBLIC = new Set(["img.example.test", "cdn.example.test"]);
class Split extends Dispatcher {
  constructor(real) { super(); this.real = real; }
  dispatch(opts, handler) { return (PUBLIC.has(new URL(opts.origin).hostname) ? mockV1 : this.real).dispatch(opts, handler); }
}
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith(IMAGES_URL)) {
    if (u.endsWith("/endpoints")) return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
    upstream.push(JSON.parse(init.body));
    const json = { created: 1, data: [{ b64_json: "/9j/AA==", media_type: "image/jpeg" }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(json), json: async () => json, headers: { get: () => "application/json" } };
  }
  fetchSeen.push({ url: u, guarded: !!init.dispatcher });
  return realFetch(url, init.dispatcher ? { ...init, dispatcher: new Split(init.dispatcher) } : init);
};
// robots.txt (src/tools/robots-gate.js) is answered here: img.example.test
// disallows /private/ for our fetch token, every other path and host is open.
const { __test: robotsGate } = await import("../src/tools/robots-gate.js");
const robotsSeen = [];
robotsGate.setFetchRobots(async (robotsUrl) => {
  robotsSeen.push(robotsUrl);
  return new URL(robotsUrl).hostname === "img.example.test" ? "User-agent: Agent402-Fetch\nDisallow: /private/\n" : "";
});
const site = mock.get("https://img.example.test");
const cdn = mock.get("https://cdn.example.test");
let steer = () => undefined;
const restoreResolver = stubGuardResolver((host, family) => steer(host, family) ?? oneV4(GUARD_PUBLIC_STAND_IN)(host, family));
const privateServer = createServer((req, res) => { res.writeHead(200, { "content-type": "image/png" }); res.end(SQUARE); });
await new Promise((r) => privateServer.listen(0, "127.0.0.1", r));
const PRIVATE_URL = `http://127.0.0.1:${privateServer.address().port}/secret.png`;

const run = (input) => runAsRouteCall(() => edit.handler(input, null));
const refused = async (input, status, frag, label) => {
  upstream.length = 0;
  let e = null;
  try { await run(input); } catch (x) { e = x; }
  ok(e && e.statusCode === status && String(e.message).includes(frag) && upstream.length === 0, `${label} -> ${status}, nothing bought (${e ? `${e.statusCode} ${String(e.message).slice(0, 100)}` : "no throw"})`);
};
const dataUrlOf = (buf) => `data:image/png;base64,${buf.toString("base64")}`;

try {
  // ---- the listing tells an app what to send ----
  ok(/https URLs/.test(edit.description) && /original size/.test(edit.description) && /shrunken/.test(edit.description), "the edit description asks for the original size or an https URL");
  ok(/https URL/.test(edit.discovery.inputSchema.properties.image.description) && !/not fetched/.test(edit.discovery.inputSchema.properties.image.description), "the image field says an https URL is read");

  // ---- an https URL: read through the guard, sent on whole ----
  {
    site.intercept({ path: "/photo.png" }).reply(200, LARGE, { headers: { "content-type": "image/png" } });
    upstream.length = 0; fetchSeen.length = 0;
    const out = await run({ prompt: "make it green", image: "https://img.example.test/photo.png" });
    ok(out?.data?.[0]?.b64_json && upstream.length === 1, "an https URL is served");
    ok(upstream[0].input_references[0].image_url.url === dataUrlOf(LARGE), "the provider gets the picture at its original size as a data URL, never the caller's URL");
    ok(fetchSeen.length === 1 && fetchSeen[0].guarded, "the read goes through the SSRF dispatcher");
  }
  {
    site.intercept({ path: "/moved.png" }).reply(302, "", { headers: { location: "https://cdn.example.test/real.png" } });
    cdn.intercept({ path: "/real.png" }).reply(200, SQUARE, { headers: { "content-type": "image/png" } });
    site.intercept({ path: "/b.png" }).reply(200, SQUARE, { headers: { "content-type": "image/png" } });
    upstream.length = 0;
    await run({ prompt: "x", image: ["https://img.example.test/moved.png", SQUARE.toString("base64"), "https://img.example.test/b.png"] });
    ok(upstream.length === 1 && upstream[0].input_references.length === 3 && upstream[0].input_references.every((r) => r.image_url.url === dataUrlOf(SQUARE)), "URLs and inline pictures mix, a public redirect is followed, order is kept");
  }

  // ---- MCP shapes: an image block, an embedded resource, an https resource link ----
  {
    upstream.length = 0;
    await run({ prompt: "x", image: { type: "image", data: SQUARE.toString("base64"), mimeType: "image/png" } });
    ok(upstream[0]?.input_references?.[0]?.image_url.url === dataUrlOf(SQUARE), "an MCP image content block is read");
    upstream.length = 0;
    await run({ prompt: "x", image: { type: "resource", resource: { uri: "attachment://photo", blob: SQUARE.toString("base64"), mimeType: "image/png" } } });
    ok(upstream[0]?.input_references?.[0]?.image_url.url === dataUrlOf(SQUARE), "an MCP embedded resource's blob is read");
    site.intercept({ path: "/link.png" }).reply(200, SQUARE, { headers: { "content-type": "image/png" } });
    upstream.length = 0;
    await run({ prompt: "x", image: { type: "resource_link", uri: "https://img.example.test/link.png", name: "photo" } });
    ok(upstream[0]?.input_references?.[0]?.image_url.url === dataUrlOf(SQUARE), "an MCP resource link to an https URL is read");
  }
  await refused({ prompt: "x", image: { type: "resource_link", uri: "file:///Users/someone/photo.png" } }, 400, "file: reference", "an MCP resource link to a file on the caller's device");
  await refused({ prompt: "x", image: "content://media/external/images/1" }, 400, "original size", "a content: reference (says what to send instead)");

  // ---- refusals: no upstream call ----
  await refused({ prompt: "x", image: PRIVATE_URL }, 400, "must be https", "an http URL");
  await refused({ prompt: "x", image: PRIVATE_URL.replace("http:", "https:") }, 400, "private address", "an https URL on a private address");
  steer = (host, family) => (host === "rebind.example.test" ? (family === 4 ? ["127.0.0.1"] : []) : undefined);
  await refused({ prompt: "x", image: "https://rebind.example.test/a.png" }, 400, "private address", "a name that resolves private");
  steer = () => undefined;
  site.intercept({ path: "/to-private.png" }).reply(302, "", { headers: { location: PRIVATE_URL } });
  await refused({ prompt: "x", image: "https://img.example.test/to-private.png" }, 400, "private address", "a redirect to a private address");
  // A body between the fetch guard's own default cap and the picture cap is served:
  // the picture cap, not the guard's default, is the one a URL read meets.
  {
    site.intercept({ path: "/between.png" }).reply(200, gzipSync(Buffer.concat([SQUARE, Buffer.alloc(K.IMAGE_EDIT_MAX_REF_BYTES - 512 * 1024)])), { headers: { "content-type": "image/png", "content-encoding": "gzip" } });
    upstream.length = 0;
    const out = await run({ prompt: "x", image: "https://img.example.test/between.png" });
    ok(out?.data?.[0]?.b64_json && upstream.length === 1, "a picture just under the picture cap (over the fetch guard's default) is read and served");
  }
  site.intercept({ path: "/bomb.png" }).reply(200, gzipSync(Buffer.concat([SQUARE, Buffer.alloc(K.IMAGE_EDIT_MAX_REF_BYTES + 1024)])), { headers: { "content-type": "image/png", "content-encoding": "gzip" } });
  await refused({ prompt: "x", image: "https://img.example.test/bomb.png" }, 413, "over 6 MB", "a gzip body that decodes past the cap (counted after decompression)");
  site.intercept({ path: "/huge.png" }).reply(200, pngDeclaring(60_000, 60_000), { headers: { "content-type": "image/png" } });
  await refused({ prompt: "x", image: "https://img.example.test/huge.png" }, 413, "declares 60000x60000", "a URL whose PNG header declares a huge canvas (pixel bomb)");
  await refused({ prompt: "x", image: pngDeclaring(9_000, 9_000).toString("base64") }, 413, "megapixels", "an inline PNG past the pixel cap");
  await refused({ prompt: "x", image: pngDeclaring(300, 300, { twoHeaders: true }).toString("base64") }, 400, "IHDR", "a PNG with a second IHDR");
  // An animated PNG (an acTL chunk before the image data), inline and by URL.
  {
    const actl = Buffer.alloc(8); actl.writeUInt32BE(2, 0); actl.writeUInt32BE(0, 4);
    const APNG = Buffer.concat([SIG, ihdr(300, 300), chunk("acTL", actl), chunk("IDAT", deflateSync(Buffer.alloc(64))), chunk("IEND", Buffer.alloc(0))]);
    ok(P.pictureSourceOf(APNG.toString("base64"), { label: '"image"', maxBytes: 6 * 1048576 }).b64 !== undefined, "control: the animated PNG is read as inline bytes");
    await refused({ prompt: "x", image: APNG.toString("base64") }, 400, "an animated PNG is not accepted", "an animated PNG sent inline");
    site.intercept({ path: "/animated.png" }).reply(200, APNG, { headers: { "content-type": "image/png" } });
    await refused({ prompt: "x", image: "https://img.example.test/animated.png" }, 400, "an animated PNG is not accepted", "an animated PNG by URL");
  }
  site.intercept({ path: "/page" }).reply(200, "<html>not a picture</html>", { headers: { "content-type": "text/html" } });
  await refused({ prompt: "x", image: "https://img.example.test/page" }, 400, "not a PNG or JPEG", "a URL that answers HTML");
  site.intercept({ path: "/gone.png" }).reply(404, "no");
  upstream.length = 0;
  { let e = null; try { await run({ prompt: "x", image: "https://img.example.test/gone.png" }); } catch (x) { e = x; } ok(e && e.statusCode >= 400 && e.statusCode < 500 && upstream.length === 0, `a URL that answers 404 is the caller's 4xx, nothing bought (${e?.statusCode})`); }
  await refused({ prompt: "x", image: `https://user:pw@img.example.test/a.png` }, 400, "user name or password", "a URL carrying credentials");

  // ---- robots.txt: a disallowed path is refused before it is read ----
  {
    site.intercept({ path: "/private/photo.png" }).reply(200, LARGE, { headers: { "content-type": "image/png" } });
    upstream.length = 0; fetchSeen.length = 0;
    let e = null; try { await run({ prompt: "x", image: "https://img.example.test/private/photo.png" }); } catch (x) { e = x; }
    ok(e?.statusCode === 403 && e.robotsDisallowed === true && e.robotsRule === "Disallow: /private/", `a path robots.txt disallows is the caller's 403 robots_disallowed (${e?.statusCode} ${String(e?.message).slice(0, 80)})`);
    ok(upstream.length === 0 && !fetchSeen.some((f) => f.url.includes("/private/")), "the disallowed picture is never fetched and nothing is bought");
    ok(robotsSeen.includes("https://img.example.test/robots.txt"), "the picture's own site's robots.txt was read");
    let a = null; try { a = await P.pictureInput("https://img.example.test/private/photo.png", { label: '"image"', maxBytes: 6 * 1048576, minSide: 256, maxSide: 8192, maxPixels: 40_000_000 }); } catch (x) { a = x; }
    ok(a?.statusCode === 403, "the shared picture input itself refuses it (every tool that reads a picture URL)");
    // A redirect into a disallowed path: the hop is refused before it is sent.
    site.intercept({ path: "/moved-private.png" }).reply(302, "", { headers: { location: "https://img.example.test/private/hop.png" } });
    site.intercept({ path: "/private/hop.png" }).reply(200, LARGE, { headers: { "content-type": "image/png" } });
    upstream.length = 0; fetchSeen.length = 0;
    let h = null; try { await run({ prompt: "x", image: "https://img.example.test/moved-private.png" }); } catch (x) { h = x; }
    ok(h?.statusCode === 403 && h.robotsDisallowed === true && upstream.length === 0, `a redirect to a path robots.txt disallows is the caller's 403, nothing bought (${h?.statusCode} ${String(h?.message).slice(0, 60)})`);
    ok(!fetchSeen.some((f) => f.url.includes("/private/hop.png")) && mock.pendingInterceptors().some((i) => i.path === "/private/hop.png"), "the disallowed hop is never sent");
  }

  // ---- no key: nothing is fetched ----
  {
    delete process.env.OPENROUTER_API_KEY;
    fetchSeen.length = 0;
    let e = null; try { await run({ prompt: "x", image: "https://img.example.test/never.png" }); } catch (x) { e = x; }
    ok(e?.statusCode === 503 && fetchSeen.length === 0, "an unconfigured server reads no caller URL");
    process.env.OPENROUTER_API_KEY = "test-key";
  }

  // ---- the module on its own (what image-animate can share) ----
  {
    const opts = { label: '"image"', maxBytes: 6 * 1048576, minSide: 256, maxSide: 8192, maxPixels: 40_000_000 };
    ok(P.pictureSourceOf("https://img.example.test/a.png", opts).url === "https://img.example.test/a.png" && P.pictureSourceOf(dataUrlOf(SQUARE), opts).b64 === SQUARE.toString("base64"), "a source names a URL or inline bytes");
    const p = await P.pictureInput(SQUARE.toString("base64"), opts);
    ok(p.width === 300 && p.height === 300 && p.format === "png" && p.dataUrl === dataUrlOf(SQUARE) && /^[0-9a-f]{64}$/.test(p.digest), "pictureInput answers the data URL, size and digest");
    let seenCheck = null;
    await P.pictureInput(SQUARE.toString("base64"), { ...opts, check: (b, f, w) => { seenCheck = [f, w]; } });
    ok(seenCheck?.[0] === "png" && seenCheck[1] === 300, "a tool's own check runs on the judged bytes");
    let e = null; try { P.pictureSourceOf("A".repeat(Math.ceil(opts.maxBytes / 3) * 4 + 8), opts); } catch (x) { e = x; }
    ok(e?.statusCode === 413, "base64 past the cap is refused before it is decoded");
  }
} finally {
  restoreResolver();
  globalThis.fetch = realFetch;
  privateServer.close();
  await mock.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
