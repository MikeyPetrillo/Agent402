// No free path decodes a HEIC photo (HEIC_DECODE=on, a server that charges):
// the decode's cost is set by the pixels a file declares, and its threads are
// the ones paid calls use, so it runs on a paid call only.
//
// Offline, every tool that decodes HEIC (HEIC_DECODING_SLUGS, src/heic-switch.js):
//   - the list is the tools whose listings name HEIC, less image-exif (which
//     reads the file's boxes and decodes nothing), and only src/inline-image.js
//     calls the decoder;
//   - a free connector call, a proof-of-work or trial call and a first-call
//     allowance grant are each a 415 naming the paid call, and start no decode;
//   - an x402, Tempo or credits call, a sponsored first call (paid from its
//     campaign's budget) and FREE_MODE decode it;
//   - the first-call allowance takes no grant on a route that decodes HEIC
//     while the switch is on, and is unchanged with it off.
// One paid-mode server (stub facilitator, HEIC_DECODE=on), over HTTP:
//   - with no payment every one of those routes answers 402 and starts nothing;
//   - a solved proof of work and ?trial=1 on a proof-of-work tool answer 415
//     with the hint; neither is accepted on a wallet-only tool (402);
//   - the hosted connector's free call answers the same refusal, and a
//     wallet-only tool there asks for payment;
//   - the same photo on a verified, settled x402 call is decoded, and a file
//     declaring a canvas past the tool's cap is refused 413 on a paid call.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.HEIC_DECODE = "on";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { bootPaidWires } from "./lib/paid-wires-rig.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)));
const PHOTO = fixture("sample-photo.heic").toString("base64");
const QR = `data:image/heic;base64,${fixture("sample-qr.heic").toString("base64")}`;

const { HEIC_DECODING_SLUGS, decodesHeicNow, heicDecodeEnabled } = await import("../src/heic-switch.js");
const { runAsCallerOf, isUnpaidRequest } = await import("../src/dispatch-caller.js");
const { ALLOWANCE_STATE } = await import("../src/allowance-state.js");
const { heicPoolState } = await import("../src/tools/image-heif.js");
const { IMAGE_TOOLS } = await import("../src/tools/image-kit.js");
const { BARCODE_TOOLS } = await import("../src/tools/barcode-kit.js");
const { OCR_TOOLS } = await import("../src/tools/ocr-kit.js");
const { PDF_TOOLS } = await import("../src/tools/pdf-kit.js");
const { allowanceRouteRefusal } = await import("../src/first-call-allowance.js");
const TOOLS = [...IMAGE_TOOLS, ...BARCODE_TOOLS, ...OCR_TOOLS, ...PDF_TOOLS];
const tool = (slug) => TOOLS.find((t) => t.slug === slug);
ok(heicDecodeEnabled(), "the switch is on and the decoder package is installed");

const INPUTS = {
  "image-resize": { image: PHOTO, width: 60 },
  "image-convert": { image: PHOTO, format: "png" },
  "image-thumbnail": { image: PHOTO, size: 32 },
  "image-dominant-color": { image: PHOTO },
  "image-crop": { image: PHOTO, x: 0, y: 0, width: 10, height: 10 },
  "barcode-decode": { image: QR },
  "image-ocr": { image: PHOTO },
  "images-to-pdf": { images: [PHOTO] },
};

// 1. The list: every tool whose listing names HEIC while the switch is on,
// less image-exif, and no decoder call outside the one reader.
{
  const naming = TOOLS.filter((t) => /HEIC/.test(JSON.stringify([t.description, t.discovery?.inputSchema]))).map((t) => t.slug).filter((s) => s !== "image-exif").sort();
  ok(JSON.stringify(naming) === JSON.stringify([...HEIC_DECODING_SLUGS].sort()), `HEIC_DECODING_SLUGS is the tools whose listings name HEIC, less image-exif (${naming.join(", ")})`);
  ok(HEIC_DECODING_SLUGS.every((s) => tool(s) && INPUTS[s]), "every listed slug is a tool this suite calls");
  const callers = [];
  const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".js") && /\bdecodeHeic\s*\(/.test(readFileSync(p, "utf8"))) callers.push(p.slice(ROOT.length)); } };
  walk(join(ROOT, "src"));
  ok(JSON.stringify(callers.sort()) === JSON.stringify(["src/inline-image.js", "src/tools/image-heif.js"]), `decodeHeic is called from src/inline-image.js alone (${callers.join(", ")})`);
  ok(decodesHeicNow("image-ocr") && !decodesHeicNow("image-exif") && !decodesHeicNow("image-ocr", { HEIC_DECODE: "" }) && !decodesHeicNow("image-ocr", { HEIC_DECODE: "on" }, { decoderInstalled: () => false }), "decodesHeicNow reads the list and the switch");
}

// 2. Every unpaid request shape, on every tool that decodes.
{
  const ip = "203.0.113.9";
  const free = () => ({ headers: {}, ip });
  const pow = () => ({ headers: { "x-pow-solution": "solved" }, ip });
  const grant = (state) => Object.assign({ headers: { "payment-signature": "e30=" }, ip }, { [ALLOWANCE_STATE]: { granted: true, state } });
  const denied = () => Object.assign({ headers: { "payment-signature": "e30=" }, ip }, { [ALLOWANCE_STATE]: { granted: false, state: "denied" } });
  const released = () => Object.assign({ headers: { "payment-signature": "e30=" }, ip }, { [ALLOWANCE_STATE]: { granted: true, state: "released" } });
  const sponsored = () => Object.assign({ headers: { "payment-signature": "e30=" }, ip }, { [ALLOWANCE_STATE]: { granted: true, state: "claimed", kind: "sponsored" } });
  const polluted = () => { const r = Object.create({ [ALLOWANCE_STATE]: { granted: true, state: "claimed" } }); r.headers = { "payment-signature": "e30=" }; r.ip = ip; return r; };
  const x402 = () => ({ headers: { "payment-signature": "e30=" }, ip });
  const tempo = () => Object.assign({ headers: {}, ip }, { tempoSettling: true });
  const credits = () => Object.assign({ headers: {}, ip }, { creditsSettling: true });
  const prevFree = process.env.FREE_MODE; delete process.env.FREE_MODE;
  ok(isUnpaidRequest(grant("claimed")) && isUnpaidRequest(grant("served")), "a first-call allowance grant is unpaid, its verified payment header still on the request");
  ok(!isUnpaidRequest(denied()) && !isUnpaidRequest(released()) && !isUnpaidRequest(sponsored()) && !isUnpaidRequest(polluted()) && !isUnpaidRequest(x402()),
    "a refused or released grant, a sponsored first call, a state only inherited from a prototype and a plain x402 call are paid");
  const unpaid = [["a free connector call", free], ["a proof-of-work or trial call", pow], ["a first-call allowance grant", () => grant("claimed")]];
  const paid = [["an x402 call", x402], ["a Tempo call", tempo], ["a credits call", credits], ["a sponsored first call", sponsored]];
  // image-ocr's engine data is not part of this suite: its decode is read from the pool's count.
  const decoded = (slug, r, before) => (slug === "image-ocr" ? heicPoolState().started === before + 1 : Boolean(r && !(r instanceof Error)));
  for (const slug of HEIC_DECODING_SLUGS) {
    for (const [label, mk] of unpaid) {
      const req = mk(); const before = heicPoolState().started;
      const e = await runAsCallerOf(req, () => tool(slug).handler(structuredClone(INPUTS[slug]), req)).then(() => null, (x) => x);
      ok(e?.statusCode === 415 && e?.hint === "heic-needs-paid-call" && /paid call/.test(String(e.message)) && heicPoolState().started === before,
        `${slug}: ${label} with a HEIC photo is a 415 naming the paid call and starts no decode (${e ? `${e.statusCode} ${e.hint || ""}` : "answered"}, ${heicPoolState().started - before} started)`);
    }
    for (const [label, mk] of paid) {
      const req = mk(); const before = heicPoolState().started;
      const r = await runAsCallerOf(req, () => tool(slug).handler(structuredClone(INPUTS[slug]), req)).catch((x) => x);
      ok(decoded(slug, r, before), `${slug}: ${label} decodes the HEIC photo${r instanceof Error ? ` (${r.statusCode}: ${String(r.message).slice(0, 80)})` : ""}`);
    }
  }
  // Another format on an unpaid call is read as always.
  const png = new PNG({ width: 4, height: 4 }); png.data.fill(200);
  const small = PNG.sync.write(png).toString("base64");
  const rp = await runAsCallerOf(grant("claimed"), () => tool("image-crop").handler({ image: small, x: 0, y: 0, width: 2, height: 2 })).catch((x) => x);
  ok(rp && !(rp instanceof Error), `a PNG on an allowance grant is cropped as before${rp instanceof Error ? ` (${rp.statusCode}: ${rp.message})` : ""}`);
  // image-exif reads the boxes on any call.
  const before = heicPoolState().started;
  const ex = await runAsCallerOf(free(), () => tool("image-exif").handler({ image: PHOTO })).catch((x) => x);
  ok(ex && !(ex instanceof Error) && heicPoolState().started === before, "image-exif reads a HEIC file's EXIF on an unpaid call and starts no decode");
  // FREE_MODE takes no payment and holds nothing back.
  process.env.FREE_MODE = "true";
  const fm = await runAsCallerOf(free(), () => tool("image-crop").handler(structuredClone(INPUTS["image-crop"]))).catch((x) => x);
  ok(fm && !(fm instanceof Error), "FREE_MODE: a call with no payment decodes the HEIC photo");
  if (prevFree === undefined) delete process.env.FREE_MODE; else process.env.FREE_MODE = prevFree;
}

// 3. The first-call allowance takes no grant on a route that decodes HEIC.
{
  const cfg = { slugs: new Set([...HEIC_DECODING_SLUGS, "image-exif"]), maxMicro: 1_000_000 };
  const refused = HEIC_DECODING_SLUGS.filter((s) => allowanceRouteRefusal(tool(s), cfg) === "decodes HEIC");
  ok(refused.length === HEIC_DECODING_SLUGS.length, `switch on: no route that decodes HEIC takes a grant (${refused.length} of ${HEIC_DECODING_SLUGS.length})`);
  ok(allowanceRouteRefusal(tool("image-exif"), cfg) === null, "switch on: image-exif (no decode) is judged as before");
  process.env.HEIC_DECODE = "";
  const open = HEIC_DECODING_SLUGS.filter((s) => allowanceRouteRefusal(tool(s), cfg) === null);
  ok(open.length === HEIC_DECODING_SLUGS.length, `switch off: the same routes are judged as before (${open.length} of ${HEIC_DECODING_SLUGS.length} eligible)`);
  process.env.HEIC_DECODE = "on";
}

// 4. Over HTTP on a server that charges.
const lz = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
const solve = (c) => { let n = 0; while (lz(createHash("sha256").update(`${c.challenge}:${n}`).digest()) < c.difficulty) n++; return n; };
let rig = null;
try {
  rig = await bootPaidWires({ label: "heic-free-paths", env: { HEIC_DECODE: "on", FREE_MODE: "", POW_DIFFICULTY: "12", FIRST_CALL_ALLOWANCE: "", SPONSORED_LISTINGS: "", MPP_SECRET_KEY: "", OCR_LANG_PATH: "" } });
  const B = rig.url;
  const post = async (path, body, headers = {}) => {
    const r = await fetch(`${B}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const text = Buffer.from(await r.arrayBuffer());
    let json = null; try { json = JSON.parse(text.toString("utf8")); } catch { /* bytes */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  const routeOf = (slug) => tool(slug).route.split(" ")[1];
  const hintOf = (r) => JSON.stringify(r.json || {});

  const walletOnly = [];
  for (const slug of HEIC_DECODING_SLUGS) {
    const r = await post(routeOf(slug), INPUTS[slug]);
    ok(r.status === 402, `${slug}: a HEIC photo with no payment is a 402 (${r.status})`);
    const c = await fetch(`${B}/api/pow/challenge?slug=${slug}`);
    if (c.status !== 200) walletOnly.push(slug);
  }
  ok(JSON.stringify(walletOnly.sort()) === JSON.stringify(["image-crop", "image-dominant-color", "image-ocr", "images-to-pdf"]), `proof of work is offered on the pure-CPU tools alone (no challenge for: ${walletOnly.join(", ")})`);

  for (const slug of HEIC_DECODING_SLUGS.filter((s) => !walletOnly.includes(s))) {
    const c = await (await fetch(`${B}/api/pow/challenge?slug=${slug}`)).json();
    const r = await post(routeOf(slug), INPUTS[slug], { "X-Pow-Solution": `${c.token}:${solve(c)}` });
    ok(r.status === 415 && /heic-needs-paid-call/.test(hintOf(r)) && /paid call/.test(hintOf(r)), `${slug}: a solved proof of work with a HEIC photo is a 415 naming the paid call (${r.status}: ${hintOf(r).slice(0, 140)})`);
    const t = await post(`${routeOf(slug)}?trial=1`, INPUTS[slug]);
    ok(t.status === 415 && t.headers.get("x-trial-accepted") === "true" && /heic-needs-paid-call/.test(hintOf(t)), `${slug}: ?trial=1 with a HEIC photo is a 415 naming the paid call (${t.status})`);
  }
  // A wallet-only tool takes neither: a solution made for another tool and the trial parameter both meet the paywall.
  const other = await (await fetch(`${B}/api/pow/challenge?slug=image-resize`)).json();
  for (const slug of walletOnly) {
    const r = await post(routeOf(slug), INPUTS[slug], { "X-Pow-Solution": `${other.token}:${solve(other)}` });
    const t = await post(`${routeOf(slug)}?trial=1`, INPUTS[slug]);
    ok(r.status === 402 && t.status === 402 && !t.headers.get("x-trial-accepted"), `${slug}: neither proof of work nor ?trial=1 is taken (${r.status}, ${t.status})`);
  }

  // The hosted connector's free call.
  const mcp = async (slug) => {
    const r = await fetch(`${B}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.call", arguments: { slug, params: INPUTS[slug] } } }) });
    return r.text();
  };
  const freeMcp = await mcp("image-resize");
  ok(/is HEIC/.test(freeMcp) && /paid call/.test(freeMcp) && /"isError":\s*true/.test(freeMcp), `the connector's free call with a HEIC photo answers the refusal (${freeMcp.replace(/\s+/g, " ").slice(0, 200)})`);
  const paidMcp = await mcp("image-crop");
  ok(!/"width"/.test(paidMcp) && /"isError":\s*true|payment|x402/i.test(paidMcp) && !/is HEIC/.test(paidMcp), `the connector asks for payment on a wallet-only tool and reads no photo (${paidMcp.replace(/\s+/g, " ").slice(0, 160)})`);

  // The same photo, paid: verified and settled.
  for (const slug of ["image-resize", "image-crop", "images-to-pdf", "barcode-decode"]) {
    const w = await rig.wallet("evm");
    const route = { method: "POST", path: routeOf(slug), body: INPUTS[slug] };
    const mark = rig.st.events.length;
    const r = await rig.pay(w, route);
    const settled = rig.st.events.slice(mark).some((e) => e.t === "settle" && e.id === w.id);
    ok(r.status === 200 && settled, `${slug}: the HEIC photo on a paid x402 call is decoded and the call settled (${r.status}, settle ${settled}${r.status === 200 ? "" : `: ${String(r.text).slice(0, 160)}`})`);
  }

  // The pixel cap holds on a paid call: a file declaring a canvas past the tool's cap is a 413, uncharged.
  {
    const big = Buffer.from(fixture("sample-photo.heic"));
    const at = big.indexOf(Buffer.from("ispe"));
    if (at < 0) ok(false, "the fixture holds an ispe box");
    else {
      big.writeUInt32BE(30000, at + 8); big.writeUInt32BE(30000, at + 12);
      const w = await rig.wallet("evm");
      const mark = rig.st.events.length;
      const r = await rig.pay(w, { method: "POST", path: routeOf("image-crop"), body: { ...INPUTS["image-crop"], image: big.toString("base64") } });
      const settled = rig.st.events.slice(mark).some((e) => e.t === "settle" && e.id === w.id);
      ok(r.status === 413 && !settled, `a HEIC file declaring 30000x30000 on a paid call is a 413 and is not settled (${r.status}, settle ${settled}: ${String(r.text).slice(0, 120)})`);
    }
  }
} catch (e) {
  ok(false, `the paid-mode half ran (${e?.stack || e})`);
  if (rig?.log) for (const l of String(rig.log()).split("\n").slice(-25)) console.error("  server:", l.slice(0, 300));
} finally {
  await rig?.stop?.();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
