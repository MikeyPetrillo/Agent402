// The tool families whose runs can settle before their upstream work
// (src/settle-first.js). server.js arms a run only for a slug in
// settleFirstSlugs(); scripts/test-copy-absolutes.js reads the same lists, so a
// family added here is checked for the settle-first sentence in its
// descriptions without a second hand-kept list.
import { LLM_GATEWAY_TOOLS } from "./tools/llm-gateway-kit.js";
import { LLM_MESSAGES_TOOLS } from "./tools/llm-messages-kit.js";
import { LLM_GEMINI_TOOLS } from "./tools/llm-gemini-kit.js";
import { LLM_RESPONSES_TOOLS } from "./tools/llm-responses-kit.js";
import { IMAGES_FAST_TOOLS, PARKED_VIDEO_SLUGS } from "./tools/llm-images-fast-kit.js";
import { DUB_TOOLS } from "./tools/dub-kit.js";
import { VIDEO_JOIN_TOOLS } from "./tools/video-join-kit.js";
import { REDACT_CHAT_TOOLS } from "./tools/redact-chat-kit.js";
import { IMAGE_DESCRIBE_TOOLS } from "./tools/image-describe-kit.js";
import { SEARCH_TOOLS } from "./tools/search.js";
import { OFFICIAL_SITE_TOOLS } from "./tools/official-site-kit.js";
import { IMAGE_GEN_TOOLS } from "./tools/image-gen-kit.js";
import { TTS_TOOLS } from "./tools/tts-kit.js";
import { STT_TOOLS } from "./tools/stt-kit.js";
import { JUDGE_TOOLS } from "./tools/judge-kit.js";
import { SECOND_OPINION_TOOLS } from "./tools/second-opinion-kit.js";
import { RESEARCH_DEEP_TOOLS } from "./tools/research-deep-kit.js";
import { DOSSIER_TOOLS } from "./tools/dossier-kit.js";
import { FUND_TOOLS } from "./tools/fund-report-kit.js";
import { DOMAIN_AUDIT_TOOLS } from "./tools/domain-audit-kit.js";
import { TOKEN_RISK_TOOLS } from "./tools/token-risk-kit.js";
import { RECALL_TOOLS } from "./tools/recall-report-kit.js";
import { CONTRACTOR_TOOLS } from "./tools/contractor-report-kit.js";
import { INSIDER_TOOLS } from "./tools/insider-flow-kit.js";
import { TOKEN_BRIEF_TOOLS } from "./tools/token-brief-kit.js";
import { TICKER_PACK_TOOLS } from "./tools/ticker-pack-kit.js";
import { FILING_WATCH_TOOLS } from "./tools/filing-watch-kit.js";
import { LINKEDIN_TOOLS } from "./tools/linkedin-article-kit.js";
import { BATCH_TOOLS_ALL } from "./tools/batch-kit.js";
import { EXPENSIVE_COMPOSITE_SLUGS, OWN_GLOBAL_BOUND_SLUGS } from "./composite-spend-guard.js";
import { packRouteSlugs, packInherits } from "./pack-step-guards.js";

/** Catalog routes with a real upstream cost, each with its own settle point
 *  (official-site settles at search's, before its one web request). */
export const SETTLE_FIRST_CATALOG_TOOLS = [...SEARCH_TOOLS, ...OFFICIAL_SITE_TOOLS, ...IMAGE_GEN_TOOLS, ...TTS_TOOLS, ...STT_TOOLS, ...JUDGE_TOOLS, ...SECOND_OPINION_TOOLS];
/** The report products (EXPENSIVE_COMPOSITE_SLUGS, less a route that bounds
 *  its own spend): every paid model call they make goes through the chat
 *  gateway's settle point (fetchOpenRouter), and an image they draw through the
 *  image tiers' own, so an armed run settles before its first paid call and
 *  after its own checks and free source reads. */
export const SETTLE_FIRST_REPORT_TOOLS = [...RESEARCH_DEEP_TOOLS, ...DOSSIER_TOOLS, ...FUND_TOOLS, ...DOMAIN_AUDIT_TOOLS, ...TOKEN_RISK_TOOLS, ...RECALL_TOOLS, ...CONTRACTOR_TOOLS, ...INSIDER_TOOLS, ...TOKEN_BRIEF_TOOLS, ...TICKER_PACK_TOOLS, ...FILING_WATCH_TOOLS, ...LINKEDIN_TOOLS]
  .filter((t) => EXPENSIVE_COMPOSITE_SLUGS.has(t.slug) && !OWN_GLOBAL_BOUND_SLUGS.has(t.slug));
/** The report products' slugs: server.js runs each of their routes under one
 *  deadline per run (src/report-deadline.js). */
export const REPORT_DEADLINE_SLUGS = new Set(SETTLE_FIRST_REPORT_TOOLS.map((t) => t.slug));
/** The image tiers that share the images handler (not the video routes: their
 *  jobs are parked and resumed across calls), dub, redact-chat and image-describe, behind the chat gateway's settle point,
 *  and video-join, whose voiceover runs the speech tier's handler behind its settle point. */
export const SETTLE_FIRST_SHARED_TOOLS = [...IMAGES_FAST_TOOLS.filter((t) => !PARKED_VIDEO_SLUGS.has(t.slug)), ...DUB_TOOLS, ...REDACT_CHAT_TOOLS, ...IMAGE_DESCRIBE_TOOLS, ...VIDEO_JOIN_TOOLS];
/** The batch tool: its handler settles once its first inputs have answered and the rest clearly fits in its time. */
export const SETTLE_FIRST_BATCH_TOOLS = BATCH_TOOLS_ALL;
/** Every /v1 model wire; server.js serves the enabled subset. */
export const SETTLE_FIRST_GATEWAY_TOOLS = [...LLM_GATEWAY_TOOLS, ...LLM_MESSAGES_TOOLS, ...LLM_GEMINI_TOOLS, ...LLM_RESPONSES_TOOLS];

/** The slugs that may settle first, given the /v1 wires this server serves,
 *  and every skill pack that runs one of them as a step (src/pack-step-guards.js):
 *  a pack runs its steps in process under its own route and payment, so its
 *  route is armed for a wallet the plan names, and the step's own settle point
 *  (reached through the armed request's scope) settles it before the upstream call. */
export function settleFirstSlugs(gatewayToolsEnabled) {
  const slugs = new Set([...gatewayToolsEnabled, ...SETTLE_FIRST_SHARED_TOOLS, ...SETTLE_FIRST_CATALOG_TOOLS, ...SETTLE_FIRST_REPORT_TOOLS, ...SETTLE_FIRST_BATCH_TOOLS].map((t) => t.slug));
  for (const pack of packRouteSlugs()) if (packInherits(pack, (step) => slugs.has(step))) slugs.add(pack);
  return slugs;
}
/** The catalog-consulted routes whose unsettled runs count toward naming a
 *  wallet for settle first and on the budget meter like a /v1 run's
 *  (server.js setSettleFirstRouteReader): every slug that may settle first
 *  (settleFirstSlugs) except the /v1 model wires, whose own consult counts
 *  them. Derived, so a route added to a settle-first list is counted too. */
export function settleFirstCountedSlugs(gatewayToolsEnabled = []) {
  const wires = new Set(SETTLE_FIRST_GATEWAY_TOOLS.map((t) => t.slug));
  return new Set([...settleFirstSlugs(gatewayToolsEnabled)].filter((s) => !wires.has(s)));
}
