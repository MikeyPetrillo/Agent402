// The Tempo sender a per-buyer bound keys on must be PROVEN by the credential,
// and a route that spends before the buyer's payment settles takes a Tempo pull
// credential only from a proven sender (src/mpp-tempo.js: inspectTempoSender,
// tempoAccessKeyActive, the gate's verifiedSenderRequired step).
//
// Every transaction below is a REAL Tempo transaction built with viem/tempo or
// ox in this process - the same libraries buyers sign with - never a
// hand-written byte string:
//   A. inspectTempoSender on each envelope kind: secp256k1, p256 and webAuthn
//      senders are proven by their signature; a keychain envelope yields the
//      account and access key for an on-chain check; a keychain envelope that
//      names someone else's account, a multisig envelope, an address placed in
//      the fee-payer slot and a p256 envelope carrying someone else's public
//      key never yield a verified sender.
//      An access key on its FIRST use carries the account's authorization of
//      it inline (viem's KeyAuthorizationManager flow); that authorization is
//      checked offline and counts only when it is the account's own signature
//      over exactly that key, on this chain, unexpired.
//   B. tempoAccessKeyState / tempoAccessKeyActive (one eth_call to the
//      AccountKeychain precompile) and the cached verifier, against a stubbed
//      RPC: fails closed; an inline authorization is accepted only while the
//      chain holds no record of the key (never a revoked or expired one).
//   C. The gate in-process: a route that requires a verified sender refuses an
//      unproven pull credential BEFORE validate(); an ordinary route serves it
//      and keys its bounds on the client IP.
//   T. Tempo T14 (TIP-1113): an account that moved to configurable signers
//      keeps its address and its code becomes the one byte 0xef, and Tempo
//      stops accepting its original key, whose signature still recovers to
//      the account offline. tempoOriginalKeyState reads that code (one
//      eth_getCode); the gate, with verifyOriginalKey, verifies a sender
//      resting on its own key (or on an inline authorization that key signed)
//      only while it is not retired: retired is refused uncharged, unreadable
//      leaves the sender unverified (a spending route answers 503).
//   H. High-s secp256k1 signatures (ox 0.14.71): a proof made with a low-s
//      signature verifies and its high-s twin, which recovers to the same
//      signer, is refused by every verify the payer proofs make (the sender's
//      own signature, an access key's, an inline key authorization and a
//      configurable account's owner approvals); p256 proofs are unchanged.
//   D. The real server: an unproven credential on route-execute and on
//      seller-payability is refused before any relay call; a proven one
//      (plain key, an access key the stubbed RPC reports active, or a new
//      access key carrying the account's authorization) reaches the relay; an
//      ordinary route still reaches the relay.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import express from "express";
import { Challenge, Credential } from "mppx";
import { Account as TempoAccount, Abis, Addresses } from "viem/tempo";
import { encodeFunctionResult, decodeFunctionData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { P256, Secp256k1, Hash, Hex } from "ox";
import { TxEnvelopeTempo, SignatureEnvelope, KeyAuthorization, AccountConfig } from "ox/tempo";
import { bootServer } from "./lib/boot-server.js";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TREASURY = "0x000000000000000000000000000000000000dEaD";
const CURRENCY = "0x2000000000000000000000000000000000000000";
const TX = { chainId: 4217, calls: [{ to: CURRENCY, data: "0xdeadbeef" }], nonce: 0n, nonceKey: 0n, gas: 100000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
const lc = (a) => String(a).toLowerCase();

// Buyers.
const plainKey = generatePrivateKey();
const plain = TempoAccount.fromSecp256k1(plainKey);
const p256Key = P256.randomPrivateKey();
const p256Root = TempoAccount.fromP256(p256Key);
const webAuthnRoot = TempoAccount.fromHeadlessWebAuthn(P256.randomPrivateKey(), { rpId: "wallet.example", origin: "https://wallet.example" });
const rootKey = generatePrivateKey();
const root = TempoAccount.fromSecp256k1(rootKey);
const accessKey = generatePrivateKey();
const agent = TempoAccount.fromSecp256k1(accessKey, { access: root });
const agentKeyAddress = lc(privateKeyToAccount(accessKey).address);
const p256AccessKey = P256.randomPrivateKey();
const p256Agent = TempoAccount.fromP256(p256AccessKey, { access: root });
// Someone else's funded account, and an attacker who holds none of its keys.
const victim = lc(privateKeyToAccount(generatePrivateKey()).address);
const attackerKey = generatePrivateKey();
const attacker = lc(privateKeyToAccount(attackerKey).address);
const forger = TempoAccount.fromSecp256k1(attackerKey, { access: victim });
// Access keys on their FIRST use (not yet on chain): the transaction carries
// the account's authorization of the key inline, as viem's
// KeyAuthorizationManager attaches it. One key per case, so no server-side
// cache entry is shared between cases.
const EXPIRY_S = Math.floor(Date.now() / 1000) + 3600;
const freshAgent = (access = root) => TempoAccount.fromSecp256k1(generatePrivateKey(), { access });
const newAgent = freshAgent();
const newP256RootKey = P256.randomPrivateKey();
const newP256Root = TempoAccount.fromP256(newP256RootKey);
const newP256Agent = TempoAccount.fromP256(P256.randomPrivateKey(), { access: newP256Root });
const newWebAuthnAgent = TempoAccount.fromHeadlessWebAuthn(P256.randomPrivateKey(), { access: root, rpId: "wallet.example", origin: "https://wallet.example" });
const attackerRoot = TempoAccount.fromSecp256k1(attackerKey);
const forgerNew = TempoAccount.fromSecp256k1(generatePrivateKey(), { access: victim });
/** A key authorization built and signed with ox, for shapes viem does not emit. */
function oxKeyAuthorization(fields, privateKey) {
  const ka = KeyAuthorization.from(fields);
  return KeyAuthorization.from(ka, { signature: SignatureEnvelope.from(Secp256k1.sign({ payload: KeyAuthorization.getSignPayload(ka), privateKey })) });
}
async function firstUse(agentAccount, keyAuthorization) {
  return agentAccount.signTransaction({ ...TX, type: "tempo", nonce: 0, keyAuthorization });
}

async function signWith(account) {
  return account.signTransaction({ ...TX, type: "tempo", nonce: 0 });
}
/** Build a transaction with ox directly, for shapes no stock account emits. */
function oxSigned({ signer = attackerKey, envelope = null, sender = null } = {}) {
  const base = TxEnvelopeTempo.from({ ...TX, ...(sender ? { feePayerSignature: null } : {}) });
  const payload = TxEnvelopeTempo.getSignPayload(base);
  const primitive = SignatureEnvelope.from(Secp256k1.sign({ payload, privateKey: signer }));
  const signature = envelope ? envelope(primitive, payload) : primitive;
  return TxEnvelopeTempo.serialize(base, { signature, ...(sender ? { sender } : {}) });
}

/** A keychain V2 envelope built with ox: `key` signs for `account`, and
 *  `sender` (optional) is written into the fee-payer slot. */
function oxKeychain({ account, key, sender = null }) {
  const base = TxEnvelopeTempo.from({ ...TX, ...(sender ? { feePayerSignature: null } : {}) });
  const inner = SignatureEnvelope.from(Secp256k1.sign({ payload: TxEnvelopeTempo.getSignPayload(base, { from: account }), privateKey: key }));
  const signature = SignatureEnvelope.from({ type: "keychain", userAddress: account, inner, version: "v2" });
  return TxEnvelopeTempo.serialize(base, { signature, ...(sender ? { sender } : {}) });
}

/** A keychain envelope that CARRIES a registered p256 access key's public
 *  key (public on chain once used) with a signature that key never made. */
function oxKeychainForgedP256({ account, publicKey }) {
  const inner = SignatureEnvelope.from({ type: "p256", publicKey, prehash: true, signature: { r: 1n, s: 1n, yParity: 0 } });
  return TxEnvelopeTempo.serialize(TxEnvelopeTempo.from(TX), { signature: SignatureEnvelope.from({ type: "keychain", userAddress: account, inner, version: "v2" }) });
}

const SECRET = "tempo-sender-secret";
const REALM = "sender.test";
function credential(signedTx, { amount = "50000", realm = REALM, secretKey = SECRET, push = false } = {}) {
  const challenge = Challenge.from({
    realm, method: "tempo", intent: "charge", expires: new Date(Date.now() + 60_000),
    request: { amount, currency: CURRENCY, decimals: 6, recipient: TREASURY, methodDetails: { chainId: 4217 } },
    secretKey,
  });
  const payload = push ? { hash: `0x${"ab".repeat(32)}`, type: "hash" } : { signature: signedTx, type: "transaction" };
  // `source` names the victim on every credential: the client-supplied hint
  // must never become a key, whatever it says.
  return Credential.serialize({ challenge, payload, source: `did:pkh:eip155:4217:${victim}` });
}

const env = {
  TEMPO_API_KEY: process.env.TEMPO_API_KEY, TEMPO_RECIPIENT_ADDRESS: process.env.TEMPO_RECIPIENT_ADDRESS, TEMPO_CURRENCY: process.env.TEMPO_CURRENCY,
};
process.env.TEMPO_API_KEY = "test-tempo-key";
process.env.TEMPO_RECIPIENT_ADDRESS = TREASURY;
process.env.TEMPO_CURRENCY = CURRENCY;
const { inspectTempoSender, tempoSenderOf, tempoAccessKeyActive, tempoAccessKeyState, createKeychainSenderVerifier, tempoOriginalKeyState, createOriginalKeyVerifier, TEMPO_CONFIGURABLE_ACCOUNT_CODE, keychainCallerOf, KEYCHAIN_UNAVAILABLE, TEMPO_SENDER_CHECK_RETRY_AFTER_S, createTempoGate, checkTempoCredentialBinding, TEMPO_SENDER_UNVERIFIED, TEMPO_KEYCHAIN_UNCONFIRMED, tempoHighSSignature, TEMPO_HIGH_S_REASON, tempoPaymentParties } = await import("../src/mpp-tempo.js");
const { gatewaySettleBreakerKey } = await import("../src/gateway-settle-breaker.js");

// Signed transactions, one per shape.
const TX_PLAIN = await signWith(plain);
const TX_P256 = await signWith(p256Root);
const TX_WEBAUTHN = await signWith(webAuthnRoot);
const TX_AGENT = await signWith(agent);
// The malleated twin of a signed transaction: s' = n - s with the parity
// flipped. It verifies for the same sender over the same transaction and
// hashes differently, which is why the gate refuses it.
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const flipS = (sig) => ({ r: sig.r, s: SECP_N - sig.s, yParity: sig.yParity ? 0 : 1 });
function highSTwin(raw) {
  const { signature, from: _from, ...body } = TxEnvelopeTempo.deserialize(raw);
  const twin = signature.type === "keychain"
    ? { ...signature, inner: { ...signature.inner, signature: flipS(signature.inner.signature) } }
    : { ...signature, signature: flipS(signature.signature) };
  return TxEnvelopeTempo.serialize(TxEnvelopeTempo.from(body), { signature: twin });
}
const TX_PLAIN_HIGH_S = highSTwin(TX_PLAIN);
const TX_AGENT_HIGH_S = highSTwin(TX_AGENT);
const TX_P256_AGENT = await signWith(p256Agent);
const TX_FORGED_KEYCHAIN = await signWith(forger);
const TX_ROOT_AS_KEYCHAIN = await signWith(TempoAccount.fromSecp256k1(rootKey, { access: root }));
// A native multisig envelope carries the account, its current config and the
// owners' signatures; here the attacker names the victim's account.
const TX_MULTISIG = oxSigned({ envelope: (primitive) => SignatureEnvelope.from({ account: victim, config: { version: 0n, threshold: 1, owners: [{ owner: attacker, weight: 1 }] }, signatures: [primitive] }) });
// A genuine native multisig: two owners, threshold two, each approving the
// multisig digest of the transaction for `account`.
const msOwners = [generatePrivateKey(), generatePrivateKey()].map((k) => ({ k, a: lc(privateKeyToAccount(k).address) })).sort((x, y) => (x.a < y.a ? -1 : 1));
const msAccount = lc(privateKeyToAccount(generatePrivateKey()).address);
function oxMultisig({ account = msAccount, signers = msOwners.map((o) => o.k), threshold = 2 } = {}) {
  const base = TxEnvelopeTempo.from(TX);
  const config = { version: 0n, threshold, owners: msOwners.map((o) => ({ owner: o.a, weight: 1 })) };
  const digest = AccountConfig.getSignPayload({ account, config, payload: TxEnvelopeTempo.getSignPayload(base) });
  const signatures = signers.map((k) => SignatureEnvelope.from(Secp256k1.sign({ payload: digest, privateKey: k })));
  return TxEnvelopeTempo.serialize(base, { signature: SignatureEnvelope.from({ account, config, signatures }) });
}
const TX_MULTISIG_REAL = oxMultisig();
// The approval digest written out by hand, independent of ox: keccak256(domain
// || inner sign payload || account || uint64be(version)). The Tempo node's
// domain since TIP-1107 is "tempo:configurable-account:signature"; the
// pre-release "tempo:multisig:signature" was never on any network.
const approvalDigest = (domain, { account, version = 0n, payload }) => Hash.keccak256(Hex.concat(Hex.fromString(domain), payload, account, Hex.fromNumber(version, { size: 8 })));
function oxMultisigUnderDomain(domain) {
  const base = TxEnvelopeTempo.from(TX);
  const config = { version: 0n, threshold: 2, owners: msOwners.map((o) => ({ owner: o.a, weight: 1 })) };
  const digest = approvalDigest(domain, { account: msAccount, payload: TxEnvelopeTempo.getSignPayload(base) });
  const signatures = msOwners.map((o) => SignatureEnvelope.from(Secp256k1.sign({ payload: digest, privateKey: o.k })));
  return TxEnvelopeTempo.serialize(base, { signature: SignatureEnvelope.from({ account: msAccount, config, signatures }) });
}
const TX_MULTISIG_NEW_DOMAIN = oxMultisigUnderDomain("tempo:configurable-account:signature");
const TX_MULTISIG_OLD_DOMAIN = oxMultisigUnderDomain("tempo:multisig:signature");
const TX_MULTISIG_SHORT = oxMultisig({ signers: [msOwners[0].k] });
const TX_MULTISIG_TWICE = oxMultisig({ signers: [msOwners[0].k, msOwners[0].k] });
const TX_FEE_SLOT_VICTIM = oxSigned({ sender: victim });
const TX_FEE_SLOT_SELF = oxSigned({ sender: attacker });
const victimP256 = P256.getPublicKey({ privateKey: P256.randomPrivateKey() });
const TX_KEYCHAIN_FORGED_P256 = oxKeychainForgedP256({ account: lc(root.address), publicKey: P256.getPublicKey({ privateKey: p256AccessKey }) });
const TX_P256_FORGED = oxSigned({ envelope: () => SignatureEnvelope.from({ type: "p256", publicKey: victimP256, prehash: true, signature: { r: 1n, s: 1n, yParity: 0 } }) });
const TX_FIRST_USE = await firstUse(newAgent, await root.signKeyAuthorization(newAgent, { chainId: 4217, expiry: EXPIRY_S }));
const TX_FIRST_USE_P256_ROOT = await firstUse(newP256Agent, await newP256Root.signKeyAuthorization(newP256Agent, { chainId: 4217, expiry: EXPIRY_S }));
const TX_FIRST_USE_WEBAUTHN_KEY = await firstUse(newWebAuthnAgent, await root.signKeyAuthorization(newWebAuthnAgent, { chainId: 4217 }));
const anyChainAgent = freshAgent();
const TX_FIRST_USE_ANY_CHAIN = await firstUse(anyChainAgent, oxKeyAuthorization({ address: anyChainAgent.accessKeyAddress, chainId: 0n, type: "secp256k1" }, rootKey));
const otherChainAgent = freshAgent();
const TX_FIRST_USE_OTHER_CHAIN = await firstUse(otherChainAgent, await root.signKeyAuthorization(otherChainAgent, { chainId: 42431, expiry: EXPIRY_S }));
const expiredAgent = freshAgent();
const TX_FIRST_USE_EXPIRED = await firstUse(expiredAgent, await root.signKeyAuthorization(expiredAgent, { chainId: 4217, expiry: EXPIRY_S - 7200 }));
// Signed by the attacker's own root for a key the attacker holds, in a
// transaction that names the victim's account.
const TX_FIRST_USE_FORGED = await firstUse(forgerNew, await attackerRoot.signKeyAuthorization(forgerNew, { chainId: 4217, expiry: EXPIRY_S }));
// The account's real authorization, but of a DIFFERENT key than the one that signed.
const otherKeyAgent = freshAgent();
const TX_FIRST_USE_OTHER_KEY = await firstUse(otherKeyAgent, await root.signKeyAuthorization(freshAgent(), { chainId: 4217, expiry: EXPIRY_S }));
const typeAgent = freshAgent();
const TX_FIRST_USE_WRONG_TYPE = await firstUse(typeAgent, oxKeyAuthorization({ address: typeAgent.accessKeyAddress, chainId: 4217n, type: "p256", expiry: EXPIRY_S }, rootKey));
const boundAgent = freshAgent();
const TX_FIRST_USE_BOUND_ELSEWHERE = await firstUse(boundAgent, oxKeyAuthorization({ address: boundAgent.accessKeyAddress, chainId: 4217n, type: "secp256k1", account: victim, isAdmin: true }, rootKey));
// Carries the p256 account's PUBLIC key (public once used) with a signature
// that key never made: the address it names is the account's, the signature
// is not.
const p256ForgedAgent = TempoAccount.fromP256(P256.randomPrivateKey(), { access: newP256Root });
const p256ForgedAuth = KeyAuthorization.from(
  { address: p256ForgedAgent.accessKeyAddress, chainId: 4217n, type: "p256", expiry: EXPIRY_S },
  { signature: SignatureEnvelope.from({ type: "p256", publicKey: P256.getPublicKey({ privateKey: newP256RootKey }), prehash: true, signature: { r: 1n, s: 1n, yParity: 0 } }) },
);
const TX_FIRST_USE_P256_FORGED_AUTH = await firstUse(p256ForgedAgent, p256ForgedAuth);
const oxAgent = freshAgent();
const TX_FIRST_USE_OX = await firstUse(oxAgent, oxKeyAuthorization({ address: oxAgent.accessKeyAddress, chainId: 4217n, type: "secp256k1", expiry: EXPIRY_S }, rootKey));

// ---------------------------------------------------------------------------
// A. inspectTempoSender
// ---------------------------------------------------------------------------
{
  const cases = [
    ["secp256k1 key", TX_PLAIN, lc(plain.address)],
    ["p256 key", TX_P256, lc(p256Root.address)],
    ["webAuthn key", TX_WEBAUTHN, lc(webAuthnRoot.address)],
    ["the account's own key wrapped as a keychain signature", TX_ROOT_AS_KEYCHAIN, lc(root.address)],
  ];
  for (const [name, raw, want] of cases) {
    const s = inspectTempoSender(credential(raw));
    ok(s.verified === want && s.claimed === want && s.keychain === null, `A: ${name} proves its sender (${s.envelope}, ${s.reason})`);
    ok(tempoSenderOf(credential(raw)) === want, `A: tempoSenderOf returns the proven ${name} sender`);
  }
  const k = inspectTempoSender(credential(TX_AGENT));
  ok(k.envelope === "keychain" && k.verified === null && k.claimed === lc(root.address) && k.keychain?.account === lc(root.address) && k.keychain?.accessKey === agentKeyAddress,
    `A: an access key signature yields the account and the access key for an on-chain check, never a verified sender (${JSON.stringify(k.keychain)})`);
  ok(tempoSenderOf(credential(TX_AGENT)) === null, "A: tempoSenderOf does not return a keychain account on its own");
  const kp = inspectTempoSender(credential(TX_P256_AGENT));
  ok(kp.keychain?.account === lc(root.address) && kp.keychain?.accessKey === lc(p256Agent.accessKeyAddress) && kp.verified === null, "A: a p256 access key is recovered from its own public key and checked the same way");
  const f = inspectTempoSender(credential(TX_FORGED_KEYCHAIN));
  ok(f.claimed === victim && f.verified === null && f.keychain?.account === victim && f.keychain?.accessKey === attacker,
    "A: a keychain envelope naming someone else's account is NOT verified; the key it carries is the attacker's own (the chain must vouch for it)");
  const kc = inspectTempoSender(credential(oxKeychain({ account: lc(root.address), key: accessKey })));
  ok(kc.keychain?.account === lc(root.address) && kc.keychain?.accessKey === agentKeyAddress, "A: control - an ox-built keychain envelope reads like the viem-built one");
  const kcSlot = inspectTempoSender(credential(oxKeychain({ account: lc(root.address), key: accessKey, sender: victim })));
  ok(kcSlot.claimed === victim && kcSlot.verified === null && kcSlot.keychain === null, `A: a keychain envelope whose fee-payer slot names a different sender yields neither a sender nor a key to check (${kcSlot.reason})`);
  const kf = inspectTempoSender(credential(TX_KEYCHAIN_FORGED_P256));
  ok(kf.verified === null && kf.keychain === null, `A: a keychain envelope carrying a real access key's public key with a signature that key never made yields no key to check (${kf.reason})`);
  const m = inspectTempoSender(credential(TX_MULTISIG));
  ok(m.envelope === "configurable" && m.claimed === victim && m.verified === null && m.keychain === null, `A: a multisig envelope naming an account is never verified here (${m.reason})`);
  const fs = inspectTempoSender(credential(TX_FEE_SLOT_VICTIM));
  ok(fs.claimed === victim && fs.verified === null && fs.keychain === null, `A: an address placed in the fee-payer slot is not taken as the sender (${fs.reason})`);
  // What an unverified sender is booked against by the coverage check (never a key for a per-buyer bound).
  ok(m.booking?.account === victim && m.booking?.ledger === "unverified", `A: a multisig envelope whose approvals do not verify is booked against the account it names, in the unverified ledger (${JSON.stringify(m.booking)})`);
  ok(fs.booking?.account === attacker && fs.booking?.ledger === null, `A: another address in the fee-payer slot is booked against the signer, whose balance the transaction draws on (${JSON.stringify(fs.booking)})`);
  const mr = inspectTempoSender(credential(TX_MULTISIG_REAL));
  ok(mr.envelope === "configurable" && mr.claimed === msAccount && mr.verified === null && mr.booking?.account === msAccount && mr.booking?.ledger === "unverified", `A: a multisig whose owner approvals reach its threshold is still not verified, and is booked in the named account's one unverified ledger, never one per config (${mr.booking?.ledger})`);
  for (const [name, raw] of [["one approval of two", TX_MULTISIG_SHORT], ["one owner approving twice", TX_MULTISIG_TWICE]]) {
    const x = inspectTempoSender(credential(raw));
    ok(x.verified === null && x.booking?.account === msAccount && x.booking?.ledger === "unverified", `A: a multisig with ${name} is booked in the unverified ledger, not the config's (${x.booking?.ledger})`);
  }
  // Signing domains: the wire type is 0x05 either way, and only the domain the
  // node checks ("tempo:configurable-account:*") makes approvals verify.
  ok(/^0x76/.test(TX_MULTISIG_NEW_DOMAIN) && TxEnvelopeTempo.deserialize(TX_MULTISIG_NEW_DOMAIN).signature?.type === "configurable" && TxEnvelopeTempo.deserialize(TX_MULTISIG_OLD_DOMAIN).signature?.type === "configurable", "M: (fixture) both envelopes are Tempo transactions carrying a configurable account (0x05) signature");
  ok(AccountConfig.getSignPayload({ account: msAccount, config: { version: 0n, threshold: 2, owners: msOwners.map((o) => ({ owner: o.a, weight: 1 })) }, payload: TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(TX)) }) === approvalDigest("tempo:configurable-account:signature", { account: msAccount, payload: TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(TX)) }), "M: the installed ox signs approvals under the node's domain, tempo:configurable-account:signature");
  const nd = inspectTempoSender(credential(TX_MULTISIG_NEW_DOMAIN));
  ok(nd.envelope === "configurable" && nd.verified === null && nd.booking?.ledger === "unverified" && nd.booking?.commitment === lc(AccountConfig.getCommitment({ version: 0n, threshold: 2, owners: msOwners.map((o) => ({ owner: o.a, weight: 1 })) })) && nd.booking.commitment === inspectTempoSender(credential(TX_MULTISIG_REAL)).booking.commitment, `M: approvals under tempo:configurable-account:signature verify and carry the config's commitment (${nd.reason})`);
  const od = inspectTempoSender(credential(TX_MULTISIG_OLD_DOMAIN));
  ok(od.envelope === "configurable" && od.verified === null && od.booking?.account === msAccount && od.booking?.ledger === "unverified" && od.booking?.commitment === null && /do not verify/.test(od.reason), `M: approvals under the pre-release tempo:multisig:signature domain do not verify, and the pull stays unproven on the client address (${od.reason})`);
  const ndParties = tempoPaymentParties(credential(TX_MULTISIG_NEW_DOMAIN));
  ok(msOwners.every((o) => ndParties.includes(o.a)) && ndParties.includes(msAccount), "M: the payment parties screened for a configurable account envelope include every owner whose approval recovers, beside the account");
  ok(!msOwners.some((o) => tempoPaymentParties(credential(TX_MULTISIG_OLD_DOMAIN)).includes(o.a)), "M: approvals under the pre-release domain recover to no owner, so none is named");
  // The account a configurable envelope acts for is screened once an owner's
  // approval recovers (the screen refuses it; records come only from a
  // verified payment, src/sanctions-events.js).
  ok(tempoPaymentParties(credential(TX_MULTISIG_REAL)).includes(msAccount), "M: the account a configurable envelope acts for is screened once an owner's approval recovers");
  // The same envelope serialized with an explicit, different sender: the
  // transaction's from is then not the account, so the account is screened
  // only because its owners' approvals recover (a plain serialize derives from
  // = account, which would name it whether or not that rule holds).
  {
    const other = lc(privateKeyToAccount(generatePrivateKey()).address);
    const base = TxEnvelopeTempo.from(TX);
    const config = { version: 0n, threshold: 2, owners: msOwners.map((o) => ({ owner: o.a, weight: 1 })) };
    // Naming a sender puts the transaction in its sponsored form, whose sign
    // payload differs: the owners approve the payload of the envelope as it is
    // sent (read back from a first serialization with the same sender).
    const approve = (payload) => {
      const digest = AccountConfig.getSignPayload({ account: msAccount, config, payload });
      return SignatureEnvelope.from({ account: msAccount, config, signatures: msOwners.map((o) => SignatureEnvelope.from(Secp256k1.sign({ payload: digest, privateKey: o.k }))) });
    };
    const shape = TxEnvelopeTempo.deserialize(TxEnvelopeTempo.serialize(base, { signature: approve(TxEnvelopeTempo.getSignPayload(base)), sender: other }));
    const sig = approve(TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(shape)));
    const raw = TxEnvelopeTempo.serialize(base, { signature: sig, sender: other });
    const tx = TxEnvelopeTempo.deserialize(raw);
    ok(tx.signature?.type === "configurable" && lc(tx.from) === other && other !== msAccount, "M: (fixture) a configurable envelope for the account, serialized with another sender");
    const parties = tempoPaymentParties(credential(raw));
    ok(parties.includes(msAccount), "M: with another sender named, the account a configurable envelope acts for is still screened once its owners' approvals recover");
    ok(msOwners.every((o) => parties.includes(o.a)), "M: with another sender named, every approving owner is screened");
  }
  // A configurable account acting as an access key (TIP-1111): the keychain
  // envelope's inner signer is the configurable account, and its owners'
  // approvals sign the access key's payload (the transaction for the user).
  {
    const base = TxEnvelopeTempo.from(TX);
    const user = lc(root.address);
    const config = { version: 0n, threshold: 2, owners: msOwners.map((o) => ({ owner: o.a, weight: 1 })) };
    const keyPayload = TxEnvelopeTempo.getSignPayload(base, { from: user });
    const digest = AccountConfig.getSignPayload({ account: msAccount, config, payload: keyPayload });
    const inner = SignatureEnvelope.from({ account: msAccount, config, signatures: msOwners.map((o) => SignatureEnvelope.from(Secp256k1.sign({ payload: digest, privateKey: o.k }))) });
    const raw = TxEnvelopeTempo.serialize(base, { signature: SignatureEnvelope.from({ type: "keychain", userAddress: user, inner, version: "v2" }) });
    const kc = tempoPaymentParties(credential(raw));
    ok(TxEnvelopeTempo.deserialize(raw).signature?.inner?.type === "configurable", "M: (fixture) a keychain envelope whose inner signer is a configurable account");
    ok(kc.includes(user) && kc.includes(msAccount) && msOwners.every((o) => kc.includes(o.a)), `M: the payment parties of a keychain transaction signed by a configurable account include the inner approvals' owners (${msOwners.filter((o) => !kc.includes(o.a)).length} missing)`);
  }
  ok(inspectTempoSender(credential(TX_PLAIN)).booking === null, "A: control - a verified sender has no separate booking");
  const fsSelf = inspectTempoSender(credential(TX_FEE_SLOT_SELF));
  ok(fsSelf.claimed === attacker && fsSelf.verified === attacker, "A: control - the fee-payer slot naming the real signer is proven by the signature");
  const pf = inspectTempoSender(credential(TX_P256_FORGED));
  ok(pf.claimed !== null && pf.verified === null, `A: a p256 envelope carrying someone else's public key with a signature that does not verify is not a sender (${pf.reason})`);
  // First use of an access key: the account's own authorization rides inline.
  for (const [name, raw, acct, key] of [
    ["a secp256k1 root", TX_FIRST_USE, root.address, newAgent.accessKeyAddress],
    ["a p256 root (p256 access key)", TX_FIRST_USE_P256_ROOT, newP256Root.address, newP256Agent.accessKeyAddress],
    ["a webAuthn access key", TX_FIRST_USE_WEBAUTHN_KEY, root.address, newWebAuthnAgent.accessKeyAddress],
    ["chain 0 (every chain) and no expiry", TX_FIRST_USE_ANY_CHAIN, root.address, anyChainAgent.accessKeyAddress],
    ["an ox-built authorization (control for the shapes below)", TX_FIRST_USE_OX, root.address, oxAgent.accessKeyAddress],
  ]) {
    const s = inspectTempoSender(credential(raw));
    ok(s.verified === null && s.keychain?.account === lc(acct) && s.keychain?.accessKey === lc(key) && s.keychain?.inlineAuthorization === true,
      `A: first use of an access key under ${name}: the inline authorization proves the account, pending the chain read (${s.reason})`);
  }
  ok(inspectTempoSender(credential(TX_AGENT)).keychain?.inlineAuthorization === false, "A: an access key used without an inline authorization reads inlineAuthorization false");
  ok(inspectTempoSender(credential(TX_FIRST_USE), { now: (EXPIRY_S + 10) * 1000 }).keychain?.inlineAuthorization === false, "A: the inline authorization's expiry is read at the time of the request");
  for (const [name, raw] of [
    ["signed by the attacker's own root in a transaction naming the victim's account", TX_FIRST_USE_FORGED],
    ["authorizing a different key than the one that signed", TX_FIRST_USE_OTHER_KEY],
    ["for another chain", TX_FIRST_USE_OTHER_CHAIN],
    ["that has expired", TX_FIRST_USE_EXPIRED],
    ["for a different key type than the signature", TX_FIRST_USE_WRONG_TYPE],
    ["bound to another account", TX_FIRST_USE_BOUND_ELSEWHERE],
    ["carrying the p256 account's public key with a signature that key never made", TX_FIRST_USE_P256_FORGED_AUTH],
  ]) {
    const s = inspectTempoSender(credential(raw));
    ok(s.verified === null && s.keychain !== null && s.keychain.inlineAuthorization === false, `A: an inline authorization ${name} proves nothing (${s.reason})`);
  }
  ok(inspectTempoSender(credential(TX_FIRST_USE_FORGED)).keychain?.account === victim, "A: ...the forged one names the victim's account, which is what it fails to prove");
  ok(inspectTempoSender(credential(null, { push: true })).verified === null && inspectTempoSender("Payment junk").verified === null && inspectTempoSender(credential("0x76deadbeef")).verified === null && inspectTempoSender(credential(`0x02${TX_PLAIN.slice(4)}`)).verified === null,
    "A: a push credential, junk, an undecodable transaction and a non-Tempo type byte yield nothing (never throws)");
}

// ---------------------------------------------------------------------------
// H. High-s secp256k1 signatures. ox 0.14.71 refuses a high-s signature when
// it verifies against an address (Secp256k1.verify, and so
// SignatureEnvelope.verify in ox/tempo), as it already did against a public
// key. Recovery still accepts one, so each proof below is checked for the
// same signer with and without its twin: the low-s proof verifies, the twin
// recovers to the same address and is refused.
// ---------------------------------------------------------------------------
{
  const HALF_N = SECP_N >> 1n;
  const payloadOf = (raw) => TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(TxEnvelopeTempo.deserialize(raw)));
  // ox itself, on one payload, both paths.
  {
    const payload = Hash.keccak256(Hex.fromString("agent402 high-s"));
    const low = Secp256k1.sign({ payload, privateKey: plainKey });
    const high = flipS(low);
    ok(low.s <= HALF_N && high.s > HALF_N, "H: (fixture) the twin's s is above half the curve order, the original's is not");
    ok(lc(Secp256k1.recoverAddress({ payload, signature: high })) === lc(plain.address), "H: control: the high-s twin still recovers to the signer");
    ok(Secp256k1.verify({ address: plain.address, payload, signature: low }) === true, "H: a low-s signature verifies against the signer's address");
    ok(Secp256k1.verify({ address: plain.address, payload, signature: high }) === false, "H: its high-s twin is refused against the same address");
    const publicKey = Secp256k1.recoverPublicKey({ payload, signature: low });
    ok(Secp256k1.verify({ publicKey, payload, signature: low }) === true && Secp256k1.verify({ publicKey, payload, signature: high }) === false, "H: control: the public-key path agrees (low-s verifies, high-s refused)");
    ok(SignatureEnvelope.verify(SignatureEnvelope.from(low), { address: plain.address, payload }) === true && SignatureEnvelope.verify(SignatureEnvelope.from(high), { address: plain.address, payload }) === false, "H: SignatureEnvelope.verify from ox/tempo refuses the high-s twin and keeps the original");
  }
  // The sender's own signature (inspectTempoSender's primitive path).
  {
    const low = inspectTempoSender(credential(TX_PLAIN));
    const high = inspectTempoSender(credential(TX_PLAIN_HIGH_S));
    ok(low.verified === lc(plain.address) && low.reason === "signature", `H: a low-s sender signature proves its sender (${low.reason})`);
    ok(lc(SignatureEnvelope.extractAddress({ payload: payloadOf(TX_PLAIN_HIGH_S), signature: TxEnvelopeTempo.deserialize(TX_PLAIN_HIGH_S).signature })) === lc(plain.address), "H: control: the twin transaction's signature recovers to the same sender");
    ok(high.claimed === lc(plain.address) && high.verified === null && high.booking === null && high.keychain === null, `H: its high-s twin proves no sender and is booked against no signer (${high.reason})`);
    ok(tempoSenderOf(credential(TX_PLAIN_HIGH_S)) === null && tempoSenderOf(credential(TX_PLAIN)) === lc(plain.address), "H: tempoSenderOf returns the sender for the original only");
  }
  // An access key's signature (keychain envelope).
  {
    const low = inspectTempoSender(credential(TX_AGENT));
    const high = inspectTempoSender(credential(TX_AGENT_HIGH_S));
    ok(low.keychain?.accessKey === agentKeyAddress, `H: a low-s access key signature yields its key for the on-chain check (${low.reason})`);
    ok(high.keychain === null && high.verified === null && high.reason === "the access key signature does not verify", `H: its high-s twin yields no key (${high.reason})`);
  }
  // An inline key authorization the account signs (first use of an access key).
  {
    const flipKa = (ka) => KeyAuthorization.from(KeyAuthorization.from({ ...ka, signature: undefined }), { signature: SignatureEnvelope.from(flipS(ka.signature.signature)) });
    const lowAgent = freshAgent();
    const lowKa = oxKeyAuthorization({ address: lowAgent.accessKeyAddress, chainId: 4217n, type: "secp256k1", expiry: EXPIRY_S }, rootKey);
    const highAgent = freshAgent();
    const highKa = flipKa(oxKeyAuthorization({ address: highAgent.accessKeyAddress, chainId: 4217n, type: "secp256k1", expiry: EXPIRY_S }, rootKey));
    ok(highKa.signature.signature.s > HALF_N && lc(SignatureEnvelope.extractAddress({ payload: KeyAuthorization.getSignPayload(highKa), signature: highKa.signature })) === lc(root.address), "H: (fixture) the flipped authorization is high-s and still recovers to the account");
    const low = inspectTempoSender(credential(await firstUse(lowAgent, lowKa)));
    const high = inspectTempoSender(credential(await firstUse(highAgent, highKa)));
    ok(low.keychain?.inlineAuthorization === true, `H: a low-s inline authorization proves the account authorized the key (${low.reason})`);
    ok(high.keychain?.accessKey === lc(highAgent.accessKeyAddress) && high.keychain?.inlineAuthorization === false, `H: a high-s inline authorization does not (${high.reason})`);
  }
  // A configurable account's owner approvals.
  {
    const base = TxEnvelopeTempo.from(TX);
    const config = { version: 0n, threshold: 2, owners: msOwners.map((o) => ({ owner: o.a, weight: 1 })) };
    const digest = AccountConfig.getSignPayload({ account: msAccount, config, payload: TxEnvelopeTempo.getSignPayload(base) });
    const approvals = msOwners.map((o) => Secp256k1.sign({ payload: digest, privateKey: o.k }));
    const build = (sigs) => TxEnvelopeTempo.serialize(base, { signature: SignatureEnvelope.from({ account: msAccount, config, signatures: sigs.map((x) => SignatureEnvelope.from(x)) }) });
    const low = inspectTempoSender(credential(build(approvals)));
    const high = inspectTempoSender(credential(build([approvals[0], flipS(approvals[1])])));
    ok(low.booking?.commitment === lc(AccountConfig.getCommitment(config)), `H: low-s owner approvals verify and carry the config's commitment (${low.reason})`);
    ok(high.booking?.ledger === "unverified" && high.booking?.commitment === null, `H: one high-s owner approval leaves the approvals unverified (${high.reason})`);
  }
  // p256 proofs carry no s bound: unchanged.
  ok(inspectTempoSender(credential(TX_P256)).verified === lc(p256Root.address) && inspectTempoSender(credential(TX_WEBAUTHN)).verified === lc(webAuthnRoot.address), "H: control: p256 and webAuthn senders are proven as before");
}

// ---------------------------------------------------------------------------
// B. The on-chain access-key read, against a stubbed RPC.
// ---------------------------------------------------------------------------
const NOW_S = Math.floor(Date.now() / 1000);
/** A JSON-RPC stub for AccountKeychain.getKey. `keys` maps "account:key" to a
 *  key record; anything else reads as the empty record (no such key). */
function keychainRpc(keys, calls, codes = new Map()) {
  return (body) => {
    calls.push(body.method);
    // eth_getCode: the account code the original-key check reads (T14);
    // an account not in `codes` has none.
    if (body.method === "eth_getCode") return { jsonrpc: "2.0", id: body.id, result: codes.get(lc(body.params?.[0])) ?? "0x" };
    if (body.method !== "eth_call" || lc(body.params?.[0]?.to) !== lc(Addresses.accountKeychain)) return { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unsupported in stub" } };
    const { args } = decodeFunctionData({ abi: Abis.accountKeychain, data: body.params[0].data });
    const rec = keys.get(`${lc(args[0])}:${lc(args[1])}`) || { signatureType: 0, keyId: "0x0000000000000000000000000000000000000000", expiry: 0n, enforceLimits: false, isRevoked: false };
    return { jsonrpc: "2.0", id: body.id, result: encodeFunctionResult({ abi: Abis.accountKeychain, functionName: "getKey", result: rec }) };
  };
}
const activeRec = (key, extra = {}) => ({ signatureType: 0, keyId: key, expiry: BigInt(NOW_S + 3600), enforceLimits: true, isRevoked: false, ...extra });
{
  const calls = [];
  const keys = new Map([
    [`${lc(root.address)}:${agentKeyAddress}`, activeRec(agentKeyAddress)],
    [`${lc(root.address)}:${attacker}`, activeRec(attacker, { isRevoked: true })],
    [`${victim}:${agentKeyAddress}`, activeRec(agentKeyAddress, { expiry: BigInt(NOW_S - 10) })],
    [`${victim}:${attacker}`, activeRec(victim)], // keyId names a different key
    [`${victim}:${lc(plain.address)}`, { signatureType: 0, keyId: "0x0000000000000000000000000000000000000000", expiry: 0n, enforceLimits: false, isRevoked: true }], // revoked, record cleared
  ]);
  const handle = keychainRpc(keys, calls);
  const fetchImpl = async (_url, init) => new Response(JSON.stringify(handle(JSON.parse(init.body))), { status: 200, headers: { "content-type": "application/json" } });
  const opts = { rpcUrl: "http://rpc.stub", fetchImpl };
  ok(await tempoAccessKeyActive({ account: root.address, accessKey: agentKeyAddress }, opts) === true, "B: an active, unrevoked, unexpired key reads active");
  ok(await tempoAccessKeyActive({ account: root.address, accessKey: attacker }, opts) === false, "B: a revoked key reads inactive");
  ok(await tempoAccessKeyActive({ account: victim, accessKey: agentKeyAddress }, opts) === false, "B: an expired key reads inactive");
  ok(await tempoAccessKeyActive({ account: victim, accessKey: attacker }, opts) === false, "B: a record for a different key id reads inactive");
  ok(await tempoAccessKeyActive({ account: root.address, accessKey: lc(plain.address) }, opts) === false, "B: no such key (the empty record) reads inactive");
  const states = [
    [root.address, agentKeyAddress, "active"], [root.address, attacker, "revoked"], [victim, agentKeyAddress, "expired"],
    [victim, attacker, "mismatch"], [root.address, lc(plain.address), "absent"], [victim, lc(plain.address), "revoked"],
  ];
  for (const [account, key, want] of states) {
    const got = await tempoAccessKeyState({ account, accessKey: key }, opts);
    ok(got === want, `B: tempoAccessKeyState reads ${want} (got ${got})`);
  }
  ok(await tempoAccessKeyState({ account: root.address, accessKey: agentKeyAddress }, { ...opts, fetchImpl: async () => new Response("nope", { status: 502 }) }) === "unreadable"
    && await tempoAccessKeyState({ account: "nope", accessKey: agentKeyAddress }, opts) === "unreadable", "B: an RPC error or a malformed address reads unreadable, never absent");
  ok(await tempoAccessKeyActive({ account: root.address, accessKey: agentKeyAddress }, { ...opts, fetchImpl: async () => new Response("nope", { status: 502 }) }) === false, "B: an RPC error status fails closed");
  ok(await tempoAccessKeyActive({ account: root.address, accessKey: agentKeyAddress }, { ...opts, fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "x" } })) }) === false, "B: a JSON-RPC error fails closed");
  ok(await tempoAccessKeyActive({ account: root.address, accessKey: agentKeyAddress }, { ...opts, fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1234" })) }) === false, "B: an unreadable result fails closed");
  // AbortSignal.timeout's timer does not hold the event loop open (a real
  // socket does); hold it here so the process waits for the abort.
  const hold = setInterval(() => {}, 1000);
  ok(await tempoAccessKeyActive({ account: root.address, accessKey: agentKeyAddress }, { ...opts, timeoutMs: 50, fetchImpl: (_u, init) => new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))) }) === false, "B: a read that outlives its timeout fails closed");
  clearInterval(hold);
  ok(await tempoAccessKeyActive({ account: "nope", accessKey: agentKeyAddress }, opts) === false, "B: a malformed address is refused without a read");

  // The cached verifier: dedupe, cache both ways, bounded concurrency.
  let reads = 0, release;
  const gate = new Promise((r) => { release = r; });
  const slow = createKeychainSenderVerifier({ check: async ({ account }) => { reads++; await gate; return account === lc(root.address); }, maxInFlight: 2, queueWaitMs: 50 });
  const a = slow({ account: root.address, accessKey: agentKeyAddress });
  const b = slow({ account: root.address, accessKey: agentKeyAddress });
  const c = slow({ account: victim, accessKey: attacker });
  const overflow = await slow({ account: attacker, accessKey: victim });
  ok(overflow === KEYCHAIN_UNAVAILABLE && reads === 2, `B: concurrent reads for one key are deduplicated, and past maxInFlight a new key waits for a slot; none freeing within the wait, it is unavailable (not a no) without a read (${overflow}, reads ${reads})`);
  release();
  ok((await a) === lc(root.address) && (await b) === lc(root.address) && (await c) === null, "B: an active key resolves to the account; an inactive one to null");
  await sleep(0);
  ok((await slow({ account: root.address, accessKey: agentKeyAddress })) === lc(root.address) && (await slow({ account: victim, accessKey: attacker })) === null && reads === 2, "B: both verdicts are cached (no further reads)");
  const expiring = createKeychainSenderVerifier({ check: async () => { reads++; return true; }, ttlMs: 1 });
  await expiring({ account: root.address, accessKey: agentKeyAddress });
  await sleep(5);
  const before = reads;
  await expiring({ account: root.address, accessKey: agentKeyAddress });
  ok(reads === before + 1, "B: an expired cache entry is read again");
  // A slot that frees within the wait: the queued key is read then.
  {
    let freeFirst; const held = new Promise((r) => { freeFirst = r; });
    let qReads = 0;
    const q = createKeychainSenderVerifier({ check: async ({ account }) => { qReads++; if (account === victim) await held; return "active"; }, maxInFlight: 1, queueWaitMs: 1000 });
    const first = q({ account: victim, accessKey: attacker });
    const t = Date.now();
    const queued = q({ account: root.address, accessKey: agentKeyAddress });
    setTimeout(freeFirst, 100);
    const got = await queued;
    ok(got === lc(root.address) && qReads === 2 && Date.now() - t >= 90 && (await first) === victim, `B: past maxInFlight a new key waits for a free slot and is read once one frees (${got}, reads ${qReads}, waited ${Date.now() - t} ms)`);
  }
  // The wait for a slot is a first-come queue with a cap: a freed slot goes to
  // the oldest waiter alone, a key that arrives later queues behind it, and a
  // key past the cap is unavailable at once, with no wait and no read.
  {
    const order = [], gates = new Map();
    const acct = (n) => `0x${String(n).repeat(40).slice(0, 40)}`;
    const [A, B, C, D, E, F] = [1, 2, 3, 4, 5, 6].map(acct);
    const q = createKeychainSenderVerifier({ maxInFlight: 1, maxWaiters: 3, queueWaitMs: 5000, check: async ({ account }) => { order.push(account); await new Promise((r) => gates.set(account, r)); return "active"; } });
    const read = (a) => q({ account: a, accessKey: agentKeyAddress });
    const pA = read(A);
    await sleep(0);
    const pB = read(B), pC = read(C), pD = read(D);
    const tE = Date.now();
    const rE = await Promise.race([read(E), sleep(300).then(() => "still waiting")]);
    ok(rE === KEYCHAIN_UNAVAILABLE && Date.now() - tE < 200 && !order.includes(E) && typeof q.readsQueued === "function" && q.readsQueued() === 3, `B: with three keys queued (the cap), a fourth is unavailable at once, no wait and no read (${rE}, ${Date.now() - tE} ms)`);
    gates.get(A)(); await pA; await sleep(5);
    ok(order.join() === [A, B].join() && q.readsQueued() === 2 && q.readsInFlight() === 1, `B: a freed slot goes to the oldest waiter alone; the others stay queued (${order.length} read, ${q.readsQueued?.()} queued)`);
    const pF = read(F);
    for (const [k, p] of [[B, pB], [C, pC], [D, pD]]) { await sleep(5); gates.get(k)(); await p; }
    await sleep(5); gates.get(F)(); await pF;
    ok(order.join() === [A, B, C, D, F].join() && (await pF) === F && q.readsQueued() === 0 && q.readsInFlight() === 0, `B: keys are read in the order they arrived, a later key behind every earlier one (${order.map((a) => a.slice(2, 3)).join("")})`);
  }
  // The queue is shared fairly by client address: one address holding every
  // place cannot keep another address's buyer out.
  {
    const gates = [], order = [];
    const acct = (n) => `0x${n.toString(16).padStart(40, "0")}`;
    const q = createKeychainSenderVerifier({ maxInFlight: 1, maxWaiters: 64, queueWaitMs: 10_000, check: async ({ account }) => { order.push(account); await new Promise((r) => gates.push(r)); return "active"; } });
    const read = (n, who) => q({ account: acct(n), accessKey: agentKeyAddress }, { who });
    const A = "ip:203.0.113.7", B = "ip:198.51.100.9";
    // 80 distinct unconfirmed keys from one address: one read, 64 waiting, the rest refused at once.
    const flood = [];
    for (let i = 1; i <= 80; i++) flood.push(read(i, A));
    await sleep(0);
    const settledEarly = await Promise.race([Promise.all(flood.slice(65)), sleep(200).then(() => null)]);
    ok(q.readsInFlight() === 1 && q.readsQueued() === 64 && Array.isArray(settledEarly) && settledEarly.every((x) => x === KEYCHAIN_UNAVAILABLE), `B: one address alone uses the whole queue: 1 read, 64 waiting, its 15 past that unavailable at once (${q.readsInFlight()}, ${q.readsQueued()})`);
    // A real buyer from another address gets a place, not an immediate 503.
    const tB = Date.now();
    const buyer = read(1000, B);
    const early = await Promise.race([buyer, sleep(150).then(() => "waiting")]);
    ok(early === "waiting" && q.readsQueued() === 65, `B: with the queue full of one address's keys, a buyer from another address is queued over the bound, not refused (${early}, ${Date.now() - tB} ms, ${q.readsQueued()} waiting)`);
    // The freed slot goes to the address holding the fewest places: the buyer is read next.
    gates.shift()();
    await sleep(5);
    ok(order[1] === acct(1000), `B: the next freed slot goes to the other address's buyer, ahead of the flood's 64 (${order.length} read, second ${order[1]?.slice(-4)})`);
    gates.shift()();
    ok((await buyer) === acct(1000), "B: ...and the buyer's key is read and admitted");
    // Newcomers from distinct addresses fill to the hard bound (twice 64); past it
    // a newcomer takes the newest place of the address holding the most.
    const others = [];
    for (let i = 0; i < 65; i++) others.push(read(2000 + i, `ip:192.0.2.${i}`));
    await sleep(0);
    ok(q.readsQueued() === 2 * 64, `B: newcomers from distinct addresses are admitted over the bound up to the hard bound (${q.readsQueued()} waiting)`);
    const before = q.placesGivenUp();
    const late = read(3000, "ip:192.0.2.250");
    const evicted = await Promise.race([flood[64], sleep(200).then(() => "still waiting")]);
    ok(evicted === KEYCHAIN_UNAVAILABLE && q.placesGivenUp() === before + 1 && q.readsQueued() === 2 * 64, `B: at the hard bound a newcomer takes the newest place of the address holding the most, which is unavailable (${evicted}, ${q.placesGivenUp() - before} given up)`);
    // The flood's own next key is still refused at once.
    ok((await Promise.race([read(4000, A), sleep(200).then(() => "waiting")])) === KEYCHAIN_UNAVAILABLE, "B: the flooding address's own next key is unavailable at once");
    // Drain everything.
    await waitUntil(() => { if (!(q.readsInFlight() || q.readsQueued())) return true; while (gates.length) gates.shift()(); return false; }, { stepMs: 1 });
    await Promise.all([...flood, ...others, late]);
    ok(q.readsInFlight() === 0 && q.readsQueued() === 0 && q.callersHolding() === 0, `B: every read and place is released once the reads end (${q.callersHolding()} addresses still counted)`);
  }
  let throws = 0;
  const throwing = createKeychainSenderVerifier({ check: async () => { throws++; throw new Error("rpc down"); } });
  ok((await throwing({ account: root.address, accessKey: agentKeyAddress })) === KEYCHAIN_UNAVAILABLE, "B: a check that throws resolves to unavailable (not a no), never rejects");
  await sleep(0);
  ok((await throwing({ account: root.address, accessKey: agentKeyAddress, inlineAuthorization: true })) === KEYCHAIN_UNAVAILABLE && throws === 2, `B: ...even for a credential carrying an inline authorization, and a failed read is not remembered: the next request reads again (reads ${throws})`);
  {
    let healthy = false, n = 0;
    const blip = createKeychainSenderVerifier({ check: async () => { n++; return healthy ? "active" : "unreadable"; } });
    const r1 = await blip({ account: root.address, accessKey: agentKeyAddress });
    healthy = true; await sleep(0);
    const r2 = await blip({ account: root.address, accessKey: agentKeyAddress });
    ok(r1 === KEYCHAIN_UNAVAILABLE && r2 === lc(root.address) && n === 2, `B: one failed read, then the RPC is healthy: the next request is read again and vouched for (${r1}, ${r2})`);
  }

  // Inline authorization: accepted only while the chain holds no record of the key.
  for (const state of ["absent", "revoked", "expired", "mismatch", "unreadable", "active"]) {
    const v = createKeychainSenderVerifier({ check: async () => state });
    const withInline = await v({ account: root.address, accessKey: agentKeyAddress, inlineAuthorization: true });
    const without = await createKeychainSenderVerifier({ check: async () => state })({ account: root.address, accessKey: agentKeyAddress, inlineAuthorization: false });
    const want = state === "active" || state === "absent" ? lc(root.address) : state === "unreadable" ? KEYCHAIN_UNAVAILABLE : null;
    ok(withInline === want && without === (state === "active" ? lc(root.address) : state === "unreadable" ? KEYCHAIN_UNAVAILABLE : null),
      `B: chain state ${state}: with an inline authorization -> ${withInline}, without -> ${without}`);
  }
  // A remembered "absent" is reused for a credential carrying the authorization,
  // and read again for one without it (the key may have landed since).
  let absentReads = 0;
  let chainState = "absent";
  const landing = createKeychainSenderVerifier({ check: async () => { absentReads++; return chainState; } });
  const kcNew = { account: root.address, accessKey: agentKeyAddress };
  ok((await landing({ ...kcNew, inlineAuthorization: true })) === lc(root.address) && absentReads === 1, "B: first use with an inline authorization while the key is absent: accepted");
  await sleep(0);
  ok((await landing({ ...kcNew, inlineAuthorization: true })) === lc(root.address) && absentReads === 1, "B: ...a second inline-authorized use reuses the remembered absent state");
  chainState = "active";
  ok((await landing({ ...kcNew, inlineAuthorization: false })) === lc(root.address) && absentReads === 2, "B: the next use WITHOUT the authorization (the key has landed) reads the chain again rather than reuse the remembered absent state");
}

// ---------------------------------------------------------------------------
// C. The gate, in-process, with injected validate/broadcast/keychain check.
// ---------------------------------------------------------------------------
const paywallStub = (req, res, next) => (req.tempoSettling ? next() : res.status(402).json({ error: "Payment Required" }));
const priceFor = (_m, path) => (path === "/spend" ? { priceUsd: 0.05, verifiedSenderRequired: true } : path === "/plain" ? { priceUsd: 0.05 } : null);
async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
{
  ok(checkTempoCredentialBinding(credential(TX_PLAIN), { secretKey: SECRET, realm: REALM, priceFor, method: "GET", path: "/spend" }).verifiedSenderRequired === true
    && checkTempoCredentialBinding(credential(TX_PLAIN), { secretKey: SECRET, realm: REALM, priceFor, method: "GET", path: "/plain" }).verifiedSenderRequired === false,
    "C: the binding reports whether the route requires a verified sender");
  const seen = { validate: 0, keychain: [] };
  let keychainAnswer = async () => null;
  let validateDelayMs = 0;
  let broadcastDelayMs = 0;
  const ledger = [];
  const app = express();
  // What the sales ledger / refund rows would book this request under (read
  // at finish, where server.js reads it).
  app.use((req, res, next) => { res.on("finish", () => ledger.push(Object.hasOwn(req, "mppTempoLedgerPayer") ? req.mppTempoLedgerPayer : "unset")); next(); });
  app.use(createTempoGate({
    secretKey: SECRET, realm: REALM, priceFor,
    validate: async () => { seen.validate++; if (validateDelayMs) await sleep(validateDelayMs); return { ok: true, validation: {} }; },
    broadcast: async () => { if (broadcastDelayMs) await sleep(broadcastDelayMs); return { ok: true, receipt: { method: "tempo", status: "success", reference: "0x0t", timestamp: new Date().toISOString() } }; },
    verifyKeychainSender: async (kc, o) => { seen.keychain.push(kc); seen.keychainWho = o?.who; return keychainAnswer(kc, o); },
    pushSender: async () => null, // offline: never the real Tempo RPC
  }));
  app.use(paywallStub);
  const handler = (req, res) => res.json({ pull: req.mppTempoPull?.sender ?? null, pullLedger: req.mppTempoPull?.ledger ?? null, sender: req.mppTempoSender ?? null, key: gatewaySettleBreakerKey({ ...req, headers: {}, header: () => undefined, ip: "198.51.100.7", mppTempoSender: req.mppTempoSender }) });
  app.get("/spend", handler);
  app.get("/plain", handler);
  const { server, url } = await listen(app);
  const get = async (path, raw, o) => { const r = await fetch(`${url}${path}`, { headers: { Authorization: credential(raw, o) } }); return { status: r.status, retryAfter: r.headers.get("retry-after"), body: await r.json().catch(() => ({})) }; };

  // Route that spends before settlement.
  let v0 = seen.validate;
  let r = await get("/spend", TX_PLAIN);
  ok(r.status === 200 && r.body.sender === lc(plain.address) && seen.validate === v0 + 1, `C: a plain-key credential reaches a spending route, keyed on its proven sender (${JSON.stringify(r.body)})`);
  ok(ledger.at(-1) === lc(plain.address), `C: ...and the ledger books it under that proven sender (${ledger.at(-1)})`);
  // The high-s twin of that same credential: refused 402 before validate,
  // before any claim, nothing charged; on an ordinary route too.
  {
    const twin = TxEnvelopeTempo.deserialize(TX_PLAIN_HIGH_S);
    ok(lc(twin.from) === lc(plain.address) && lc(SignatureEnvelope.extractAddress({ payload: TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(twin)), signature: twin.signature })) === lc(plain.address)
      && TxEnvelopeTempo.hash(TxEnvelopeTempo.from(twin)) !== TxEnvelopeTempo.hash(TxEnvelopeTempo.from(TxEnvelopeTempo.deserialize(TX_PLAIN))),
      "C: control: the high-s twin recovers to the same sender and hashes differently (what makes it a second credential; ox's verify refuses it, section H)");
    ok(tempoHighSSignature(TX_PLAIN_HIGH_S) && tempoHighSSignature(TX_AGENT_HIGH_S) && !tempoHighSSignature(TX_PLAIN) && !tempoHighSSignature(TX_AGENT) && !tempoHighSSignature(TX_P256_FORGED) && !tempoHighSSignature("0x00"),
      "C: tempoHighSSignature reads the sender's and an access key's secp256k1 s, and not a low-s, p256 or undecodable one");
    for (const [path, raw] of [["/spend", TX_PLAIN_HIGH_S], ["/plain", TX_PLAIN_HIGH_S], ["/plain", TX_AGENT_HIGH_S]]) {
      v0 = seen.validate;
      r = await get(path, raw);
      ok(r.status === 402 && seen.validate === v0 && r.body.details?.reason === "high-s-signature" && r.body.details?.charged === false && String(r.body.detail).includes(TEMPO_HIGH_S_REASON),
        `C: a high-s twin is refused 402 on ${path} before validate (status ${r.status}, validate +${seen.validate - v0}, ${r.body.details?.reason})`);
    }
    v0 = seen.validate;
    r = await get("/plain", TX_PLAIN);
    ok(r.status === 200 && seen.validate === v0 + 1, `C: ...and its low-s original still passes on an ordinary route (${r.status})`);
  }
  for (const [name, raw] of [["a keychain envelope naming someone else's account", TX_FORGED_KEYCHAIN], ["a multisig envelope", TX_MULTISIG], ["a fee-payer-slot sender", TX_FEE_SLOT_VICTIM], ["a p256 envelope with someone else's key", TX_P256_FORGED]]) {
    v0 = seen.validate;
    r = await get("/spend", raw);
    ok(r.status === 402 && seen.validate === v0 && r.body.type === `https://paymentauth.org/problems/${TEMPO_SENDER_UNVERIFIED.kind}` && r.body.details?.reason === "sender-unverified" && r.body.details?.charged === false,
      `C: ${name} is refused on a spending route BEFORE validate (status ${r.status}, validate +${seen.validate - v0}, ${r.body.details?.reason})`);
    ok(r.body.detail === TEMPO_SENDER_UNVERIFIED.detail && /was not sent for validation and nothing was charged\./.test(r.body.detail), `C: ...in words that say it was not sent for validation, which it was not (${name})`);
  }
  ok(seen.keychain.some((kc) => kc.account === victim && kc.accessKey === attacker), "C: the forged keychain envelope was checked on chain for (named account, its own key) - which is what the chain answers no to");
  // A keychain credential whose access key the chain reports active.
  keychainAnswer = async (kc) => (kc.account === lc(root.address) && kc.accessKey === agentKeyAddress ? kc.account : null);
  v0 = seen.validate;
  r = await get("/spend", TX_AGENT);
  ok(r.status === 200 && r.body.sender === lc(root.address) && r.body.key === `tempo:${lc(root.address)}` && seen.validate === v0 + 1, `C: an access-key credential the chain vouches for reaches a spending route, keyed on the account (${JSON.stringify(r.body)})`);
  ok(seen.keychainWho === "ip:127.0.0.1" && keychainCallerOf({ ip: "2001:db8:1:2:3:4:5:6" }) === keychainCallerOf({ ip: "2001:db8:1:2:ffff::1" }) && keychainCallerOf({ ip: "203.0.113.5", cdnUnproven: true }) === "anonymous" && keychainCallerOf({}) === "anonymous", `C: the gate counts the key read's place under the client address (an IPv6 one by its /64; a CDN edge address names no one) (${seen.keychainWho})`);
  // A forged p256 access-key signature is refused even though the chain would
  // vouch for the key it names: the signature is checked before the chain is asked.
  keychainAnswer = async (kc) => (kc.account === lc(root.address) ? kc.account : null);
  v0 = seen.validate;
  r = await get("/spend", TX_KEYCHAIN_FORGED_P256);
  ok(r.status === 402 && seen.validate === v0 && r.body.details?.reason === "sender-unverified", "C: a keychain envelope carrying a registered access key's public key without its signature is refused, even where the chain vouches for that key");
  // The same keychain credential, with the chain read failing: refused.
  keychainAnswer = async () => null;
  v0 = seen.validate;
  r = await get("/spend", TX_AGENT);
  ok(r.status === 402 && seen.validate === v0 && r.body.details?.reason === "sender-unverified", "C: ...and is refused when the chain read does not vouch (fail closed)");
  // First use of an access key, through the real verifier over a chain that
  // holds no record of the key.
  keychainAnswer = createKeychainSenderVerifier({ check: async () => "absent" });
  v0 = seen.validate;
  r = await get("/spend", TX_FIRST_USE);
  ok(r.status === 200 && r.body.sender === lc(root.address) && r.body.key === `tempo:${lc(root.address)}` && seen.validate === v0 + 1, `C: an access key on its first use (inline authorization, key absent on chain) reaches a spending route, keyed on the account (${JSON.stringify(r.body)})`);
  v0 = seen.validate;
  r = await get("/spend", TX_FIRST_USE_FORGED);
  ok(r.status === 402 && seen.validate === v0 && r.body.details?.reason === "sender-unverified", "C: a first-use credential whose authorization is not the named account's own is refused before validate");
  v0 = seen.validate;
  r = await get("/spend", TX_AGENT);
  ok(r.status === 402 && seen.validate === v0 && r.body.details?.reason === "sender-unverified", "C: an access key with no inline authorization and no record on chain is refused before validate");
  keychainAnswer = createKeychainSenderVerifier({ check: async () => "revoked" });
  v0 = seen.validate;
  r = await get("/spend", TX_FIRST_USE);
  ok(r.status === 402 && seen.validate === v0 && r.body.details?.reason === "sender-unverified", "C: a first-use credential for a key the chain reports revoked is refused before validate");
  // A push credential's transfer is on chain before the handler: not refused.
  v0 = seen.validate;
  r = await get("/spend", null, { push: true });
  ok(r.status === 200 && r.body.sender === null && seen.validate === v0 + 1, "C: a push credential is not subject to the sender check (its transfer settles before the handler)");

  // Ordinary route: a multisig or fee-payer-slot sender is served, its
  // per-buyer bounds keyed on the client IP, and its pull booked for the
  // coverage check against the account it draws on: the signer for a
  // fee-payer-slot sender, the named account in a ledger of its own for a
  // multisig. A keychain envelope runs only once the chain read has
  // confirmed its key is the named account's (waited for, bounded); else it is
  // refused before the handler, uncharged, and books nothing against the
  // named account.
  keychainAnswer = async () => null;
  const forgedP256Named = inspectTempoSender(credential(TX_P256_FORGED)).claimed;
  for (const [name, raw, pull, pullLedger] of [["a multisig envelope", TX_MULTISIG, victim, "unverified"], ["a multisig whose approvals verify", TX_MULTISIG_REAL, msAccount, "unverified"], ["a fee-payer-slot sender", TX_FEE_SLOT_VICTIM, attacker, null], ["a p256 envelope carrying someone else's public key (no booking of its own: marked unverified like every sender this gate cannot prove)", TX_P256_FORGED, forgedP256Named, "unverified"]]) {
    r = await get("/plain", raw);
    ok(r.status === 200 && r.body.sender === null && r.body.key === "ip:198.51.100.7" && r.body.pull === pull && r.body.pullLedger === pullLedger, `C: ${name} on an ordinary route is served, its bounds keyed on the client IP, its pull booked against ${pull === attacker ? "the signer" : "the named account"} (${JSON.stringify(r.body)})`);
  }
  r = await get("/spend", TX_MULTISIG_REAL);
  ok(r.status === 402 && r.body.details?.reason === "sender-unverified", "C: a multisig whose approvals verify is still refused on a route that spends before settlement (its config is not checked on chain)");
  // The chain read answers "not this account's key" before or after validation.
  for (const ms of [0, 100]) {
    validateDelayMs = ms;
    r = await get("/plain", TX_FORGED_KEYCHAIN);
    ok(r.status === 402 && r.body.details?.reason === "sender-unverified" && r.body.details?.charged === false, `C: a forged keychain envelope naming another account is refused on an ordinary route before the handler, uncharged (validate ${ms} ms; ${r.status}, ${r.body.details?.reason})`);
    ok(typeof TEMPO_KEYCHAIN_UNCONFIRMED?.detail === "string" && r.body.detail === TEMPO_KEYCHAIN_UNCONFIRMED.detail && !/not sent for validation/.test(r.body.detail) && /was validated/.test(r.body.detail) && /nothing was charged\./.test(r.body.detail), `C: ...in words that say it was validated and then refused, never "not sent for validation" (${String(r.body.detail).slice(0, 60)}...)`);
  }
  keychainAnswer = async (kc) => (kc.account === lc(root.address) ? kc.account : null);
  validateDelayMs = 40;
  r = await get("/plain", TX_AGENT);
  ok(r.status === 200 && r.body.sender === lc(root.address) && r.body.pull === lc(root.address), `C: an access-key credential the chain vouches for keys on the account and is booked against it on an ordinary route (${JSON.stringify(r.body)})`);
  validateDelayMs = 0;
  keychainAnswer = () => new Promise((resolve) => setTimeout(() => resolve(lc(root.address)), 300));
  let t = Date.now();
  r = await get("/plain", TX_AGENT);
  ok(r.status === 200 && r.body.sender === lc(root.address) && r.body.pull === lc(root.address) && Date.now() - t >= 280, `C: a chain read slower than validation is waited for: served once it vouches, keyed on the account (${Date.now() - t} ms)`);
  ok(ledger.at(-1) === lc(root.address), `C: ...and the ledger books the proven account (${ledger.at(-1)})`);
  // A read that does not answer within TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS: refused, uncharged.
  const savedTimeout = process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS;
  process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS = "250";
  keychainAnswer = () => new Promise(() => {});
  t = Date.now();
  r = await get("/plain", TX_AGENT);
  const waited = Date.now() - t;
  if (savedTimeout === undefined) delete process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS; else process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS = savedTimeout;
  ok(r.status === 503 && r.body.details?.reason === "sender-check-unavailable" && r.body.details?.charged === false && r.retryAfter === String(TEMPO_SENDER_CHECK_RETRY_AFTER_S) && waited >= 240 && waited < 1500, `C: a chain read that never answers is waited for only up to its timeout, then answered 503 with Retry-After before the handler, uncharged (${r.status}, Retry-After ${r.retryAfter}, ${waited} ms)`);
  // One failed read (the RPC blips), then a retry after Retry-After with the
  // RPC healthy: admitted. Through the real verifier, so nothing is remembered.
  {
    let healthy = false;
    keychainAnswer = createKeychainSenderVerifier({ check: async () => (healthy ? "active" : "unreadable") });
    const r1 = await get("/plain", TX_AGENT);
    const vSpend = seen.validate;
    const r1s = await get("/spend", TX_AGENT);
    ok(seen.validate === vSpend, `C: on a spending route a failed key read is answered before any relay call (validate +${seen.validate - vSpend})`);
    healthy = true;
    const r2 = await get("/plain", TX_AGENT);
    ok(r1.status === 503 && r1.retryAfter === String(TEMPO_SENDER_CHECK_RETRY_AFTER_S) && r1.body.details?.charged === false && r1s.status === 503 && r1s.body.details?.reason === "sender-check-unavailable", `C: a failed key read answers 503 with Retry-After on an ordinary and a spending route, uncharged (${r1.status}, ${r1s.status})`);
    ok(r2.status === 200 && r2.body.pull === lc(root.address), `C: ...and the retry with the RPC healthy is admitted, booked against the account (${r2.status}, ${JSON.stringify(r2.body)})`);
    // Every read slot held by forged keys whose reads do not end: a genuine
    // key arriving next waits for a slot only within the read budget, then
    // answers 503 with Retry-After, never a 402. Once a slot frees, it is read
    // and admitted.
    const savedT = process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS;
    process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS = "400";
    let freeAll; const stuck = new Promise((res) => { freeAll = res; });
    const flooded = createKeychainSenderVerifier({ maxInFlight: 16, check: async ({ account }) => (account === victim ? (await stuck, "absent") : "active") });
    keychainAnswer = flooded;
    const flood = [];
    for (let i = 0; i < 16; i++) flood.push(get("/plain", oxKeychain({ account: victim, key: generatePrivateKey() })));
    // Every slot held before the genuine key is sent (the requests above are
    // read in the server as they arrive, which a loaded machine can delay).
    await waitUntil(() => flooded.readsInFlight() >= 16, { stepMs: 10 });
    ok(flooded.readsInFlight() === 16, `C: precondition: 16 key reads in flight hold every slot inside the 60 s deadline (${flooded.readsInFlight()})`);
    const tq = Date.now();
    const full = await get("/plain", TX_AGENT);
    const fullMs = Date.now() - tq;
    ok(full.status === 503 && full.body.details?.reason === "sender-check-unavailable" && full.retryAfter === String(TEMPO_SENDER_CHECK_RETRY_AFTER_S) && fullMs < 1200, `C: 16 key reads in flight that do not end: a genuine key waits only within the budget, then 503 with Retry-After, never 402 (${full.status}, ${full.body.details?.reason}, ${fullMs} ms)`);
    const late = get("/plain", TX_AGENT);
    await sleep(100);
    freeAll();
    const lateR = await late;
    const floodR = await Promise.all(flood);
    ok(lateR.status === 200 && lateR.body.pull === lc(root.address), `C: ...and with a slot freeing inside the budget the genuine key is read and admitted (${lateR.status})`);
    ok(floodR.every((x) => x.status === 402 || x.status === 503), `C: the flooding forged credentials are never served (${[...new Set(floodR.map((x) => x.status))]})`);
    if (savedT === undefined) delete process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS; else process.env.TEMPO_ACCESS_KEY_CHECK_TIMEOUT_MS = savedT;
    // A definite no from the chain stays a 402.
    keychainAnswer = createKeychainSenderVerifier({ check: async () => "revoked" });
    const r3 = await get("/plain", TX_AGENT);
    ok(r3.status === 402 && r3.body.details?.reason === "sender-unverified", `C: a definite no from the chain is still 402 sender-unverified (${r3.status})`);
  }
  server.close();
}

// ---------------------------------------------------------------------------
// C2. The gate and the in-flight coverage check together: a pull whose sender
//     is not proven is booked on the client address it came from. Nothing its
//     credential names (an account, a config, a key) opens another ledger,
//     and nothing it names is held back by it. A multisig account is proven
//     by settlement: once the chain has taken a pull under a config, later
//     pulls under that config are the account's own, judged on its balance.
// ---------------------------------------------------------------------------
{
  const { admitCoveredRun, coverTermsOfRequest, coveredRunStateOf, inflightCoverStatus, _resetInflightCoverForTest, _setBalanceReaderForTest } = await import("../src/inflight-cover.js");
  const { hasPaidRecord, _resetPaidRecordForTest } = await import("../src/paid-record.js");
  const { tempoMultisigProven, _resetTempoMultisigProofsForTest } = await import("../src/rail-cover.js");
  const { shared } = await import("../src/shared-limits.js");
  _resetInflightCoverForTest(); _resetPaidRecordForTest(); _resetTempoMultisigProofsForTest();
  // The shared store's flags, modeled here: they outlive this process's memory.
  const realSet = shared.flagSet, realGet = shared.flagGet;
  const flags = new Map();
  shared.flagSet = async (n, k, until, { now = Date.now() } = {}) => { if (Number(until) > now) flags.set(`${n}:${k}`, Number(until)); else flags.delete(`${n}:${k}`); return { ok: true }; };
  shared.flagGet = async (n, k, { now = Date.now() } = {}) => { const u = flags.get(`${n}:${k}`) || 0; return { ok: true, until: u > now ? u : 0 }; };
  const proofFlags = () => [...flags.keys()].filter((k) => k.startsWith("tempo-multisig-proof:")).length;
  const PRICE_ATOMIC = 50000n;
  // The account each credential names holds one price, except the funded ones.
  const funded = new Set();
  let reads = 0;
  _setBalanceReaderForTest(async (t) => { reads++; return funded.has(t.payer) ? 1000n * PRICE_ATOMIC : PRICE_ATOMIC; });
  /** A multisig envelope for `account` under a config made for this one
   *  request: a new owner key, whose approval verifies against that config. */
  const freshConfigFor = (account) => {
    const k = generatePrivateKey();
    const base = TxEnvelopeTempo.from(TX);
    const config = { version: 0n, threshold: 1, owners: [{ owner: lc(privateKeyToAccount(k).address), weight: 1 }] };
    const digest = AccountConfig.getSignPayload({ account, config, payload: TxEnvelopeTempo.getSignPayload(base) });
    return TxEnvelopeTempo.serialize(base, { signature: SignatureEnvelope.from({ account, config, signatures: [SignatureEnvelope.from(Secp256k1.sign({ payload: digest, privateKey: k }))] }) });
  };
  ok(/approvals verify/.test(inspectTempoSender(credential(freshConfigFor(victim))).reason) && /^0x[0-9a-f]{64}$/.test(inspectTempoSender(credential(freshConfigFor(victim))).booking.commitment), "C2: (control) a config made for the request verifies against itself, for any account it names");
  ok(inspectTempoSender(credential(TX_MULTISIG_SHORT)).booking.commitment === null && inspectTempoSender(credential(TX_MULTISIG)).booking.commitment === null && typeof inspectTempoSender(credential(TX_MULTISIG_REAL)).booking.commitment === "string", "C2: the booking carries the config's commitment only when the owner approvals verify against it");
  // THE CHAIN, modeled: it takes a transaction only from an account whose own
  // key or config signed it. A config written for the request is not that.
  const chainTakes = new Set([TX_MULTISIG_REAL, TX_PLAIN]);
  let chainAnswer = null; // a test's own answer for the next settlements, else the model's
  let open = null; // while set, an admitted /hold run waits on it
  let ran = 0;
  const app = express();
  app.set("trust proxy", true);
  app.use(createTempoGate({
    secretKey: SECRET, realm: REALM, priceFor: (_m, path) => (path === "/hold" ? { priceUsd: 0.05 } : null),
    validate: async () => ({ ok: true, validation: {} }),
    broadcast: async (auth) => {
      if (chainAnswer) return chainAnswer;
      return chainTakes.has(Credential.deserialize(auth).payload.signature)
        ? { ok: true, receipt: { method: "tempo", status: "success", reference: "0x0t", timestamp: new Date().toISOString() } }
        : { ok: false, cls: "simulation-failed", error: "the account's config does not sign this" };
    },
    verifyKeychainSender: async () => null,
    pushSender: async () => null, // offline: never the real Tempo RPC
  }));
  app.use(paywallStub);
  app.get("/hold", async (req, res) => {
    const terms = await coverTermsOfRequest(req);
    let release;
    try { release = await admitCoveredRun(req); } catch (e) { return res.status(e.statusCode || 500).json({ error: e.message, coverRefusal: e.coverRefusal || null, retryAfter: e.retryAfter ?? null }); }
    res.on("finish", () => release?.());
    ran++;
    if (req.query.wait === "1" && open) await open.promise;
    res.json({ state: coveredRunStateOf(req), unproven: terms?.unproven ?? null, named: terms?.payer ?? null });
  });
  const { server, url } = await listen(app);
  const call = async (raw, { from, wait = false } = {}) => { const r = await fetch(`${url}/hold${wait ? "?wait=1" : ""}`, { headers: { Authorization: credential(raw), "X-Forwarded-For": from } }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const hold = () => { let done; const promise = new Promise((r) => { done = r; }); open = { promise, done }; };
  const X = "198.51.100.7", Y = "203.0.113.9", Z = "192.0.2.44";
  const until = async (cond) => { await waitUntil(cond, { stepMs: 10 }); return cond(); };
  const idle = () => until(() => inflightCoverStatus().runsInFlight === 0);
  try {
    // A new config for every request, each naming a different funded account.
    hold();
    const whales = Array.from({ length: 8 }, () => lc(privateKeyToAccount(generatePrivateKey()).address));
    for (const w of whales) funded.add(w);
    let ran0 = ran, refused0 = inflightCoverStatus().refused;
    let pending = whales.map((w) => call(freshConfigFor(w), { from: X, wait: true }));
    ok(await until(() => inflightCoverStatus().runsInFlight === 4 && inflightCoverStatus().refused === refused0 + 4), `C2: eight pulls from one address, each a new config naming a different funded account: four run at once and four are refused (${inflightCoverStatus().runsInFlight} in flight, ${inflightCoverStatus().refused - refused0} refused)`);
    // ...and one funded account named under a new config each time.
    const sameWhale = await Promise.all(Array.from({ length: 4 }, () => call(freshConfigFor(whales[0]), { from: X })));
    ok(sameWhale.every((r) => r.status === 429 && r.body.coverRefusal === "unread"), `C2: a new config per request naming one funded account opens no ledger of its own either (${sameWhale.map((r) => r.status).join(",")})`);
    ok(reads === 0, `C2: none of them was judged on the balance of the account it names (${reads} reads)`);
    open.done();
    let done = await Promise.all(pending);
    ok(ran - ran0 === 4 && done.filter((r) => r.status === 402).length === 4 && done.filter((r) => r.status === 429 && r.body.coverRefusal === "unread" && r.body.retryAfter === 5 && /You have not been charged\.$/.test(r.body.error)).length === 4, `C2: four ran (the chain then took none of them: 402); the four refused were 429, uncharged, Retry-After 5 (${done.map((r) => r.status).join(",")})`);
    ok(await idle(), "C2: nothing is left in flight");
    ok(whales.every((w) => hasPaidRecord(w) === false) && proofFlags() === 0, "C2: a pull the chain did not take leaves no paid record under the account it names, and proves no config");

    // Pulls that only NAME an account, from an address that is not its own,
    // while the account pays for itself from another address.
    hold();
    pending = [msAccount, msAccount, lc(plain.address), lc(plain.address)].map((a) => call(freshConfigFor(a), { from: X, wait: true }));
    ok(await until(() => inflightCoverStatus().runsInFlight === 4), "C2: four pulls from one address name two accounts it does not hold, all in flight");
    let r = await call(TX_MULTISIG_REAL, { from: Y });
    ok(r.status === 200 && r.body.unproven === `ip:${Y}` && r.body.state === "unread" && r.body.named === msAccount, `C2: the multisig account's own first pull, from its own address, runs beside them, booked on that address (${r.status} ${JSON.stringify(r.body)})`);
    r = await call(TX_PLAIN, { from: Y });
    ok(r.status === 200 && r.body.unproven === null && r.body.state === "covered" && r.body.named === lc(plain.address), `C2: the other account's verified pull runs in its own ledger, as with nothing else in flight (${r.status} ${JSON.stringify(r.body)})`);
    open.done();
    done = await Promise.all(pending);
    ok(done.every((x) => x.status === 402), "C2: (control) the four ran, and the chain took none");
    ok(await idle(), "C2: nothing is left in flight");

    // PROVEN BY SETTLEMENT. The chain took the account's first pull, so its
    // config is the account's: the pair is recorded from the settled path.
    const msCommitment = inspectTempoSender(credential(TX_MULTISIG_REAL)).booking.commitment;
    ok(proofFlags() === 1 && (await tempoMultisigProven(msAccount, msCommitment)) === true && hasPaidRecord(msAccount) === false, `C2: the settled pull proved (account, config commitment), one record in the shared store; the pull itself, still unproven when it ran, added no paid record (${proofFlags()} records)`);
    funded.add(msAccount);
    hold();
    refused0 = inflightCoverStatus().refused;
    pending = Array.from({ length: 20 }, () => call(TX_MULTISIG_REAL, { from: Y, wait: true }));
    ok(await until(() => inflightCoverStatus().runsInFlight === 20) && inflightCoverStatus().refused === refused0, `C2: the account's next 20 pulls at once under that config are all admitted on its balance, none held to four (${inflightCoverStatus().runsInFlight} in flight, ${inflightCoverStatus().refused - refused0} refused)`);
    // Beside them: a config written for the request that names the account,
    // and the account's config with too few approvals.
    const fabCalls = Array.from({ length: 6 }, () => call(freshConfigFor(msAccount), { from: X, wait: true }));
    ok(await until(() => inflightCoverStatus().runsInFlight === 24 && inflightCoverStatus().refused === refused0 + 2), `C2: a config written for the request that names the proven account stays on its own client address, four at once (${inflightCoverStatus().runsInFlight - 20} more in flight, ${inflightCoverStatus().refused - refused0} refused)`);
    r = await call(TX_MULTISIG_SHORT, { from: Z });
    ok(r.status === 402 && ran > 0, "C2: the account's config with too few approvals is not the account's own (booked on its address; the chain does not take it)");
    r = await call(TX_MULTISIG_REAL, { from: Z });
    ok(r.status === 200 && r.body.unproven === null && r.body.state === "covered" && r.body.named === msAccount, `C2: ...and neither changed anything for the account: its pull from any address is still its own, in its ledger (${r.status} ${JSON.stringify(r.body)})`);
    open.done();
    done = await Promise.all(pending);
    const fab = await Promise.all(fabCalls);
    ok(fab.filter((x) => x.status === 402).length === 4 && fab.filter((x) => x.status === 429 && x.body.coverRefusal === "unread").length === 2, `C2: (control) of those six, four ran and the chain took none; two were asked to retry (${fab.map((x) => x.status).join(",")})`);
    ok(done.every((x) => x.status === 200 && x.body.unproven === null && x.body.state === "covered"), `C2: all 20 ran as covered by the account's balance and settled (${[...new Set(done.map((x) => `${x.status}/${x.body.state}`))].join(",")})`);
    ok(await idle() && hasPaidRecord(msAccount) === true, "C2: a proven multisig pull that settles is the account's paid record");

    // A restart: this process's memory is gone; the store still holds the pair.
    _resetInflightCoverForTest(); _resetTempoMultisigProofsForTest();
    _setBalanceReaderForTest(async (t) => { reads++; return funded.has(t.payer) ? 1000n * PRICE_ATOMIC : PRICE_ATOMIC; });
    hold();
    pending = Array.from({ length: 20 }, () => call(TX_MULTISIG_REAL, { from: Y, wait: true }));
    ok(await until(() => inflightCoverStatus().runsInFlight === 20), `C2: after a restart the proof is read from the shared store: 20 at once are admitted (${inflightCoverStatus().runsInFlight} in flight)`);
    open.done();
    await Promise.all(pending);
    ok(await idle(), "C2: nothing is left in flight");

    // The chain stops taking the config (not this server's doing): the pair
    // is withdrawn. A failure that is this side's or the relay's keeps it.
    chainAnswer = { ok: false, cls: "relay-unreachable", error: "relay did not answer" };
    r = await call(TX_MULTISIG_REAL, { from: Y });
    ok(r.status === 402 && (await tempoMultisigProven(msAccount, msCommitment)) === true, "C2: a settlement that failed on the relay's side leaves the proof in place");
    chainAnswer = { ok: false, cls: "simulation-failed", error: "the account's config does not sign this" };
    r = await call(TX_MULTISIG_REAL, { from: Y });
    ok(r.status === 402 && await until(() => proofFlags() === 0) && (await tempoMultisigProven(msAccount, msCommitment)) === false, "C2: a pull under the pair that the chain does not take withdraws the proof");
    chainAnswer = null;
    hold();
    refused0 = inflightCoverStatus().refused;
    pending = Array.from({ length: 5 }, () => call(TX_MULTISIG_REAL, { from: Y, wait: true }));
    ok(await until(() => inflightCoverStatus().runsInFlight === 4 && inflightCoverStatus().refused === refused0 + 1), "C2: the account is then on its client address again: four at once");
    open.done();
    done = await Promise.all(pending);
    ok(done.filter((x) => x.status === 200 && x.body.unproven === `ip:${Y}`).length === 4 && done.filter((x) => x.status === 429).length === 1 && await until(() => proofFlags() === 1), `C2: ...until one of those settles, which proves it again (${done.map((x) => x.status).join(",")})`);
    r = await call(TX_MULTISIG_REAL, { from: Y });
    ok(r.status === 200 && r.body.unproven === null, "C2: ...and its next pull is its own once more");
  } finally {
    open?.done();
    open = null;
    server.close();
    shared.flagSet = realSet; shared.flagGet = realGet;
    _resetInflightCoverForTest(); _resetPaidRecordForTest(); _resetTempoMultisigProofsForTest();
  }
}

// ---------------------------------------------------------------------------
// E. Which routes require a verified sender: every handler that spends from
//    one of our wallets before settlement carries spendsOwnWallet, read by the
//    one predicate the gate's priceFor uses.
// ---------------------------------------------------------------------------
{
  const { readFileSync, readdirSync } = await import("node:fs");
  const { spendsBeforeSettlement } = await import("../src/composite-spend-guard.js");
  const { buildRouteExecuteTool, EXEC_TIERS } = await import("../src/tools/route-execute.js");
  const { buildSellerPayabilityTool } = await import("../src/tools/seller-payability-kit.js");
  const { ATTEST_TOOLS } = await import("../src/tools/attest-kit.js");
  const defs = [
    ...EXEC_TIERS.map((tier) => buildRouteExecuteTool({ getCatalog: () => ({}), tier })),
    buildSellerPayabilityTool({ pay: async () => ({}), fetchImpl: async () => new Response(""), assertPublicUrl: async () => {} }),
    ...ATTEST_TOOLS.filter((t) => t.slug === "attest"),
  ];
  ok(defs.length === EXEC_TIERS.length + 2 && defs.every((d) => d.spendsOwnWallet === true && spendsBeforeSettlement(d)), `E: every route-execute tier, seller-payability and attest carry spendsOwnWallet and read as spending before settlement (${defs.map((d) => d.slug).join(", ")})`);
  ok(spendsBeforeSettlement({ slug: "research" }) && !spendsBeforeSettlement({ slug: "hash" }) && !spendsBeforeSettlement(null), "E: the long-running set counts too; an ordinary tool does not");
  // A module that books spend against the external-spend guard spends from
  // our wallets: it must mark its tool. A new one fails here until it does.
  const dirs = ["src", "src/tools"];
  const spenders = dirs.flatMap((d) => readdirSync(new URL(`../${d}/`, import.meta.url)).filter((f) => f.endsWith(".js")).map((f) => `${d}/${f}`))
    .filter((f) => /import\s*\{[^}]*\bmaySpend\b[^}]*\}\s*from\s*["'][./]*external-spend-guard\.js["']/.test(readFileSync(new URL(`../${f}`, import.meta.url), "utf8")));
  const unmarked = spenders.filter((f) => !/spendsOwnWallet: true/.test(readFileSync(new URL(`../${f}`, import.meta.url), "utf8")));
  ok(spenders.length >= 3 && unmarked.length === 0, `E: every module importing maySpend marks its tool spendsOwnWallet (${spenders.join(", ")}${unmarked.length ? `; unmarked: ${unmarked.join(", ")}` : ""})`);
  const server = serverSource();
  ok(/const tempoGate = createTempoGate\(\{[\s\S]{0,2500}verifiedSenderRequired: spendsBeforeSettlement\(def\)/.test(server), "E: the Tempo gate's priceFor passes verifiedSenderRequired from spendsBeforeSettlement");
}

// ---------------------------------------------------------------------------
// T. Tempo T14: a retired original key (TIP-1113).
// ---------------------------------------------------------------------------
{
  // The read: one eth_getCode; only the exact one-byte marker is retired.
  const rpcAnswer = (result, { status = 200, error = null } = {}) => async (_url, init) => {
    const body = JSON.parse(init.body);
    rpcAnswer.last = body;
    return new Response(JSON.stringify(error ? { jsonrpc: "2.0", id: body.id, error } : { jsonrpc: "2.0", id: body.id, result }), { status });
  };
  const acct = lc(plain.address);
  ok(TEMPO_CONFIGURABLE_ACCOUNT_CODE === "0xef", "T: the configurable-account code marker is the one byte 0xef");
  ok(await tempoOriginalKeyState(acct, { rpcUrl: "http://rpc.invalid", fetchImpl: rpcAnswer("0x") }) === "original" && rpcAnswer.last.method === "eth_getCode" && rpcAnswer.last.params[0] === acct,
    "T: an account with no code keeps its original key (one eth_getCode for that account)");
  ok(await tempoOriginalKeyState(acct, { rpcUrl: "http://rpc.invalid", fetchImpl: rpcAnswer("0xef") }) === "retired" && await tempoOriginalKeyState(acct, { rpcUrl: "http://rpc.invalid", fetchImpl: rpcAnswer("0xEF") }) === "retired",
    "T: an account whose code is the marker has a retired original key");
  ok(await tempoOriginalKeyState(acct, { rpcUrl: "http://rpc.invalid", fetchImpl: rpcAnswer(`0xef0100${"11".repeat(20)}`) }) === "original",
    "T: an EIP-7702 delegation (0xef0100 + address) is not the marker: its key still signs");
  const unread = [rpcAnswer(null, { error: { code: -32000, message: "down" } }), rpcAnswer("0x", { status: 502 }), rpcAnswer("0xzz"), rpcAnswer(7), async () => { throw new Error("ECONNRESET"); }];
  const states = [];
  for (const f of unread) states.push(await tempoOriginalKeyState(acct, { rpcUrl: "http://rpc.invalid", fetchImpl: f }));
  states.push(await tempoOriginalKeyState("not-an-address", { rpcUrl: "http://rpc.invalid", fetchImpl: rpcAnswer("0x") }));
  ok(states.every((x) => x === "unreadable"), `T: an RPC error, a non-200, a malformed answer, a throw and a bad address read as unreadable (${states.join(", ")})`);

  // The cached verifier: original -> the account, retired -> null,
  // unreadable -> unavailable (not remembered).
  let answer = "original"; let reads = 0;
  const v = createOriginalKeyVerifier({ check: async () => { reads++; return answer; }, ttlMs: 60_000, negativeTtlMs: 60_000 });
  ok(await v(acct) === acct && await v(acct.toUpperCase().replace("0X", "0x")) === acct && reads === 1, `T: an original key verifies the account, and the answer is cached (${reads} read)`);
  answer = "retired";
  const v2 = createOriginalKeyVerifier({ check: async () => answer });
  ok(await v2(acct) === null, "T: a retired original key verifies nothing");
  answer = "unreadable";
  const v3 = createOriginalKeyVerifier({ check: async () => answer });
  ok(await v3(acct) === KEYCHAIN_UNAVAILABLE, "T: an unreadable account is unavailable, not a verdict");
  answer = "original";
  ok(await v3(acct) === acct, "T: ...and is read again next time (not remembered)");

  // The gate, with injected reads.
  const seen = { validate: 0, own: [] };
  let ownAnswer = async (a) => a;
  let keychainAnswer = async () => null;
  const app = express();
  app.use(createTempoGate({
    secretKey: SECRET, realm: REALM, priceFor,
    validate: async () => { seen.validate++; return { ok: true, validation: {} }; },
    broadcast: async () => ({ ok: true, receipt: { method: "tempo", status: "success", reference: "0x0t", timestamp: new Date().toISOString() } }),
    verifyKeychainSender: async (kc, o) => keychainAnswer(kc, o),
    verifyOriginalKey: async (a, o) => { seen.own.push(a); return ownAnswer(a, o); },
    pushSender: async () => null,
  }));
  app.use(paywallStub);
  const handler = (req, res) => res.json({ sender: req.mppTempoSender ?? null, pull: req.mppTempoPull?.sender ?? null, pullLedger: req.mppTempoPull?.ledger ?? null });
  app.get("/spend", handler);
  app.get("/plain", handler);
  const { server, url } = await listen(app);
  const get = async (path, raw) => { const r = await fetch(`${url}${path}`, { headers: { Authorization: credential(raw) } }); return { status: r.status, retryAfter: r.headers.get("retry-after"), body: await r.json().catch(() => ({})) }; };
  try {
    let r = await get("/spend", TX_PLAIN);
    ok(r.status === 200 && r.body.sender === acct && seen.own.at(-1) === acct, `T: an own-key sender whose key is not retired is verified after one read of that account (${JSON.stringify(r.body)})`);
    ownAnswer = async () => null;
    let v0 = seen.validate;
    r = await get("/spend", TX_PLAIN);
    ok(r.status === 402 && r.body.details?.reason === "sender-unverified" && r.body.details?.charged === false && seen.validate === v0,
      `T: a retired original key is refused on a spending route before validate, uncharged (${r.status}, ${r.body.details?.reason})`);
    v0 = seen.validate;
    r = await get("/plain", TX_PLAIN);
    ok(r.status === 402 && r.body.details?.reason === "original-key-retired" && r.body.details?.charged === false && seen.validate === v0 + 1,
      `T: ...and on an ordinary route after validate, before any claim, as original-key-retired (${r.status}, ${r.body.details?.reason})`);
    ownAnswer = async () => KEYCHAIN_UNAVAILABLE;
    r = await get("/spend", TX_PLAIN);
    ok(r.status === 503 && Number(r.retryAfter) > 0 && r.body.details?.charged === false, `T: unreadable: a spending route answers 503 with Retry-After, uncharged (${r.status})`);
    r = await get("/plain", TX_PLAIN);
    ok(r.status === 200 && r.body.sender === null && r.body.pullLedger === "unverified", `T: unreadable: an ordinary route serves it with no verified sender, booked as unverified (${JSON.stringify(r.body)})`);
    ownAnswer = async () => new Promise(() => {});
    const t0 = Date.now();
    r = await get("/plain", TX_PLAIN);
    ok(r.status === 200 && r.body.sender === null && Date.now() - t0 < 6000, `T: a read that never answers is bounded and leaves the sender unverified (${Date.now() - t0} ms)`);
    // A keychain envelope signed by an access key: no original-key read (the
    // key is checked on chain); its first use with the account's inline
    // authorization needs both reads to vouch.
    ownAnswer = async (a) => a;
    keychainAnswer = async (kc) => kc.account;
    const before = seen.own.length;
    r = await get("/spend", TX_AGENT);
    ok(r.status === 200 && r.body.sender === lc(root.address) && seen.own.length === before, `T: an access-key credential is verified by the keychain read alone (${JSON.stringify(r.body)})`);
    r = await get("/spend", TX_FIRST_USE);
    ok(r.status === 200 && r.body.sender === lc(root.address) && seen.own.at(-1) === lc(root.address), "T: a first-use authorization signed by a key that is not retired is verified (both reads)");
    ownAnswer = async () => null;
    r = await get("/spend", TX_FIRST_USE);
    ok(r.status === 402 && r.body.details?.reason === "sender-unverified" && r.body.details?.charged === false, `T: a first-use authorization signed by a retired original key is refused (${r.status}, ${r.body.details?.reason})`);
    ownAnswer = async () => KEYCHAIN_UNAVAILABLE;
    r = await get("/spend", TX_FIRST_USE);
    ok(r.status === 503 && r.body.details?.charged === false, `T: ...and answered 503 when the account could not be read (${r.status})`);
  } finally {
    server.close();
  }
  // Wired in production: server.js hands the gate the cached read.
  ok(/const tempoGate = createTempoGate\(\{[\s\S]{0,600}verifyOriginalKey: verifyTempoOriginalKey/.test(serverSource()), "T: server.js gives the Tempo gate verifyOriginalKey: verifyTempoOriginalKey");
}

// ---------------------------------------------------------------------------
// D. The real server.
// ---------------------------------------------------------------------------
{
  // The origin the server is told it is served at (BASE_URL): its host is the
  // realm a credential names. The requests go to the port the server bound.
  const SITE_HOST = "tempo-sender.test";
  const REAL_SECRET = "tempo-sender-server-secret";
  const facilitator = createServer((req, res) => {
    if (req.url === "/supported") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} })); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
  const FAC_PORT = facilitator.address().port;
  const relayHits = [];
  const relay = createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; });
    req.on("end", () => { relayHits.push(req.url); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ success: false, error: { code: "invalid_payment", message: "stub relay" } })); });
  });
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
  const rpcCalls = [];
  const p256AgentKeyAddress = lc(p256Agent.accessKeyAddress);
  const revokedAgent = freshAgent();
  const expiredRecordAgent = freshAgent();
  const TX_FIRST_USE_REVOKED = await firstUse(revokedAgent, await root.signKeyAuthorization(revokedAgent, { chainId: 4217, expiry: EXPIRY_S }));
  const TX_FIRST_USE_EXPIRED_RECORD = await firstUse(expiredRecordAgent, await root.signKeyAuthorization(expiredRecordAgent, { chainId: 4217, expiry: EXPIRY_S }));
  const rpcKeys = new Map([
    [`${lc(root.address)}:${agentKeyAddress}`, activeRec(agentKeyAddress)], [`${lc(root.address)}:${p256AgentKeyAddress}`, activeRec(p256AgentKeyAddress, { signatureType: 1 })],
    [`${lc(root.address)}:${lc(revokedAgent.accessKeyAddress)}`, activeRec(lc(revokedAgent.accessKeyAddress), { isRevoked: true })],
    [`${lc(root.address)}:${lc(expiredRecordAgent.accessKeyAddress)}`, activeRec(lc(expiredRecordAgent.accessKeyAddress), { expiry: BigInt(NOW_S - 10) })],
  ]);
  const rpcCodes = new Map();
  const rpcHandle = keychainRpc(rpcKeys, rpcCalls, rpcCodes);
  const rpc = createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; });
    req.on("end", () => { let out; try { out = rpcHandle(JSON.parse(b)); } catch { out = { jsonrpc: "2.0", id: 1, error: { message: "bad" } }; } res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(out)); });
  });
  await new Promise((r) => rpc.listen(0, "127.0.0.1", r));

  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  // Ready is the health poll below, so the helper waits for the listening line only.
  const srv = await bootServer({
    stores: "tempo-sender", readyPath: null,
    env: {
      BASE_URL: `http://${SITE_HOST}`, FREE_MODE: "", WALLET_ADDRESS: TREASURY, NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, MPP_SECRET_KEY: REAL_SECRET, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base",
      TEMPO_API_KEY: "test-tempo-key", TEMPO_RECIPIENT_ADDRESS: TREASURY, TEMPO_CURRENCY: CURRENCY,
      TEMPO_API_BASE_URL: `http://127.0.0.1:${relay.address().port}`, TEMPO_RPC_URL: `http://127.0.0.1:${rpc.address().port}`,
      X402_INDEX_CRAWL: "off", MPP_LEADERBOARD: "off", MPP_INDEX_CRAWL: "off",
    },
  });
  const proc = srv.child;
  const B = srv.url;
  // Keep the server's last lines: printed if an assertion below fails.
  const serverLog = [];
  const keep = (b) => { for (const line of String(b).split("\n")) if (line.trim()) { serverLog.push(line); if (serverLog.length > 60) serverLog.shift(); } };
  keep(srv.log());
  proc.stdout.on("data", keep);
  proc.stderr.on("data", keep);
  process.on("exit", (code) => { if (code) console.error(`--- server log (last ${serverLog.length} lines) ---\n${serverLog.join("\n")}`); try { proc.kill("SIGKILL"); } catch { /* gone */ } });
  try {
    let healthy = false;
    await waitUntil(async () => { try { healthy = (await fetch(`${B}/health`)).ok; } catch { /* booting */ } return healthy; }, { deadlineMs: 120_000, stepMs: 500 });
    ok(healthy, "D: the server booted inside the 120 s deadline");
    const realm = SITE_HOST;
    const cred = (raw, amount = "10000") => credential(raw, { amount, realm, secretKey: REAL_SECRET });
    const post = async (path, raw, amount, body) => {
      const r = await fetch(`${B}${path}`, { method: "POST", headers: { "content-type": "application/json", Authorization: cred(raw, amount) }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const exec = { slug: "hash", params: { text: "agent402" } };

    let h0 = relayHits.length;
    let r = await post("/api/route/execute", TX_FORGED_KEYCHAIN, "10000", exec);
    ok(r.status === 402 && relayHits.length === h0 && r.body.details?.reason === "sender-unverified" && r.body.details?.charged === false,
      `D: route-execute refuses a keychain credential naming someone else's account before any relay call (status ${r.status}, relay +${relayHits.length - h0}, ${r.body.details?.reason})`);
    ok(rpcCalls.includes("eth_call"), "D: ...after asking the chain about that access key (the stubbed RPC was read)");
    for (const [name, raw] of [["a multisig envelope", TX_MULTISIG], ["a fee-payer-slot sender", TX_FEE_SLOT_VICTIM], ["a registered p256 access key's public key without its signature (the RPC reports that key active)", TX_KEYCHAIN_FORGED_P256]]) {
      h0 = relayHits.length;
      r = await post("/api/route/execute", raw, "10000", exec);
      ok(r.status === 402 && relayHits.length === h0 && r.body.details?.reason === "sender-unverified", `D: route-execute refuses ${name} before any relay call (relay +${relayHits.length - h0})`);
    }
    h0 = relayHits.length;
    r = await post("/api/route/execute-max", TX_FORGED_KEYCHAIN, "550000", exec);
    ok(r.status === 402 && relayHits.length === h0 && r.body.details?.reason === "sender-unverified", `D: every route-execute tier refuses it (the max tier; relay +${relayHits.length - h0})`);
    for (const raw of [TX_FORGED_KEYCHAIN, TX_PLAIN]) {
      h0 = relayHits.length;
      r = await post("/api/seller-payability", raw, "100000", { url: "https://seller.example/api/x" });
      ok(r.status === 402 && relayHits.length === h0 && /method-unsupported|verification-failed/.test(r.body.type || ""), `D: seller-payability refuses a Tempo pull credential before any relay call (relay +${relayHits.length - h0}, ${r.body.type})`);
    }
    // Controls: a proven sender reaches the relay (which the stub refuses).
    h0 = relayHits.length;
    r = await post("/api/route/execute", TX_PLAIN, "10000", exec);
    ok(relayHits.length === h0 + 1 && r.body.details?.reason !== "sender-unverified", `D: control - a plain-key credential on route-execute reaches the relay (relay +${relayHits.length - h0})`);
    h0 = relayHits.length;
    r = await post("/api/route/execute", TX_AGENT, "10000", exec);
    ok(relayHits.length === h0 + 1 && r.body.details?.reason !== "sender-unverified", `D: control - an access-key credential the chain reports active reaches the relay (relay +${relayHits.length - h0})`);
    h0 = relayHits.length;
    r = await post("/api/route/execute", TX_P256_AGENT, "10000", exec);
    ok(relayHits.length === h0 + 1 && r.body.details?.reason !== "sender-unverified", `D: control - a genuine p256 access-key credential the chain reports active reaches the relay (relay +${relayHits.length - h0})`);
    // First use of a new access key (the stubbed RPC holds no record of it).
    for (const [name, raw, tier, amount] of [["route-execute", TX_FIRST_USE, "/api/route/execute", "10000"], ["the max tier, p256 root", TX_FIRST_USE_P256_ROOT, "/api/route/execute-max", "550000"], ["a webAuthn access key", TX_FIRST_USE_WEBAUTHN_KEY, "/api/route/execute", "10000"]]) {
      h0 = relayHits.length;
      r = await post(tier, raw, amount, exec);
      ok(relayHits.length === h0 + 1 && r.body.details?.reason !== "sender-unverified", `D: an access key on its first use, carrying the account's authorization, reaches the relay on ${name} (relay +${relayHits.length - h0})`);
    }
    for (const [name, raw] of [["an authorization signed by someone else's root", TX_FIRST_USE_FORGED], ["a key the chain reports revoked", TX_FIRST_USE_REVOKED], ["a key the chain reports expired", TX_FIRST_USE_EXPIRED_RECORD], ["an authorization for another chain", TX_FIRST_USE_OTHER_CHAIN]]) {
      h0 = relayHits.length;
      r = await post("/api/route/execute", raw, "10000", exec);
      ok(r.status === 402 && relayHits.length === h0 && r.body.details?.reason === "sender-unverified", `D: a first-use credential with ${name} is refused before any relay call (relay +${relayHits.length - h0})`);
    }
    // Once a transaction carrying the authorization lands, the key is on chain
    // and the buyer's next credential carries no authorization: served, even
    // though the server remembered the key as absent a moment ago.
    rpcKeys.set(`${lc(root.address)}:${lc(newAgent.accessKeyAddress)}`, activeRec(lc(newAgent.accessKeyAddress)));
    h0 = relayHits.length;
    r = await post("/api/route/execute", await signWith(newAgent), "10000", exec);
    ok(relayHits.length === h0 + 1 && r.body.details?.reason !== "sender-unverified", `D: after the key lands, the same key without the authorization reaches the relay at once (relay +${relayHits.length - h0})`);
    ok(rpcCalls.includes("eth_getCode"), "D: a plain-key credential's account code was read (the T14 original-key check)");
    // T14: an account that moved to configurable signers (code 0xef): its
    // original key's signature still recovers to it, and route-execute
    // refuses it. (A fresh account: the server caches an account's answer.)
    const migrated = TempoAccount.fromSecp256k1(generatePrivateKey());
    rpcCodes.set(lc(migrated.address), "0xef");
    const otherPlain = TempoAccount.fromSecp256k1(generatePrivateKey());
    h0 = relayHits.length;
    r = await post("/api/route/execute", await signWith(otherPlain), "10000", exec);
    ok(relayHits.length === h0 + 1, `D: control - another plain account (no code) still reaches the relay (relay +${relayHits.length - h0})`);
    h0 = relayHits.length;
    r = await post("/api/route/execute", await signWith(migrated), "10000", exec);
    ok(r.status === 402 && relayHits.length === h0 && r.body.details?.reason === "sender-unverified" && r.body.details?.charged === false,
      `D: route-execute refuses a credential signed by a retired original key before any relay call (status ${r.status}, relay +${relayHits.length - h0})`);
    h0 = relayHits.length;
    const plainRoute = await fetch(`${B}/api/uuid`, { headers: { Authorization: cred(TX_FORGED_KEYCHAIN, "1000") } });
    ok(plainRoute.status === 402 && relayHits.length === h0 + 1, `D: an ordinary route is not refused for the sender: the same forged keychain credential reaches the relay there (relay +${relayHits.length - h0})`);
  } finally {
    proc.kill("SIGKILL");
    facilitator.close(); relay.close(); rpc.close();
  }
}

for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
console.log(`\n${pass} passed, 0 failed`);
process.exit(0);
