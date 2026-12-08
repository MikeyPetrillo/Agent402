// The sites that list, book, rent out, rate, map or sell many businesses:
// official-site (src/tools/official-site-kit.js) never takes one of them for a
// business's own site, drops them from its search results, and flags a domain
// that redirects to one.
//
// A bounded named list, by kind, matched by registrable domain
// (src/operator-key.js registrableDomain: www.a.b and a.b are one site). It
// names no one: each entry is the sha256 (first 20 hex) of a lowercased
// registrable domain, the digest scripts/gen-third-party-hashes.js and
// src/router-listed-only.js use, so this file passes
// scripts/test-no-third-party-names.js. A country copy of a site is its own
// registrable domain and its own entry.
import { createHash } from "node:crypto";
import { normalizeHost, registrableDomain } from "../operator-key.js";

const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 20);

/** The kinds, in the order a reason names them. */
export const LISTING_KINDS = Object.freeze(["booking", "rental", "review", "map", "social", "realty", "directory"]);

// One digest per registrable domain.
const LISTED = Object.freeze({
  booking: [
    "ab3c4b84e5c30ee6d8bf", "758e69017ef2f0c281a8", "8bd52b3b6b913d8f293b", "2addd9b39bc11c13917a",
    "dee95da424e69aa6783a", "8b853bc48b93d6ce6950", "b795abcbd26b11e81386", "b850593f3fdda8f36234",
    "6dd67d1c17cf1bd14227", "61ededbc279d4f6fb098", "98bb1d75d3765dd18a6a", "b155a3cb1d9ce319b2df",
    "bc6f0ac7aea5d9ce3016", "9ddfe6fc2ac3eafa670b", "8ef87f6693831f35d563", "043cb59131d4a8740818",
    "18c0c2560a4bb969578e", "616a832b184607a9af10", "6aa5a89933ea3aca4d0e", "93e7a5e3330b2351f347",
    "c0424953b45095dff565", "7d17637fe73ad9612c13",
  ],
  rental: [
    "53193994ec9a9c6bb5c9", "2106c652c291e2d1603f", "eb7a13797982ed4e738c", "89ba6e07b6b63def910d",
    "f9723e1581b4f397f859", "e112113381e52d1033a6", "36c36bec0758d719b6d1", "39564546e075d905ac1f",
    "94bc26d18752a6376f7e",
  ],
  review: [
    "a00e39daeadcbba97807", "7d9ab93f7293dc333e0c", "45b50c0fdfe361daf0f5", "a729a7cc24b7d55a3d2d",
    "9abcd1bfc4cf1549dda6", "b76f97e7a7b2fd3488b6", "369cc6aec340d3873a20", "add87d2df575c588f7c3",
    "f744d13ccc847c7858ac",
  ],
  map: [
    "d4c9d9027326271a89ce", "f135af1418c01fc8c4dd", "ccbfcc1a6af5041e560f", "bbcf369f40f803f9a979",
    "553154b2536015cb1f21", "14b6734d6c2a816727aa", "2265cbcc3ef24106c9e0",
  ],
  social: [
    "31193328f8e21dfb6c99", "055878d4c9c9aa326800", "3c8b2bbd5af1180dab34", "7f7ed12dfe7af503db4f",
    "68c1e55b7e7549913f34", "4dc3a769398cc02559fd", "154cf1b733d07814542f", "e220ecbe25007b5a5ef4",
    "b21d0b29503885ad1884", "90ce957778d13b453b74", "187205d2d4b9a9b359e4",
  ],
  realty: [
    "d1793281fb61508ee38a", "189662944b0fdeb63f18", "7ed0af343f7da7b9ad80", "be395d1223791b4f9ca0",
    "ab8f58d64e37c2eb92e3", "44b694f65bfd06de5ae6", "864d8cbde5c95838d438", "6c849a057d76e09fd90f",
    "3dd7a6aabbdb3c45a671", "a56da171e0b75d5bf93b", "c7cf877157c466f25283", "4d17b5fab9094bd1411b",
    "b068b68bd26a0a441334",
  ],
  directory: [
    "16ca7cb6598cec70a2bc", "af20a68c763c767ff4bd", "c325f0a44aa469deab06", "da6b387601834350b994",
    "f4e22c3323f65d98fe36", "c453df50da880a0023cd", "65767d084ada38152b0c", "3fece8b2fe92165512f6",
    "8c4c4c9717c4dc188b96", "cafc6db631fb2e2657bf", "9fb63bb0981ba9fe5d99", "80ca629ba90cea1572d6",
    "b2837c247e4af0375545", "a983f26cb5ebe6395863", "a56c3288b4321c401bf6", "4c9982fa83a2b0ea6139",
    "6f473ba395b2c85ee112", "4cf6b032f4260b03c165", "e28c70e7336e3872f3d0",
  ],
});

const BY_DIGEST = new Map();
for (const kind of LISTING_KINDS) for (const d of LISTED[kind]) BY_DIGEST.set(d, kind);

/** How many registrable domains the list holds (a test's floor). */
export const LISTING_DOMAIN_COUNT = BY_DIGEST.size;

/** The lowercased host of a URL or a bare host; "" when none can be read. */
export function hostOf(ref) {
  const s = String(ref ?? "").trim();
  if (!s) return "";
  try { return normalizeHost(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`).hostname); } catch { return ""; }
}

/** The registrable domain of a URL or host ("" when none can be read). */
export function siteDomain(ref) {
  const host = hostOf(ref);
  return host ? registrableDomain(host) : "";
}

// Domains a test adds beside the list (made-up hosts only).
const TEST_EXTRA = new Map();

/** The kind of listing site a URL or host is on, or null when it is on none. */
export function listingKind(ref) {
  const domain = siteDomain(ref);
  if (!domain) return null;
  const d = digest(domain);
  return BY_DIGEST.get(d) || TEST_EXTRA.get(d) || null;
}

export const __test = {
  digest,
  addListing(domain, kind) { if (!LISTING_KINDS.includes(kind)) throw new Error(`no kind ${kind}`); TEST_EXTRA.set(digest(domain), kind); },
  clear() { TEST_EXTRA.clear(); },
};
