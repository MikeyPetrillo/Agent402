// The serve rules' version (src/listing-serve-version.js) stands for the rule
// sources it lists: the state database's directory keys every origin's write
// on it, so a change to those sources that leaves the version where it was
// leaves rows an older build wrote serving the older rules' columns. This
// pins a digest of the sources beside the version: a change to them fails
// here until LISTING_SERVE_VERSION is raised and the pin below is rewritten
// (the failure prints the new digest).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { LISTING_SERVE_VERSION, LISTING_SERVE_SOURCES } from "../src/listing-serve-version.js";

const PIN = { version: 14, digest: "7d3efbc1facd5089" };

const root = new URL("../", import.meta.url);
function sourceOf(entry) {
  const [file, fn] = entry.split("#");
  const text = readFileSync(new URL(file, root), "utf8");
  if (!fn) return text;
  const start = text.search(new RegExp(`^(?:export )?function ${fn}\\(`, "m"));
  if (start < 0) throw new Error(`${entry}: no function ${fn} in ${file}`);
  const end = text.indexOf("\n}\n", start);
  return text.slice(start, end + 2);
}
const digest = createHash("sha256").update(LISTING_SERVE_SOURCES.map((e) => `${e}\n${sourceOf(e)}`).join("\n")).digest("hex").slice(0, 16);
let fail = 0;
const ok = (c, m) => { console.log(`${c ? "ok" : "FAIL"} - ${m}`); if (!c) fail++; };
ok(LISTING_SERVE_SOURCES.length > 0 && LISTING_SERVE_SOURCES.every((e) => sourceOf(e).length > 0), "every listed rule source is read");
if (digest !== PIN.digest) {
  ok(LISTING_SERVE_VERSION > PIN.version, `the serve rule sources changed (digest ${digest}, pinned ${PIN.digest}): raise LISTING_SERVE_VERSION past ${PIN.version}, then pin { version: ${LISTING_SERVE_VERSION > PIN.version ? LISTING_SERVE_VERSION : PIN.version + 1}, digest: "${digest}" } here`);
  if (LISTING_SERVE_VERSION > PIN.version) ok(false, `the version was raised: pin { version: ${LISTING_SERVE_VERSION}, digest: "${digest}" } here`);
} else ok(LISTING_SERVE_VERSION === PIN.version, `the sources match the pin and the version is the pinned one (${LISTING_SERVE_VERSION})`);
console.log(fail ? `FAILED: ${fail}` : "OK");
process.exit(fail ? 1 : 0);
