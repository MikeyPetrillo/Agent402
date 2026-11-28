// A QR code as inline SVG, drawn on the server from the qrcode package's
// module matrix (no image request, no outside service). The modules are one
// path in --panel on an --on-panel tile: both tokens are fixed across the
// themes, so the code scans the same way in light and dark.
import QRCode from "qrcode";

/**
 * `text` is encoded at error correction level M with a four-module quiet zone.
 * `label` names the image for a screen reader. Returns an <svg> string.
 */
export function qrSvg(text, { label, className = "" } = {}) {
  const { modules } = QRCode.create(String(text), { errorCorrectionLevel: "M" });
  const n = modules.size, q = 4, side = n + q * 2;
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!modules.get(y, x)) continue;
      // Join a run of dark modules on a row into one rectangle.
      let run = 1;
      while (x + run < n && modules.get(y, x + run)) run++;
      d += `M${x + q} ${y + q}h${run}v1h-${run}z`;
      x += run - 1;
    }
  }
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<svg${className ? ` class="${esc(className)}"` : ""} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" role="img" aria-label="${esc(label || "QR code")}" shape-rendering="crispEdges"><rect width="${side}" height="${side}" style="fill:var(--on-panel)"/><path d="${d}" style="fill:var(--panel)"/></svg>`;
}
