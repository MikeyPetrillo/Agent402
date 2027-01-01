// What the askers of a topic needed that no tool of ours does: our own
// sentences, written by hand after reading the board's unserved and partly
// served requests against the whole catalog, every switched tool included, on
// the date below. Each says what to build and what our tools do instead.
// Never a caller's words, lightly changed or not, and nothing that points to an
// asker. Nothing for a need only one caller had, and near-identical requests
// minutes apart count as one caller; so does one repeated at a fixed interval,
// and a seller's pitch counts as none. A topic is also absent when reading
// showed a tool here does the job and the word comparison missed it.
//
// `need` names the need in a few words, and the report shows it above the
// line. The topic only says where the requests were counted: it covers more
// than one need, so its label can name what this one has nothing of (a live
// broadcast's timing under "Audio and video", a car's details under web search).
//
// `keys` are the topic's key words. Every catalog tool whose slug, name or
// description uses one was read against the line; the ones that leave it true
// are named in `read`. A tool that is not named takes the line out of the
// paid report (missingLine) wherever it is listed, and fails
// scripts/test-demand-missing.js. Read the board and the catalog again before
// changing a line or adding a slug, then move the date.
//
// `asks` finds, among a topic's requests, the ones the line is about. The
// report counts their callers each time (separateCallers, src/wish.js)
// and leaves the line out under two. `sold` holds our own searches of the
// seller index for it (src/demand-supply.js).
export const MISSING_WRITTEN_ON = "2026-12-28";
const line = (need, text, { keys, asks, sold, read }) => Object.freeze({ need, text, keys, asks, sold, read: new Set(read.split(" ")) });
export const WHAT_IS_MISSING = Object.freeze({
  "time-zones": line("The best meeting hour across regions", "A tool that takes several regions and proposes the best hour for all of them. Ours show a given moment in many zones or find a shared working day, but none proposes the hour.", {
    keys: /\btime ?zones?\b|\bmeetings?\b|\bulids?\b|time-ordered/i, asks: /\b(schedul\w*|slots?|meetings?|timing)\b/i, sold: ["meeting time", "meeting scheduler", "timezone planner"],
    read: "business-day-planner country-info place-lookup skill-locale-brief skill-location-intel skill-timezone-planner time time-convert timezone-convert ulid uuid" }),
  encoding: line("A chain of steps on every record", "A tool that runs a short chain of steps, such as split, hash and encode, on every record of a data set in one call. Ours run one tool on a list, or several steps on one input, but not both together.", {
    keys: /\b(process|validate|run|read|hash|encode|convert|fingerprint) (every|each) (row|record|line|item)\b|\binputs for one payment\b|\bbase ?64 encode\b/i, asks: /\b(records?|rows?|every|each)\b/i, sold: ["batch transform", "data pipeline", "data transform"],
    read: "base64 batch csv-schema-map" }),
  "receipts-proofs": line("Checking signed approvals from any issuer", "A checker for signed approvals and records from any issuer the asker names. Ours check web tokens, webhooks, certificates for SQL statements and our own receipts, and list on-chain attestations, but no other signed record.", {
    keys: /\bverif\w+ (the |an? |a webhook's )?([\w/]+ ){0,3}(signatures?|certificate)\b|\bed25519\b|\battestations?\b|\bsigned (json|record|statement|verdict)\b|\bsign the verdict\b|\bHMAC signature\b/i, asks: /\b(approvals?|signed|signatures?)\b/i, sold: ["verify signature", "signature verification", "verify attestation"],
    read: "attest eas-attestations hmac jwt-sign jwt-verify mcp-package-check receipt-verify receipts route-execute route-execute-max route-execute-mid route-execute-plus route-execute-pro sql-cert-verify sql-guard webhook-verify" }),
  "audio-video": line("Keeping a live broadcast in step", "A tool that works out how to keep a live broadcast in step for viewers in several regions. None of ours works on a live stream.", {
    keys: /\blive ?-?stream\w*|\bbroadcast\w*|\byoutube\b|\boverlays?\b|\bvideo (understanding|analysis|question)|\babout a video\b/i, asks: /\b(live|web ?casts?|broadcasts?|stream\w*)\b/i, sold: ["stream sync", "stream timing", "broadcast timing", "broadcast sync"],
    read: "cidr eth-call gas-snapshot skill-media-pipeline tx-simulate" }),
  "public-records": line("A register of equipment in use", "A register of equipment in use that answers with a unit's own entry when given its identifier. Ours read public registers only, and the ones about devices cover medical devices by product, not single units.", {
    keys: /\bdevices?\b|\bfleets?\b|\bequipment\b/i, asks: /\b(devices?|fleets?|equipment)\b/i, sold: ["device lookup", "device registry", "fleet lookup"],
    read: "device-510k device-adverse-events device-recalls page-speed recall-report user-agent" }),
  "web-search": line("The technical details of a car", "A data lookup for the technical details of a car by make and model. Ours decode a VIN or list recalls, and a web search answers with pages, not fields.", {
    keys: /\b(vehicles?|cars?|automotive|vin)\b/i, asks: /\b(specs?|specifications?)\b/i, sold: ["vehicle specs", "car specs", "vehicle specifications", "car specifications"],
    read: "gov-data vehicle-recalls vin-decode" }),
});

const about = (t) => `${t.slug} ${t.name || ""} ${t.description || ""}`;
/** The tools of a catalog that use a topic's key words and were never read against its line. */
export const unreadFor = (id, tools) => { const m = WHAT_IS_MISSING[id]; return m ? tools.filter((t) => !m.read.has(t.slug) && m.keys.test(about(t))).map((t) => t.slug) : []; };
let kept = null;
/** The topic's line, or null: none written, or a tool listed here may end it. Read once per topic for one catalog. */
export function missingLine(id, tools = []) {
  if (!WHAT_IS_MISSING[id]) return null;
  if (kept?.tools !== tools) kept = { tools, lines: new Map() };
  if (!kept.lines.has(id)) kept.lines.set(id, unreadFor(id, tools).length ? null : WHAT_IS_MISSING[id].text);
  return kept.lines.get(id);
}
