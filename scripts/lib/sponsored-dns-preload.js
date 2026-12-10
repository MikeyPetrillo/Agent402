// Test-only preload (node --import): the DNS TXT read that the operator's
// sponsored verify makes (src/sponsored-domain.js) answers from a file the
// suite writes (SPONSORED_TEST_TXT_FILE: { "<domain>": ["<record>", ...] }),
// so a booted server can verify a campaign on a domain that does not exist.
// A domain the file does not name answers ENOTFOUND, as the real lookup would.
// It refuses to load unless SPONSORED_TEST_TXT_FILE is set, so it can never
// ride a real boot by accident.
import dns from "node:dns/promises";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const file = process.env.SPONSORED_TEST_TXT_FILE;
if (!file) throw new Error("sponsored-dns-preload: SPONSORED_TEST_TXT_FILE is not set; this preload is for suites only");
dns.resolveTxt = async (domain) => {
  let map = {};
  try { map = JSON.parse(readFileSync(file, "utf8")); } catch { /* none written yet */ }
  const rows = Object.hasOwn(map, domain) ? map[domain] : null;
  if (!Array.isArray(rows)) throw Object.assign(new Error(`queryTxt ENOTFOUND ${domain}`), { code: "ENOTFOUND" });
  return rows.map((r) => [String(r)]);
};
syncBuiltinESMExports();
