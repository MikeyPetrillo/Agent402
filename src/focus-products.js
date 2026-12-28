// What each one-product page sells (src/focus-page.js draws it): /ai-chat and
// /images-and-video are written here, /markets in src/markets.js. The list at
// the end is what server.js reads to serve each page's own OpenAPI document.
import { focusPage, focusTools, priceSpan } from "./focus-page.js";
import { MARKETS_PATH, marketsCopy, marketsTools } from "./markets.js";
import { meteredDefaultModel, meteredFromPrice, meteredTimeoutSentence, flatTierRows } from "./metered-lead.js";
import { displayPrice } from "./pages.js";
import { mppOffered } from "./site-org.js";
import { payLine, payLineHtml } from "./positioning.js";
import { cardConnect } from "./card-connect-steps.js";
import { creditsConnectorOn } from "./credits-sales.js";
import { PERSON_MCP_NAMES } from "./mcp-flagship.js";

export const AI_CHAT_PATH = "/ai-chat";
export const IMAGES_VIDEO_PATH = "/images-and-video";

const CHAT_GROUPS = [
  { id: "metered", h: "Priced per request", slugs: ["v1-chat-metered", "v1-chat-metered-messages", "v1-chat-metered-responses"] },
  { id: "flat", h: "Flat tiers", slugs: flatTierRows().map((r) => r.slug) },
];
export const aiChatTools = (catalog) => focusTools(catalog, CHAT_GROUPS);

export function aiChatCopy(_catalog, { mpp = mppOffered() } = {}) {
  return {
    title: "AI chat API for agents, paid per call | Agent402",
    description: `AI chat API for agents. Metered requests are quoted from their own tokens, from ${meteredFromPrice()}. ${payLine({ mpp })}`,
    h1: "AI chat, paid per call",
    lede: "Send a chat request in the OpenAI or Anthropic format and pay for that one request.",
  };
}

/** /ai-chat: the metered chat routes on each wire, then the flat tiers. */
export function aiChatPage(baseUrl, catalog, { mpp = mppOffered() } = {}) {
  const flat = flatTierRows();
  const price = (r) => displayPrice(`$${r.price}`);
  const input = { model: meteredDefaultModel(), messages: [{ role: "user", content: "Summarize x402 in one line" }], max_tokens: 200 };
  return focusPage(baseUrl, catalog, {
    path: AI_CHAT_PATH, crumb: "AI chat", ...aiChatCopy(catalog, { mpp }),
    notes: [
      `A metered request is quoted from its own tokens and your <code>max_tokens</code>, from ${meteredFromPrice()}.${flat.length ? ` A flat tier is one price a call for the models it serves, ${price(flat[0])} to ${price(flat.at(-1))}. A model from another tier is quoted at that tier's price.` : ""} Third-party models answer (model-backed); <a href="/v1/models">/v1/models</a> lists them.`,
      payLineHtml({ mpp }),
    ],
    groups: CHAT_GROUPS, first: "v1-chat-metered", input,
    failure: meteredTimeoutSentence(),
    more: ["/docs/LLM-Gateway", "Gateway docs"],
  });
}

const IMAGE_GROUPS = [
  { id: "make", h: "Make an image", slugs: ["v1-images-fast", "v1-images-pro", "v1-images"] },
  { id: "edit", h: "Edit an image", slugs: ["v1-images-edit", "v1-images-edit-pro"] },
  { id: "video", h: "Make a video", slugs: ["v1-videos-clip-lite", "v1-videos-clip", "v1-videos", "image-animate-clip", "image-animate", "video-join"] },
];
const IMAGE_SLUGS = IMAGE_GROUPS.filter((g) => g.id !== "video");
/** The still-image tools the page lists (scripts/test-mcp-credits-connector.js
 *  runs each one through the credits connector). */
export const IMAGE_PAGE_SLUGS = Object.freeze(IMAGE_SLUGS.flatMap((g) => g.slugs));
const CLIPS = [{ slugs: ["v1-videos-clip-lite", "v1-videos-clip", "v1-videos", "image-animate-clip", "image-animate"] }];
export const imagesVideoTools = (catalog) => focusTools(catalog, IMAGE_GROUPS);

/** While the card path is offered (`connector`) the page's title, heading and
 *  description name it first; `docTitle` and `lede` stay the tools' own words
 *  either way, which is what the page's OpenAPI document prints. */
export function imagesVideoCopy(catalog, { mpp = mppOffered(), connector = creditsConnectorOn() } = {}) {
  const image = priceSpan(focusTools(catalog, IMAGE_SLUGS));
  const clip = priceSpan(focusTools(catalog, CLIPS));
  const own = {
    title: "Image and video API for agents, paid per call | Agent402",
    description: `Make an image from ${image.lo} or a short video from ${clip.lo} with one API call, or edit a picture. ${payLine({ mpp })}`,
    h1: "Images and video, paid per call",
    lede: "Send a prompt and get back a picture or a short video.",
  };
  return connector ? {
    ...own,
    docTitle: own.title,
    title: `Image generation for Claude by MCP, from ${image.lo} | Agent402`,
    description: `Image and video generation for Claude and other AI apps, pictures from ${image.lo}. ${payLine({ mpp })}`,
    h1: "Image and video generation for Claude and other AI apps",
  } : own;
}

/** /images-and-video: the image, image edit and clip routes. */
export function imagesVideoPage(baseUrl, catalog, { mpp = mppOffered(), connector = creditsConnectorOn() } = {}) {
  const image = priceSpan(focusTools(catalog, IMAGE_SLUGS));
  const clip = priceSpan(focusTools(catalog, CLIPS));
  const async = `A clip takes longer than a picture: send the paid call with <code style="white-space:nowrap">Prefer: respond-async</code> for a job link, then poll it free.`;
  if (connector) {
    const copy = imagesVideoCopy(catalog, { mpp, connector });
    const [made] = focusTools(catalog, [{ slugs: ["image-gen"] }]);
    return focusPage(baseUrl, catalog, {
      path: IMAGES_VIDEO_PATH, crumb: "Images and video", ...copy,
      lede: `Add Agent402 to Claude and ask for a picture: the image tools below cost ${image.lo} to ${image.hi} each, paid from credits you buy by card, with no subscription.`,
      notes: [
        `${copy.lede} Third-party models draw them (model-backed). ${made ? `Claude sees the picture tool as <code>${PERSON_MCP_NAMES["image-gen"]}</code>, ${priceSpan([made]).lo} a picture, and can call` : "Claude can call"} each tool below by name. A clip starts at ${clip.lo} and comes back as a link.`,
        payLineHtml({ mpp }),
      ],
      card: cardConnect(baseUrl, { cls: "mk-text" }),
      failure: "A call paid from credits is debited only when it succeeds.",
      callNotes: [`The file comes back inside the JSON answer as base64. ${async}`],
      groups: IMAGE_GROUPS, first: "v1-images-fast",
      more: ["/docs/LLM-Gateway", "Gateway docs"],
    });
  }
  return focusPage(baseUrl, catalog, {
    path: IMAGES_VIDEO_PATH, crumb: "Images and video", ...imagesVideoCopy(catalog, { mpp }),
    notes: [
      `A picture costs ${image.lo} to ${image.hi} and a clip starts at ${clip.lo}. Third-party models draw them (model-backed), and the file comes back inside the JSON answer as base64.`,
      async,
      payLineHtml({ mpp }),
    ],
    groups: IMAGE_GROUPS, first: "v1-images-fast",
    more: ["/docs/LLM-Gateway", "Gateway docs"],
  });
}

/** Every one-product page: its path, its tools and its words. */
export const FOCUS_PRODUCTS = Object.freeze([
  { path: AI_CHAT_PATH, tools: aiChatTools, copy: aiChatCopy },
  { path: IMAGES_VIDEO_PATH, tools: imagesVideoTools, copy: imagesVideoCopy },
  { path: MARKETS_PATH, tools: marketsTools, copy: marketsCopy },
]);
