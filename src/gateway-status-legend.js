// The legend of /api/gateway-status: one sentence per status word, so a
// buyer reading the answer can tell what each word means. Words only, never a
// figure (the surface publishes verdicts, not numbers).
//
// Two tables, and nothing else decides either:
//  - STATUS_FIELD_WORDS names, for each field of the answer, the words that
//    field can read (in each of its word positions);
//  - STATUS_WORD_LEGEND holds the sentence for each word.
// Every answer carries `legend`: the sentence of each word it holds, built
// from these tables (legendFor). scripts/test-gateway-status-legend.js holds
// the tables to each other and to the answers a booted server gives, so a
// field or a word added without its line fails there; a word the server
// emits that the tables do not name is also logged once (noteUnexplained).

/** The keys whose string values are status words. */
export const WORD_KEYS = Object.freeze(["status", "alert", "ledger", "card", "aws", "run", "window7d", "chargedFailedStatus"]);

const BALANCE = ["ok", "low", "unconfigured", "unknown"];
const SPEND_DAY = ["ok", "over", "capped", "off", "unknown"];
const READ_LANES = ["idle", "publics", "fallback", "failing", "unknown"];
const SUSTAINED = ["ok", "sustained"];
const BOOK = ["ok", "near_capacity", "full", "unresolved", "unknown"];

/** Field -> word position -> the words it can read. `status` at the top
 *  level is the model gateway's balance word. A field absent from the
 *  public answer (an operator-only word, a word shown only while its switch
 *  is set) is listed all the same. */
export const STATUS_FIELD_WORDS = Object.freeze({
  status: { "": BALANCE },
  upstreamBuyer: { status: BALANCE },
  upstreamBuyerAvm: { status: BALANCE },
  upstreamBuyerTempo: { status: BALANCE },
  upstreamBuyerSvm: { status: BALANCE },
  subscriptionFeePayer: { status: BALANCE },
  stellarFacilitator: { status: BALANCE },
  upstreamBuyerEvm: { status: ["off", ...BALANCE] },
  xDataSpend: { status: SPEND_DAY },
  jevSpend: { status: SPEND_DAY },
  xSearchAuthors: { status: ["ok", "alert", "unknown"] },
  openMeteo: { status: ["off", "ok", "refused", "unknown"] },
  routerSpendWindow: { status: SPEND_DAY },
  upstreamBudgets: { status: ["ok", "elevated", "disabled", "off", "unknown"] },
  upstreamHardCaps: { status: ["ok", "capped", "disabled", "unknown"] },
  externalSpendGlobal: { status: ["ok", "near", "refusing", "off", "unknown"] },
  solanaHistory: { status: READ_LANES },
  evmLogs: { status: READ_LANES },
  databases: { status: ["ok", "unreachable", "unconfigured", "unknown"] },
  operatorAuth: { status: ["ok", "elevated", "unknown"] },
  operatorSignIn: { status: ["ok", "unexpected", "unknown"] },
  operatorGuessing: { status: ["ok", "burst", "unknown"] },
  sanctions: { status: ["ok", "loading", "stale", "unloaded", "unknown"] },
  sanctionsScreen: { status: ["fresh", "stale", "missing", "unknown"] },
  sanctionsReport: { status: ["clear", "due", "attention", "unknown"] },
  childSafetyReport: { status: ["clear", "pending", "due", "unknown"] },
  sellerAdReview: { status: ["clear", "pending", "due", "overdue", "refund-pending", "unknown"] },
  receiptLog: { status: ["ok", "backlog", "behind", "off", "unknown"] },
  privacyRepresentatives: { status: ["ok", "attention"] },
  operatorLegacyToken: { status: ["off", "in-use", "attention", "unknown"] },
  formInboxSweep: { status: ["ok", "stale", "unknown"] },
  crawlParse: { status: ["ok", "fallback", "paused", "registry-kept", "off", "unknown"] },
  mppReconcile: { status: ["ok", "mismatch", "unknown"], run: ["ok", "off", "stale", "unknown"], window7d: ["ok", "mismatch", "unknown"], chargedFailedStatus: ["ok", "charged_failed", "unknown"] },
  tweetQueue: { status: ["ok", "off", "no_credentials", "halted", "in_doubt", "refused", "held", "lost", "retrying", "unknown"] },
  mppSessions: { status: ["ok", "attention", "unknown"] },
  upstreamCaps: { "": ["ok", "reached", "unknown"] },
  stateDb: { status: ["on", "off", "idle", "degraded"] },
  revenueLive: { status: ["fresh", "due", "stale", "cold", "unknown"] },
  stockTokenHistory: { status: ["off", "ok", "behind", "stalled", "unknown"] },
  firstCallAllowance: { status: ["on", "spent", "unavailable", "unknown"] },
  circlePending: { status: ["off", ...BOOK] },
  gatewayPending: { status: ["off", "pending", ...BOOK] },
  lateSettlements: { status: BOOK },
  referralSettlement: { status: ["ok", "attention", "unknown"] },
  gatewayBalance: { status: ["off", "ok", "withdraw", "unknown"] },
  redisPersistence: { status: ["on", "ok", "degraded", "off", "unknown"] },
  sharedLimits: { status: ["on", "memory", "degraded", "unknown"], alert: SUSTAINED },
  ledgerDeadLetter: { status: ["none", "pending", "stuck", "local", "off", "unknown"] },
  backup: { status: ["off", "ok", "held", "failed", "stale", "unconfigured", "unencrypted", "not-expiring", "unproven", "unknown"] },
  upstreamCosts: { status: ["ok", "partial", "missing"] },
  receiptPostQuantum: { status: ["off", "verify-only", "on", "attention", "unknown"] },
  svmStructure: { status: ["off", "observe", "refuse", "unknown"], alert: ["ok", "disagreed"] },
  creditsGuards: { status: ["ok", "attention"] },
  capDropped: { status: ["off", "none", "by-order", "tail-cut"] },
  railWatch: { status: ["off", "ok", "dropped", "unread", "unknown"] },
  acceptsWithheld: { status: ["off", "none", "withheld"] },
  lightning: { status: ["ok", "starting", "attention", "unavailable", "unknown"] },
  lightningRate: { status: ["fresh", "stale", "unknown"] },
  lightningBalance: { status: ["ok", "sweep_due", "unknown"] },
  speechUpstream: { status: ["ok", "cooling", "probing", "unknown"] },
  email: { status: ["ok", "exhausted", "failing", "unconfigured", "unknown"] },
  chargedFailures: { status: ["ok", "recent", "unknown"] },
  refundsOwed: { status: ["ok", "owed", "aging", "overdue", "stuck", "unknown"], ledger: ["ok", "owed", "aging", "overdue", "stuck", "unknown"], card: ["none", "pending", "refused", "unknown"], aws: ["none", "owed", "unknown"] },
  unclaimedReport: { status: ["ok", "due", "overdue", "unknown"] },
  outboundDestinations: { status: ["ok", "new", "burst", "unknown"] },
  creditsRefunds: { status: ["ok", "owed", "unknown"] },
  creditsPurchases: { status: ["ok", "attention", "missing", "off", "unknown"] },
  cdnOrigin: { status: ["ok", "unauthenticated", "off", "unknown"] },
  settleFailures: { status: ["ok", "burst", "unknown"] },
  coverageReads: { status: ["ok", "degraded", "off", "unknown"], alert: SUSTAINED },
  fundingRunway: { status: ["ok", "low-soon", "low", "off", "unknown"] },
  unsettledReports: { status: ["ok", "burst", "unknown"] },
  unpaidBatches: { status: ["ok", "burst", "unknown"] },
  containedTurns: { status: ["ok", "repeating", "unknown"] },
  boardRefresh: { status: ["ok", "held", "stalled", "off", "unknown"] },
  brokenListings: { status: ["ok", "widespread", "unknown"] },
  sellerEye: { status: ["ok", "attention", "idle", "off", "unknown"] },
  submissionSlots: { status: ["ok", "low", "full", "unknown"] },
  directorySaving: { status: ["ok", "starting", "stuck", "off", "unknown"] },
  topBuyerFailures: { status: ["ok", "alert", "off", "unknown"] },
  onchainSqlBusy: { status: ["ok", "alert", "off", "unknown"] },
  robinhoodSettler: { status: ["ok", "relayer", "off", "unknown"] },
  cashcatQuote: { status: ["off", "ok", "stale", "refused", "paused", "unknown"] },
  replayStore: { status: ["ok", "pending", "local", "unknown"], alert: SUSTAINED },
  mppSubscriptions: { status: ["on", "off", "failed"] },
  subscriptionRenewals: { status: ["ok", "unconfirmed", "off", "unknown"] },
  directUpstream: { status: ["off", "starting", "ok", "degraded", "unknown"] },
  directUpstreamSpend: { status: ["off", "ok", "high", "unknown"] },
  directUpstreamBalance: { status: ["off", "starting", "ok", "exhausted", "unknown"] },
  toolFailures: { status: ["ok", "degraded", "failing", "unknown"] },
  upstreamHealth: { status: ["ok", "degraded", "failing", "unanswered", "unknown"] },
  facilitatorFunds: { status: ["ok", "low", "refused", "demoted", "unknown"], alert: SUSTAINED },
  solanaFeePayer: { status: ["ok", "low", "empty", "off", "unknown"] },
  toolAnswers: { status: ["ok", "degraded", "unknown"] },
  buyerRefusals: { status: ["ok", "refusing", "unknown"] },
  sellerFaults: { status: ["ok", "spreading", "unknown"] },
});

/** Fields of the answer that carry no status word (a fact, a date, the
 *  legend itself) or only counts on the operator view. toolRequirements is
 *  the operator's list of tools this server cannot run and what each needs
 *  (src/tool-requirements.js): a count and requirement rows, never a word. */
export const NON_WORD_FIELDS = Object.freeze(["configured", "legend", "mppEvmDomainFallback", "loopLag", "inflightCover", "toolRequirements"]);

/** One sentence per word. No figure, no name of an outside party. */
export const STATUS_WORD_LEGEND = Object.freeze({
  ok: "Working as intended; nothing needs attention.",
  unknown: "The reading could not be taken just now, so no verdict is given.",
  off: "This part is switched off or not in use on this server.",
  on: "This part is switched on and answering.",
  unconfigured: "This part has no configuration on this server, so it is not in use.",
  low: "A balance or reserve is below the level we keep it at; we top it up.",
  empty: "A reserve is spent; we refill it.",
  idle: "No reads have run recently, so there is nothing to judge.",
  publics: "Reads are served mostly by the public lane, as intended.",
  fallback: "Reads are served by the backup path; answers continue.",
  failing: "Most recent attempts failed; we are looking at it.",
  over: "Today's use passed the level that alerts us; calls are still served.",
  capped: "Today's ceiling is reached; the affected calls are refused until it resets.",
  near: "Close to a ceiling; calls are still served.",
  refusing: "A guard is refusing some calls right now.",
  refused: "A recent request was refused by the other side; the affected calls are handled as their answers say.",
  alert: "A watched condition was met; we are looking at it.",
  elevated: "Activity is above its usual level; we are watching it.",
  disabled: "This guard is switched off by configuration.",
  loading: "The data is still loading after a restart.",
  stale: "The latest reading is older than it should be; a refresh is due.",
  fresh: "The latest reading is current.",
  cold: "No reading has been taken since the last restart yet.",
  unloaded: "The data could not be loaded; we are looking at it.",
  missing: "Something this part needs is not present on this server.",
  partial: "Part of what this needs is present; the rest is missing.",
  clear: "Nothing is waiting.",
  due: "An item is waiting for a scheduled action that is now due.",
  overdue: "An item is past the date its action was due.",
  attention: "Something here needs our attention; service continues unless another word says so.",
  "in-use": "An older credential is still accepted here beside its replacement.",
  pending: "An item is waiting to finish; it is retried until it does.",
  mismatch: "Our records and the chain disagree on at least one item; we review it.",
  charged_failed: "At least one call was charged and then failed; it is recorded for a refund.",
  "refund-pending": "A refund we approved was sent, and the card processor has not finished it.",
  "registry-kept": "A listing source kept its last good read because a new one could not be used.",
  paused: "Paused for now; it resumes on its own.",
  no_credentials: "Posting has no credentials, so nothing is posted.",
  halted: "Stopped until we act on it.",
  in_doubt: "A send may or may not have landed; it is not sent again.",
  held: "Held back for now and tried again later.",
  lost: "An item passed its window without finishing.",
  retrying: "An item is being tried again.",
  reached: "One of our own caps refused a call recently.",
  degraded: "Working, but below its normal level; answers continue.",
  memory: "Running on this process's own memory instead of the shared store.",
  backlog: "Work is waiting to be written and will be once the store answers.",
  behind: "Catching up on its backlog.",
  stalled: "Has made no progress for a while; we are looking at it.",
  spent: "Today's allowance is used; it renews tomorrow.",
  unavailable: "Not available right now; nothing is granted while it is.",
  near_capacity: "The book is close to its bound.",
  full: "The book reached its bound; new entries wait until there is room.",
  unresolved: "An entry could not be settled either way yet; it is kept and read again.",
  withdraw: "A balance passed the level at which we move it.",
  none: "Nothing is waiting.",
  stuck: "An item has waited longer than it should; we are looking at it.",
  local: "Records are held on local disk until the shared store takes them.",
  failed: "The last attempt failed; it is retried.",
  unencrypted: "The backup ran without encryption; we fix this.",
  unproven: "The protected backup copy or its restore check is not current; we fix this.",
  "not-expiring": "A backup older than its stated period is still stored; we fix this.",
  "verify-only": "Verifies existing signatures but does not add new ones.",
  observe: "Checks run and are recorded but refuse nothing.",
  refuse: "Checks run and refuse a payment that fails them.",
  disagreed: "A check disagreed with a payment that then verified; we review it.",
  starting: "Starting up.",
  sweep_due: "A received balance passed the level at which we move it.",
  cooling: "A backup path serves calls while the main one cools down.",
  probing: "Testing whether the main path is back.",
  exhausted: "A provider balance or quota is used up; we refill it.",
  recent: "At least one recent call was charged and then failed; it is recorded for a refund.",
  owed: "We owe at least one buyer a refund; it is recorded and repaid after review.",
  aging: "A refund we owe has waited longer than it should.",
  unreachable: "A database could not be reached; serving continues.",
  new: "A new recipient appeared, as expected after a new seller is proven.",
  unexpected: "Something happened in a way it had not before; a person should look at it.",
  burst: "More events than usual happened in a short window; we are looking at it.",
  unauthenticated: "Requests reached us without the expected edge proof; we are looking at it.",
  sustained: "The condition has held for a while; we are looking at it.",
  "low-soon": "A balance is on course to reach its low level soon.",
  repeating: "A scheduled task failed several times in a row; we are looking at it.",
  widespread: "Many listings broke at once, which points at our code; we are looking at it.",
  relayer: "Our own relayer settles in place of the usual settler for now.",
  "by-order": "Some payment options are left out of a full payment challenge in our stated order; every other way to pay is offered and the network lists mark the ones left out.",
  dropped: "Something configured is left out for now because what it depends on does not confirm it; it is checked again on a schedule and returns once confirmed, or at the next restart where only a restart can bring it back.",
  unread: "The last scheduled check could reach none of the services it reads, so nothing was changed.",
  "tail-cut": "A full payment challenge leaves out options past our stated order; we are looking at it, and the network lists mark the ones left out.",
  withheld: "Some payment options switched on here are left off some routes' payment challenges to keep the challenge small; every other way to pay is offered.",
  unconfirmed: "A renewal's payment is not yet confirmed; it is not sent again.",
  high: "Today's spend passed the level that alerts us; every call is still served.",
  unanswered: "An upstream did not answer for several callers within our limit.",
  demoted: "A settler is resting after recent failures; others settle meanwhile.",
  spreading: "One outside seller's failures reached several buyers in a short window; we are looking at it.",
});

/** A word whose meaning on one field is its own: the legend carries the
 *  field's sentence under "<field>.<word>" beside the word's general one. */
export const FIELD_WORD_LEGEND = Object.freeze({
  capDropped: Object.freeze({
    none: "Every route's 402 carries every payment option the route offers.",
  }),
  sellerAdReview: Object.freeze({
    pending: "A paid seller ad waits for us to read it before it starts.",
    due: "A paid seller ad needs a person's decision now: a screen matched it, its payment drew a warning, its wait is about to end, or a refund waits for approval.",
    overdue: "A paid seller ad still waits for a person's decision after the time we gave ourselves to read it.",
  }),
  receiptLog: Object.freeze({
    backlog: "Signed receipts wait to be written to the receipt log; they are written as soon as its store answers.",
    behind: "A finished UTC day is past its grace and its root is not sealed yet.",
    unknown: "The receipt log has not finished a pass since this server started.",
  }),
  replayStore: Object.freeze({
    local: "The shared payment store did not answer a moment ago, so a payment was claimed on one server alone; it is still charged once.",
  }),
  sellerEye: Object.freeze({
    attention: "A seller's listing here differs from the documents that seller published, on two checks of it in a row; we review it.",
  }),
  submissionSlots: Object.freeze({
    ok: "There is room for new sellers that register themselves.",
    low: "Few places are left for new sellers that register themselves; we review the limit.",
    full: "Every place for sellers that register themselves is taken, and new ones wait in line; we review the limit.",
  }),
  directorySaving: Object.freeze({
    ok: "New and changed listings are being saved to the tool directory.",
    starting: "The tool directory is being checked after a restart; pages answer meanwhile.",
    stuck: "New and changed listings are not reaching the tool directory; we are looking at it.",
  }),
  creditsPurchases: Object.freeze({
    attention: "A top-up of a credits key paid from a wallet is waiting on a step we finish by hand, or a check it depends on could not be read; we review it.",
    missing: "Top-ups of a credits key paid from a wallet are switched on, and something they need is not set up on this server, so none is sold.",
  }),
  railWatch: Object.freeze({
    ok: "Every configured payment network is offered, and its settlers are checked again on a schedule.",
    dropped: "A configured payment network is left out of the offer because no settler confirms it now, or because this process can take it back only at its next restart; it rejoins once a settler confirms it, or at that restart.",
    unread: "The last scheduled check of the settlers could reach none of them, so the offer was left as it was.",
  }),
  acceptsWithheld: Object.freeze({
    none: "Every payment option switched on here is offered on every route it applies to.",
  }),
  revenueLive: Object.freeze({
    stale: "The live rail reading behind /revenue is past its refresh period and grace; it is served marked stale, and a refresh that does not finish in time is dropped and started again.",
  }),
  refundsOwed: Object.freeze({
    overdue: "A refund we owe is past the point at which we review it and close to the review time the failed-call sentence promises; it is reviewed before that time passes.",
  }),
});

/** Every word an answer holds, field by field: [field, position, word]. */
export function wordsIn(body) {
  const out = [];
  if (!body || typeof body !== "object") return out;
  for (const [field, v] of Object.entries(body)) {
    if (NON_WORD_FIELDS.includes(field)) continue;
    if (typeof v === "string") { out.push([field, "", v]); continue; }
    (function walk(o) {
      if (!o || typeof o !== "object") return;
      for (const [k, x] of Object.entries(o)) {
        if (typeof x === "string" && WORD_KEYS.includes(k)) out.push([field, k, x]);
        else if (x && typeof x === "object") walk(x);
      }
    })(v);
  }
  return out;
}

/** The answer's legend: the sentence of each word it holds, in word order. */
export function legendFor(body) {
  const held = wordsIn(body);
  const words = [...new Set(held.map((w) => w[2]))].filter((w) => Object.hasOwn(STATUS_WORD_LEGEND, w)).sort();
  const own = [...new Set(held.filter(([f, , w]) => Object.hasOwn(FIELD_WORD_LEGEND, f) && Object.hasOwn(FIELD_WORD_LEGEND[f], w)).map(([f, , w]) => `${f}.${w}`))].sort();
  return Object.fromEntries([...words.map((w) => [w, STATUS_WORD_LEGEND[w]]), ...own.map((k) => { const [f, w] = k.split("."); return [k, FIELD_WORD_LEGEND[f][w]]; })]);
}

/** The words an answer holds that the tables do not name for their field
 *  (a top-level field missing from STATUS_FIELD_WORDS counts as well). */
export function unexplainedWords(body) {
  const out = [];
  for (const [field, pos, word] of wordsIn(body)) {
    const row = STATUS_FIELD_WORDS[field];
    const allowed = row ? (row[pos] || []) : [];
    if (!allowed.includes(word) || !Object.hasOwn(STATUS_WORD_LEGEND, word)) out.push(`${field}${pos ? `.${pos}` : ""}=${word}`);
  }
  return out;
}

const logged = new Set();
/** Log once per process each word an answer holds that the tables lack. */
export function noteUnexplained(body, log = console.warn) {
  for (const w of unexplainedWords(body)) {
    if (logged.has(w) || logged.size >= 200) continue;
    logged.add(w);
    try { log(`[gateway-status] a status word without a legend line: ${w}`); } catch { /* logging never breaks the answer */ }
  }
}
