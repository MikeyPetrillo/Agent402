// What each one-product page sells (src/focus-page.js draws it): /ai-chat and
// /images-and-video are written here, /markets in src/markets.js. The list at
// the end is what server.js reads to serve each page's own OpenAPI document.
import { focusPage, focusTools, priceSpan } from "./focus-page.js";
import { MARKETS_PATH, marketsCopy, marketsTools } from "./markets.js";
import { meteredDefaultModel, meteredFromPrice, meteredTimeoutSentence, flatTierRows } from "./metered-lead.js";
import { displayPrice } from "./pages.js";
import { mppOffered } from "./site-org.js";

export const AI_CHAT_PATH = "/ai-chat";
export const IMAGES_VIDEO_PATH = "/images-and-video";

const wires = (mpp) => (mpp ? "x402 or MPP" : "x402");

const CHAT_GROUPS = [
  { id: "metered", h: "Priced per request", slugs: ["v1-chat-metered", "v1-chat-metered-messages", "v1-chat-metered-responses"] },
  { id: "flat", h: "Flat tiers", slugs: flatTierRows().map((r) => r.slug) },
];
export const aiChatTools = (catalog) => focusTools(catalog, CHAT_GROUPS);

export function aiChatCopy(_catalog, { mpp = mppOffered() } = {}) {
  return {
    title: "AI chat API for agents, paid per call | Agent402",
    description: `AI chat API in the OpenAI and Anthropic formats. Metered requests are quoted from their own tokens, from ${meteredFromPrice()}. No API key: pay per call over ${wires(mpp)}.`,
    h1: "AI chat, paid per call",
    lede: "Send a chat request in the OpenAI or Anthropic format and pay for that one request, with no account or API key.",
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
      `Pay over <a href="/what-is-x402">x402</a>${mpp ? ` or <a href="/what-is-mpp">MPP</a>` : ""} from a wallet.`,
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
const CLIPS = [{ slugs: ["v1-videos-clip-lite", "v1-videos-clip", "v1-videos", "image-animate-clip", "image-animate"] }];
export const imagesVideoTools = (catalog) => focusTools(catalog, IMAGE_GROUPS);

export function imagesVideoCopy(catalog, { mpp = mppOffered() } = {}) {
  const image = priceSpan(focusTools(catalog, IMAGE_SLUGS));
  const clip = priceSpan(focusTools(catalog, CLIPS));
  return {
    title: "Image and video API for agents, paid per call | Agent402",
    description: `Make an image from ${image.lo} or a short video from ${clip.lo} with one API call, or edit a picture you have. No API key: pay per call over ${wires(mpp)}.`,
    h1: "Images and video, paid per call",
    lede: "Send a prompt and get back a picture or a short video, with no account or API key.",
  };
}

/** /images-and-video: the image, image edit and clip routes. */
export function imagesVideoPage(baseUrl, catalog, { mpp = mppOffered() } = {}) {
  const image = priceSpan(focusTools(catalog, IMAGE_SLUGS));
  const clip = priceSpan(focusTools(catalog, CLIPS));
  return focusPage(baseUrl, catalog, {
    path: IMAGES_VIDEO_PATH, crumb: "Images and video", ...imagesVideoCopy(catalog, { mpp }),
    notes: [
      `A picture costs ${image.lo} to ${image.hi} and a clip starts at ${clip.lo}. Third-party models draw them (model-backed), and the file comes back inside the JSON answer as base64.`,
      `A clip takes longer than a picture: send the paid call with <code style="white-space:nowrap">Prefer: respond-async</code> for a job link, then poll it free.`,
      `Pay over <a href="/what-is-x402">x402</a>${mpp ? ` or <a href="/what-is-mpp">MPP</a>` : ""} from a wallet.`,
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
