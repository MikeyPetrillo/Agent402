// The US state a ZIP code belongs to, from the first three digits.
//
// A checkout collects the least location tax needs (the country, and the
// postal code where it is needed), never a street address, so a US sale
// carries a ZIP code and often no state. The state is derived here from the
// published USPS three-digit ZIP code prefix ranges (the 3-Digit ZIP Code
// Prefix Matrix, Domestic Mail Manual labeling list L002). One table serves
// every reader: the credits billing record, the sales ledger's buyer region
// and the North Carolina report.
//
// A military prefix (AA, AE, AP mail) and the Pacific prefix 969 (Guam, the
// Northern Mariana Islands and the Freely Associated States share it) name no
// one state: null. Puerto Rico and the US Virgin Islands answer PR and VI.

// [first prefix, last prefix, state], inclusive, by three-digit prefix.
const RANGES = [
  [5, 5, "NY"], [6, 7, "PR"], [8, 8, "VI"], [9, 9, "PR"],
  [10, 27, "MA"], [28, 29, "RI"], [30, 38, "NH"], [39, 49, "ME"],
  [50, 54, "VT"], [55, 55, "MA"], [56, 59, "VT"], [60, 69, "CT"],
  [70, 89, "NJ"], [100, 149, "NY"], [150, 196, "PA"], [197, 199, "DE"],
  [200, 200, "DC"], [201, 201, "VA"], [202, 205, "DC"], [206, 219, "MD"],
  [220, 246, "VA"], [247, 268, "WV"], [270, 289, "NC"], [290, 299, "SC"],
  [300, 319, "GA"], [320, 339, "FL"], [341, 349, "FL"], [350, 369, "AL"],
  [370, 385, "TN"], [386, 397, "MS"], [398, 399, "GA"], [400, 427, "KY"],
  [430, 459, "OH"], [460, 479, "IN"], [480, 499, "MI"], [500, 528, "IA"],
  [530, 549, "WI"], [550, 567, "MN"], [569, 569, "DC"], [570, 577, "SD"],
  [580, 588, "ND"], [590, 599, "MT"], [600, 629, "IL"], [630, 658, "MO"],
  [660, 679, "KS"], [680, 693, "NE"], [700, 714, "LA"], [716, 729, "AR"],
  [730, 732, "OK"], [733, 733, "TX"], [734, 749, "OK"], [750, 799, "TX"],
  [800, 816, "CO"], [820, 831, "WY"], [832, 838, "ID"], [840, 847, "UT"],
  [850, 865, "AZ"], [870, 884, "NM"], [885, 885, "TX"], [889, 898, "NV"],
  [900, 961, "CA"], [967, 968, "HI"], [970, 979, "OR"], [980, 994, "WA"],
  [995, 999, "AK"],
];
// Five-digit codes whose state differs from their prefix's.
const EXCEPTIONS = { "96799": "AS" };

const BY_PREFIX = (() => {
  const m = new Map();
  for (const [a, b, st] of RANGES) for (let p = a; p <= b; p++) m.set(p, st);
  return m;
})();

/** The two-letter state (USPS code) of a US ZIP code ("27601", "27601-1234"), or null. */
export function stateOfUsZip(zip) {
  const m = /^(\d{5})(?:-?\d{4})?$/.exec(typeof zip === "string" ? zip.trim() : typeof zip === "number" ? String(zip).padStart(5, "0") : "");
  if (!m) return null;
  if (Object.hasOwn(EXCEPTIONS, m[1])) return EXCEPTIONS[m[1]];
  return BY_PREFIX.get(Number(m[1].slice(0, 3))) || null;
}

/** The state a billing location names: its own state when given, else the one its US ZIP code places it in. */
export function billingStateOf(billing) {
  const own = typeof billing?.state === "string" ? billing.state.trim().toUpperCase() : "";
  if (own) return own;
  const country = typeof billing?.country === "string" ? billing.country.trim().toUpperCase() : "";
  if (country !== "US") return null;
  return stateOfUsZip(billing?.postal ?? billing?.postal_code ?? null);
}
