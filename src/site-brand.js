// The name and mark a self-hosted server shows as its own. TRADEMARKS.md asks
// a changed copy to change the name and logo: OPERATOR_SITE_NAME does both. It
// replaces "Agent402" in the header, the footer brand and every page title,
// and a plain mark (a ring on a rounded square) takes the place of the logo in
// the page and in the icon files. The footer line that says the server runs
// the open source Agent402 software stays. With no name set, and always on the
// hosted service, nothing changes.
import { operatorIdentity } from "./operator-identity.js";

const VIEWBOX = "0 0 340 340";
// design-tokens: off-start (an icon file: no CSS engine)
const PLAIN_ART = `<rect width="340" height="340" rx="72" fill="#0B0C0E"/><circle cx="170" cy="170" r="78" fill="none" stroke="#FFFFFF" stroke-width="40"/>`;
// design-tokens: off-end

/** The plain mark as an icon file, `size` by `size`. */
export const plainMarkFile = (size = 512) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${VIEWBOX}">${PLAIN_ART}</svg>`;
/** The plain mark inline, at nav or footer size. */
export const plainMarkInline = (size) => `<svg aria-hidden="true" focusable="false" width="${size}" height="${size}" viewBox="${VIEWBOX}" class="ml-mark">${PLAIN_ART}</svg>`;

/** The name the site goes by when its operator set one, or "". */
export function ownSiteName(who = operatorIdentity()) {
  return who.hosted ? "" : who.siteName;
}

/** A page title with the software's name replaced by the site's own. Reads
 *  text, not HTML: the caller escapes the result. */
export function brandedTitle(title, name = ownSiteName()) {
  if (!name) return title;
  return String(title).replace(/\bAgent402(?:\.[Tt]ools)?(?![\w-])/g, () => name);
}
