(function(){
  // Shared self-serve seller registration handler - was duplicated
  // byte-for-byte-ish between sell.js and market-page.js's per-chain pages
  // (CSP hardening, 2026-08-16). The two copies had drifted slightly: only
  // the market-page.js version pluralized "tool"/"tools" correctly, so that
  // behavior now applies everywhere rather than only on chain pages. The
  // trailing "appears on..." sentence differs by page (a chain page names
  // itself, /sell doesn't), so it rides a data-listed-note attribute on
  // #reg-out instead of being baked into the script per page.
  //
  // Extended for the MPP marketplace (2026-08-17) rather than forking a near-
  // duplicate script - the exact anti-pattern the header above already
  // warns about. data-endpoint picks the API (default /api/index/register,
  // the original x402 behavior); the success message reads whichever fields
  // the response actually carries (x402's seller.toolCount vs MPP's
  // seller.verified/categories) instead of assuming one shape.
  var btn = document.getElementById("reg-go");
  if (!btn) return;
  var out = document.getElementById("reg-out");
  var endpoint = btn.getAttribute("data-endpoint") || "/api/index/register";
  btn.addEventListener("click", async function(){
    if (btn.disabled) return;
    btn.disabled = true;
    out.style.color = "var(--muted)";
    out.textContent = "probing…";
    var note = out.getAttribute("data-listed-note") || "Appears on /marketplace and any chain page it advertises.";
    try {
      // Optional probe hint (MPP page only): the priced path the seller's 402
      // lives on. Sent only when the input exists and is non-empty.
      var payload = { origin: document.getElementById("reg-origin").value };
      var pathEl = document.getElementById("reg-path");
      if (pathEl && pathEl.value.trim()) payload.path = pathEl.value.trim();
      // The old host of a move (/sell only).
      var oldEl = document.getElementById("reg-replaces");
      if (oldEl && oldEl.value.trim()) payload.replaces = oldEl.value.trim();
      var r = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      var j = await r.json();
      // Not an answer of ours (the host's edge while the server restarts).
      if (!r.ok && !j.error && !("listed" in j) && !j.queued) throw new Error("answer");
      var s = j.seller || {};
      var name = s.displayName || s.name || j.origin;
      var detail;
      if (typeof s.toolCount === "number") {
        detail = s.toolCount + " tool" + (s.toolCount === 1 ? "" : "s");
      } else if (s.verified != null) {
        detail = "verified" + (Array.isArray(s.categories) && s.categories.length ? " - " + s.categories.join(", ") : "");
      } else {
        detail = "";
      }
      out.style.color = j.listed ? "var(--ok)" : "var(--warn)";
      // A full list: the origin waits in line and is listed automatically
      // when a slot frees up, so this reads as a waiting notice.
      out.textContent = j.listed
        ? ("Listed - " + name + (detail ? " (" + detail + ")" : "") + ". " + note)
        : j.queued
          ? ("Waiting in line" + (typeof j.place === "number" ? " (place " + j.place + (typeof j.waiting === "number" ? " of " + j.waiting : "") + ")" : "") + ". This origin will be read automatically when a slot frees up, and listed if it verifies; there is nothing more to do while it waits.")
          : j.pending ? "Still reading this origin. Open its status page in a minute or two."
          : ("Not listed: " + (j.error || "unknown error"));
      // What a move did to the old listing.
      if (j.listed && j.succession && typeof j.succession.note === "string") {
        var moved = document.createElement("div");
        moved.textContent = j.succession.note;
        out.appendChild(moved);
      }
      // A line the server adds for a listed seller, when it has one.
      if (j.listed && typeof j.notice === "string") {
        var line = document.createElement("div");
        line.textContent = j.notice;
        out.appendChild(line);
      }
    } catch (e) {
      out.style.color = "var(--bad)";
      out.textContent = "No answer came back, so this may or may not be listed yet. Submit it again to see.";
    } finally {
      btn.disabled = false;
    }
  });
})();
