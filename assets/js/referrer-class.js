(function () {
  // The AI assistant that linked this page, by the exact host of
  // document.referrer, for the page counters (posthog-loader.js and
  // ga-loader.js read window.a402ReferrerClass). The host list is
  // src/ai-referrers.js's, copied here because this file is served as is;
  // scripts/test-ai-referrers.js holds the two equal. Only the assistant's
  // name is returned, never the address; nothing is stored, and nothing is
  // sent from here: each counter reads it only after consent is granted.
  var HOSTS = {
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
    "phind.com": "phind"
  };
  window.a402ReferrerClass = function () {
    try {
      var ref = document.referrer || "";
      if (!ref) return "";
      var u = new URL(ref);
      if (u.protocol !== "https:" && u.protocol !== "http:") return "";
      var h = u.hostname.toLowerCase().replace(/\.$/, "");
      if (h.indexOf("www.") === 0) h = h.slice(4);
      return Object.prototype.hasOwnProperty.call(HOSTS, h) ? HOSTS[h] : "";
    } catch (e) { return ""; }
  };
})();
