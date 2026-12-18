// Onchain identity kit — resolve an Ethereum address to a human across the
// onchain identity surfaces: ENS and EAS (Ethereum Attestation Service).
//
// Why this kit: agents that read blockchain data need to know *who* an
// address belongs to. The chain-kit family answers "what is this address
// holding/doing?"; this kit answers "who is this address?" with the same
// pay-per-call envelope.
//
// Honest scoping: read-only metadata. We don't mint ENS subnames and don't
// sign EAS attestations. Both tools surface public profile data that
// the underlying protocol publishes.
//
// Upstreams:
//   • ensideas.com    — community-maintained ENS reverse + avatar API
//                       (used by Rainbow, Coinbase Wallet, etc.) [keyless]
//   • easscan.org     — EAS-funded GraphQL indexer for mainnet/Base/Optimism [keyless]
//
// Both tools are wallet-only — every handler reaches external HTTP and
// shares a per-IP rate limit with the public pool.
//
// Covered by scripts/test-onchain-identity-kit.js (offline + opt-in live).

import { relaysStrangersText, shownLink } from "./provenance.js";
import { creditAnswers, EAS_ATTRIBUTION } from "../data-attribution.js";
import { sourceField } from "./source-field.js";
import { upstreamErrorDetail } from "./upstream-error-detail.js";
import { partialFields } from "../partial-answer.js";
import { markSourceOutage, markIfSourceOutage, isSourceFailureStatus } from "../source-outage.js";
import { upstreamFetch, bodyUnderDeadline, underBudgetAll, PAYMENT_WINDOW_BUDGET_MS, budgetSpent, currentBudget, isUpstreamFailure, budgetSpentError } from "../upstream-deadline.js";

// DEADLINES (src/upstream-deadline.js): each read has its own cap, composed
// with the handler budget, so the ENS fan-out and the EAS retry end inside it;
// a read that outlives its cap is a 503 naming the upstream and the step,
// never a 504. The ENS and EAS reads answered in 0.04 to 0.64 s when measured
// (2026-10-14).
const ENS_READ_MS = 12_000;
const EAS_READ_MS = 12_000;

// Endpoints. Keep them at the top so a swap is a one-line change.
const ENS_API = "https://api.ensideas.com/ens";
const EAS_INDEXERS = {
  mainnet:  "https://easscan.org/graphql",
  base:     "https://base.easscan.org/graphql",
  optimism: "https://optimism.easscan.org/graphql",
  arbitrum: "https://arbitrum.easscan.org/graphql",
  sepolia:  "https://sepolia.easscan.org/graphql",
};

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function takeAddress(raw, field = "address") {
  if (typeof raw !== "string" || !ADDR_RE.test(raw.trim())) {
    throw bad(`"${field}" must be a 0x-prefixed 40-char hex Ethereum address`);
  }
  return raw.trim().toLowerCase();
}

// `markOutage` (the EAS reads): the source's own failure (no answer, no
// connection, its 5xx or 429) is marked sourceOutage (src/source-outage.js);
// a 4xx, a GraphQL error answer or an unreadable body is not, and neither is
// a read our budget never sent.
async function fetchJson(url, label, init, step = "data", timeoutMs = ENS_READ_MS, { markOutage = false } = {}) {
  const ctx = { label, step, timeoutMs, tag: "[identity]" };
  const mark = (err) => (markOutage ? markIfSourceOutage(err) : err);
  let res;
  try {
    res = await upstreamFetch(url, {
      ...init,
      headers: { accept: "application/json", "user-agent": "agent402/onchain-identity-kit", ...(init?.headers || {}) },
    }, ctx);
  } catch (err) { throw mark(err); }
  if (!res.ok) {
    // Only a JSON body's own message is relayed, redacted whole before it is
    // read; a page (HTML or text) gets the neutral detail (upstream-error-detail.js).
    const raw = await res.text().catch(() => "");
    const detail = upstreamErrorDetail(raw, res.status, { max: 240 });
    const err = bad(`${label} upstream returned HTTP ${res.status}: ${detail}`, res.status >= 500 ? 502 : res.status);
    throw markOutage && isSourceFailureStatus(res.status) ? markSourceOutage(err) : err;
  }
  try { return await bodyUnderDeadline(res.json(), ctx); }
  catch (err) { if (err?.statusCode) throw mark(err); throw bad(`${label} upstream returned non-JSON`, 502); }
}

async function gqlFetch(url, query, variables, label) {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  };
  // easscan.org is the only public EAS indexer (no alternative upstream exists),
  // so absorb a transient 5xx/timeout with ONE retry after a 1s backoff. Never
  // retry a 4xx — that's a real answer, and hammering a rate limit makes it worse.
  let json;
  try {
    json = await fetchJson(url, label, init, "attestations", EAS_READ_MS, { markOutage: true });
  } catch (e) {
    if (!(e.statusCode >= 500)) throw e; // fetchJson maps upstream 5xx -> 502, a deadline -> 503
    // The retry is taken only when the handler budget can hold the backoff and
    // another read; otherwise the first failure is the answer.
    if (budgetSpent(currentBudget(), 2_500)) throw e;
    console.warn(`[eas] ${new URL(url).host} failed (HTTP ${e.statusCode}: ${e.message}) - retrying once in 1s`);
    await new Promise((r) => setTimeout(r, 1000));
    json = await fetchJson(url, label, init, "attestations", EAS_READ_MS, { markOutage: true });
  }
  if (json.errors) {
    const msg = json.errors.map((e) => e.message).join("; ").slice(0, 240);
    throw bad(`${label} GraphQL errors: ${msg}`, 502);
  }
  return sourceField(json, "data", "object", label);
}

function pickEasNetwork(value) {
  const n = typeof value === "string" ? value.toLowerCase().trim() : "mainnet";
  if (!Object.hasOwn(EAS_INDEXERS, n)) {
    throw bad(`Unsupported network "${value}" for EAS - supported: ${Object.keys(EAS_INDEXERS).join(", ")}`);
  }
  return { name: n, url: EAS_INDEXERS[n] };
}
/** The input checks of ens-bulk-resolve, run before payment and before any source is read. */
function readEnsBulkResolveInput({ addresses } = {}) {
  if (!Array.isArray(addresses) || !addresses.length) {
    throw bad('"addresses" must be a non-empty array of 0x-prefixed Ethereum addresses');
  }
  if (addresses.length > 50) {
    throw bad('"addresses" max length is 50 per call (rate limit on shared per-IP pool)');
  }
  // Validate up-front so we never spawn fetches for malformed input — much
  // better failure mode than partial results with bad inputs intermixed.
  const normalized = addresses.map((a, i) => takeAddress(a, `addresses[${i}]`));
  return { normalized };
}

// ----------------------------------------------------------------------------
// 1. ens-bulk-resolve — resolve N addresses to primary ENS names + avatars
// ----------------------------------------------------------------------------
async function ensBulkResolve({ addresses } = {}) {
  const { normalized } = readEnsBulkResolveInput({ addresses });
  // ensideas API is single-address; fan out sequentially with a small concurrency
  // cap so we don't hammer the upstream. The pool's per-IP rate limit is shared.
  const results = [];
  let firstFailure = null;
  const CONCURRENCY = 5;
  for (let i = 0; i < normalized.length; i += CONCURRENCY) {
    const batch = normalized.slice(i, i + CONCURRENCY);
    // A batch is not started when the handler budget cannot hold it: its rows
    // say so, and the partial-answer fields below mark the list incomplete.
    if (i > 0 && budgetSpent()) {
      for (const addr of batch) results.push({ address: addr, name: null, displayName: null, avatar: null, error: "not read: the handler budget was used by earlier lookups" });
      continue;
    }
    const batchRes = await Promise.allSettled(
      batch.map((a) => fetchJson(`${ENS_API}/resolve/${a}`, "ENS resolver", undefined, "resolve", ENS_READ_MS).then((v) => { sourceField(v, "address", "text", "ENS resolver"); return v; })),
    );
    batch.forEach((addr, idx) => {
      const r = batchRes[idx];
      if (r.status === "fulfilled") {
        results.push({
          address: addr,
          name: r.value.name ?? null,
          displayName: r.value.displayName ?? null,
          avatar: shownLink(r.value.avatar),
        });
      } else {
        firstFailure ??= r.reason;
        results.push({ address: addr, name: null, displayName: null, avatar: null, error: r.reason?.message || "lookup-failed" });
      }
    });
  }
  const named = results.filter((r) => r.name).length;
  const failed = results.filter((r) => r.error);
  if (failed.length) {
    // Keep the evidence: a throttled upstream must leave a log line, not hide
    // inside 200-response rows where no one ever sees it.
    console.warn(`[ens-bulk] ${failed.length}/${results.length} lookups failed upstream (${ENS_API}): ${failed[0].error}`);
  }
  if (failed.length === results.length) {
    // Every lookup failed: that is an upstream outage, not a result set. A
    // 5xx also cancels the buyer's settlement instead of charging for nulls.
    // Lookups that all ended at the deadline, or could not reach the host,
    // answer the upstream's 503 class naming the step.
    if (isUpstreamFailure(firstFailure)) throw firstFailure;
    if (!firstFailure) throw budgetSpentError("ENS resolver", "resolve", currentBudget()?.totalMs ?? ENS_READ_MS);
    throw Object.assign(new Error(`ENS resolver upstream unavailable: ${failed[0].error}`), { statusCode: 502 });
  }
  return {
    count: results.length,
    // Rows that were read against rows requested: a row with `error` was not.
    ...partialFields(results.length, results.length - failed.length),
    namedCount: named,
    namedPct: results.length ? Math.round((named / results.length) * 10000) / 100 : 0,
    failedCount: failed.length,
    results,
    source: "ensideas",
  };
}
/** The input checks of eas-attestations, run before payment and before any source is read. */
function readEasAttestationsInput({ address, network, role, limit } = {}) {
  const addr = takeAddress(address);
  const net = pickEasNetwork(network);
  const r = typeof role === "string" ? role.toLowerCase().trim() : "recipient";
  if (!["recipient", "attester", "either"].includes(r)) {
    throw bad('"role" must be one of: recipient, attester, either (default recipient)');
  }
  return { addr, net, r };
}

// ----------------------------------------------------------------------------
// 2. eas-attestations — list EAS attestations (recipient or attester) on chain
// ----------------------------------------------------------------------------
async function easAttestations({ address, network, role, limit } = {}) {
  const { addr, net, r } = readEasAttestationsInput({ address, network, role, limit });
  const lim = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 20));
  // EAS schema includes both `recipient` and `attester` as filterable fields.
  // For "either" we run two filtered queries because the EAS GraphQL schema
  // doesn't support OR at the top level of `where`.
  const query = `
    query Attestations($where: AttestationWhereInput, $take: Int!) {
      attestations(where: $where, take: $take, orderBy: { time: desc }) {
        id
        attester
        recipient
        schemaId
        revocable
        revoked
        time
        decodedDataJson
      }
    }`;
  const checksumAddr = addr; // EAS indexer accepts lowercase; the schema is case-insensitive on filter
  let attestations = [];
  if (r === "either") {
    const [asRecipient, asAttester] = await Promise.all([
      gqlFetch(net.url, query, { where: { recipient: { equals: checksumAddr, mode: "insensitive" } }, take: lim }, "EAS"),
      gqlFetch(net.url, query, { where: { attester: { equals: checksumAddr, mode: "insensitive" } }, take: lim }, "EAS"),
    ]);
    // Merge + dedupe by id, sort by time desc, slice.
    const merged = new Map();
    for (const a of [...(asRecipient.attestations || []), ...(asAttester.attestations || [])]) {
      merged.set(a.id, a);
    }
    attestations = [...merged.values()].sort((a, b) => Number(b.time) - Number(a.time)).slice(0, lim);
  } else {
    const where = r === "recipient"
      ? { recipient: { equals: checksumAddr, mode: "insensitive" } }
      : { attester: { equals: checksumAddr, mode: "insensitive" } };
    const data = await gqlFetch(net.url, query, { where, take: lim }, "EAS");
    attestations = data.attestations || [];
  }
  const shaped = attestations.map((a) => ({
    id: a.id,
    attester: a.attester,
    recipient: a.recipient,
    schemaId: a.schemaId,
    revocable: !!a.revocable,
    revoked: !!a.revoked,
    timestamp: Number(a.time),
    decodedData: a.decodedDataJson || null,
  }));
  return {
    address: addr,
    network: net.name,
    role: r,
    count: shaped.length,
    attestations: shaped,
    source: "easscan",
  };
}

// ----------------------------------------------------------------------------
// Catalog
// ----------------------------------------------------------------------------
export const ONCHAIN_IDENTITY_TOOLS = [
  {
    route: "POST /api/ens-bulk-resolve",
    name: "ENS bulk reverse resolver",
    slug: "ens-bulk-resolve",
    category: "crypto",
    price: "$0.002",
    description:
      "Reverse-resolve a batch of Ethereum addresses to ENS primary names + avatar URLs (up to 50 per call). Returns one row per address with name (or null), displayName (with checksum if no name), and avatar URI. Use to label transaction lists, wallet leaderboards, or NFT holder snapshots with human-readable names instead of 0xabc… stubs.",
    tags: ["ens", "identity", "reverse-resolve", "bulk", "label"],
    discovery: {
      bodyType: "json",
      input: { addresses: ["0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "0x000000000000000000000000000000000000dead"] },
      inputSchema: {
        type: "object",
        required: ["addresses"],
        properties: {
          addresses: { type: "array", description: "1-50 Ethereum addresses (0x-prefixed 40-hex)." },
        },
      },
      output: {
        example: {
          count: 2,
          namedCount: 1,
          namedPct: 50.0,
          results: [
            { address: "0xd8da6bf26964af9d7eed9e03e53415d37aa96045", name: "vitalik.eth", displayName: "vitalik.eth", avatar: "https://..." },
            { address: "0x000000000000000000000000000000000000dead", name: null, displayName: "0x0000…dead", avatar: null },
          ],
          source: "ensideas",
        },
      },
    },
    validateInput: readEnsBulkResolveInput,
    handler: ensBulkResolve,
  },
  {
    route: "POST /api/eas-attestations",
    name: "EAS attestations",
    slug: "eas-attestations",
    category: "crypto",
    price: "$0.002",
    description:
      "List EAS (Ethereum Attestation Service) attestations for an address as recipient, attester, or either, on mainnet/Base/OP Mainnet/Arbitrum One/Sepolia. Returns attestation id, attester, recipient, schema id, revocable/revoked flags, timestamp, and decoded data JSON. Use to verify Gitcoin Passport stamps, Coinbase verifications, KYC attestations, or any other on-chain claim about an address.",
    tags: ["eas", "attestations", "identity", "verification", "credentials"],
    // The EAS indexers it reads (EAS_INDEXERS): a marked source outage is
    // graded by the sweep's own read of the one that failed.
    upstreamHosts: ["easscan.org", "base.easscan.org", "optimism.easscan.org", "arbitrum.easscan.org", "sepolia.easscan.org"],
    discovery: {
      bodyType: "json",
      input: { address: "0xd8da6bf26964af9d7eed9e03e53415d37aa96045", network: "mainnet", limit: 5 },
      inputSchema: {
        type: "object",
        required: ["address"],
        properties: {
          address: { type: "string", description: "Ethereum address (0x-prefixed 40-hex)." },
          network: { type: "string", description: "EAS network: mainnet, base, optimism, arbitrum, sepolia (default mainnet)." },
          role: { type: "string", description: "Filter to attestations where the address is the recipient, attester, or either (default recipient)." },
          limit: { type: "number", description: "Max attestations to return (1-100, default 20)." },
        },
      },
      output: {
        example: {
          address: "0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
          network: "mainnet",
          role: "recipient",
          count: 1,
          attestations: [{
            id: "0xabc...",
            attester: "0xdef...",
            recipient: "0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            schemaId: "0x123...",
            revocable: true,
            revoked: false,
            timestamp: 1751234567,
            decodedData: '[{"name":"verified","type":"bool","value":{"value":true}}]',
          }],
          source: "easscan",
        },
      },
    },
    validateInput: readEasAttestationsInput,
    handler: easAttestations,
  },
];

// Test-only exports
export const __test = {
  takeAddress,
  pickEasNetwork,
  ENS_API,
  EAS_INDEXERS,
};

// The attestations are read from the EAS indexer (easscan.org), credited by
// name and link on every answer (src/data-attribution.js).
for (const t of ONCHAIN_IDENTITY_TOOLS) if (t.slug === "eas-attestations") creditAnswers(t, EAS_ATTRIBUTION);

// Names, records and attestations are their writers' own words.
relaysStrangersText(ONCHAIN_IDENTITY_TOOLS);

// Every handler runs under one budget (src/upstream-deadline.js).
underBudgetAll(ONCHAIN_IDENTITY_TOOLS, PAYMENT_WINDOW_BUDGET_MS);
