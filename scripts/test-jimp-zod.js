// jimp on zod 4. jimp 1.x declared zod ^3.23.8 in every @jimp/plugin-* and
// @jimp/types; jimp 2 declares zod ^4. zod only checks a transform's option
// object (resize, cover, crop, rotate, flip). The root `overrides` entry
// "jimp": { "zod": "4.6.7" } holds that subtree on the root zod, so one zod 4
// copy serves it and no zod 3 copy is installed. No payment schema is involved.
//
// What this pins:
//   1. no nested zod under @jimp, every @jimp package resolves the root zod
//      4, and the lockfile holds no zod 3 copy anywhere;
//   2. every operation the image tools call gives the same output on every
//      run: the BASELINE digests below were recorded on jimp 2.0.0 with the
//      same source image and parameters, so a jimp upgrade that changes a
//      pixel or an encoded byte is read here before it ships (2.0 resizes
//      partly transparent pixels with premultiplied alpha and writes smaller
//      PNGs; opaque pixels are unchanged from 1.7. 2.2 moved one digest, the bytes of a PNG of few
//      colors, now written with a palette: same pixels. Every JPEG digest
//      holds because src/tools/image-codecs.js keeps its own JPEG codec.
//      The cover and thumbnail digests are image-ops.js's coverBox: the
//      source cropped to the box's aspect, then resized to the box);
//   3. jimp's option checks accept and refuse the same values on every run
//      ("throws" covers a zod refusal and a later RangeError alike). jimp 2
//      clamps a crop box to the image where 1.x threw, and refuses a 0x0
//      cover. The image handlers validate every value before jimp sees it
//      (image-ops.js refuses a crop box past the image's bounds and a zero
//      size), so no buyer reaches these refusals.
// Offline.
//   node scripts/test-jimp-zod.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, sep } from "node:path";

let passed = 0, failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`ok - ${msg}`); }
  else { failed++; console.error(`FAIL - ${msg}`); }
};
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
const rootZod = JSON.parse(readFileSync(join(ROOT, "node_modules/zod/package.json"), "utf8")).version;

// ---- 1. resolution ------------------------------------------------------------
ok(pkg.overrides?.jimp?.zod === rootZod, `overrides.jimp.zod matches the root zod (${pkg.overrides?.jimp?.zod} vs ${rootZod})`);
ok(Number(rootZod.split(".")[0]) >= 4, `root zod is 4.x (${rootZod})`);
const jimpDirs = readdirSync(join(ROOT, "node_modules/@jimp")).map((d) => join(ROOT, "node_modules/@jimp", d));
let nested = 0, foreign = 0;
// Compared by real path: a node_modules that is a link (a worktree sharing
// one install) resolves to the link's target, which is still the root zod.
const rootZodDir = realpathSync(join(ROOT, "node_modules/zod")) + sep;
for (const dir of jimpDirs) {
  if (existsSync(join(dir, "node_modules/zod"))) nested++;
  const declares = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).dependencies?.zod;
  if (!declares) continue;
  const resolved = createRequire(join(dir, "package.json")).resolve("zod");
  if (!realpathSync(resolved).startsWith(rootZodDir)) foreign++;
}
ok(nested === 0, "no zod copy nested under node_modules/@jimp");
ok(foreign === 0, "every @jimp package that declares zod resolves the root zod");
const zod3 = Object.entries(lock.packages).filter(([k, v]) => k.endsWith("node_modules/zod") && Number(String(v.version).split(".")[0]) < 4).map(([k]) => k);
ok(zod3.length === 0, `package-lock.json holds no zod 3 copy (${zod3.join(", ") || "none"})`);

// ---- 2 + 3. outputs and option checks against the zod 3 baseline ---------------
const BASELINE = {
  "src.png": "32e600dbff050d70",
  "src.jpeg": "eb452654eae4cb71",
  "src.bmp": "b03b61e804cf9019",
  "png.resize.{\"width\":40}": "image/png d829e2121d4d4812",
  "png.resize.{\"height\":33}": "image/png 9236275a16178528",
  "png.resize.{\"width\":200,\"height\":15}": "image/png 6e5f12fbba258211",
  "png.resize.{\"width\":3,\"height\":3,\"format\":\"jpeg\",\"quality\":50}": "image/jpeg 52a065a9cb86c46a",
  "png.convert.{\"format\":\"jpeg\"}": "image/jpeg 7b7884677229af19",
  "png.convert.{\"format\":\"bmp\"}": "image/bmp 49bb985674942bcd",
  "png.convert.{\"format\":\"png\"}": "image/png 32e600dbff050d70",
  "png.convert.{\"format\":\"jpeg\",\"quality\":1}": "image/jpeg da39df6b8a935cdf",
  "png.cover.{\"width\":50,\"height\":50}": "image/png 5d2497bb0bdf03c2",
  "png.cover.{\"width\":120,\"height\":30,\"format\":\"jpeg\"}": "image/jpeg 365f13546e3cbf30",
  "png.thumbnail.{}": "image/png 2da05bbe7f156df3",
  "png.thumbnail.{\"size\":17}": "image/png 149530d446b2d5ff",
  "png.thumbnail.{\"size\":64,\"format\":\"bmp\"}": "image/bmp 15b96ffa7b6af0fd",
  "jpeg.resize.{\"width\":40}": "image/png 7537b2ab07980650",
  "jpeg.resize.{\"height\":33}": "image/png 08edcf4e109629f8",
  "jpeg.resize.{\"width\":200,\"height\":15}": "image/png 7e13605bbaba8811",
  "jpeg.resize.{\"width\":3,\"height\":3,\"format\":\"jpeg\",\"quality\":50}": "image/jpeg e8eb6486b6826932",
  "jpeg.convert.{\"format\":\"jpeg\"}": "image/jpeg 5d0a43fe7c463497",
  "jpeg.convert.{\"format\":\"bmp\"}": "image/bmp 9e1cbaf7e6cae108",
  "jpeg.convert.{\"format\":\"png\"}": "image/png 7d3b44d3a355f61a",
  "jpeg.convert.{\"format\":\"jpeg\",\"quality\":1}": "image/jpeg 91dfeca90e9ac925",
  "jpeg.cover.{\"width\":50,\"height\":50}": "image/png d53880e47cceea06",
  "jpeg.cover.{\"width\":120,\"height\":30,\"format\":\"jpeg\"}": "image/jpeg 54eea630818b056d",
  "jpeg.thumbnail.{}": "image/png dab9b7fb70bdb3a3",
  "jpeg.thumbnail.{\"size\":17}": "image/png 0a5d46417828f2d8",
  "jpeg.thumbnail.{\"size\":64,\"format\":\"bmp\"}": "image/bmp 08cf7a0996409cb7",
  "bmp.resize.{\"width\":40}": "image/png eca3f25eeeae5750",
  "bmp.resize.{\"height\":33}": "image/png fe3f01433f31d8d4",
  "bmp.resize.{\"width\":200,\"height\":15}": "image/png ee86b91514a56dda",
  "bmp.resize.{\"width\":3,\"height\":3,\"format\":\"jpeg\",\"quality\":50}": "image/jpeg e8eb6486b6826932",
  "bmp.convert.{\"format\":\"jpeg\"}": "image/jpeg 7e8be76b52c36b42",
  "bmp.convert.{\"format\":\"bmp\"}": "image/bmp b03b61e804cf9019",
  "bmp.convert.{\"format\":\"png\"}": "image/png 033ad6d56d3d7879",
  "bmp.convert.{\"format\":\"jpeg\",\"quality\":1}": "image/jpeg c918b6d3ea4429b7",
  "bmp.cover.{\"width\":50,\"height\":50}": "image/png 961f8662a983d450",
  "bmp.cover.{\"width\":120,\"height\":30,\"format\":\"jpeg\"}": "image/jpeg 4a11351373684213",
  "bmp.thumbnail.{}": "image/png a8fb60f4f3b3bd27",
  "bmp.thumbnail.{\"size\":17}": "image/png 4a7e8c58830af9fe",
  "bmp.thumbnail.{\"size\":64,\"format\":\"bmp\"}": "image/bmp c204506ecac1baec",
  "direct.crop": "20x10 3209d726457af058 afd185fe68a21253",
  "direct.rotate90": "61x97 84e6ea91595c8dde 23ccffb30ca354da",
  "direct.rotate180": "97x61 e204821e1976a51c 273bb5e39b0e1de8",
  "direct.rotate270": "61x97 d4047d4b23ede1b8 d2431589f5fc3226",
  "direct.flipH": "97x61 cb35f31bd98a3c82 8b0ff040b05af93f",
  "direct.flipV": "97x61 95e30e93ce6f9913 94fcb101bf57e977",
  "direct.flipHV": "97x61 e204821e1976a51c 273bb5e39b0e1de8",
  "direct.crop+rotate+flip": "40x50 0cc74b8155a8bab2 93be95864659da53",
  "direct.resizeW96": "96x60 572a46f07317a369 f92e6861a2cfe1ef",
  "direct.resizeW50": "50x31 e2cd1732cb04118d 203b38ae712d0494",
  "direct.cover": "30x70 3cdd77ce4b439f59 67b614f7e765829b",
  "direct.coverBig": "300x70 a9b7f3611e7d5d81 a884fc54ccbfbd4e",
  "edge.resize{}": "refused",
  "edge.resize w=-1": "refused",
  "edge.resize w=0": "OK 1x1 4d7e8e0ff9adbee7",
  "edge.resize w=1.5": "OK 2x1 20d7f3f16586d849",
  "edge.resize w=Infinity": "threw",
  "edge.resize w=NaN": "refused",
  "edge.resize w='10'": "refused",
  "edge.resize extra key": "OK 10x6 7dc0fa7c39881526",
  "edge.crop neg": "OK 8x10 3a3477ab23b1fb33",
  "edge.crop over": "OK 7x11 6d2e30fae7c90b2e",
  "edge.crop missing": "refused",
  "edge.rotate 45": "OK 113x113 7ad3ff2ca9a3e2c7",
  "edge.rotate '90'": "refused",
  "edge.rotate obj": "OK 61x97 84e6ea91595c8dde",
  "edge.flip none": "OK 97x61 df55b121ad0eca26",
  "edge.flip bad": "refused",
  "edge.cover w only": "refused",
  "edge.cover 0": "threw",
};

const { Jimp } = await (await import("../src/tools/lazy-deps.js")).loadJimp(); // the image tools' own class
const { runImageOp } = await import("../src/tools/image-ops.js");
const sha = (b) => createHash("sha256").update(b).digest("hex").slice(0, 16);
const got = {};

// A 97x61 gradient with partial alpha, encoded as PNG, JPEG and BMP.
const src = new Jimp({ width: 97, height: 61, color: 0x000000ff });
for (let y = 0; y < 61; y++) for (let x = 0; x < 97; x++) src.setPixelColor((((x * 7) & 255) << 24 | ((y * 11) & 255) << 16 | (((x + y) * 3) & 255) << 8 | (x % 5 ? 255 : 90)) >>> 0, x, y);
const bufs = { png: await src.getBuffer("image/png"), jpeg: await src.getBuffer("image/jpeg", { quality: 85 }), bmp: await src.getBuffer("image/bmp") };
for (const [k, b] of Object.entries(bufs)) got[`src.${k}`] = sha(b);

const OPS = [
  ["resize", { width: 40 }], ["resize", { height: 33 }], ["resize", { width: 200, height: 15 }], ["resize", { width: 3, height: 3, format: "jpeg", quality: 50 }],
  ["convert", { format: "jpeg" }], ["convert", { format: "bmp" }], ["convert", { format: "png" }], ["convert", { format: "jpeg", quality: 1 }],
  ["cover", { width: 50, height: 50 }], ["cover", { width: 120, height: 30, format: "jpeg" }],
  ["thumbnail", {}], ["thumbnail", { size: 17 }], ["thumbnail", { size: 64, format: "bmp" }],
];
for (const [k, b] of Object.entries(bufs)) for (const [op, params] of OPS) {
  const key = `${k}.${op}.${JSON.stringify(params)}`;
  try { const r = await runImageOp({ op, buffer: b, params }); got[key] = `${r.contentType} ${sha(r.__binary)}`; }
  catch (e) { got[key] = `ERR ${e.statusCode} ${e.message}`; }
}

// The image-kit handler calls (crop, rotate, flip) and the palette resize.
const DIRECT = [
  ["crop", (i) => i.crop({ x: 3, y: 4, w: 20, h: 10 })],
  ["rotate90", (i) => i.rotate(90)], ["rotate180", (i) => i.rotate(180)], ["rotate270", (i) => i.rotate(270)],
  ["flipH", (i) => i.flip({ horizontal: true, vertical: false })], ["flipV", (i) => i.flip({ horizontal: false, vertical: true })], ["flipHV", (i) => i.flip({ horizontal: true, vertical: true })],
  ["crop+rotate+flip", (i) => { i.crop({ x: 0, y: 0, w: 50, h: 40 }); i.rotate(270); i.flip({ horizontal: true, vertical: false }); }],
  ["resizeW96", (i) => i.resize({ w: 96 })], ["resizeW50", (i) => i.resize({ w: 50 })],
  ["cover", (i) => i.cover({ w: 30, h: 70 })], ["coverBig", (i) => i.cover({ w: 300, h: 70 })],
];
for (const [name, fn] of DIRECT) {
  const img = await Jimp.read(bufs.png);
  try { fn(img); got[`direct.${name}`] = `${img.width}x${img.height} ${sha(img.bitmap.data)} ${sha(await img.getBuffer("image/png"))}`; }
  catch (e) { got[`direct.${name}`] = `ERR ${e.message}`; }
}

const EDGES = [
  ["resize{}", (i) => i.resize({})], ["resize w=-1", (i) => i.resize({ w: -1 })], ["resize w=0", (i) => i.resize({ w: 0 })],
  ["resize w=1.5", (i) => i.resize({ w: 1.5 })], ["resize w=Infinity", (i) => i.resize({ w: Infinity })], ["resize w=NaN", (i) => i.resize({ w: NaN })],
  ["resize w='10'", (i) => i.resize({ w: "10" })], ["resize extra key", (i) => i.resize({ w: 10, junk: 1 })],
  ["crop neg", (i) => i.crop({ x: -2, y: 0, w: 10, h: 10 })], ["crop over", (i) => i.crop({ x: 90, y: 50, w: 40, h: 40 })],
  ["crop missing", (i) => i.crop({ x: 1 })], ["rotate 45", (i) => i.rotate(45)], ["rotate '90'", (i) => i.rotate("90")],
  ["rotate obj", (i) => i.rotate({ deg: 90 })], ["flip none", (i) => i.flip({})], ["flip bad", (i) => i.flip({ horizontal: "yes" })],
  ["cover w only", (i) => i.cover({ w: 10 })], ["cover 0", (i) => i.cover({ w: 0, h: 0 })],
];
for (const [name, fn] of EDGES) {
  const img = await Jimp.read(bufs.png);
  try { fn(img); got[`edge.${name}`] = `OK ${img.width}x${img.height} ${sha(img.bitmap.data)}`; }
  catch { got[`edge.${name}`] = "throws"; }
}

for (const [k, want] of Object.entries(BASELINE)) {
  const expect = want === "refused" || want === "threw" ? "throws" : want;
  ok(got[k] === expect, `${k}: ${expect}${got[k] === expect ? "" : ` (got ${got[k]})`}`);
}
ok(Object.keys(got).length === Object.keys(BASELINE).length, `ran every baseline case (${Object.keys(got).length})`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
