// Local image files as tool input (./local-files.js): a field that takes an
// image inline also takes a file:// URL or an absolute path, read from the
// allowed folders only and sent as a data: URL before anything is paid. The
// unit half drives the reader on real files (a symbolic link out, "..", a
// device, a FIFO, an oversized file, wrong magic bytes, Windows paths, file://
// forms); the end-to-end half runs the stdio server against a stub host on
// port 0 that counts every signed payment, and proves a refusal pays nothing.
//
//   node mcp/test-local-files.js   (also run by mcp/test.js)
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, sep } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync, renameSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  imageFieldsOf, isImageInputSchema, inputRoots, localFileRef, readLocalImage, resolveLocalFiles,
  LocalFileRefusal, sniffImage, DEFAULT_MAX_FILE_BYTES, INPUT_DIRS_ENV,
} from "./local-files.js";

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };
const refusal = (fn) => { try { fn(); return null; } catch (e) { if (e instanceof LocalFileRefusal) return e.message; throw e; } };

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 3)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 5)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4, 0), Buffer.from("WEBP"), Buffer.alloc(100, 1)]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(100, 2)]);

const work = realpathSync(mkdtempSync(join(tmpdir(), "a402-local-files-")));
const root = join(work, "allowed");
const outside = join(work, "outside");
const media = join(work, "media");
for (const d of [root, outside, media, join(root, "sub dir")]) mkdirSync(d, { recursive: true });
writeFileSync(join(root, "a.png"), PNG);
writeFileSync(join(root, "b.jpg"), JPEG);
writeFileSync(join(root, "c.webp"), WEBP);
writeFileSync(join(root, "d.gif"), GIF);
writeFileSync(join(root, "sub dir", "e.png"), PNG);
writeFileSync(join(root, "text.png"), "not an image at all, only text with a .png name");
writeFileSync(join(root, "big.png"), Buffer.concat([PNG, Buffer.alloc(4096, 9)]));
writeFileSync(join(outside, "secret.png"), PNG);
writeFileSync(join(media, "made.png"), PNG);
symlinkSync(join(outside, "secret.png"), join(root, "escape.png"));
symlinkSync(outside, join(root, "outdir"));
// A link that stays inside resolves and is read.
symlinkSync(join(root, "a.png"), join(root, "inside-link.png"));
const fifo = join(root, "pipe.png");
if (process.platform !== "win32") {
  const r = spawnSync("mkfifo", [fifo]);
  if (r.status !== 0) fail(`mkfifo could not make the FIFO this suite needs (${r.error?.message || r.stderr})`);
}

try {
  // ---- which fields take an image: read from the inputSchema, never by slug
  const editTool = { method: "POST", inputSchema: { properties: {
    prompt: { type: "string", description: "What to change" },
    image: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "One to 4 reference images, each an https URL, base64 or a data: URL (PNG or JPEG)" },
  }, required: ["prompt", "image"] }, inputAliases: { prompt: ["text"], image: ["file", "photo"] } };
  ok(JSON.stringify([...imageFieldsOf(editTool)].sort()) === JSON.stringify(["file", "image", "photo"]), "an image field and the other names the service accepts for it take a local file");
  ok(isImageInputSchema("images", { type: "array", items: { type: "string" }, description: "Inline image: a data: URL (data:image/jpeg;base64,...) or bare base64" }), "a list of inline images is an image field");
  ok(isImageInputSchema("url", { type: "string", description: "HTTPS URL to fetch the image from, or a data: URL, read inline and never fetched" }), "a URL field that also takes a data: URL of an image is an image field");
  ok(!isImageInputSchema("imageUrl", { type: "string", description: "Public http(s) URL of one image" }), "control: a URL-only image field is not one (nothing inline)");
  ok(!isImageInputSchema("images", { type: "object", properties: { cover: { type: "boolean" } }, description: "base64 image options" }), "control: an object field is not one");
  ok(!isImageInputSchema("text", { type: "string", description: "base64 text to decode" }), "control: base64 that names no image is not one");
  ok(imageFieldsOf({ ...editTool, method: "GET" }).size === 0, "control: a GET takes no file (nothing rides a query)");
  ok(imageFieldsOf({ method: "POST", inputSchema: { properties: { prompt: { type: "string" } } } }).size === 0, "control: a tool with no image field has none");

  // ---- the allowed folders
  const r1 = inputRoots({ env: { [INPUT_DIRS_ENV]: root }, cwd: "/", mediaDir: media });
  ok(r1.roots.map((r) => r.real).join(",") === [media, root].join(",") && r1.ignored.some((i) => i.source === "working folder" && /filesystem root/.test(i.why)), `a working folder at the filesystem root is not used; the media folder and AGENT402_INPUT_DIRS are (${JSON.stringify(r1)})`);
  const r2 = inputRoots({ env: { [INPUT_DIRS_ENV]: ["/", "relative/dir", join(work, "missing")].join(process.platform === "win32" ? ";" : ":") }, cwd: homedir(), mediaDir: null });
  ok(r2.roots.length === 0 && r2.ignored.length === 4, `the home folder as the working folder, "/", a relative path and a missing folder are never roots (${JSON.stringify(r2.ignored)})`);
  ok(inputRoots({ env: {}, cwd: root }).roots.some((r) => r.real === root), "control: a working folder that is neither root nor home is used");
  const roots = inputRoots({ env: { [INPUT_DIRS_ENV]: root }, cwd: "/", mediaDir: media }).roots;

  // ---- reading
  const a = readLocalImage(join(root, "a.png"), roots);
  ok(a.contentType === "image/png" && a.dataUrl === `data:image/png;base64,${PNG.toString("base64")}` && a.bytes === PNG.length, "an allowed PNG is read as a data: URL with its type");
  ok(readLocalImage(join(root, "b.jpg"), roots).contentType === "image/jpeg" && readLocalImage(join(root, "c.webp"), roots).contentType === "image/webp" && readLocalImage(join(root, "d.gif"), roots).contentType === "image/gif", "JPEG, WebP and GIF are read by their first bytes");
  ok(readLocalImage(join(media, "made.png"), roots).contentType === "image/png", "a file in the media folder is read");
  ok(readLocalImage(join(root, "inside-link.png"), roots).contentType === "image/png", "control: a link that stays inside the folder is read");
  const esc = refusal(() => readLocalImage(join(root, "escape.png"), roots));
  ok(esc && /not inside a folder this server may read/.test(esc) && !esc.includes(outside) && !esc.includes(work), `a symbolic link out of the folder is refused without naming its target (${esc})`);
  const escDir = refusal(() => readLocalImage(join(root, "outdir", "secret.png"), roots));
  ok(escDir && /not inside/.test(escDir), "a linked folder that leads out is refused");
  const out = refusal(() => readLocalImage(join(outside, "secret.png"), roots));
  const outMissing = refusal(() => readLocalImage(join(outside, "nothing-here.png"), roots));
  ok(out && out === outMissing && !out.includes(outside), `a file outside every folder is refused, the same whether it exists or not (${out})`);
  ok(/no such file/.test(refusal(() => readLocalImage(join(root, "nothing.png"), roots)) || ""), "a missing file inside a folder is named missing");
  ok(/not a PNG, JPEG, WebP or GIF/.test(refusal(() => readLocalImage(join(root, "text.png"), roots)) || ""), "a file whose first bytes are not an image is refused, whatever its name");
  const big = refusal(() => readLocalImage(join(root, "big.png"), roots, { maxBytes: 1024 }));
  ok(big && /the file is 4,704 bytes, over the 1,024 bytes a file may be here/.test(big), `an oversized file is refused before it is read (${big})`);
  ok(/not a regular file/.test(refusal(() => readLocalImage(join(root, "sub dir"), roots)) || ""), "a folder is refused");
  if (process.platform !== "win32") {
    const t0 = Date.now();
    const f = refusal(() => readLocalImage(fifo, roots));
    ok(f && /not a regular file/.test(f) && Date.now() - t0 < 2000, `a FIFO is refused at once, never opened and waited on (${f})`);
    ok(/not inside/.test(refusal(() => readLocalImage("/dev/zero", roots)) || ""), "/dev/zero outside the folders is refused");
    const devRoots = inputRoots({ env: { [INPUT_DIRS_ENV]: "/dev" }, cwd: "/" }).roots;
    const z = refusal(() => readLocalImage("/dev/zero", devRoots));
    ok(z && /not a regular file/.test(z), `/dev/zero inside a named folder is still refused: a device is not a regular file (${z})`);
  }
  ok(/no folder is allowed/.test(refusal(() => readLocalImage(join(root, "a.png"), [])) || ""), "with no folder allowed nothing is read");
  // A folder on the way swapped while the file is read (after the open, before
  // the check that follows the read): for a link that leads out of the folders,
  // or for another file in its place, the read is refused.
  if (process.platform !== "win32") {
    const race = join(root, "race"); mkdirSync(race); writeFileSync(join(race, "r.png"), PNG);
    mkdirSync(join(outside, "race"), { recursive: true }); writeFileSync(join(outside, "race", "r.png"), PNG);
    ok(readLocalImage(join(race, "r.png"), roots, { afterRead: () => {} }).contentType === "image/png", "control: a read with nothing swapped passes the check after the read");
    const toLink = refusal(() => readLocalImage(join(race, "r.png"), roots, { afterRead: () => { renameSync(race, join(root, "race-was")); symlinkSync(join(outside, "race"), race); } }));
    ok(toLink && /changed while it was read/.test(toLink) && !toLink.includes(outside), `a folder swapped for a link out of the folders after the open is refused (${toLink})`);
    rmSync(race); renameSync(join(root, "race-was"), race);
    const toCopy = refusal(() => readLocalImage(join(race, "r.png"), roots, { afterRead: () => { renameSync(race, join(root, "race-old")); mkdirSync(race); writeFileSync(join(race, "r.png"), PNG); } }));
    ok(toCopy && /changed while it was read/.test(toCopy), `a folder swapped for another one holding a different file of the same name is refused (${toCopy})`);
  }
  // The file itself swapped for a link between the checks and the open: the
  // open does not follow it (O_NOFOLLOW), so the link's target is never
  // opened; the refusal is the open's own, before any later check.
  if (process.platform !== "win32") {
    const lf = join(root, "nofollow.png"); writeFileSync(lf, PNG);
    const target = join(outside, "nofollow-target.png"); writeFileSync(target, PNG);
    ok(readLocalImage(lf, roots, { beforeOpen: () => {} }).contentType === "image/png", "control: a read with nothing swapped before the open passes");
    const swapped = refusal(() => readLocalImage(lf, roots, { beforeOpen: () => { rmSync(lf); symlinkSync(target, lf); } }));
    ok(swapped === "the file could not be read" || /could not be read/.test(swapped || ""), `the file swapped for a link just before the open is not opened through the link (${swapped})`);
    rmSync(lf);
  }

  // ---- what a value names
  ok(localFileRef(join(root, "a.png"), { platform: "linux" }) === join(root, "a.png"), "a plain absolute path names a file");
  ok(localFileRef(pathToFileURL(join(root, "a.png")).href, { platform: "linux" }) === join(root, "a.png"), "a file:/// URL names a file");
  ok(localFileRef(`file://localhost${join(root, "a.png")}`, { platform: "linux" }) === join(root, "a.png"), "a file://localhost/ URL names a file");
  ok(localFileRef(pathToFileURL(join(root, "sub dir", "e.png")).href, { platform: "linux" }) === join(root, "sub dir", "e.png"), "a file URL with an escaped space names the file");
  ok(/another host/.test(refusal(() => localFileRef("file://evil.example/etc/a.png", { platform: "linux" })) || ""), "a file URL naming another host is refused");
  for (const v of [`${root}/../outside/secret.png`, `file://${root}/../outside/secret.png`, `file://${root}/%2e%2e/outside/secret.png`, `file://${root}/%2E%2E%2Foutside/secret.png`]) {
    ok(/"\.\." segment/.test(refusal(() => localFileRef(v, { platform: "linux" })) || ""), `a ".." segment is refused as written: ${v.slice(work.length)}`);
  }
  for (const v of ["C:\\Users\\me\\a.png", "c:/Users/me/a.png", "\\\\server\\share\\a.png", "file:///C:/Users/me/a.png"]) {
    const w = refusal(() => localFileRef(v, { platform: "darwin" }));
    ok(w && /Windows path/.test(w) && /darwin/.test(w), `a Windows path on a non-Windows system is refused, named so: ${v} (${w})`);
  }
  ok(/NUL/.test(refusal(() => localFileRef(`${root}/a.png\0.txt`, { platform: "linux" })) || ""), "a path holding NUL is refused");
  const jpegB64 = JPEG.toString("base64");
  ok(jpegB64.startsWith("/9j/") && localFileRef(jpegB64, { platform: "linux" }) === null, "bare JPEG base64 (it begins with /9j/) is not a path");
  for (const v of ["https://example.com/a.png", `data:image/png;base64,${PNG.toString("base64")}`, PNG.toString("base64"), "relative/a.png", "~/a.png", 42, null]) {
    ok(localFileRef(v, { platform: "linux" }) === null, `control: ${String(v).slice(0, 30)} is sent as given`);
  }
  ok(sniffImage(Buffer.from("%PDF-1.7")) === null && sniffImage(Buffer.from("RIFF0000WAVE")) === null, "only the four image types pass the first-bytes check");

  // ---- a whole call's arguments
  const r = resolveLocalFiles(editTool, { prompt: "x", image: [join(root, "a.png"), "https://example.com/b.png", pathToFileURL(join(root, "b.jpg")).href] }, { roots, platform: "linux" });
  ok(!r.refusal && r.args.image[0].startsWith("data:image/png;base64,") && r.args.image[1] === "https://example.com/b.png" && r.args.image[2].startsWith("data:image/jpeg;base64,") && r.files.length === 2, "each local file in a list is read; a URL beside it is kept");
  const viaAlias = resolveLocalFiles(editTool, { prompt: "x", photo: join(root, "a.png") }, { roots, platform: "linux" });
  ok(viaAlias.args.photo.startsWith("data:image/png"), "a file under another accepted name is read");
  const wrapped = resolveLocalFiles(editTool, { params: { prompt: "x", image: join(root, "a.png") } }, { roots, platform: "linux" });
  ok(wrapped.args.params.image.startsWith("data:image/png"), "a file inside a params wrapper is read");
  const untouched = { prompt: join(root, "a.png"), image: "https://example.com/a.png" };
  ok(resolveLocalFiles(editTool, untouched, { roots, platform: "linux" }).args === untouched, "control: a path in a field that takes no image is sent as given");
  const tooBig = resolveLocalFiles(editTool, { prompt: "x", image: join(root, "a.png") }, { roots, maxBodyBytes: 820, platform: "linux" });
  ok(tooBig.refusal && /^the request with the file read in is [0-9,]+ bytes, over the 820 bytes this route takes/.test(tooBig.refusal), `a request the file makes larger than the route's body limit is refused (${tooBig.refusal})`);
  const named = resolveLocalFiles(editTool, { prompt: "x", image: join(outside, "secret.png") }, { roots, platform: "linux" });
  ok(/^field "image": the file is not inside/.test(named.refusal || ""), "a refusal names the field and the reason");
  ok(DEFAULT_MAX_FILE_BYTES === 8 * 1024 * 1024, "without a published body limit a file is held to 8 MB");

  // ---- end to end: the stdio server against a stub that counts payments
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const seen = { sigs: 0, route: 0, bodies: [] };
  const stub = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const u = new URL(req.url, "http://stub");
      const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
      if (u.pathname === "/api/pricing") return send(200, { endpoints: [{ slug: "edit-probe", method: "POST", path: "/v1/edit-probe", price: "$0.001", description: "image edit", category: "llm", computePayable: false }] });
      if (u.pathname === "/openapi.json") return send(200, { "x-agent402-input-aliases-version": 1, paths: { "/v1/edit-probe": { post: {
        requestBody: { content: { "application/json": { schema: { type: "object", properties: editTool.inputSchema.properties, required: ["prompt", "image"] } } } },
        "x-agent402-input-aliases": { image: ["file", "photo"] },
        "x-agent402-max-body-bytes": 6000,
      } } } });
      if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
      seen.route++;
      if (req.headers["payment-signature"] || req.headers["x-payment"]) { seen.sigs++; seen.bodies.push(Buffer.concat(chunks).toString("utf8")); return send(200, { ok: true }); }
      const doc = { x402Version: 2, resource: { url: `http://127.0.0.1${u.pathname}` }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: "1000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
      return send(402, {}, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") });
    });
  });
  await new Promise((done) => stub.listen(0, "127.0.0.1", done));
  const env = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_OUTPUT_DIR: media, AGENT402_KEY_STORE: "off",
    AGENT402_CONFIG_DIR: mkdtempSync(join(tmpdir(), "a402-local-files-cfg-")), AGENT_KEY: "0x" + "44".repeat(32), AGENT402_MAX_PER_CALL: "0.01", [INPUT_DIRS_ENV]: root };
  for (const k of ["SOLANA_AGENT_KEY", "AGENT402_CREDITS_KEY", "AGENT402_BUDGET", "AGENT402_NETWORKS", "AGENT402_TOOLS", "AGENT402_MEDIA_INLINE"]) delete env[k];
  const text = (res) => res.content?.map((c) => (c.type === "text" ? c.text : "")).join("\n") ?? "";
  const c = new Client({ name: "agent402-mcp-local-files-test", version: "0.0.0" });
  // Started in the filesystem root, as a desktop app starts it.
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(HERE, "index.js")], env, cwd: "/", stderr: "ignore" }));
  try {
    const call = (params) => c.callTool({ name: "catalog.call", arguments: { slug: "edit-probe", params } });
    const good = await call({ prompt: "make it green", image: join(root, "a.png") });
    const sent = JSON.parse(seen.bodies.at(-1) || "{}");
    ok(!good.isError && seen.sigs === 1 && sent.image === `data:image/png;base64,${PNG.toString("base64")}`, `an allowed file is read and the call is paid with the data: URL in its body (${text(good).slice(0, 160)})`);
    const viaUrl = await call({ prompt: "x", photo: pathToFileURL(join(root, "b.jpg")).href });
    ok(!viaUrl.isError && seen.sigs === 2 && JSON.parse(seen.bodies.at(-1)).photo.startsWith("data:image/jpeg;base64,"), `a required field sent as a file under an accepted name counts as present after reading (${text(viaUrl).slice(0, 160)})`);
    const before = { sigs: seen.sigs, route: seen.route };
    const refusedCalls = [
      [{ prompt: "x", image: join(root, "escape.png") }, /not inside a folder this server may read/],
      [{ prompt: "x", image: `${root}/../outside/secret.png` }, /"\.\." segment/],
      [{ prompt: "x", image: join(outside, "secret.png") }, /not inside a folder this server may read/],
      [{ prompt: "x", image: "/dev/zero" }, /not inside a folder this server may read/],
      [{ prompt: "x", image: fifo }, /not a regular file/],
      [{ prompt: "x", image: join(root, "big.png") }, /over the [\d,]+ bytes a file may be on this route/],
      [{ prompt: "x", image: join(root, "text.png") }, /not a PNG, JPEG, WebP or GIF/],
      [{ prompt: "x", image: "C:\\Users\\me\\a.png" }, /Windows path/],
      [{ prompt: "x", image: "file://evil.example/a.png" }, /another host/],
      [{ prompt: "x", image: [join(root, "a.png"), join(root, "a.png"), join(root, "a.png"), join(root, "a.png"), join(root, "a.png"), join(root, "a.png"), join(root, "a.png"), join(root, "a.png")] }, /with the files before it the request is over the 6,000 bytes this route takes/],
    ];
    if (process.platform === "win32") refusedCalls.splice(3, 2);
    for (const [params, why] of refusedCalls) {
      const r = await call(params);
      const t = text(r);
      ok(r.isError && /^Refused without paying: "edit-probe" was not sent: (field "(image|photo)": |the request with the files read in)/.test(t) && why.test(t) && /Nothing was sent, signed, charged or held/.test(t) && !t.includes(outside), `refused before paying: ${why} (${t.slice(0, 200)})`);
    }
    ok(seen.sigs === before.sigs && seen.route === before.route, `no refused call reached the route or signed a payment (${JSON.stringify(seen.sigs)} signed, ${seen.route} route hits)`);
    const missing = await call({ prompt: "x" });
    ok(missing.isError && /requires "image"/.test(text(missing)) && seen.sigs === before.sigs, "control: the required-field check still refuses a call with no image");
    const est = await c.callTool({ name: "payment.info", arguments: {} });
    const info = JSON.parse(text(est));
    const desc = JSON.parse(text(await c.callTool({ name: "server.describe", arguments: {} })));
    const folders = (x) => (x.localFiles?.folders || []).map((f) => f.folder);
    ok(folders(info).includes(root) && folders(info).includes(media) && !folders(info).includes("/") && info.localFiles.notUsed?.some((n) => n.source === "working folder"), `payment.info lists the allowed folders, and says the root working folder is not one (${JSON.stringify(info.localFiles)})`);
    ok(JSON.stringify(desc.localFiles) === JSON.stringify(info.localFiles) && /AGENT402_INPUT_DIRS/.test(desc.localFiles.how), "server.describe names the same folders and how to add one");
    const after = await call({ prompt: "x", image: join(root, "sub dir", "e.png") });
    ok(!after.isError && seen.sigs === before.sigs + 1, "control: an allowed file after the refusals is paid once");
  } finally {
    await c.close().catch(() => {});
    stub.close();
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(`local image files ✓ (${pass} checks: folders, symlink and ".." escapes, devices, FIFO, size, magic bytes, Windows paths, file:// forms, nothing paid on refusal)`);
