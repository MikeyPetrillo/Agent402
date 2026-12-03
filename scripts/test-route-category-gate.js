#!/usr/bin/env node
// The raw-text gate in src/route-category.js may only skip text the
// normalized PREFILTER would also reject: a miss here would let a route in an
// excluded category through to the router. Checked three ways: every word in
// PREFILTER holds one of the raw stems; every PREFILTER word, rewritten with
// case, separators, apostrophes and Unicode punctuation, passes both gates; and
// random text built from those words never passes PREFILTER while failing the
// raw gate.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { __routeCategoryGatesForTests as G, personalDataMatch } from "../src/route-category.js";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };

// The words PREFILTER names, expanded from its alternation.
const inner = G.prefilterSource.replace(/^\\b\(\?:/, "").replace(/\)\\b$/, "");
const words = [];
for (const alt of inner.split("|")) {
  if (alt.includes(" ?")) { const [a, b] = alt.split(" ?"); words.push(`${a} ${b}`, `${a}${b}`); }
  else if (alt.endsWith("s?")) { words.push(alt.slice(0, -2), `${alt.slice(0, -2)}s`); }
  else words.push(alt);
}
ok(words.length >= 40, `PREFILTER expands to its words (${words.length})`);
for (const w of words) ok(G.rawGate(w), `the raw gate passes the PREFILTER word "${w}"`);

const seps = [" ", "-", "_", "/", ".", "|", "—", " ", ":", "  "];
const wrap = (w, i) => {
  const s = seps[i % seps.length];
  const cased = i % 3 === 0 ? w.toUpperCase() : i % 3 === 1 ? w[0].toUpperCase() + w.slice(1) : w;
  const apos = i % 4 === 0 && cased.length > 3 ? `${cased.slice(0, 2)}'${cased.slice(2)}` : i % 4 === 1 && cased.length > 3 ? `${cased.slice(0, 2)}’${cased.slice(2)}` : cased;
  return `api${s}v1${s}${apos.replace(/ /g, s)}${s}tool`;
};
let checked = 0;
for (const [i, w] of words.entries()) {
  for (let k = 0; k < 8; k++) {
    const text = wrap(w, i + k);
    if (G.prefilter(text)) { checked++; ok(G.rawGate(text), `prefilter passes and so does the raw gate: ${JSON.stringify(text)}`); }
  }
}
ok(checked > 100, `the rewritten words reach the prefilter (${checked} cases)`);

// Random text from the words plus filler: never prefilter-yes, raw-no.
let seed = 7;
const rnd = (m) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % m; };
const filler = ["data", "api", "lookup", "search", "the", "for", "o'", "x", "’s", "-", "/", "123", "été"];
let miss = 0;
for (let i = 0; i < 20000; i++) {
  const parts = [];
  for (let j = 0; j < 1 + rnd(6); j++) parts.push(rnd(3) ? filler[rnd(filler.length)] : words[rnd(words.length)]);
  const text = parts.join(seps[rnd(seps.length)]);
  if (G.prefilter(text) && !G.rawGate(text)) miss++;
}
ok(miss === 0, `20000 random texts: no case the prefilter passes and the raw gate skips (${miss})`);

// The verdicts the tests elsewhere hold still hold through the gate.
ok(personalDataMatch({ route: "/v1/people-search", name: "People Search" }) === "people_search", "a people-search route still matches");
ok(personalDataMatch({ route: "/v1/peo'ple-search", name: "x" }) === "people_search", "an apostrophe inside the word does not slip past the gate");
ok(personalDataMatch({ route: "/v1/dns", name: "DNS lookup", description: "Resolve A records." }) === null, "an ordinary tool skips at the raw gate");

// The two cost gates (the index reads every row of every seller through the
// rule, so a row with no channel word, or a name with no "email" or
// "enrich", skips the readings): each may only skip text its reading would
// not act on. Checked on the readings' own words rewritten the ways a
// listing writes them (case, separators, apostrophes, brackets, "e-mail",
// "linked in", a Kelvin sign), in phrases and in random text.
{
  const channel = [...G.channelWords, "e-mail", "E mail", "e mails", "linked in urls", "Linked-In URL"];
  const named = ["email", "emails", "e-mail", "enrich", "enrichment", "Enriched", "finder", "lookup", "person", "contacts", "leads", "work", "\u212Aelvin"];
  const outPhrases = (w) => [`returns ${w}`, `employee ${w}`, `${w} of executives`, `work ${w} and phone numbers`, `get ${w} from websites`, `find the ${w}`];
  const namedPhrases = (w) => [`${w} finder`, `find work ${w}`, `${w} enrichment for leads`, `enrich person ${w}`, `${w} lookup`];
  const rewrite = (t, i) => {
    const s = seps[i % seps.length];
    const cased = i % 3 === 0 ? t.toUpperCase() : i % 3 === 1 ? t.replace(/\b\w/g, (c) => c.toUpperCase()) : t;
    const apos = i % 5 === 0 ? cased.replace(/(\w{2})(\w)/, "$1'$2") : i % 5 === 1 ? cased.replace(/(\w{2})(\w)/, "$1\u2019$2") : cased;
    return i % 7 === 0 ? `(${apos.replace(/ /g, s)})` : i % 7 === 1 ? `x [${apos}] y` : apos.replace(/ /g, s);
  };
  let acted = 0, skipped = 0;
  const holds = (gate, read, text, what) => {
    const r = read(text);
    if (r) acted++;
    if (!gate(text)) { skipped++; ok(!r, `the ${what} gate skips only text its reading does not act on: ${JSON.stringify(text)}`); }
  };
  for (const [i, w] of channel.entries()) for (const [k, p] of outPhrases(w).entries()) for (let v = 0; v < 6; v++) holds(G.channelGate, G.channelRead, rewrite(p, i + k + v), "channel");
  for (const [i, w] of named.entries()) for (const [k, p] of namedPhrases(w).entries()) for (let v = 0; v < 6; v++) holds(G.namedGate, G.namedRead, rewrite(p, i + k + v), "name");
  const noise = ["data", "api", "for", "o'", "x", "\u2019s", "(", ")", "[", "]", "\"", "-", "e", "mail", "linked", "in", "été", "ma", "il"];
  for (let i = 0; i < 20000; i++) {
    const parts = [];
    for (let j = 0; j < 2 + rnd(8); j++) parts.push(rnd(3) ? noise[rnd(noise.length)] : rnd(2) ? channel[rnd(channel.length)] : named[rnd(named.length)]);
    const text = parts.join(seps[rnd(seps.length)]);
    holds(G.channelGate, G.channelRead, text, "channel");
    holds(G.namedGate, G.namedRead, text, "name");
  }
  ok(acted > 1000 && skipped > 1000, `the gates were read on texts both readings act on (${acted}) and texts they skip (${skipped})`);
}

console.log(`test-route-category-gate: ${n} assertions OK`);
