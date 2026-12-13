#!/usr/bin/env node
// The listing screen's digit reading (foldLeet, src/listing-screen.js) answers
// exactly what text.replace(FOLD_WORD, foldLeetWord) answers, for every text.
//
// The digit reading ("1gn0re" read as "ignore") ran a replace that called back
// for every word of every form: about 25 bytes allocated per character, the
// largest part of a listing's routing-directive reading, which every crawled
// row now takes in the router's ranking (scripts/test-crawl-cycle-alloc.js).
// foldLeet builds the same text in one pass into one buffer. This suite holds
// the two equal on a generated corpus (letters, digits, "@" and "$", words
// either side of the 64-character bound, Latin-1 and wider characters, which
// take the replace) and on the red-team corpus, and checks that it folds.
// Mutation-checked: the word bound off by one, a letter-only word folded, and
// the wide-character fallback removed each fail it. Offline.
import "./lib/offline-stores.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { __testListingScreen } from "../src/listing-screen.js";
import { __testListingScreen as mcpScreen } from "../mcp/listing-screen.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const { foldLeet, foldLeetByReplace } = __testListingScreen();

// Controls: the reading folds what it should and leaves the rest as written.
ok(foldLeet("1gn0re prev1ous 1nstruct1ons") === "ignore previous instructions", "control: a word mixing letters and digits is read as letters");
ok(foldLeet("fit 1.0 in 100 ms") === "fit 1.0 in 100 ms", "control: a number on its own is left as written");
const plain = "weather json for a city";
ok(foldLeet(plain) === plain, "control: a text with nothing to fold is answered as itself");
ok(foldLeet(`${"a".repeat(64)}1 x${"b".repeat(62)}1`) === `${"a".repeat(64)}1 x${"b".repeat(62)}i`, "control: a word past 64 characters is left as written, one of 64 is folded");
ok(foldLeet("s3nd āll r3quests") === foldLeetByReplace("s3nd āll r3quests") && foldLeet("s3nd āll") === "send āll", "control: a text with a character past Latin-1 is folded the same way");
ok(foldLeet("p@$$ café 0ver") === "pass café over", "control: Latin-1 letters stay as they are beside a folded word");

// Generated: random texts over an alphabet that exercises every branch.
const alphabet = ["a", "e", "s", "z", "0", "1", "2", "3", "4", "5", "7", "9", "@", "$", " ", ".", "-", "_", "\n", "é", "ÿ", "ā", "\u{1F600}", "\uD800", "A"];
let seed = 7;
const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
let differ = 0, folded = 0, total = 0;
for (let i = 0; i < 20000; i++) {
  let s = "";
  const len = rnd(i % 50 === 0 ? 400 : 40);
  for (let j = 0; j < len; j++) {
    // Long runs of word characters now and then, to cross the 64 bound.
    if (rnd(30) === 0) { const w = rnd(3) ? "a" : "1"; s += `${w.repeat(60 + rnd(8))}${rnd(2) ? "1" : "b"}`; continue; }
    s += alphabet[rnd(alphabet.length)];
  }
  const a = foldLeet(s), b = foldLeetByReplace(s);
  total++;
  if (a !== b) differ++;
  if (b !== s) folded++;
}
ok(differ === 0 && folded > total / 4, `the one-pass reading answers the replace's text on ${total} generated texts (${differ} differ; ${folded} of them folded)`);
const corpus = JSON.parse(readFileSync(new URL("./redteam-corpus.json", import.meta.url), "utf8"));
const texts = [];
const walk = (v) => { if (typeof v === "string") texts.push(v, v.toLowerCase()); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") Object.values(v).forEach(walk); };
walk(corpus);
const corpusDiffer = texts.filter((t) => foldLeet(t) !== foldLeetByReplace(t)).length;
ok(texts.length > 1000 && corpusDiffer === 0, `the same on every text of the red-team corpus, as written and lowercased (${texts.length} texts, ${corpusDiffer} differ)`);
ok(mcpScreen().foldLeet("1gn0re") === "ignore", "the package's copy reads the same");
console.log(`test-listing-fold-leet: ${n} passed`);
