// The web app manifest (/manifest.webmanifest): the name, icons and colors a
// browser or a link unfurler reads for the site. Every value is one another
// surface already serves: the icons are the routes the favicon links name,
// and the colors are the light theme's --paper token, read from the
// stylesheet so the two cannot drift.
import { LEDGER_CSS } from "./ledger-chrome.js";
import { ownSiteName } from "./site-brand.js";

export const WEB_MANIFEST_PATH = "/manifest.webmanifest";

/** A design token's value in the default (light) theme: the declaration in
 *  the bare `:root {` block, or null when the stylesheet no longer has it. */
export function lightToken(name, css = LEDGER_CSS) {
  const start = css.indexOf("\n:root {\n");
  if (start < 0) return null;
  const block = css.slice(start, css.indexOf("\n}", start));
  const m = block.match(new RegExp(`\\n\\s*${name}:\\s*([^;]+);`));
  return m ? m[1].trim() : null;
}

export function webManifest() {
  const paper = lightToken("--paper");
  return {
    name: ownSiteName() || "Agent402",
    short_name: ownSiteName() || "Agent402",
    start_url: "/",
    scope: "/",
    display: "browser",
    ...(paper ? { background_color: paper, theme_color: paper } : {}),
    icons: [
      { src: "/favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
      { src: "/logo.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
}
