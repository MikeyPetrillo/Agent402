// Report delivery page (/r/:sessionId) behavior. External file (CSP: no inline
// script). The session id comes from the #app element's data-session attribute.
// The page markup is one function, doneHtml(record, ctx), which the server
// also runs (src/report-prerender.js, in a VM context with no DOM) to send a
// sample report already drawn; on such a page (#app data-rendered="1") this
// script only wires the buttons.
// On completion it renders a branded, print-ready report plus a data appendix:
// Download PDF (window.print with a print stylesheet), one CSV per structured
// table (financials, insider trades), and the full bundle as JSON. Downloads are
// built client-side from the delivered record (this is our own origin, not a
// sandboxed artifact, so Blob downloads work).
(function (g) {
  var app = g.document ? g.document.getElementById("app") : null;

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  // A data: URI for a delivered image, or "" when its type is not a raster image we generate or its payload is not plain base64.
  function imageDataUri(f) { var t = String((f && f.media_type) || "image/jpeg").toLowerCase(); var b = f && f.b64; if (!/^image\/(?:png|jpeg|webp|gif)$/.test(t) || typeof b !== "string" || !b.length || b.length % 4 !== 0 || !/^[A-Za-z0-9+\/]+={0,2}$/.test(b)) return ""; return "data:" + t + ";base64," + b; }
  function notFound() { return '<div class="status"><h2>Report not found</h2><p><a href="/reports">Start a new report</a></p></div>'; }

  // Per-line inline markdown. Input is ALREADY entity-escaped, so a quote can
  // never break out of an href; each class stops at an escaped quote or angle.
  // Links in a report body may only point at a cited source (host allowlist
  // built from s.sources): a fetched page that instructs the model to plant a
  // link gets plain text instead of an anchor (review 2026-08-28).
  var allowedHosts = null;
  function setAllowedHosts(sources) {
    allowedHosts = {};
    (sources || []).forEach(function (src) { try { allowedHosts[new URL(src.url).host] = true; } catch (e) { /* not a URL */ } });
  }
  // No allowlist (no cited sources, or none set yet) links nothing.
  function linkOk(url) {
    if (!allowedHosts) return false;
    try { return allowedHosts[new URL(url).host] === true; } catch (e) { return false; }
  }
  function inline(l) {
    l = l.replace(/\[(\d+)\]/g, '<span class="cite">[$1]</span>');
    // A run of citations ("[5][6][7]") is one mark: a word joiner keeps it from splitting across lines.
    // A run longer than five is wider than a phone's line: it is one unbroken mark on a wide screen
    // (.cite-run) and on a phone breaks between groups of three (.cite-gap; the last group takes the
    // remainder), never leaving one citation alone on a line.
    l = l.replace(/(?:<span class="cite">\[\d+\]<\/span>)+/g, function (run) {
      var c = run.match(/<span class="cite">\[\d+\]<\/span>/g);
      if (c.length <= 5) return c.join("\u2060");
      var groups = [];
      for (var i = 0; i < c.length; i += 3) groups.push(c.slice(i, i + 3));
      if (groups.length > 1 && groups[groups.length - 1].length < 3) groups[groups.length - 2] = groups[groups.length - 2].concat(groups.pop());
      return '<span class="cite-run">' + groups.map(function (g) { return g.join("\u2060"); }).join('<span class="cite-gap"></span>') + "</span>";
    });
    l = l.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    // [label](https://…) before the bare-URL autolink, or the bare rule would
    // eat the URL out of the parentheses and leave the label stranded.
    // A backslash-escaped "[" or "]" is literal text the escaping layer wrote
    // (src/report-grounding.js markdownText): it never opens a link nor closes
    // a label, and the unescape below writes it back as itself.
    l = l.replace(/(\\?)\[((?:\\.|[^\]\\<>])+)\]\((https?:\/\/[^\s)<>"']+)\)/g, function (m, bs, label, url) {
      if (bs) return m;
      // An address written inside a label is the label's text: the colon as
      // an entity keeps the bare-URL rule below from nesting a link in it.
      label = label.replace(/:\/\//g, "&#58;//");
      return linkOk(url) ? '<a href="' + url + '" target="_blank" rel="noopener">' + label + '</a>' : label + ' (' + url + ')';
    });
    l = l.replace(/(^|[\s(])(https?:\/\/[^\s)<>"']+)/g, function (m, pre, url) { return linkOk(url) ? pre + '<a href="' + url + '" target="_blank" rel="noopener">' + url + '</a>' : pre + url; });
    // A backslash-escaped character (third-party text made inert, as
    // src/token-claims.js markdownText writes it) reads as itself, after the
    // rules above have passed over it; the text is entity-escaped already.
    l = l.replace(/\\(&(?:amp|lt|gt);|[\\`*_\[\]#|~])/g, "$1");
    return l;
  }

  // A markdown pipe table: a header row, a |---|---| separator, then body rows.
  // Everything here is already entity-escaped by the caller.
  function isTableSep(l) { return /^\s*\|?[\s:-]*-[\s|:-]*\|[\s|:-]*$/.test(l) && l.indexOf("|") >= 0; }
  // A backslash-escaped "|" (third-party text, markdownText) is part of its
  // cell, never a cell break; the inline unescape writes it back as itself.
  function tableCells(l) {
    var cells = [], cur = "", t = l.trim();
    for (var k = 0; k < t.length; k++) {
      var ch = t.charAt(k);
      if (ch === "\\" && k + 1 < t.length) { cur += ch + t.charAt(k + 1); k++; continue; }
      if (ch === "|") { cells.push(cur); cur = ""; continue; }
      cur += ch;
    }
    cells.push(cur);
    if (cells.length > 1 && cells[0].trim() === "" && t.charAt(0) === "|") cells.shift();
    if (cells.length > 1 && cells[cells.length - 1].trim() === "" && /(^|[^\\])(\\\\)*\|$/.test(t)) cells.pop();
    return cells.map(function (c) { return c.trim(); });
  }

  function mdToHtml(md) {
    var lines = esc(md).split(/\r?\n/), out = [], inList = false;
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      // Tables first: a header line followed by a separator line. Reports that
      // carry tabular evidence (filings, holders) render as real tables rather
      // than as literal pipe characters.
      if (l.indexOf("|") >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        if (inList) { out.push("</ul>"); inList = false; }
        var head = tableCells(l), rows = [];
        i += 2;
        for (; i < lines.length && lines[i].indexOf("|") >= 0 && lines[i].trim() !== ""; i++) rows.push(tableCells(lines[i]));
        i--;
        out.push('<div class="tablewrap"><table><thead><tr>' + head.map(function (c) { return "<th>" + inline(c) + "</th>"; }).join("") + "</tr></thead><tbody>"
          + rows.map(function (r) { return "<tr>" + r.map(function (c) { return "<td>" + inline(c) + "</td>"; }).join("") + "</tr>"; }).join("")
          + "</tbody></table></div>");
        continue;
      }
      l = inline(l);
      // Text is already entity-escaped here, so a quote can never break out of
      // href; the class also stops at an escaped quote/angle so the link text
      // does not swallow trailing markup.

      // A heading ends an open list: a list holds only list items.
      if (inList && /^#{1,3} /.test(l)) { out.push("</ul>"); inList = false; }
      if (/^### /.test(l)) { out.push("<h3>" + l.slice(4) + "</h3>"); continue; }
      if (/^## /.test(l)) { out.push("<h2>" + l.slice(3) + "</h2>"); continue; }
      if (/^# /.test(l)) { out.push("<h1>" + l.slice(2) + "</h1>"); continue; }
      if (/^\s*[-*] /.test(l)) { if (!inList) { out.push("<ul>"); inList = true; } out.push("<li>" + l.replace(/^\s*[-*] /, "") + "</li>"); continue; }
      if (inList) { out.push("</ul>"); inList = false; }
      if (l.trim() === "") continue;
      // A line of short phrases joined by " · " is a row of items: each phrase of 40 characters or less stays whole.
      if (/ · /.test(l) && !/<[^>]* · /.test(l) && !l.split(" · ").some(function (x) { return x.split(/<[^>]+>/).join(" ").trim().split(/\s+/).length > 8; })) l = l.split(" · ").map(function (x) { return '<span class="ml-item' + (x.split(/<[^>]+>/).join("").trim().length <= 40 ? "" : " ml-item-long") + '">' + x + "</span>"; }).join(" · ");
      out.push("<p>" + l + "</p>");
    }
    if (inList) out.push("</ul>");
    return out.join("\n");
  }

  function productLabel(kind) {
    // Every report KIND ever sold has a row here, with its own product's name
    // (climate and weather: delivered reports of products no longer sold). A
    // kind with no row prints "Report", never another product's name.
    return { dossier: "Company Due-Diligence Dossier", fund: "Fund Portfolio Report (13F)",
      domain: "Domain Security Audit", recall: "FDA Recall Report", contractor: "Federal Contractor Report", insider: "Insider Flow Report (Form 4)",
      filing: "SEC Filing Report", token: "Solana Token Due-Diligence Brief", ipo: "IPO Pipeline Digest", ticker: "Ticker Pack",
      research: "Deep Research Report", linkedin: "LinkedIn Article",
      climate: "Site Climate Risk Report", weather: "Weather Watch" }[kind] || "Report";
  }
  // The label of the product this report was sold as. A sample carries its own
  // label; a product that shares a kind with another (market-brief runs the
  // research kind) is named by its slug, so its page never reads as the other.
  function reportLabel(s) {
    if (s && s.label) return String(s.label);
    var bySlug = { "market-brief": "Market / Competitor Brief" };
    return (s && bySlug[s.slug]) || productLabel(s && s.kind);
  }
  // Lowercase a label for use mid-sentence, leaving acronyms (SEC, FDA) alone.
  function midSentence(label) {
    var t = String(label || "");
    return /^[A-Z][a-z]/.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t;
  }
  function reasonLabel(r) {
    return { welcome: "first report", scheduled: "scheduled re-run", change: "change detected", "tls-expiring": "certificate expiring", filing: "new 13F filing", recall: "new recall activity", "safety-change": "token facts changed", "filing-new": "new SEC filing", digest: "weekly digest", problem: "we could not complete this run" }[r] || r;
  }
  // ctx.locale and ctx.timeZone are set on the server (one fixed reading); a browser uses its own.
  function fmtDate(iso, ctx) {
    try { var d = new Date(iso); if (isNaN(d)) return ""; var o = { year: "numeric", month: "long", day: "numeric" }; if (ctx && ctx.timeZone) o.timeZone = ctx.timeZone; return d.toLocaleDateString(ctx && ctx.locale ? ctx.locale : undefined, o); }
    catch (e) { return ""; }
  }
  // Under the title: the model-written note (its sentence comes from the page,
  // REPORT_MODEL_NOTE in src/report-disclosure.js) for every kind a model
  // writes, then the report's own disclaimer when its kit set one.
  // ctx: { modelNote, codeKinds: [kind], monitors: {kind: monitor}, origin }
  // read from #app's data attributes in a browser, passed in on the server.
  function modelNoteText(s, ctx) {
    var text = (ctx && ctx.modelNote) || "";
    var codeKinds = (ctx && ctx.codeKinds) || [];
    return text && codeKinds.indexOf(String((s && s.kind) || "")) < 0 ? text : "";
  }
  function modelNote(s, ctx) {
    var text = modelNoteText(s, ctx), out = "";
    if (text) out += '<p class="rpt-note" id="model-note">' + esc(text) + "</p>";
    if (s && typeof s.disclaimer === "string" && s.disclaimer.trim()) out += '<p class="rpt-note" id="report-disclaimer">' + esc(s.disclaimer.trim()) + "</p>";
    // The grounding check's sentence (src/report-grounding.js), when a figure
    // in the report could not be traced to the data it was written from.
    if (s && typeof s.groundingNote === "string" && s.groundingNote.trim()) out += '<p class="rpt-note" id="grounding-note">' + esc(s.groundingNote.trim()) + "</p>";
    return out;
  }
  function slugify(s) { return String(s || "report").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "report"; }

  function toCSV(columns, rows) {
    var esc2 = function (v) {
      v = v == null ? "" : String(v);
      // Formula injection: a cell starting with = + - @ (or tab/CR) would execute
      // when the CSV is opened in a spreadsheet; prefix it so it reads as text.
      if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;
      return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    };
    var out = [columns.map(esc2).join(",")];
    for (var i = 0; i < rows.length; i++) out.push(rows[i].map(esc2).join(","));
    return out.join("\r\n");
  }
  function download(filename, text, mime) {
    try {
      var blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url; a.download = filename; document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(url); if (a.parentNode) a.parentNode.removeChild(a); }, 1200);
    } catch (e) { /* download best-effort */ }
  }

  // The retention loop: a buyer who paid once for a report on a target is the
  // natural subscriber for the monitor that watches it. The kind -> monitor
  // map (product key, label, price) is delivered as a data attribute by the
  // server from MONITOR_PRODUCTS - never hardcoded here, so a price change
  // cannot drift. A kind with no monitor (research, dossier) shows nothing, and
  // a report that IS a monitor delivery never offers what the reader already
  // has. Clicking POSTs to the same /api/subscribe the storefront uses.
  function monitorFor(kind, ctx) {
    var map = (ctx && ctx.monitors) || {};
    var m = Object.prototype.hasOwnProperty.call(map, kind) ? map[kind] : null;
    return m && m.product && m.label && m.priceUsd ? m : null;
  }
  function upgradeBlock(s, ctx) {
    if (s.monitor) return "";
    var m = monitorFor(s.kind, ctx);
    var target = String(s.input == null ? "" : s.input).trim();
    if (!m || !target) return "";
    // A short subject (a ticker, a domain) reads inside the sentence; a whole
    // question does not, so it is named as "this question" instead.
    var subject = target.length <= 40 && !/\?\s*$/.test(target) && target.split(/\s+/).length <= 5 ? target : (s.kind === "research" ? "this question" : "this subject");
    return '<div class="upsell no-print" id="upsell" data-product="' + esc(m.product) + '" data-target="' + esc(target) + '">' +
      '<div class="k">Keep it current</div>' +
      "<h3>Watch " + esc(subject) + " and get a fresh brief the moment it changes</h3>" +
      "<p>" + esc(m.label) + ", " + esc(m.priceUsd) + " a month. We re-check it for you on a schedule and email you a new cited report when something moves. Cancel any time, no account needed.</p>" +
      '<div class="row">' +
        '<button class="btn btn-primary" id="up-go">Start monitoring, ' + esc(m.priceUsd) + " a month →</button>" +
        '<a class="btn btn-secondary" href="/monitors?product=' + encodeURIComponent(m.product) + "&amp;target=" + encodeURIComponent(target) + '">See what is included</a>' +
      "</div>" +
      '<div class="err" id="up-err"></div>' +
    "</div>";
  }
  function wireUpgrade() {
    var box = document.getElementById("upsell");
    var btn = document.getElementById("up-go");
    if (!box || !btn) return;
    var errEl = document.getElementById("up-err");
    btn.addEventListener("click", async function () {
      if (errEl) errEl.textContent = "";
      var label = btn.textContent;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>Redirecting to checkout…';
      try {
        var r = await fetch("/api/subscribe", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ product: box.getAttribute("data-product"), target: box.getAttribute("data-target"), source: (window.a402Source && window.a402Source()) || undefined }),
        });
        var j = await r.json();
        if (j && j.url) { window.location = j.url; return; }
        if (errEl) errEl.textContent = (j && j.error) || "Could not start checkout.";
      } catch (e) {
        if (errEl) errEl.textContent = "Network error, please try again.";
      }
      btn.disabled = false; btn.textContent = label;
    });
  }

  function inputNoun(kind) {
    return { dossier: "ticker", insider: "ticker", fund: "fund name or ticker", domain: "domain", research: "question", recall: "drug, food or device", contractor: "company name or UEI", filing: "ticker", token: "token mint", ticker: "ticker", linkedin: "topic" }[kind] || "subject";
  }
  // Google Analytics key events (assets/js/ga-loader.js defines gtag only
  // where GA is configured and allowed): the product and the kind only, never
  // what the buyer typed. Sent as a beacon so it survives the redirect.
  function ga(ev, props) { try { if (typeof window.gtag === "function") window.gtag("event", ev, Object.assign({ transport_type: "beacon" }, props)); } catch (e) { /* telemetry never blocks a buy */ } }
  function wireSampleBuy(s) {
    var form = document.getElementById("sample-buy");
    if (!form) return;
    form.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var input = (document.getElementById("sample-input").value || "").trim();
      var err = document.getElementById("sample-err");
      if (!input) { err.textContent = "Enter your own " + inputNoun(s.kind) + " first."; return; }
      var btn = form.querySelector("button"); var label = btn.textContent; btn.disabled = true; btn.textContent = "Redirecting to checkout…";
      try { if (window.posthog && window.posthog.capture) window.posthog.capture("report_buy_click", { product: s.product, kind: "sample" }); } catch (e) { /* telemetry never blocks a buy */ }
      ga("report_buy_click", { product: s.product, kind: "sample" });
      try {
        var r = await fetch("/api/buy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product: s.product, input: input, source: (window.a402Source && window.a402Source()) || undefined }) });
        var j = await r.json();
        if (j && j.url) { ga("checkout_started", { product: s.product, kind: "sample" }); window.location = j.url; return; }
        err.textContent = (j && j.error) || "Could not start checkout.";
      } catch (e) { err.textContent = "Network error, please try again."; }
      btn.disabled = false; btn.textContent = label;
    });
  }
  // The letterhead above the body already prints the report's title, and every
  // report body opens with that same title as its own "# " heading, so each
  // page showed it twice. Drop the body's leading heading when it names the
  // same thing (compared on letters and digits only: the stored title is the
  // heading with its dashes and casing normalised). A different heading is
  // content and stays.
  function titleKey(t) { return String(t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""); }
  function withoutLeadingTitle(md, title) {
    var text = String(md || "");
    var m = /^\s*# +([^\n]*)\n?/.exec(text);
    if (!m || !titleKey(title) || titleKey(m[1]) !== titleKey(title)) return text;
    return text.slice(m[0].length);
  }
  // The whole delivered page as markup: no DOM, no network (the server runs it too).
  // The purchase's signed receipt (the buyer's own page only): a compact JWS
  // over the checkout and this report's text, checked at /api/receipts/verify.
  function receiptBlock(s, ctx) {
    if (s.sample === true || s.publicView === true || typeof s.receipt !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s.receipt)) return "";
    var verify = ((ctx && ctx.origin) || "") + "/api/receipts/verify";
    return '<details class="keep-hint no-print" id="purchase-receipt"><summary>Signed receipt for this purchase</summary>' +
      "<p>Signed by Agent402 over the checkout, the amount paid and this report's text. Check it with a POST to " + esc(verify) + ' sending { "receipt", "body": the report text }.</p>' +
      '<code class="break-all receipt-code">' + esc(s.receipt) + "</code></details>";
  }

  // A sample page shows the report's first two sections and keeps the rest,
  // whole, behind one control (opened for printing). A delivered report is
  // never folded.
  function sampleFold(html) {
    var at = -1, n = 0;
    for (var i = html.indexOf("<h2>"); i >= 0; i = html.indexOf("<h2>", i + 4)) { n++; if (n === 3) at = i; }
    if (at < 0) return html;
    return html.slice(0, at) + '<details class="rpt-rest"><summary>Rest of this sample: ' + (n - 2) + " more " + (n - 2 === 1 ? "section" : "sections") + "</summary>\n" + html.slice(at) + "</details>";
  }
  function doneHtml(s, ctx) {
    setAllowedHosts(Array.isArray(s.sources) && s.sources.length ? s.sources : null);
    var tables = Array.isArray(s.tables) ? s.tables : [];
    var sources = Array.isArray(s.sources) ? s.sources : [];
    var images = Array.isArray(s.images) ? s.images : [];

    // A sample or a shared report is a page of its own: it opens with the
    // page head every detail page has (crumb, h1, meta, lede), at the column's
    // left edge, and the document's letterhead keeps its title for paper only.
    // A buyer's own delivery reads as the document it is, title in the card.
    var shown = s.sample === true || s.publicView === true;
    var metaRow = '<div class="rpt-meta">' + String(reportLabel(s)).split(/:\s+/).map(function (x) { return "<span>" + esc(x) + "</span>"; }).join("") + (s.at ? "<span>" + esc(fmtDate(s.at, ctx)) + "</span>" : "") + "</div>";
    // Header / letterhead (prints too).
    var head =
      '<div class="rpt-head">' +
        '<div class="rpt-brand"><span class="n">agent402</span><span class="s">Report</span></div>' +
        (shown ? '<div class="rpt-title rpt-title-print" aria-hidden="true">' + esc(s.title || "Report") + "</div>" : '<h1 class="rpt-title">' + esc(s.title || "Report") + "</h1>") +
        metaRow +
        modelNote(s, ctx) +
      "</div>";

    // Action bar (never printed).
    var dl = tables.map(function (t, i) {
      // Two whole parts ("Download Insider flow:" and "Reported holdings (CSV)"):
      // inline on a wide screen, stacked on a phone, never split mid-label.
      var lab = String(t.label || ""), cut = lab.indexOf(": ");
      var head = cut > 0 ? "Download " + lab.slice(0, cut + 1) : "Download", rest = (cut > 0 ? lab.slice(cut + 2) : lab) + " (CSV)";
      return '<button class="btn btn-secondary dl-csv" data-i="' + i + '"><span' + (cut > 0 ? "" : ' class="dl-verb"') + ">" + esc(head) + "</span> <span>" + esc(rest) + "</span></button>";
    }).join("");
    var included = [];
    if (sources.length) included.push(sources.length + " cited sources");
    if (images.length) included.push(images.reduce(function (n, im) { return n + (im.files ? im.files.length : 0); }, 0) + " image files");
    tables.forEach(function (t) { included.push((t.rows ? t.rows.length : 0) + " " + esc(midSentence(t.label)) + " rows"); });
    var actions =
      '<div class="report-actions no-print">' +
        '<button class="btn btn-primary" id="dl-pdf">Download PDF</button>' +
        dl +
        '<button class="btn btn-secondary" id="dl-json">Download all data (JSON)</button>' +
        '<a class="btn btn-secondary" id="copy-link" href="#">Copy link</a>' +
        (s.sample !== true && s.publicView !== true && s.status === "done" ? '<button class="btn btn-secondary" id="mk-public">' + (s.public === true ? "Make private" : "Make public") + "</button>" : "") +
      "</div>" +
      (s.sample !== true && s.publicView !== true && s.public === true && s.publicId ? '<div class="keep-hint no-print" id="public-note">Public at <a href="/reports/public/' + esc(s.publicId) + '">' + esc(((ctx && ctx.origin) || "") + "/reports/public/" + s.publicId) + "</a>. Anyone with that link can read it and search engines may index it; make it private again any time.</div>" : "") +
      (shown
        ? (s.cutShort === true ? '<div class="keep-hint no-print" id="cut-short-note">This sample\'s text stops mid-sentence: the writing step reached its length limit when this sample was generated.</div>' : "") +
          '<form class="sample-buy no-print" id="sample-buy">' +
            '<input id="sample-input" class="field sample-input" placeholder="Your own ' + esc(inputNoun(s.kind)) + '" aria-label="Your own ' + esc(inputNoun(s.kind)) + '">' +
            '<button class="btn btn-primary" type="submit">Get this report, ' + "$" + esc(String(Math.round(s.priceUsd || 0))) + ' →</button>' +
            '<span id="sample-err" class="sample-err"></span>' +
          "</form>"
        : included.length ? '<div class="keep-hint no-print">Includes ' + included.join(" · ") + ". This page is yours to keep, bookmark it or use the link we emailed you.</div>"
                          : '<div class="keep-hint no-print">This page is yours to keep, bookmark it or use the link we emailed you.</div>');

    // Monitor deliveries carry what triggered them + a manage/cancel link.
    var mon = "";
    if (s.monitor) {
      var ch = Array.isArray(s.monitor.changes) ? s.monitor.changes : [];
      mon = '<div class="keep-hint no-print">' + esc(s.monitor.label || "Monitor") + " · " + esc(s.monitor.target || "") +
        (s.monitor.reason ? " · " + esc(reasonLabel(s.monitor.reason)) : "") +
        (ch.length ? "<ul>" + ch.map(function (c) { return "<li>" + esc(c) + "</li>"; }).join("") + "</ul>" : "") +
        ' Manage or cancel from the link in your email.</div>';
    }
    // Generated images (LinkedIn article): a preview of each slot and one
    // download per size, as real files at the stated pixel dimensions.
    var imgHtml = images.length ? '<div class="rpt-images"><h2>Images</h2>' + images.map(function (im, i) {
      var first = im.files && im.files[0];
      // Only an allowlisted image type with a well-formed base64 payload
      // becomes an img src; anything else gets no preview.
      var uri = first ? imageDataUri(first) : "";
      var prev = uri ? '<img src="' + esc(uri) + '" alt="' + esc(im.alt || "") + '" class="rpt-img-prev">' : "";
      var files = (im.files || []).map(function (f, j) {
        return '<button class="btn btn-secondary dl-img" data-i="' + i + '" data-j="' + j + '">' + esc(f.name) + " " + (Number(f.width) || 0) + "x" + (Number(f.height) || 0) + " (" + Math.round((Number(f.bytes) || 0) / 1024) + " KB)</button>";
      }).join(" ");
      return '<div class="rpt-image"><div class="rpt-meta">' + esc(im.slot || "image") + (im.alt ? " · " + esc(im.alt) : "") + "</div>" + prev + '<div class="report-actions no-print">' + files + "</div></div>";
    }).join("") + "</div>" : "";
    var bodyHtml = mdToHtml(withoutLeadingTitle(s.report, s.title));
    var pageHead = shown
      ? '<header class="page-head"><h1>' + esc(s.title || "Report") + "</h1>" + metaRow +
          '<p class="lede">' + (s.publicView === true ? "A " + esc(midSentence(reportLabel(s))) + ' on "' + esc(s.input) + '" shared by its buyer' : "A real " + esc(midSentence(reportLabel(s))) + ' generated for "' + esc(s.input) + '"') + (s.at ? " on " + esc(fmtDate(s.at, ctx)) : "") + (included.length ? ". Includes " + included.join(" · ") : "") + ". Every report is generated fresh at request time from live sources.</p></header>"
      : "";
    return pageHead + actions + mon + '<div class="report" id="report-body">' + head + (s.sample === true ? sampleFold(bodyHtml) : bodyHtml) + imgHtml + "</div>" + upgradeBlock(s, ctx) + receiptBlock(s, ctx);
  }
  g.a402ReportView = { doneHtml: doneHtml };
  if (!g.document) return;

  var id = app && app.getAttribute("data-session");
  // Monitor reports (/m/:id) are served by a different API but render identically.
  var api = (app && app.getAttribute("data-api")) || "/api/r/";
  if (!id) { if (app) app.innerHTML = notFound(); return; }
  var ctx = { modelNote: app.getAttribute("data-model-note") || "", codeKinds: (app.getAttribute("data-code-kinds") || "").split(","), monitors: {}, origin: location.origin };
  try { ctx.monitors = JSON.parse(app.getAttribute("data-monitors") || "{}") || {}; } catch (e) { /* no monitor offer */ }

  function renderDone(s) {
    app.innerHTML = doneHtml(s, ctx);
    if (window.a402BindWidows) window.a402BindWidows(app);
    wire(s);
    return true;
  }
  // The buttons of a drawn page: downloads, the monitor offer, the sample's buy box, make-public.
  function wire(s) {
    var base = slugify(s.title);
    var tables = Array.isArray(s.tables) ? s.tables : [];
    var sources = Array.isArray(s.sources) ? s.sources : [];
    var images = Array.isArray(s.images) ? s.images : [];
    var imgBtns = app.querySelectorAll(".dl-img");
    for (var k = 0; k < imgBtns.length; k++) {
      imgBtns[k].addEventListener("click", function (e) {
        var im = images[Number(e.currentTarget.getAttribute("data-i"))];
        var f = im && im.files ? im.files[Number(e.currentTarget.getAttribute("data-j"))] : null;
        if (!f) return;
        var bin = atob(f.b64); var bytes = new Uint8Array(bin.length);
        for (var q = 0; q < bin.length; q++) bytes[q] = bin.charCodeAt(q);
        var blob = new Blob([bytes], { type: f.media_type || "image/jpeg" });
        var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = base + "-" + f.name + "-" + f.width + "x" + f.height + ".jpg"; document.body.appendChild(a); a.click(); a.remove();
      });
    }
    wireUpgrade();

    wireSampleBuy(s);
    var mp = document.getElementById("mk-public");
    if (mp) mp.addEventListener("click", async function () {
      mp.disabled = true;
      try {
        var r = await fetch(api + encodeURIComponent(id) + "/public", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ public: s.public !== true }) });
        var j = await r.json();
        if (j && j.status === "done") { s.public = j.public; s.publicId = j.publicId || s.publicId; renderDone(s); return; }
      } catch (e) { /* fall through */ }
      mp.disabled = false;
    });
    var pdf = document.getElementById("dl-pdf");
    // A folded sample prints whole.
    var openRest = function () { var d = app.querySelectorAll("details.rpt-rest"); for (var q = 0; q < d.length; q++) d[q].open = true; };
    window.addEventListener("beforeprint", openRest);
    if (pdf) pdf.addEventListener("click", function () { openRest(); window.print(); });

    var csvBtns = app.querySelectorAll(".dl-csv");
    for (var i = 0; i < csvBtns.length; i++) {
      csvBtns[i].addEventListener("click", function (e) {
        var t = tables[Number(e.currentTarget.getAttribute("data-i"))];
        if (t) download(base + "-" + slugify(t.name || t.label) + ".csv", toCSV(t.columns || [], t.rows || []), "text/csv;charset=utf-8");
      });
    }
    var json = document.getElementById("dl-json");
    if (json) json.addEventListener("click", function () {
      var bundle = { title: s.title, product: reportLabel(s), generatedAt: s.at };
      if (modelNoteText(s, ctx)) bundle.notice = modelNoteText(s, ctx);
      if (typeof s.disclaimer === "string" && s.disclaimer.trim()) bundle.disclaimer = s.disclaimer.trim();
      if (typeof s.groundingNote === "string" && s.groundingNote.trim()) bundle.groundingNote = s.groundingNote.trim();
      bundle.report = s.report; bundle.sources = sources; bundle.tables = tables; bundle.images = images;
      download(base + "-bundle.json", JSON.stringify(bundle, null, 2), "application/json");
    });
    var cl = document.getElementById("copy-link");
    if (cl) cl.addEventListener("click", function (e) {
      e.preventDefault();
      try { navigator.clipboard.writeText(location.href); cl.textContent = "Copied ✓"; setTimeout(function () { cl.textContent = "Copy link"; }, 1500); } catch (x) {}
    });
  }

  function render(s) {
    if (s.status === "done") return renderDone(s);
    if (s.status === "error") { app.innerHTML = '<div class="status"><h2>Something went wrong</h2><p>' + esc(s.error || "We couldn't complete this report.") + '</p><p><a href="/reports">Try another report</a></p></div>'; return true; }
    if (s.status === "unpaid") { app.innerHTML = '<div class="status"><h2>Payment not completed</h2><p>This report hasn\'t been paid for yet. <a href="/reports">Start over</a></p></div>'; return true; }
    // A delayed payment still processing: say so and keep polling (never "start over").
    if (s.status === "processing") { if (!document.getElementById("rv-processing")) app.innerHTML = '<div class="status" id="rv-processing"><h2>Payment processing</h2><p>Your payment is still processing. This page checks again on its own and shows the report once the payment lands; you can also come back to this link later.</p></div>'; return false; }
    if (s.status === "not_found" || s.status === "invalid") { app.innerHTML = notFound(); return true; }
    return false; // generating -> keep polling
  }
  var startedAt = Date.now();
  function tickElapsed() {
    var el = document.getElementById("rv-elapsed");
    if (!el) return;
    var s = Math.round((Date.now() - startedAt) / 1000);
    el.textContent = s < 60 ? "Working for " + s + "s" : "Working for " + Math.floor(s / 60) + "m " + (s % 60) + "s";
  }
  var badReads = 0; // reads in a row that said nothing of the report
  async function poll() {
    try {
      var r = await fetch(api + encodeURIComponent(id));
      var s = await r.json();
      // An error answer to the read itself (the host's edge while the server
      // restarts, or ours) says nothing of the report: it is read again.
      if (r.status >= 400 && s.status === "error") badReads++;
      else { badReads = 0; if (render(s)) return; }
    } catch (e) { badReads++; }
    if (badReads >= 20) { app.innerHTML = '<div class="status"><h2>We can\'t read your report right now</h2><p>Your report is not lost and you do not need to pay again. Reload this page in a few minutes to look again.</p></div>'; return; }
    tickElapsed();
    setTimeout(poll, 3000);
  }
  // A page the server drew (a sample) reads its record once, only to wire the
  // buttons; the markup stays as served.
  if (app.getAttribute("data-rendered") === "1") {
    fetch(api + encodeURIComponent(id)).then(function (r) { return r.json(); }).then(function (s) { if (s && s.status === "done") wire(s); }).catch(function () { /* the page still reads; the buttons wait for a reload */ });
    return;
  }
  poll();
})(this);
