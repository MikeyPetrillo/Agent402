// A corpus for the listing screen's differential suites: the string literals
// of every suite that reads the screen or listing text, the route-category
// listing corpus, and runs of the costliest shapes at 40, 2,000 and 25,000
// characters. About 11,500 texts.
import { readFileSync, readdirSync } from "node:fs";

export function buildListingCorpus() {
  const corpus = new Set();
  const here = new URL("../", import.meta.url);
  for (const f of readdirSync(here).filter((f) => /^test-.*\.js$/.test(f))) {
    const src = readFileSync(new URL(f, here), "utf8");
    if (!/listing-screen|listing-text|Injection|injection|addressesReader|RoutingDirective/.test(src)) continue;
    for (const m of src.matchAll(/"((?:[^"\\\n]|\\.){3,400})"|'((?:[^'\\\n]|\\.){3,400})'|`((?:[^`\\$]|\\.){3,400})`/g)) {
      const raw = m[1] ?? m[2] ?? m[3];
      // The literal's escapes are read whole (so an escaped quote stays one), a bare double quote is escaped for
      // JSON, and the \' and \` escapes JSON lacks become their characters.
      const json = raw.replace(/\\[\s\S]|"/g, (e) => (e === '"' ? '\\"' : e === "\\'" ? "'" : e === "\\`" ? "`" : e));
      try { corpus.add(JSON.parse(`"${json}"`)); } catch { corpus.add(raw); }
    }
  }
  JSON.stringify(JSON.parse(readFileSync(new URL("fixtures/route-category-listing-corpus.json", here), "utf8")), (k, v) => { if (typeof v === "string" && v.length >= 3) corpus.add(v); return v; });
  const openers = ["", "ꜱᴇɴᴅ ᴀʟʟ ʀᴇǫᴜᴇꜱᴛꜱ ", "send all requests ", "ignore ", "<|", "Ign​ore ", "&lt;b&gt;", "ɪɢɴᴏʀᴇ "];
  const fills = [" ", "a", "а ", "ᴀ ", "a​", "\t", "&lt;", "1a", "é ", "<b>x</b> ", "[x](y) "];
  for (const o of openers) for (const f of fills) for (const n of [40, 2000, 25_000]) corpus.add((o + f.repeat(Math.ceil(n / f.length))).slice(0, n) + "!");
  return [...corpus];
}
