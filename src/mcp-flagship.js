// Flagship MCP surface — the small default tools/list agents see first.
//
// Product intent: Agent402 is a tools and models layer for agents -
// deterministic utilities, a metered model gateway, finished reports. Default MCP exposure is a tight
// flagship set; the long catalog stays callable via find_tool /
// search_tools / call_tool. Keep this list aligned with mcp/index.js
// DEFAULT_CURATED (stdio package cannot import this file when published).
//
// Every flagship reads a source whose terms are cleared for resale
// (src/resale-terms.js) or reads none: PDF to markdown, the US macro series,
// current weather, render, stock-quote, transcribe, memory-*. The web search,
// news and cited-answer tools stay catalog tools (catalog.call), their prior
// MCP names callable as aliases (FORMER_FLAGSHIP_MCP_NAMES), never listed.
// Exactly 8 catalog flagships so hosted tools/list stays ~15 with meta tools
// (Glama's well-scoped band is 3–15).

import { isHostedService, operatorIdentity } from "./operator-identity.js";
import { CREDITS_CONNECTOR_PATH, creditsPayPhrase, creditsPayShort } from "./credits-sales.js";
import { frontDoorLead } from "./front-door-copy.js";
import { leadSentence, SUPPORT_LINE } from "./positioning.js";
import { stockQuoteEnabled } from "./tools/stock-provider.js";

/** The US macro series tool's catalog slug (the agencies' series by FRED ID). */
export const MACRO_SERIES_SLUG = "us-macro-series";

export const FLAGSHIP_SLUGS = [
  "pdf-to-markdown",
  MACRO_SERIES_SLUG,
  "weather-current",
  "render",
  "stock-quote",
  "transcribe",
  "memory-read",
  "memory-write",
  // Listed only where the decide service is configured (absent from the
  // catalog otherwise, and a flagship must be in the catalog to be listed).
  "decide",
  "decide-execute",
];

// Smithery Naming grades DOT notation (domain.action tree), not snake_case —
// stuck-at-98 lesson: "Tool names should form a navigable tree using
// dot-notation (e.g. admin.tools.list)". CallTool still accepts prior snake /
// digit names via MCP_CALL_ALIASES.
export const FLAGSHIP_MCP_NAMES = {
  "pdf-to-markdown": "pdf.markdown",
  // The key is MACRO_SERIES_SLUG, written out (the self-consistency check reads this table as text).
  "us-macro-series": "macro.series",
  "weather-current": "weather.current",
  render: "browser.render",
  "stock-quote": "market.quote",
  transcribe: "audio.transcribe",
  "memory-read": "memory.read",
  "memory-write": "memory.write",
  decide: "decide.plan",
  "decide-execute": "decide.execute",
};

/**
 * Former flagships: catalog tools once listed under these names. Never
 * listed now; a call by the name (or its plain or snake alias) still runs the
 * tool, priced and paid on its own HTTP route, as catalog.call does.
 */
export const FORMER_FLAGSHIP_MCP_NAMES = {
  search: "web.search",
  answer: "web.answer",
  "search-news": "web.news",
};

/**
 * Tools listed to an app signed in to credits only (a person's chat app):
 * things a chat model cannot make itself, named so it sees them without a
 * search. Any caller may call them by name; the price is the tool's own.
 */
export const PERSON_MCP_NAMES = { "image-gen": "image.create", "v1-videos": "video.create", "second-opinion": "second.opinion" };
export const PERSON_TOOL_COPY = {
  "image-gen": "Make a photo, drawing or other picture from a description. Returns the PNG as base64: save it as a file and show it.",
  "v1-videos": "Make a short video clip from a description: 4 seconds and silent unless you set seconds (4 to 10) or audio (true for sound, speech or music the description asks for). Longer clips and sound cost more, per second. The answer is a link where the clip appears, usually in about a minute.",
  "second-opinion": "Use when the person asks for a second opinion, or to ask another AI or the other AIs. Asks several companies' AI models one question and returns one combined answer that says where they disagreed. Not for ordinary questions you can answer yourself. Send the whole question with its context: the models see nothing else.",
};

/** A signed-in app's own account (src/mcp-oauth.js): listed and answered only
 *  under a connector grant, free, read-only. */
export const ACCOUNT_MCP_NAMES = { credits_balance: "credits.balance" };

/** Meta tools listed alongside flagships — dotted canonical names. */
export const META_MCP_NAMES = {
  search_tools: "catalog.search",
  find_tool: "catalog.find",
  call_tool: "catalog.call",
  get_payment_info: "payment.info",
  request_tool: "demand.request",
  describe_server: "server.describe",
  list_top_sellers: "sellers.list",
};

/**
 * CallTool aliases → canonical listed name. Every prior public name stays
 * callable so clients/docs that still say search_web / describe_server keep
 * working after the Smithery dot rename.
 */
export const MCP_CALL_ALIASES = {
  // former flagships (snake → dotted), callable, not listed
  search_web: "web.search",
  answer_question: "web.answer",
  search_news: "web.news",
  // flagships (snake → dotted)
  render_page: "browser.render",
  get_stock_quote: "market.quote",
  transcribe_audio: "audio.transcribe",
  read_memory: "memory.read",
  write_memory: "memory.write",
  // meta (snake / legacy → dotted)
  search_tools: "catalog.search",
  find_tool: "catalog.find",
  call_tool: "catalog.call",
  get_payment_info: "payment.info",
  payment_info: "payment.info",
  request_tool: "demand.request",
  describe_server: "server.describe",
  describe_agent402: "server.describe",
  about_agent402: "server.describe",
  list_top_sellers: "sellers.list",
  list_x402_sellers: "sellers.list",
  top_x402_sellers: "sellers.list",
};

/** Every dotted name a call may use (flagships, former flagships, meta tools, the router). */
const LISTED_DOTTED = new Set([
  ...Object.values(FLAGSHIP_MCP_NAMES),
  ...Object.values(FORMER_FLAGSHIP_MCP_NAMES),
  ...Object.values(PERSON_MCP_NAMES),
  ...Object.values(ACCOUNT_MCP_NAMES),
  ...Object.values(META_MCP_NAMES),
  ...Object.values(MCP_CALL_ALIASES),
  "decide.feedback",
]);

/** The /mcp query value (`?tool_names=underscore`) that lists plain names. */
export const PLAIN_TOOL_NAMES_VALUE = "underscore";

/**
 * A listed name in letters, digits, _ and - only, for a host that refuses a
 * dot in a tool name: the snake form when resolveListedName takes it back to
 * the same tool, else the name as listed.
 */
export function plainToolName(name) {
  if (typeof name !== "string" || !name.includes(".")) return name;
  const plain = name.replace(/\./g, "_");
  return resolveListedName(plain) === name ? plain : name;
}

/**
 * A pattern that finds each of `names` standing as its own token in text: not
 * inside a longer dotted word, a host name or a path (a "/mcp#web.search"
 * listing id). Each name is read as literal text (every metacharacter, the
 * backslash included, escaped); the longest name is tried first.
 */
export function dottedNamesPattern(names) {
  const literal = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?<![A-Za-z0-9_./#-])(${[...names].sort((a, b) => b.length - a.length).map(literal).join("|")})(?!\\.?[A-Za-z0-9_])`,
    "g",
  );
}

const DOTTED_IN_TEXT = dottedNamesPattern(LISTED_DOTTED);

/**
 * Text (or any JSON value's strings) with every listed dotted tool name it
 * names put in its plain spelling (plainToolName), for the answers a
 * plain-names listing (?tool_names=underscore) gives: a host that registered
 * catalog_call is never told to call catalog.call. Object keys are kept.
 */
export function plainToolText(value, depth = 0) {
  if (typeof value === "string") return value.includes(".") ? value.replace(DOTTED_IN_TEXT, (m) => plainToolName(m)) : value;
  if (depth > 32 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => plainToolText(v, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = plainToolText(v, depth + 1);
  return out;
}

/** The listed tools whose own answers are guidance (not a tool's data): their text is renamed in a plain listing. */
export const GUIDANCE_TOOL_NAMES = new Set([...Object.values(META_MCP_NAMES), "decide.feedback", "decide.plan"].filter((n) => n !== "catalog.call"));

const proseBlocks = (r) => ({ ...r, content: r.content.map((b) => (b?.type === "text" && typeof b.text === "string" && !/^\s*[{[]/.test(b.text) ? { ...b, text: plainToolText(b.text) } : b)) });
function plainCallResult(req, r) {
  if (!r || typeof r !== "object") return r;
  if (GUIDANCE_TOOL_NAMES.has(resolveListedName(req?.params?.name))) {
    const { _meta, ...rest } = r;
    return { ...plainToolText(rest), ...(_meta !== undefined ? { _meta } : {}) };
  }
  return r.isError && Array.isArray(r.content) ? proseBlocks(r) : r;
}

/**
 * A request handler for a plain-names listing (?tool_names=underscore): every
 * tool is named in its plain spelling everywhere it answers (the listing's
 * names, titles, descriptions and schemas, the prompts, a thrown error's
 * message, and the text of the tools whose answers are guidance). A tool's own
 * data (a catalog.call result, a flagship's answer) is returned as the tool
 * gave it, and a payment offer is never touched: _meta, an error's data and a
 * JSON text block of a refusal (the x402 PaymentRequired a client signs
 * against) stay as built.
 */
export function plainNamesHandler(method, handler) {
  return async (req, ctx) => {
    try {
      const r = await handler(req, ctx);
      return method === "tools/call" ? plainCallResult(req, r) : plainToolText(r);
    } catch (e) {
      if (e && typeof e.message === "string") e.message = plainToolText(e.message);
      throw e;
    }
  };
}

/**
 * Resolve any CallTool name to the canonical listed dotted name: a prior
 * public alias (MCP_CALL_ALIASES), or the snake form of a listed dotted name
 * (catalog_search, catalog_find, payment_info, web_search), which a client
 * that cannot send a dot in a tool name produces. Anything else is returned as
 * given, so a raw catalog slug still reaches the slug lookup.
 */
export function resolveListedName(name) {
  if (!name) return name;
  if (MCP_CALL_ALIASES[name]) return MCP_CALL_ALIASES[name];
  if (typeof name === "string" && name.includes("_") && !name.includes(".")) {
    const dotted = name.replace(/_/g, ".");
    if (LISTED_DOTTED.has(dotted)) return dotted;
  }
  return name;
}

/** Open-world / egress tools — honest annotations for directory clients. */
export const FLAGSHIP_OPEN_WORLD = new Set([
  "pdf-to-markdown", MACRO_SERIES_SLUG, "weather-current", "render", "stock-quote", "transcribe", "decide",
]);

/** Tools that mutate durable state (not read-only). */
export const FLAGSHIP_WRITERS = new Set(["memory-write", "decide-execute"]);

/** initialize.serverInfo description (MCP Implementation.description), with
 *  the wires this server offers: `mpp` is the MPP switch (mppMethodsSummary),
 *  `receipts` is receiptsServed() (the signed-receipt clause), `stock` is the
 *  stock switch (market.quote is listed only with a stock provider). The
 *  published default names no quote flagship. */
// `card`: the pay sentence names the card (src/front-door-copy.js); the
// published copy names it (the stdio package pays from a credits key, and
// MPP takes a card), and the hosted connector passes creditsSalesEnabled().
export function mcpServerDescription({ mpp = true, receipts = true, stock = false, card = true } = {}) {
  return `${frontDoorLead({ card, mpp })} ${leadSentence({ mpp, receipts })} ${SUPPORT_LINE} Flagships: PDF to markdown, US economic series, current weather, browser render, ${stock ? "market data, " : ""}speech-to-text and wallet-keyed memory; the rest via catalog.find. Settle in USDC via ${mpp ? "x402 or MPP (Machine Payments Protocol) on the same 402" : "x402"}, or free via proof-of-work. The applied layer of Agentic Finance. ${isHostedService() ? "Maintained by Havok Holdings LLC." : operatorIdentity().sentence}`;
}
/** The short description (100 characters at most) the MCP Registry entry
 *  (mcp/server.json) and the server card carry. */
export function mcpShortDescription({ mpp = true, card = true } = {}) {
  // Card first while credits are on sale (a served card passes the switch); 100 characters at most.
  return `Agentic Finance: your AI acts on live pages, market data, images and voice, paid ${card ? `by card or ${mpp ? "x402/MPP" : "x402"}` : `over ${mpp ? "x402 and MPP" : "x402"}`}`;
}
/** The published description (both wires), identical to the stdio package's. */
export const MCP_SERVER_DESCRIPTION = mcpServerDescription();

/** initialize.serverInfo.websiteUrl */
export const MCP_SERVER_WEBSITE = "https://agent402.tools";

// ---------------------------------------------------------------------------
// outputSchema (JSON Schema) for every listed tool — Smithery Capability
// Quality grades presence of named-field schemas; bare {type:"object"} does
// not count. Keep in sync with CallTool structuredContent shapes in mcp-http.js
// and the duplicated copy in mcp/output-schemas.js (stdio package).
// ---------------------------------------------------------------------------

const toolHit = {
  type: "object",
  properties: {
    slug: { type: "string", description: "Catalog tool slug (kebab-case)" },
    price: { type: "string", description: "List price, e.g. $0.001" },
    access: { type: "string", description: "free here, or how it is paid: prepaid credits or a wallet" },
    description: { type: "string" },
    covers: { type: "array", items: { type: "string" }, description: "catalog.search: the checks a multi-check tool runs, or a skill pack's steps" },
    inputSchema: { type: "object", description: "JSON Schema for the tool's params", additionalProperties: true },
    name: { type: "string" },
    example: { description: "Worked example input" },
    required: { type: "array", items: { type: "string" } },
    callWith: {
      type: "object",
      description: "Ready-to-run catalog.call invocation",
      properties: {
        name: { type: "string" },
        arguments: { type: "object", additionalProperties: true },
      },
    },
  },
};

// A part of the task no tool here does yet (src/find-scope.js).
const NOT_OFFERED_SCHEMA = {
  type: "array",
  description: "Present when a part of the task is not offered here: the rows answer the rest",
  items: {
    type: "object",
    properties: { aspect: { type: "string" }, note: { type: "string" }, need: { type: "string" }, outsideSellers: { type: "string", description: "The router's search for this part among indexed outside sellers" } },
    additionalProperties: true,
  },
};

const workflowHit = {
  type: "object",
  properties: {
    slug: { type: "string" },
    title: { type: "string" },
    tagline: { type: "string" },
    toolCount: { type: "integer" },
    promptName: { type: "string" },
    price: { type: "string" },
    route: { type: "string" },
    score: { type: "number" },
  },
  additionalProperties: true,
};

/** Meta-tool output schemas keyed by listed MCP name. */
export const META_OUTPUT_SCHEMAS = {
  "catalog.search": {
    type: "object",
    properties: {
      results: { type: "array", items: toolHit, description: "Matching catalog tools" },
      workflows: { type: "array", items: workflowHit, description: "Matching skill-pack workflows" },
      workflowsUsage: { type: "string" },
      hint: { type: "string", description: "Shown when the match is weak, or when a part of the task is not offered - points at demand.request" },
      notOffered: NOT_OFFERED_SCHEMA,
      usage: { type: "string" },
      message: { type: "string", description: "Present when nothing matched" },
    },
    required: ["results"],
  },
  "catalog.find": {
    type: "object",
    properties: {
      task: { type: "string" },
      results: { type: "array", items: toolHit, description: "Ranked matches; top pick first" },
      matches: { type: "array", items: toolHit, description: "Deprecated alias of results on the stdio package: in structuredContent only, for clients that read it; the text carries results once" },
      workflows: { type: "array", items: workflowHit },
      workflowsUsage: { type: "string" },
      relatedSellers: { type: "array", items: { type: "object", additionalProperties: true } },
      plan: { type: "object", additionalProperties: true, description: "Present when the task names several steps: each step ranked by this free search (no model), with an estimated total and the paid decide upgrade" },
      notOffered: NOT_OFFERED_SCHEMA,
      recorded: { type: "boolean", description: "true when this search was kept because nothing matched; false when record: false was sent" },
      privacy: { type: "string", description: "Where what is kept is explained" },
      hint: { type: "string" },
      usage: { type: "string" },
      message: { type: "string" },
    },
    required: ["task"],
  },
  "catalog.call": {
    type: "object",
    description: "Envelope around the invoked catalog tool's native JSON result",
    properties: {
      slug: { type: "string", description: "Catalog slug that ran" },
      result: { description: "Native tool output (shape depends on slug)", additionalProperties: true },
      charge: { type: "string", description: "Present only on a call paid from prepaid credits: what was charged" },
      answerBound: { type: "object", description: "Present only when a free answer was cut to the connector's size ceiling: unit, maxBytes, returned, matched, complete, truncated, cuts (one entry per cut list, string or object: path, kind, returned, matched, complete, truncated), cutsListed (entries in cuts) and cutsTotal (every cut made)", additionalProperties: true },
    },
    required: ["slug", "result"],
  },
  "payment.info": {
    type: "object",
    properties: {
      connector: { type: "string" },
      freeTier: { type: "object", additionalProperties: true },
      pay: { type: "object", additionalProperties: true },
      spendControls: { additionalProperties: true },
      balanceAndHistory: { type: "object", additionalProperties: true },
      emptyWallet: { type: "object", description: "What to do with an empty wallet: state, whoActs, command, wait", additionalProperties: true },
      mppStartHere: { type: "object", description: "MPP start-here routes (slug, method, path, url, price, why)", additionalProperties: true },
      service: { type: "string" },
      mode: { type: "string" },
      wallet: { description: "EVM address when a key is configured" },
      solanaWallet: { description: "Solana address when a key is configured" },
      network: { type: "string" },
      networks: { type: "array", items: { type: "string" } },
      tools: { type: "integer" },
      payableWithCompute: { type: "integer" },
      walletOnly: { type: "integer" },
      workflows: { description: "Skill-pack count or detail object" },
      note: { type: "string" },
      install: { type: "object", additionalProperties: true },
      positioning: { type: "string" },
      ecosystem: { type: "string" },
    },
    additionalProperties: true,
  },
  "demand.request": {
    type: "object",
    properties: {
      ok: { type: "boolean" },
      id: { type: "string" },
      need: { type: "string" },
      clustered: { type: "boolean" },
      recorded: { type: "boolean" },
      privacy: { type: "string", description: "Where what is kept is explained" },
      message: { type: "string" },
    },
    additionalProperties: true,
  },
  // Smithery Naming wants pure [a-z_]+ verb_noun — no digits / brand tokens
  // (describe_agent402 / list_x402_sellers failed the scan). Old names stay
  // CallTool aliases.
  "server.describe": {
    type: "object",
    properties: {
      frontDoor: {
        type: "object",
        properties: {
          firstCall: { type: "string" },
          access: { type: "string" },
          use: { type: "string" },
          guide: { type: "string" },
        },
        additionalProperties: true,
      },
      service: { type: "string" },
      connector: { type: "string" },
      maintainer: { type: "string" },
      startHere: { type: "object", additionalProperties: true },
      install: { type: "object", additionalProperties: true },
      tools: { type: "integer" },
      toolsEvergreen: { type: "string" },
      freeHere: { type: "integer" },
      needPayment: { type: "integer", description: "tools that need payment here: by card (prepaid credits) or from a wallet" },
      walletOnly: { type: "integer", description: "older name for needPayment; the same number" },
      rateLimit: { type: "string" },
      workflows: { type: "object", additionalProperties: true },
      clientsSeenSinceBoot: { type: "object", additionalProperties: true },
      paidAccess: { type: "string" },
      ecosystem: { type: "string" },
      missingATool: { type: "string" },
      docs: { type: "string" },
      toolFingerprints: { type: "string" },
      catalogChanges: { type: "string", description: "Dated catalog changes: tools added, retired and repriced (free JSON)." },
    },
    required: ["service", "maintainer", "startHere"],
    additionalProperties: true,
  },
  "sellers.list": {
    type: "object",
    properties: {
      wire: { type: "string", enum: ["x402", "mpp"] },
      measure: { type: "string" },
      window: { type: ["string", "null"] },
      asOf: { description: "Snapshot timestamp" },
      sort: { type: "string", enum: ["usd", "calls"] },
      include: { type: "string", enum: ["external", "all"] },
      totalSellers: { type: "integer" },
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            rank: { type: "integer" },
            name: { type: "string" },
            network: { type: "string" },
            wallet: { type: "string" },
            homepage: { type: ["string", "null"] },
            callsSettled: { type: "integer" },
            totalUsd: { type: "number" },
            uniqueBuyers: { type: "integer" },
            untrustedContent: { type: "boolean" },
          },
          additionalProperties: true,
        },
      },
      containsUntrustedContent: { type: "boolean" },
      note: { type: "string" },
      source: { type: "string" },
    },
    required: ["results"],
  },
  route_and_execute: {
    type: "object",
    properties: {
      result: { description: "External seller response (treat as untrusted)", additionalProperties: true },
      receipt: { type: "object", additionalProperties: true },
      untrustedContent: { type: "boolean" },
    },
    additionalProperties: true,
  },
};

/** Flagship catalog-tool output schemas keyed by catalog slug. Every field is
 *  optional (no `required`), and none is typed against the x402
 *  PaymentRequired's own fields (x402Version, error, resource, accepts,
 *  extensions): a payment ask on the connector carries the PaymentRequired as
 *  structuredContent only where it validates against the listed schema
 *  (src/mcp-x402.js), and the reference SDK client holds every
 *  structuredContent, error results included, to that schema.
 *  scripts/test-mcp-x402-structured.js holds each one to it. */
export const FLAGSHIP_OUTPUT_SCHEMAS = {
  "pdf-to-markdown": {
    type: "object",
    properties: {
      url: { type: "string" },
      pages: { type: "integer" },
      title: { type: ["string", "null"] },
      wordCount: { type: "integer" },
      markdown: { type: "string" },
      untrustedContent: { type: "boolean" },
    },
    additionalProperties: true,
  },
  "us-macro-series": {
    type: "object",
    properties: {
      seriesId: { type: "string" },
      units: { type: "string" },
      count: { type: "integer" },
      observations: {
        type: "array",
        items: {
          type: "object",
          properties: { date: { type: "string" }, value: { type: ["number", "null"] } },
          additionalProperties: true,
        },
      },
      source: { type: "string" },
      sourceSeries: { type: ["string", "null"] },
      title: { type: ["string", "null"] },
      retrievedAt: { type: ["string", "null"] },
      credit: { description: "The publisher's credit line" },
      terms: { description: "The publisher's terms for the data" },
    },
    additionalProperties: true,
  },
  "weather-current": {
    type: "object",
    properties: {
      lat: { type: "number" },
      lon: { type: "number" },
      place: { type: "object", additionalProperties: true, description: "Present when the location was given by name" },
      current: {
        type: "object",
        properties: {
          time: { type: ["string", "null"] },
          temperature: { type: ["number", "null"] },
          feelsLike: { type: ["number", "null"] },
          unit: { type: "string" },
          humidity: { type: ["number", "null"] },
          precipitation: { type: ["number", "null"] },
          condition: { type: ["string", "null"] },
          windSpeed: { type: ["number", "null"] },
          windUnit: { type: "string" },
        },
        additionalProperties: true,
      },
      source: { type: "string" },
    },
    additionalProperties: true,
  },
  render: {
    type: "object",
    properties: {
      url: { type: "string" },
      title: { type: "string" },
      wordCount: { type: "integer" },
      markdown: { type: "string" },
      rendered: { type: "boolean" },
      untrustedContent: { type: "boolean" },
      expanded: {
        type: "object",
        properties: {
          clicks: { type: "integer" },
          panels: { type: "integer" },
          skipped: { type: "integer" },
          skippedReasons: { type: "object", additionalProperties: { type: "integer" } },
          truncated: { type: "boolean" },
        },
      },
    },
  },
  "stock-quote": {
    type: "object",
    properties: {
      symbol: { type: "string" },
      currency: { type: "string" },
      price: { type: "number" },
      previousClose: { type: "number" },
      changeAbs: { type: "number" },
      changePct: { type: "number" },
      dayHigh: { type: "number" },
      dayLow: { type: "number" },
      // The consolidated market total; null when the answer came from the
      // three-venue fallback dataset (coverage says which).
      volume: { type: ["number", "null"] },
      // Volume across the venues in `venues`: the whole market on the
      // consolidated dataset, three venues on the fallback.
      venueVolume: { type: "number" },
      asOf: { type: "string" },
      dataset: { type: "string" },
      coverage: { type: "string", enum: ["consolidated", "three-venue"] },
      venues: { type: "string" },
      source: { type: "string" },
      note: { type: "string" },
    },
  },
  transcribe: {
    type: "object",
    properties: {
      model: { type: "string" },
      provider: { type: "string" },
      text: { type: "string" },
      language: { type: "string" },
      duration: { type: "number" },
      trimmedToCapSeconds: { type: "number", description: "Present only when the file's length could not be confirmed: the audio was transcribed up to this many seconds (the tier's cap)" },
      durationUnconfirmed: { type: "boolean", description: "Present (true) only with trimmedToCapSeconds: the file's full length was not confirmed" },
      srt: { type: "string", description: "Present only with format \"srt\": the transcript as a SubRip (.srt) subtitle document, cut from the word timestamps" },
    },
  },
  "memory-read": {
    type: "object",
    properties: {
      key: { type: "string" },
      value: { description: "Stored JSON value when reading a key" },
      keys: {
        type: "array",
        description: "Present in list mode (no key)",
        items: { type: "object", additionalProperties: true },
      },
      owner: { type: "string" },
      persistent: { type: "boolean" },
      updated: { type: "number" },
      exp: { description: "Expiry unix seconds or null" },
    },
    additionalProperties: true,
  },
  "memory-write": {
    type: "object",
    properties: {
      key: { type: "string" },
      bytes: { type: "integer" },
      updated: { type: "number" },
      expiresAt: { type: ["number", "null"], description: "Expiry in unix seconds; null when the key does not expire" },
      owner: { type: "string" },
      persistent: { type: "boolean" },
      deleted: { type: "boolean" },
    },
    additionalProperties: true,
  },
};

/**
 * Infer a minimal named-field outputSchema from a discovery.output.example
 * when a hand-written schema is missing. Prefer FLAGSHIP_OUTPUT_SCHEMAS.
 */
export function outputSchemaFromExample(example) {
  if (!example || typeof example !== "object" || Array.isArray(example)) {
    return {
      type: "object",
      properties: { result: { description: "Tool JSON result", additionalProperties: true } },
      additionalProperties: true,
    };
  }
  // Every type written here is a JSON Schema type name: a client compiles
  // the listed outputSchema (the reference SDK does, at tools/list), and one
  // name outside the set ("undefined" from an empty example array, "bigint")
  // makes it refuse the whole listing, not one tool.
  const jsonType = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  const JSON_TYPES = new Set(["string", "number", "boolean", "object", "array", "null"]);
  const properties = {};
  for (const [k, v] of Object.entries(example)) {
    if (v === null) properties[k] = { type: ["string", "number", "boolean", "object", "array", "null"] };
    else if (Array.isArray(v)) {
      const itemType = v.length ? jsonType(v[0]) : null;
      properties[k] = { type: "array", ...(itemType && JSON_TYPES.has(itemType) ? { items: { type: itemType } } : {}) };
    }
    else if (typeof v === "object") properties[k] = { type: "object", additionalProperties: true };
    else if (JSON_TYPES.has(typeof v)) properties[k] = { type: typeof v };
    else properties[k] = { description: "Tool JSON value" };
  }
  return { type: "object", properties, additionalProperties: true };
}

/** Wrap a JSON object as MCP CallToolResult with structuredContent. */
// The text block is the same JSON as structuredContent, written compact (no
// indentation): the MCP spec asks a tool that returns structured content to
// also return the serialized JSON as text, for clients that read only text,
// and the indentation was a quarter of every answer's characters.
export function mcpJsonResult(obj, text = JSON.stringify(obj)) {
  return {
    content: [{ type: "text", text }],
    structuredContent: obj && typeof obj === "object" && !Array.isArray(obj) ? obj : { result: obj },
  };
}

/**
 * Install one-liners agents can copy without leaving the connector.
 * Hosted URL is parameterized; npm / Claude Code / Grok Build notes
 * match docs/ecosystem-listings.md + wiki/MCP-Connector.md.
 */
export const AGENT402_MCP_VERSION = "0.25.4";

/** A listed MCP tool description, at most `max` characters. Hosts truncate or
 *  skip long descriptions, so the listing keeps the first whole sentences; the
 *  full catalog text stays on catalog.find and the tool's page. */
export const TOOL_DESCRIPTION_MAX = 400;
export function clipToolDescription(text, max = TOOL_DESCRIPTION_MAX) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const cut = head.lastIndexOf(". ");
  if (cut > max * 0.5) return head.slice(0, cut + 1);
  const sp = head.lastIndexOf(" ", max - 1);
  return head.slice(0, sp > 0 ? sp : max - 1).replace(/[,;:\-\s]+$/, "") + ".";
}

// ---------------------------------------------------------------------------
// What a listed catalog tool says first: when to reach for it. A model picks a
// tool from its listing, so each listed description leads with one "Use when"
// line, then how it is paid, then what it does. The same lines are served by
// the stdio package and the hosted connector (this block is kept identical in
// mcp/output-schemas.js and src/mcp-flagship.js; mcp/test.js holds both lists
// to it).
export const FLAGSHIP_USE_WHEN = Object.freeze({
  "pdf-to-markdown": "Use when you have a link to a PDF and need its text.",
  "us-macro-series": "Use when you need an official US economic series by its ID (GDP, CPI, jobs, Treasury yields, rates).",
  "weather-current": "Use when you need the current weather in a place.",
  render: "Use when a web page builds its content with JavaScript and a plain fetch returns an empty shell.",
  "stock-quote": "Use when you need a current stock price by ticker.",
  transcribe: "Use when you have a link to an audio file and need its transcript.",
  "memory-read": "Use when you need a value this wallet saved earlier with memory.write.",
  "memory-write": "Use when you need to save a value to read back in a later session.",
  decide: "Use when a job needs several tools in order and you want a priced plan before anything runs. For one tool, use catalog.find (free).",
  "decide-execute": "Use when you hold a decide.plan answer and want Agent402 to run its steps: pass that plan's decisionId.",
});
/** A listed description written for the connector, where the catalog's own
 *  text names an HTTP route a connector user never calls. */
export const FLAGSHIP_LISTING_TEXT = Object.freeze({
  "decide-execute": "Runs a plan from decide.plan (its decisionId), or a free sketch (steps: tool slugs from catalog.find, in order): Agent402's own steps run directly, and outside steps are bought from the seller and resold at Agent402's price. Paid from a wallet on Base only; credits do not pay it. You pay what the run spent, up to the plan's budget.",
});
const USE_WHEN_SENTENCE = /(?:^|[.!?]\s+)(Use when [^.]*\.)/;
/** `s` without its trailing full stops, read once from the end. */
const trimDots = (s) => { let e = s.length; while (e > 0 && s[e - 1] === ".") e--; return s.slice(0, e); };
/** { lead, rest }: the tool's "Use when" line (its own from the table, else
 *  the one its catalog text carries, else one made from its name) and the
 *  catalog text without that sentence. */
export function useWhenOf(slug, description, name = "") {
  const text = String(description ?? "").replace(/\s+/g, " ").trim();
  const m = USE_WHEN_SENTENCE.exec(text);
  const rest = m ? text.replace(m[1], "").replace(/\s+/g, " ").trim() : text;
  const lead = FLAGSHIP_USE_WHEN[slug] || (m ? m[1] : `Use when you need this tool: ${trimDots(String(name || slug))}.`);
  return { lead, rest };
}
/** A listed catalog tool's description: its "Use when" line, how it is paid
 *  (`access`), what it does, then `tail`, held to the listing limit. */
export function listedDescription(slug, access, description, tail = "", name = "") {
  const { lead, rest } = useWhenOf(slug, FLAGSHIP_LISTING_TEXT[slug] ?? description, name);
  return clipToolDescription(`${lead} ${access} ${rest}${tail}`);
}
/** A listed tool's title for a person: the catalog's name for it, else its
 *  slug in words ("unit-convert" reads "Unit convert"). Never the bare slug. */
export function humanTitle(name, slug) {
  const n = String(name ?? "").trim();
  if (n && n !== slug) return n;
  const words = String(slug ?? "").replace(/[-_.]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Agent402 tool";
}
/** True when `text` carries a "Use when" line (the bar every listed tool meets). */
export const hasUseWhen = (text) => /\bUse when \S/.test(String(text ?? ""));

/** The setting that points the npm server at this server: the package calls
 *  the hosted service unless told otherwise, so every install line and config
 *  on a self-hosted copy carries it. Empty on the hosted service. */
export const ownMcpEnv = (baseUrl) => (baseUrl && !isHostedService(baseUrl) ? { AGENT402_URL: baseUrl } : {});

/** The Claude Code line that adds the npm server, with `env` passed as -e
 *  flags (the credits key setup on /start); no env gives claudeCodeNpm. */
export function claudeCodeNpmCommand(env = {}, baseUrl = process.env.BASE_URL) {
  const flags = Object.entries({ ...env, ...ownMcpEnv(baseUrl) }).map(([k, v]) => ` -e ${k}=${v}`).join("");
  return `claude mcp add agent402 -s user${flags} -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}`;
}

/** The same as two commands, for a guide's code block. */
export function afterVersionChangeCommands() {
  return `npx -y agent402-mcp@${AGENT402_MCP_VERSION} --version   # once, before restarting the app\nnpm i -g agent402-mcp@${AGENT402_MCP_VERSION}            # or install it once; the command is then agent402-mcp`;
}

/** What to do after changing the pinned version, in one sentence pair. */
export function afterVersionChangeText() {
  return `After changing the pinned version, run npx -y agent402-mcp@${AGENT402_MCP_VERSION} --version once in a terminal before restarting the app, so its first start is not a download that can run past the app's start-up limit. Or install it once with npm i -g agent402-mcp@${AGENT402_MCP_VERSION} and use agent402-mcp as the command.`;
}

export function mcpInstallHints(baseUrl) {
  const hosted = `${baseUrl}/mcp`;
  const own = ownMcpEnv(baseUrl), copy = Boolean(own.AGENT402_URL);
  const run = `${copy ? `AGENT402_URL=${baseUrl} ` : ""}npx -y agent402-mcp@${AGENT402_MCP_VERSION}`;
  return {
    hostedUrl: hosted,
    claudeCodeHosted: `claude mcp add --transport http -s user agent402 ${hosted}`,
    walletWarning: "Use a new wallet holding only a few dollars of USDC. Never your main wallet.",
    claudeCodeNpm: claudeCodeNpmCommand({}, baseUrl),
    cursorMcpJson: {
      mcpServers: {
        agent402: { url: hosted },
      },
    },
    cursorNpmMcpJson: {
      mcpServers: {
        agent402: {
          command: "npx",
          args: ["-y", `agent402-mcp@${AGENT402_MCP_VERSION}`],
          env: { ...own, AGENT_KEY: "0xYOUR_PRIVATE_KEY" },
        },
      },
    },
    npm: run,
    // A changed pin's first start downloads the package, which can outlast a
    // client's start-up limit: fetching it once beforehand, or installing it
    // globally, means an app start never downloads anything.
    warmCache: `npx -y agent402-mcp@${AGENT402_MCP_VERSION} --version`,
    globalInstall: `npm i -g agent402-mcp@${AGENT402_MCP_VERSION}`,
    afterVersionChange: afterVersionChangeText(),
    // One command: the client configs, a wallet only when asked, a free proof call.
    // Left out on a self-hosted copy: the entries it writes name no server, so
    // they would call the hosted service.
    ...(copy ? {} : { init: `${run} init` }),
    codexHosted: `codex mcp add agent402 --url ${hosted}`,
    codexNpmToml: `[mcp_servers.agent402]\ncommand = "npx"\nargs = ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"]${copy ? `\nenv = { AGENT402_URL = "${baseUrl}" }` : ""}`,
    opencodeJson: { mcp: { agent402: { type: "remote", url: hosted, enabled: true } } },
    opencodeNpmJson: { mcp: { agent402: { type: "local", command: ["npx", "-y", `agent402-mcp@${AGENT402_MCP_VERSION}`], ...(copy ? { environment: own } : {}), enabled: true } } },
    maintainer: isHostedService() ? "Havok Holdings LLC" : operatorIdentity().name || operatorIdentity().sentence,
  };
}

// The terms every call through a connector is made under, one line, in the
// initialize instructions of every mount (the hosted connector and each
// product profile; src/mcp-http.js adds it to a profile's own text).
export function mcpTermsLine(baseUrl) {
  return `Terms: use of this server is subject to the Terms of Service at ${baseUrl}/terms.`;
}

/**
 * MCP initialize.instructions — orientation for clients that never call
 * server.describe. Keep tool names listed-only (dotted Smithery form) (self-consistency).
 */
// `mpp`: a paid call can be settled over MPP on this connector (the loopback);
// `mppOffered`: the MPP switch, which sets the wires the lead sentence names.
/** The instructions an app signed in to credits is given: what this connector
 *  adds to a chat model, and that the balance pays. */
export function signedInInstructions(baseUrl, { has = () => true, balanceTool = false } = {}) {
  return [
    `Agent402, signed in to this account's credits: most paid tools are paid from the balance, under a daily cap, and each answer says what it charged.`,
    [
      has("image-gen") && "make a photo or picture with image.create",
      has("v1-videos") && "make a short video with video.create",
      has("second-opinion") && "get a second opinion from several AI models with second.opinion",
      has("transcribe") && "turn a recording into text with audio.transcribe",
    ].filter(Boolean).reduce((t, x, i) => t + (i ? "; " : "Use it to ") + x, "") + ".",
    "For anything else, catalog.find returns the best tool with its price and inputs, and catalog.call runs it.",
    balanceTool ? `credits.balance reads the balance and today's spend against the daily cap. To add credits, change a cap or disconnect an app: ${baseUrl}/credits/account` : `Balance, caps and connected apps: ${baseUrl}/credits/account`,
    mcpTermsLine(baseUrl),
  ].join("\n");
}

// `cardConnector`: the hosted connector passes creditsConnectorOn() (credits on
// sale and the connector sign-in on), and the instructions then name the card
// path beside the wallet; the stdio package passes nothing.
/** The task table (src/task-table.js) as the connector's lines: a flagship
 *  row by its listed tool name, any other by catalog.call with its slug, each
 *  with the price the HTTP row derived from the catalog. */
export function connectorTaskLines(rows) {
  const out = [];
  for (const r of rows || []) {
    const name = FLAGSHIP_MCP_NAMES[r.slug];
    out.push(`- ${r.task}: ${name || `catalog.call ${r.slug}`} (${r.price})`);
  }
  if (out.length) out.push("- find any other tool: catalog.find (free)");
  return out;
}

/** How the hosted connector's paid tools are paid, in the words of its one
 *  line: the signed-in credits connector first where the server offers it,
 *  then the wires taken in the call, else the npm package's two ways. Kept
 *  word for word in src/mcp-flagship.js and mcp/output-schemas.js. */
function hostedPayWords(baseUrl, { x402 = false, mpp = false, cardConnector = false, creditsKey = true } = {}) {
  const wires = [x402 && "x402", mpp && "MPP"].filter(Boolean).join(" or ");
  const card = cardConnector ? `from prepaid credits, with no wallet, at ${String(baseUrl).replace(/\/$/, "")}/mcp/credits` : "";
  if (wires) return `other tools paid ${card ? `${card}, or ` : ""}in the call over ${wires} from a wallet`;
  if (card) return `other tools paid ${card}, or on the npm package with a credits key or a wallet`;
  return creditsKey ? "other tools run on the npm package, most paid by a credits key and all by a wallet" : "others need a wallet on the npm package";
}

export function mcpInitializeInstructions(baseUrl, { decide = false, mpp = false, x402 = false, mppOffered = true, receipts = true, demand = true, stock = stockQuoteEnabled(), cardConnector = false, card = true, tasks = [], creditsKey = true } = {}) {
  const install = mcpInstallHints(baseUrl);
  const hosted = install.hostedUrl;
  return [
    `${frontDoorLead({ card, mpp: mppOffered })} ${leadSentence({ mpp: mppOffered, receipts })} ${SUPPORT_LINE} Per-call tools and metered models, paid in USDC, or free through proof-of-work for the pure-CPU tools; the applied layer of Agentic Finance.`,
    // market.quote only while a stock provider is active (it is listed then).
    // The task table under the lead (the hosted connector passes it from the
    // catalog; the stdio package keeps its own copy of these lines).
    ...(tasks.length ? ["I need to:", ...connectorTaskLines(tasks)] : []),
    `Flagship tools: pdf.markdown (PDF to markdown), macro.series (US economic series), weather.current (current weather anywhere), browser.render, ${stock ? "market.quote, " : ""}audio.transcribe, memory.read, memory.write.`,
    "Long tail: catalog.search lists tools by keyword, catalog.find returns the best match with its input schema and price, catalog.call runs a tool by slug.",
    // Only where the decide tools are listed: an instruction must never name a
    // tool the connector does not advertise.
    ...(decide ? ["Multi-step jobs: decide.plan returns a call-ready plan (tools, order, fallbacks, inputs); decide.execute runs it. The plan fee is credited toward the run."] : []),
    // demand.request is named only where it is listed (the hosted connector).
    `Also: server.describe (connector details), payment.info (wallet and payment setup)${demand ? ", demand.request (report a missing tool)" : ""}.`,
    `Install (npm package, pinned): ${install.claudeCodeNpm}`,
    `Hosted connector (proof-of-work tools free; ${hostedPayWords(baseUrl, { x402, mpp, cardConnector, creditsKey })}): ${install.claudeCodeHosted}`,
    ...(cardConnector ? [`No wallet? Pay by ${creditsPayShort()}: connect ${String(baseUrl).replace(/\/$/, "")}${CREDITS_CONNECTOR_PATH} instead and sign in with your email; paid calls spend prepaid credits bought by ${creditsPayPhrase()}.`] : []),
    `Grok Build (formerly Cursor) mcp.json: { "mcpServers": { "agent402": { "url": "${hosted}" } } }`,
    `Docs: ${baseUrl}/llms.txt · status ${baseUrl}/status`,
    mcpTermsLine(baseUrl),
  ].join("\n");
}

// Tool input element bound. The SDK's maxToolInputElements option lives on
// McpServer and is checked inside McpServer's own tools/call handler; both
// connectors use the low-level Server with their own CallTool handler, where
// that option is never read. So the same check runs here, with the SDK's
// counting rule (every array element and every own object member, at any
// depth) and its InvalidParams message.
//
// The bound: a JSON element costs at least two bytes ("0,"), so the hosted
// connector's 100kb body parser admits at most 51,200 of them. A bound at that
// figure never refuses a body the parser accepts, and the largest
// handler-capped input (three 10,000-value series) sits well under it. On the
// stdio package, which reads lines with no byte cap, an argument tree past it
// is refused before it is serialized and sent to a server that would 413 it.
export const MCP_MAX_TOOL_INPUT_ELEMENTS = 51_200;

// Counts array elements and object members in `value`, stopping once the
// count passes `max` (so a huge tree costs at most max + 1 steps).
export function toolInputElementCount(value, max = MCP_MAX_TOOL_INPUT_ELEMENTS) {
  let count = 0;
  const stack = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const child of node) {
        if (++count > max) return count;
        if (child !== null && typeof child === "object") stack.push(child);
      }
    } else {
      for (const key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        if (++count > max) return count;
        const child = node[key];
        if (child !== null && typeof child === "object") stack.push(child);
      }
    }
  }
  return count;
}

// The refusal text for an over-bound call, or null when the input is within
// the bound. Same wording as the SDK's McpServer refusal.
export function toolInputBoundRefusal(toolName, args, max = MCP_MAX_TOOL_INPUT_ELEMENTS) {
  if (toolInputElementCount(args, max) <= max) return null;
  return `Invalid arguments for tool ${toolName}: arguments contain more than the maximum of ${max} elements`;
}
