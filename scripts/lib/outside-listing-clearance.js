// Which catalog tools may be listed in an outside directory, judged by the
// rule the other outside listings use: the referral copies and the AWS front
// door sell a tool only when resaleRefusedReason and resaleClearanceRefusal
// (src/resale-terms.js, with the server's compute reading, isComputePayable
// in src/pow.js) both read null. Read here from the tool kits themselves,
// never from a typed list.
//
// The 402 Index sync runs with no installed packages, so it reads the
// generated snapshot scripts/outside-listings.json (`withheld`: the judged
// slugs that may not be listed there); node scripts/gen-outside-listings.js
// --write regenerates it, and scripts/test-index402-sync.js fails while it
// differs from what this judgment reads. A slug no kit defines (a route
// server.js builds itself, a skill pack) is not judged here and never
// withheld by it.
import { readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const TOOLS_DIR = fileURLToPath(new URL("../../src/tools/", import.meta.url));

/** Every catalog definition the tool kits export, by slug (the first one wins). */
export async function kitDefinitions(dir = TOOLS_DIR) {
  const defs = new Map();
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".js")).sort()) {
    let mod;
    // A module that only runs as a worker thread (or needs one) is not a kit.
    try { mod = await import(pathToFileURL(join(dir, f)).href); } catch { continue; }
    for (const v of Object.values(mod)) {
      if (!Array.isArray(v)) continue;
      for (const d of v) {
        if (d && typeof d === "object" && typeof d.slug === "string" && typeof d.route === "string" && typeof d.handler === "function" && !defs.has(d.slug)) defs.set(d.slug, d);
      }
    }
  }
  return defs;
}

/** { judged, withheld }: sorted slugs the kits define, and those of them an
 *  outside directory may not list. */
export async function judgeOutsideListings({ defs } = {}) {
  const { resaleRefusedReason, resaleClearanceRefusal } = await import("../../src/resale-terms.js");
  const { isComputePayable } = await import("../../src/pow.js");
  const all = defs || await kitDefinitions();
  const judged = [...all.keys()].sort();
  const withheld = judged.filter((slug) => {
    const d = all.get(slug);
    return !!(resaleRefusedReason(d) || resaleClearanceRefusal(d, { compute: isComputePayable(d), env: {} }));
  });
  return { judged, withheld };
}
