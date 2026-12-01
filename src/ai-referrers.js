// The AI assistants a visit or a call can arrive from, by the exact host of
// the page that linked it (the Referer, or the browser's document.referrer).
//
// One list, two readers: the paid-route funnel's "assistant" referrer class
// (src/funnel-sources.js), and the page counters' referrer class
// (assets/js/referrer-class.js, which carries the same list as a static
// browser file; scripts/test-ai-referrers.js holds the two equal). A host
// matches exactly, or with a leading "www."; a look-alike or a subdomain does
// not. Only the assistant's name leaves the classifier: never the address,
// its path or its query.
export const AI_ASSISTANT_HOSTS = Object.freeze({
  "chatgpt.com": "chatgpt",
  "chat.openai.com": "chatgpt",
  "claude.ai": "claude",
  "perplexity.ai": "perplexity",
  "gemini.google.com": "gemini",
  "bard.google.com": "gemini",
  "copilot.microsoft.com": "copilot",
  "chat.deepseek.com": "deepseek",
  "chat.mistral.ai": "mistral",
  "grok.com": "grok",
  "meta.ai": "meta-ai",
  "poe.com": "poe",
  "you.com": "you",
  "phind.com": "phind",
});

/** The assistant a host belongs to ("chatgpt", "claude", ...), or null. */
export function aiAssistantOfHost(host) {
  if (typeof host !== "string" || !host) return null;
  const h = host.toLowerCase().replace(/\.$/, "");
  const bare = h.startsWith("www.") ? h.slice(4) : h;
  return Object.hasOwn(AI_ASSISTANT_HOSTS, bare) ? AI_ASSISTANT_HOSTS[bare] : null;
}

/** The assistant a referring URL belongs to, or null (an unreadable URL is null). */
export function aiAssistantOfUrl(url) {
  if (typeof url !== "string" || !url) return null;
  try {
    const u = new URL(url.slice(0, 2048));
    return u.protocol === "https:" || u.protocol === "http:" ? aiAssistantOfHost(u.hostname) : null;
  } catch { return null; }
}
