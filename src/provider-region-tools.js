// Which tools only an OpenAI or Anthropic model can answer, for
// src/provider-regions.js: each such definition gets `modelsFor(input)` (the
// model ids that can answer that input; null when another company's model can)
// and `modelInstead` (what works in a place that company does not serve).
// A model-backed tool not named here reaches neither company's model, or moves
// to another company's model by itself; scripts/test-provider-regions.js holds
// every model-backed tool to one of the two.
import { TIERS, canonicalModel } from "./tools/llm-gateway-kit.js";
import { STT_TIERS } from "./tools/stt-kit.js";
import { IMAGE_GEN_TOOLS } from "./tools/image-gen-kit.js";
import { EMBED_TOOLS } from "./tools/embed-kit.js";
import { LLM_TOOLS } from "./tools/llm-kit.js";
import { MODERATE_TOOLS } from "./tools/moderate-kit.js";
import { LUNA } from "./tools/judge-kit.js";
import { REPORT_TIERS } from "./report-tiers.js";
import { reportSynthModel } from "./report-synth-model.js";
import { modelBlockedHere } from "./provider-regions.js";

const OPENAI = () => ["openai/"];
const slugs = (tools) => new Set(tools.map((t) => t.slug));
const OPENAI_ONLY = new Map([
  ...[...slugs(LLM_TOOLS)].map((s) => [s, "The v1-chat tool answers in your location with another company's model."]),
  ...[...slugs(IMAGE_GEN_TOOLS)].map((s) => [s, "The v1-images tool makes images in your location with another company's model."]),
  ...[...slugs(EMBED_TOOLS), ...slugs(MODERATE_TOOLS), "v1-embeddings"].map((s) => [s, null]),
]);

// The gateway wires of one tier: v1-chat-pro, v1-chat-pro-messages and so on.
const tierOf = (slug) => { const t = String(slug).replace(/-(?:messages|responses|gemini)$/, ""); return Object.hasOwn(TIERS, t) ? t : null; };
/** The model a gateway call names, or null when the gateway picks it. */
const namedModel = (input) => {
  const m = canonicalModel(typeof input?.model === "string" ? input.model.replace(/^models\//, "") : input?.model);
  return m && m !== "auto" ? [m] : null;
};
const chatInstead = (tier) => () => {
  const named = [tier.defaultModel, ...(tier.defaultsElsewhere || [])].find((m) => m && !modelBlockedHere(m));
  return `Send the call without "model"${named ? `, or name ${named},` : ""} and another company's model answers at this route's price.`;
};
const judgeInstead = "Send it to the judge tool without \"model\" and another company's model answers.";

function needOf(slug) {
  if (OPENAI_ONLY.has(slug)) return { modelsFor: OPENAI, modelInstead: OPENAI_ONLY.get(slug) };
  if (Object.hasOwn(REPORT_TIERS, slug)) return { modelsFor: () => [reportSynthModel()], modelInstead: null };
  const tier = tierOf(slug);
  if (tier) return { modelsFor: namedModel, modelInstead: chatInstead(TIERS[tier]) };
  if (Object.hasOwn(STT_TIERS, slug)) {
    return {
      modelsFor: (i) => (![true, "true"].includes(i?.diarize) && i?.format !== "srt" && String(i?.model || "").trim().toLowerCase().replace(/^openai\//, "") === STT_TIERS[slug].model ? [STT_TIERS[slug].model] : null),
      modelInstead: "Send the call without \"model\" and another company's model transcribes the file at the same price.",
    };
  }
  if (slug === "judge" || slug === "decisions") return { modelsFor: (i) => (String(i?.model) === LUNA ? [LUNA] : null), modelInstead: judgeInstead };
  return null;
}

/** Declare the need on every definition that has one. Returns their slugs. */
export function wireProviderRegions(defs) {
  const wired = [];
  for (const def of defs) {
    const need = needOf(def?.slug);
    if (need) { Object.assign(def, need); wired.push(def.slug); }
  }
  return wired;
}
