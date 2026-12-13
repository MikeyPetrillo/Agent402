// A lower-case copy of a string to search in, whose indexes are the original's.
//
// String.prototype.toLowerCase() is not length-preserving: U+0130 (capital I
// with dot above) lower-cases to two code units ("i" + U+0307), so every index
// found in the copy after one runs ahead of the original string, and a slice of
// the original at that index cuts the wrong place (a link's "</a>", a tag). It
// is the one code point whose lower case changes length. U+212A (the Kelvin
// sign) keeps its length but lower-cases to an ASCII "k", so a markup search
// would read it as a tag letter, which HTML never does (tag names fold ASCII
// letters only).
//
// lowerSameLength(s) is s.toLowerCase() with those two code points left as
// they are: the same length as s, every index the same, and an ASCII needle
// ("</a>", "<h1", "</script") matched only by ASCII letters. A string without
// either code point gets exactly s.toLowerCase(), so its searches answer as
// before. scripts/test-case-fold-indexes.js holds every index read from a
// folded copy to this helper.
const ODD = /[İK]/;
const RUNS = /[^İK]+/g;
export function lowerSameLength(value) {
  const s = String(value ?? "");
  if (!ODD.test(s)) return s.toLowerCase();
  return s.replace(RUNS, (run) => run.toLowerCase());
}
