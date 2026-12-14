// The one reader of REFERRAL_SLUGS (the slugs served under /ref/<slug>). No
// imports, so a script reads it before any install.
//
// Every reader reads the list the way the /ref gate serves it: split on
// commas, each entry trimmed and lower-cased, empties dropped, duplicates
// removed. A reader that kept the case as written (FX-Rate) would miss the
// slug the gate serves (/ref/fx-rate) and let a public route undercut its
// referral copy (the batch discount, the returning-wallet and own-key
// prices). scripts/test-referral-slugs.js fails a read of the variable
// anywhere else under src/ or scripts/.

/** The referral slugs, in list order: trimmed, lower-cased, unique. */
export function referralSlugsOf(env = process.env) {
  const raw = env && typeof env === "object" ? env.REFERRAL_SLUGS : undefined;
  return [...new Set(String(raw ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

/** The same list as a Set, for membership. */
export function referralSlugSet(env = process.env) {
  return new Set(referralSlugsOf(env));
}
