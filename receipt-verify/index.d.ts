// Type declarations for agent402-receipt-verify. The runtime is index.js
// (plain ES modules, node:crypto only); these declarations describe its
// public API.

/** The response header a paid answer's receipt rides in. */
export const RECEIPT_HEADER: "Agent402-Receipt";
/** Path of the published receipt key document. */
export const RECEIPT_KEYS_PATH: "/.well-known/agent402-receipt-key.json";
/** The receipt key document on the hosted server. */
export const DEFAULT_KEYS_URL: string;
/** The protected header `typ` of a receipt. */
export const RECEIPT_TYP: "agent402-receipt+jws";
/** The receipt record version this package checks. */
export const RECEIPT_VERSION: 1;
/** The `format` of a pin file. */
export const PIN_FORMAT: "agent402-receipt-keys-pin/1";

/** A receipt verdict reason. */
export type ReceiptReason =
  | "not_a_receipt"
  | "not_a_compact_jws"
  | "unreadable"
  | "unexpected_header"
  | "unexpected_record"
  | "unknown_kid"
  | "bad_signature"
  | "iat_not_a_date"
  | "key_not_valid_at_issue"
  | "response_mismatch"
  | "request_mismatch";

/** One sentence per receipt verdict reason. */
export const REASONS: Readonly<Record<ReceiptReason, string>>;

/** A request body as `requestDigest` reads it: an object is JSON-stringified,
 *  a string or bytes are hashed as given, anything empty hashes as "-". */
export type RequestBody = Uint8Array | string | object | null | undefined;

/** sha256 hex of "<METHOD> <path>[?query]\n" then the body (JSON for an
 *  object, the bytes for a string or byte body, "-" for none). */
export function requestDigest(method: string, pathWithQuery: string, body?: RequestBody): string;

/** sha256 hex of the answer bytes (a string is read as UTF-8). */
export function responseDigest(body: string | Uint8Array | ArrayBuffer | readonly number[] | null | undefined): string;

/** One published Ed25519 key, as a key document lists it. */
export interface PublishedKey {
  kid: string;
  /** The 32-byte public key, base64url. */
  x: string;
  kty?: string;
  crv?: "Ed25519";
  alg?: string;
  use?: string;
  validFrom?: string | null;
  validUntil?: string | null;
  status?: string | null;
  [extra: string]: unknown;
}

/** A published key document (receipt keys or offer keys). */
export interface KeyDocument {
  keys: PublishedKey[];
  [extra: string]: unknown;
}

/** One key as a pin holds it. */
export interface PinnedKey {
  kid: string;
  x: string;
  validFrom: string | null;
  validUntil: string | null;
  status: string | null;
}

/** A pinned key set (pinKeys, refreshPin, fetchAndPin, loadPin). */
export interface Pin {
  format: "agent402-receipt-keys-pin/1";
  source: string | null;
  /** ISO 8601. */
  pinnedAt: string;
  /** ISO 8601; set by refreshPin. */
  refreshedAt?: string;
  keys: PinnedKey[];
}

/** Keys to check against: a pin, a published document, or its keys array. */
export type KeysInput = Pin | KeyDocument | ReadonlyArray<PublishedKey | PinnedKey>;

/** Pin a published key document. Throws when it holds no usable Ed25519 key. */
export function pinKeys(doc: KeyDocument | unknown, opts?: { source?: string | null; now?: number }): Pin;

/** Merge a freshly fetched document into a pin: new key ids are added, every
 *  pinned key id is kept, and a pinned key id whose key bytes changed throws. */
export function refreshPin(pinned: Pin, doc: KeyDocument | unknown, opts?: { now?: number }): Pin;

export type FetchLike = (input: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/** Fetch the published key document once (default DEFAULT_KEYS_URL) and pin it. */
export function fetchAndPin(url?: string, opts?: { fetchImpl?: FetchLike; now?: number }): Promise<Pin>;

/** Write a pin to a file as JSON; returns the path. */
export function savePin(path: string, pin: Pin): string;

/** Read a pin file. Throws when the file is not a pin of PIN_FORMAT. */
export function loadPin(path: string): Pin;

/** A receipt record: the signed payload. */
export interface ReceiptRecord {
  v: 1;
  /** ISO 8601. */
  iat: string;
  method?: string;
  path?: string;
  slug?: string;
  requestSha256?: string;
  responseSha256?: string;
  priceUsd?: number | string;
  rail?: string;
  network?: string | null;
  payer?: string | null;
  settlement?: string | null;
  /** The address the payment paid; absent on a rail that has none and on receipts signed before it was added. */
  payTo?: string;
  [field: string]: unknown;
}

export interface ReceiptChecks {
  signature: true;
  keyValidAtIssue: boolean;
  response?: boolean;
  request?: boolean;
}

export interface VerifyReceiptOptions {
  /** A pin, a published document, or its keys array. */
  keys?: KeysInput;
  /** The answer, checked against responseSha256. */
  body?: string | Uint8Array;
  /** Or the answer's sha256 hex. */
  bodySha256?: string;
  /** The request, checked against requestSha256. */
  request?: { method: string; path: string; body?: RequestBody };
}

export interface ReceiptVerdict {
  valid: boolean;
  reason: ReceiptReason | null;
  detail: string | null;
  kid?: string;
  record?: ReceiptRecord;
  checks?: ReceiptChecks;
}

/** Check a receipt (an Agent402-Receipt value or a purchaseReceipt) against pinned keys, offline. */
export function verifyReceipt(receipt: string, opts?: VerifyReceiptOptions): ReceiptVerdict;

/** The `document` of a spend report (the answer of POST /api/audit-report). */
export const REPORT_DOCUMENT: "agent402-audit-report";

/** Something in a report that a signature or a receipt contradicts. */
export type ReportProblemReason =
  | "not_a_report"
  | "not_signed"
  | "summary_invalid"
  | "report_changed"
  | "summary_for_another"
  | "another_report"
  | "page_repeated"
  | "receipt_invalid"
  | "row_differs"
  | "call_repeated"
  | "totals_differ";

/** Something a report claims that no receipt in it proves. */
export type ReportUnprovenReason = "no_receipt" | "wallet_not_named" | "amount_not_named" | "calls_not_given" | "refunds";

/** One sentence per report finding. */
export const REPORT_REASONS: Readonly<Record<ReportProblemReason | ReportUnprovenReason, string>>;

/** An audit report's JSON answer, or one page of it. */
export interface ReportAnswer {
  report: object;
  summaryReceipt: string | null;
  [field: string]: unknown;
}

export interface ReportProblem {
  reason: ReportProblemReason;
  detail: string;
  /** Counted from 1, in the order given. */
  page?: number;
  row?: number;
  settlement?: string | null;
  /** The receipt's own verdict, when a receipt does not verify. */
  receiptReason?: ReceiptReason;
  /** The fields that differ from the receipt. */
  fields?: string[];
}

export interface ReportUnproven {
  reason: ReportUnprovenReason;
  detail: string;
  calls: number;
  usd: number;
  page?: number;
  row?: number;
  settlement?: string | null;
}

export interface ReportTotal {
  calls: number;
  usd: number;
}

export interface ReportGroup extends ReportTotal {
  provenCalls: number;
  provenUsd: number;
}

export interface ReportVerdict {
  /** The report is the one that was signed, and no receipt in it says otherwise. */
  valid: boolean;
  /** Valid, and a receipt stands behind everything it claims. */
  proven: boolean;
  wallet: string | null;
  window: { from: string | null; to: string | null } | null;
  /** The report's own totals, over the whole window. */
  claimed: ReportTotal;
  /** The calls on the pages given, each once. */
  given: ReportTotal;
  /** The calls a receipt proves. */
  receipts: ReportTotal;
  byDay: (ReportGroup & { day: string })[];
  byRoute: (ReportGroup & { route: string })[];
  problems: ReportProblem[];
  unproven: ReportUnproven[];
}

/** Check a whole spend report (every page of it) against pinned keys, offline. */
export function verifyReport(report: ReportAnswer | readonly ReportAnswer[], opts?: { keys?: KeysInput }): ReportVerdict;

/** Kept for code that imports it; a 402 carries its offer in the body (`signedOffer`). */
export const OFFER_HEADER: "Agent402-Offer";
/** Path of the published offer key document. */
export const OFFER_KEYS_PATH: "/.well-known/agent402-offer-jwks.json";
/** The offer key document on the hosted server. */
export const DEFAULT_OFFER_KEYS_URL: string;
/** The protected header `typ` of an offer. */
export const OFFER_TYP: "agent402-offer+jws";
/** The offer record version this package checks. */
export const OFFER_VERSION: 1;

/** An offer verdict reason. */
export type OfferReason =
  | "not_an_offer"
  | "not_a_compact_jws"
  | "unreadable"
  | "unexpected_header"
  | "unexpected_record"
  | "unknown_kid"
  | "bad_signature"
  | "key_not_valid_at_issue"
  | "expired"
  | "not_yet_valid"
  | "method_mismatch"
  | "resource_mismatch"
  | "resource_missing"
  | "accept_not_in_offer"
  | "amount_fields_disagree"
  | "binding_unreadable"
  | "timeout_too_long";

/** One sentence per offer verdict reason. */
export const OFFER_REASONS: Readonly<Record<OfferReason, string>>;

/** An x402 accept as the digest reads it. */
export interface OfferAccept {
  scheme?: string;
  network?: string;
  asset?: string;
  payTo?: string;
  amount?: string | number;
  /** Read when `amount` is absent; when both are present and differ, the accept is refused (`amount_fields_disagree`). */
  maxAmountRequired?: string | number;
  [field: string]: unknown;
}

/** 16 bytes (base64url) of sha256 over scheme "\n" network "\n" asset "\n" payTo "\n" amount. */
export function acceptDigest(accept: OfferAccept | null | undefined): string;

/** A signed offer record. */
export interface OfferRecord {
  v: 1;
  id?: string;
  iss?: string;
  /** Seconds since the epoch. */
  iat: number;
  /** Seconds since the epoch. */
  exp: number;
  method?: string;
  resource?: string;
  /** One acceptDigest per accept the 402 carries. */
  accepts: string[];
  /** Optional: each accept's signed payment window in seconds (index-aligned with accepts; null for none). An accept is held to it when present. */
  maxTimeoutSeconds?: (number | null)[];
  [field: string]: unknown;
}

export interface OfferChecks {
  signature: true;
  keyValidAtIssue: boolean;
  notExpired?: boolean;
  issued?: boolean;
  method?: boolean;
  resource?: boolean;
  accept?: boolean;
  accepts?: boolean;
}

/** A decoded PAYMENT-REQUIRED: it must name a resource that matches, and every accept must be listed. */
export interface PaymentRequiredInput {
  resource?: string | { url?: string; [field: string]: unknown };
  accepts?: OfferAccept[];
  [field: string]: unknown;
}

export interface VerifyOfferOptions {
  /** A pin of the offer key document, the document, or its keys array. */
  keys?: KeysInput;
  /** Checked against the record's method. */
  method?: string;
  /** Checked against the record's resource. */
  resource?: string;
  /** The accept about to be paid: its digest must be listed. */
  accept?: OfferAccept;
  paymentRequired?: PaymentRequiredInput;
  /** Milliseconds since the epoch (default Date.now()). */
  now?: number;
  /** Default 30. */
  clockSkewSeconds?: number;
}

export interface OfferVerdict {
  valid: boolean;
  reason: OfferReason | null;
  detail: string | null;
  kid?: string;
  record?: OfferRecord;
  checks?: OfferChecks;
}

/** Check a signed offer (a 402 body's signedOffer value) against pinned offer keys, offline. */
export function verifyOffer(offer: string, opts?: VerifyOfferOptions): OfferVerdict;

/** A writable stream the CLI prints to. */
export interface CliStream {
  write(chunk: string): unknown;
}

/** Run the command line (pin, check, check-report, check-offer); resolves to the exit code
 *  (0 valid or done, 1 invalid, 2 usage, 3 a report as signed but not all proven). */
export function cli(argv?: string[], io?: { stdout?: CliStream; stderr?: CliStream; fetchImpl?: FetchLike }): Promise<number>;

// ---------------------------------------------------------------- receipt log

/** The receipt log version this package checks. */
export const LOG_VERSION: 1;
/** The start of a published commitment text. */
export const LOG_COMMITMENT_PREFIX: "agent402-receipt-log:v1";

/** An inclusion verdict reason of its own (a receipt reason can also be returned). */
export type InclusionReason =
  | "proof_unreadable"
  | "proof_version"
  | "root_missing"
  | "root_unreadable"
  | "commitment_mismatch"
  | "root_mismatch"
  | "day_before_issue";

/** One sentence per inclusion verdict reason. */
export const INCLUSION_REASONS: Readonly<Record<InclusionReason, string>>;

/** An inclusion proof: the `proof` of `POST /api/receipt-log/proof`. */
export interface InclusionProof {
  v: 1;
  /** The UTC day of the tree, YYYY-MM-DD. */
  day: string;
  /** The receipt's place in the day's tree, from 0. */
  index: number;
  /** The 22 hashes beside the path, lowest level first, 64 hex characters each. Every proof has 22. */
  siblings: string[];
}

/** A published commitment, read back. */
export interface LogCommitment { day: string; root: string }

/** Read a published commitment text (`agent402-receipt-log:v1:<day>:<root>`), or null. */
export function parseCommitment(text: string): LogCommitment | null;

/** The day root (64 hex characters) a proof leads to for a receipt, or null when the proof is not well formed. */
export function inclusionRoot(receipt: string, proof: InclusionProof): string | null;

/** The verdict of `verifyInclusion`. */
export interface InclusionVerdict {
  valid: boolean;
  reason: ReceiptReason | InclusionReason | null;
  detail: string | null;
  /** The receipt's own verdict (`verifyReceipt`). */
  receipt: ReturnType<typeof verifyReceipt>;
  day?: string;
  root?: string;
  /** Days between the receipt's issue day and the tree's day (0 in the usual case). */
  carriedDays?: number;
}

/** Check a receipt and its place in a day's tree offline, on any day after the proof was saved: the signature against pinned keys, then the proof against the root (or the commitment text) you read yourself. The receipt must be the text as issued. */
export function verifyInclusion(receipt: string, opts: { keys: Pin | KeyDocument | PublishedKey[]; proof: InclusionProof; root?: string; commitment?: string; body?: string | Uint8Array; bodySha256?: string; request?: { method: string; path: string; body?: RequestBody } }): InclusionVerdict;

/** Read a day's root from the chain through a JSON-RPC node you choose: the transaction must be sent by `from` to itself, carry a commitment as its data and have succeeded in a block. */
export function readRootFromChain(opts: { rpcUrl: string; tx: string; from: string; fetchImpl?: typeof fetch }): Promise<LogCommitment & { commitment: string; from: string; block: number; chainId: number | null }>;
/** The depth of every day's tree: a proof has exactly this many siblings. */
export const LOG_TREE_DEPTH: 22;
/** The folder the daily job writes entries under: `<year>/<day>.json`, and `<year>/<day>.chain.json` for a day also sent on the chain. */
export const DEFAULT_LOG_ENTRIES_URL: string;
/** Read a day's root from its repository entry. */
export function readRootFromRepository(opts: { day: string; entriesUrl?: string; fetchImpl?: typeof fetch; now?: number }): Promise<LogCommitment & { commitment: string; url: string }>;
/** Read a day's root from both places it is published and compare them: the repository entry always, and the chain when the day has a chain record and `rpcUrl` is given. Throws when they name different roots. */
export function readRoot(opts: { day: string; rpcUrl?: string; entriesUrl?: string; fetchImpl?: typeof fetch; now?: number }): Promise<LogCommitment & { commitment: string; repository: LogCommitment & { commitment: string; url: string }; chain: (LogCommitment & { commitment: string; from: string; block: number; chainId: number | null }) | null; chainNote: string | null }>;
