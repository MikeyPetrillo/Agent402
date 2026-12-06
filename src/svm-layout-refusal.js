// A Solana payment a facilitator refused for the layout of its transaction,
// worded as the exact thing to change.
//
// The exact scheme on Solana verifies the transaction's instructions before it
// simulates anything: the two ComputeBudget instructions first, one
// TransferChecked of the asset to the seller's token account, the facilitator
// (extra.feePayer) as the fee payer and nowhere else. A transaction built
// another way is refused in the facilitator's own words ("Instruction 2 must
// be ComputeBudget SetComputeUnitPrice", "Facilitator account cannot appear in
// a <System> instruction", "no TransferChecked instruction found", "amount 0
// != required 1000", or the x402 reference codes
// invalid_exact_svm_payload_*). Until this module those reached the buyer as
// the generic "sign a fresh authorization exactly matching one entry in
// accepts", which a client building its own transaction cannot act on, and
// the refusal record read them as unclassified.
//
// Pure: reads only the refusal text and the network. Never reads a value out
// of the text except the counts and amounts the fixed patterns name.

export const SVM_LAYOUT_REASON = "svm-transaction-layout";

// The layout, said once, after the specific fix.
export const SVM_LAYOUT_SENTENCE = "The exact scheme on Solana takes a transaction whose instructions are, in order: ComputeBudget SetComputeUnitLimit, ComputeBudget SetComputeUnitPrice, then one TransferChecked (SPL Token or Token-2022, the program that owns accepts.asset) of accepts.amount in base units from the paying wallet's token account to payTo's associated token account for that mint, signed by the paying wallet; the address in extra.feePayer pays the fee and appears in no instruction.";

const TAIL = "Nothing was charged. Build a new transaction on a fresh blockhash and send it; re-sending this one will keep failing.";

// Each kind: the words that name it (the facilitators' and the x402 reference
// codes), and the fix. Read in this order; the first match wins.
const KINDS = [
  {
    kind: "fee-payer",
    test: /facilitator account cannot appear|fee_payer_transferring_funds|fee ?payer (?:is )?(?:transferring|cannot|must not)|missing_fee_payer/i,
    fix: () => "The facilitator's address (extra.feePayer in the accepts entry) appeared in an instruction or was missing as the fee payer: set it as the transaction's fee payer only, and keep it out of every instruction (no System transfer or account creation it funds, and never the transfer's authority).",
  },
  {
    kind: "compute-budget-too-high",
    test: /compute_(?:limit|price)_instruction_too_high|compute unit (?:limit|price) (?:is )?too high|exceeds? (?:the )?(?:max(?:imum)? )?compute/i,
    fix: () => "The ComputeBudget limit or price is above what the facilitator pays for: lower SetComputeUnitLimit and SetComputeUnitPrice (a plain transfer needs a small limit and a low priority fee).",
  },
  {
    kind: "compute-budget",
    test: /SetComputeUnit(?:Limit|Price)|compute_(?:limit|price)_instruction/i,
    fix: () => "The ComputeBudget instructions are missing or out of order: start the transaction with SetComputeUnitLimit, then SetComputeUnitPrice, before the transfer.",
  },
  {
    kind: "instruction-count",
    test: /must contain \d{1,2} to \d{1,2} instructions|instructions_length|instructions_order|unknown_instruction|unexpected instruction/i,
    fix: (text) => {
      const m = /must contain (\d{1,2}) to (\d{1,2}) instructions, found (\d{1,3})/i.exec(text);
      const counted = m ? ` The facilitator takes ${m[1]} to ${m[2]} instructions and this transaction holds ${m[3]}.` : "";
      return `The transaction holds instructions the facilitator does not take, or holds them out of order: send only the ComputeBudget pair and the one transfer.${counted}`;
    },
  },
  {
    kind: "no-transfer",
    test: /no ?TransferChecked|no_transfer_instruction|failed to get token payer|transfer ?checked instruction (?:not found|missing)/i,
    fix: () => "No TransferChecked instruction was found: move the payment with TransferChecked (a plain Transfer, a System transfer of SOL or a transfer made inside another program is not read).",
  },
  {
    kind: "amount",
    test: /amount_mismatch|amount \d{1,30} ?!= ?required \d{1,30}/i,
    fix: (text, { amount } = {}) => {
      const m = /amount (\d{1,30}) ?!= ?required (\d{1,30})/i.exec(text);
      const need = m ? m[2] : /^\d{1,30}$/.test(String(amount ?? "")) ? String(amount) : null;
      const got = m ? ` (it moved ${m[1]})` : "";
      return `The TransferChecked amount does not equal accepts.amount${got}: transfer exactly ${need ? `${need} base units` : "accepts.amount in base units"}.`;
    },
  },
  {
    kind: "mint",
    test: /mint_mismatch|mint mismatch|wrong mint/i,
    fix: () => "The transfer moves another token: transfer the mint named in accepts.asset.",
  },
  {
    kind: "recipient",
    test: /recipient_mismatch|recipient mismatch|destination (?:mismatch|is not)/i,
    fix: () => "The transfer goes to another account: send it to payTo's associated token account for accepts.asset (derived with the token program that owns the mint).",
  },
  {
    kind: "encoding",
    test: /could_not_be_decoded|could not (?:be )?decode|transaction_size_exceeded|excessive_signers|invalid_exact_svm_payload_transaction(?:_v)?\b/i,
    fix: () => "The transaction could not be read as a payment: send base64 of the signed wire bytes (a legacy or v0 message) in payload.transaction, signed by the paying wallet only, with room left for the fee payer's signature.",
  },
];

/**
 * The layout refusal for a Solana verify failure, or null when the text does
 * not name a layout problem (or the network is not Solana). `amount` is the
 * accepts entry's amount in base units, when known.
 */
export function classifySvmLayoutRefusal({ network = "", text = "", amount = null } = {}) {
  if (!/^solana:/.test(typeof network === "string" ? network : "")) return null;
  const t = String(typeof text === "string" ? text : "").slice(0, 2000);
  if (!t) return null;
  for (const k of KINDS) {
    if (k.test.test(t)) {
      return {
        reason: SVM_LAYOUT_REASON,
        retry: "rebuild-payment",
        layout: k.kind,
        hint: `${k.fix(t, { amount })} ${SVM_LAYOUT_SENTENCE} ${TAIL}`,
      };
    }
  }
  return null;
}
