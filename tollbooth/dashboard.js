// A tiny self-contained operator dashboard for the tollbooth, served at
// /__tollbooth by the reverse-proxy CLI. It polls /__tollbooth/stats and shows
// how much of your traffic is bots and what the gate is collecting, the visual
// answer to "I had to upgrade my plan to serve bots I don't monetize."
//
// Visual rhythm mirrors agent402.tools/analytics: stat-card grid, inline-SVG
// rolling sparkline (built client-side from poll deltas, no server changes,
// no third-party chart lib), and a window selector that changes how many
// recent polls feed the sparkline. Pure function (no deps) so it's trivially
// testable.

// The two functions below run in the page (dashboardHtml writes their source
// into its script) and are exported so the tests can call them directly.
// A user-agent is the client's own word: every name is escaped here, on the
// page, whatever the server already removed from it.
export function escapeHtml(value) {
  return String(value).replace(/[&<>"'`=\/]/g, function (ch) { return "&#" + ch.charCodeAt(0) + ";"; });
}

/** The per-agent tables as HTML, from a stats snapshot's `agents` object.
 *  Names are escaped, counts coerced to numbers, row counts bounded. An
 *  unmatched row leads with the product name read from the user-agent, and
 *  shows the text as it was sent (shortened) beneath it. */
export function agentsHtml(agents) {
  var a = agents && typeof agents === "object" ? agents : {};
  var num = function (v) { v = Number(v); return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0; };
  var rowsOf = function (obj) {
    var out = [];
    if (obj && typeof obj === "object") { for (var k in obj) { if (Object.prototype.hasOwnProperty.call(obj, k) && out.length < 600) out.push([k, num(obj[k])]); } }
    return out.sort(function (x, y) { return y[1] - x[1]; });
  };
  var cell = function (r) {
    var name = escapeHtml(String(r[0]).slice(0, 130));
    var detail = r[2] && String(r[2]) !== String(r[0]) ? "<div class=\"detail\">" + escapeHtml(String(r[2]).slice(0, 130)) + "</div>" : "";
    return "<tr><td>" + name + detail + "</td><td class=\"n\">" + r[1] + "</td></tr>";
  };
  var table = function (title, hint, rows, empty) {
    var body = rows.length ? rows.map(cell).join("") : "<tr><td class=\"none\" colspan=\"2\">" + escapeHtml(empty || "none yet") + "</td></tr>";
    return "<div class=\"agentbox\"><h3>" + escapeHtml(title) + "</h3><div class=\"hint\">" + escapeHtml(hint) + "</div><table>" + body + "</table></div>";
  };
  var known = a.known && typeof a.known === "object" ? a.known : {};
  var unmatched = (Array.isArray(a.unmatched) ? a.unmatched.slice(0, 100) : []).map(function (r) {
    var sample = r && r.userAgent;
    return [(r && r.label) || sample, num(r && r.count), sample];
  });
  var other = num(a.unmatchedOther);
  var hidden = a.unmatchedHidden === true;
  // The charged agents by what became of their requests; the parts of a row
  // sum to its total. "Earlier": counted by a version that kept no parts.
  var hint = "by list entry; a request that names no user-agent is charged too";
  var charged = rowsOf(a.charged);
  var split = a.split && typeof a.split === "object" ? a.split : null;
  var first = split && charged.length
    ? "<div class=\"agentbox\"><h3>Listed agents the gate charges</h3><div class=\"hint\">" + escapeHtml(hint + (hidden ? ". Who paid is shown on a private page only." : "")) + "</div>" + partsTable(charged.map(function (r) { return ["", r[0], split[r[0]], r[1]]; }), hidden, false) + "</div>"
    : table("Listed agents the gate charges", hint, charged);
  return first
    + (a.paid && typeof a.paid === "object" ? table("Agents that paid", "payments that settled, by agent", rowsOf(a.paid)) : "")
    + table("Known AI agents left free", "the free list, or a group outside the preset", rowsOf(a.notCharged))
    + table("Search engines (free)", "classic search crawlers, by list entry", rowsOf(known.search))
    + table("Link previews (free)", "a fetch of a shared page, to draw its card", rowsOf(known.preview))
    + table("Monitors (free)", "uptime and performance checks", rowsOf(known.monitor))
    + (hidden
      ? table("Unmatched non-browser user-agents", other + " requests from clients no list names. Their user-agent text is shown only on a private page: set TOLLBOOTH_ADMIN_TOKEN and sign in.", [], "not shown on a public page")
      : table("Unmatched non-browser user-agents", "top " + num(a.topN) + " by product name; beneath each, the text as the client sent it (shortened)" + (other ? "; " + other + " more requests from others" : ""), unmatched));
}

/** Rows of [day, name, { part: count }, total] as a table with a column for
 *  each part. `total` undefined: the sum of the parts. */
export function partsTable(rows, hidden, withDay) {
  var num = function (v) { v = Number(v); return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0; };
  var cols = [["watched", "Watched"], ["asked", "Told to pay"], ["solved", "Solved proof-of-work"], ["paid", "Paid, got the page"], ["notServed", "Sent a payment, no page"], ["freeFile", "Read a free file"], ["free", "Free agent"]];
  var used = cols.filter(function (c) { return !(hidden && (c[0] === "paid" || c[0] === "notServed")) && rows.some(function (r) { return r[2] && num(r[2][c[0]]) > 0; }); });
  var rest = false;
  var body = rows.slice(0, 700).map(function (r) {
    var p = r[2] && typeof r[2] === "object" ? r[2] : {}, sum = 0;
    cols.forEach(function (c) { sum += num(p[c[0]]); });
    var total = r[3] === undefined ? sum : num(r[3]);
    var left = Math.max(0, total - sum);
    if (left) rest = true;
    return [r, p, total, left];
  });
  var n = function (v) { return "<td class=\"n\">" + v + "</td>"; };
  return "<div class=\"scroll\"><table><thead><tr>" + (withDay ? "<th>Day (UTC)</th>" : "") + "<th>Agent</th><th class=\"n\">Requests</th>" + used.map(function (c) { return "<th class=\"n\">" + c[1] + "</th>"; }).join("") + (rest ? "<th class=\"n\">" + (hidden ? "Other or earlier" : "Earlier") + "</th>" : "") + "</tr></thead><tbody>"
    + body.map(function (b) { return "<tr>" + (withDay ? "<td>" + escapeHtml(String(b[0][0]).slice(0, 10)) + "</td>" : "") + "<td>" + escapeHtml(String(b[0][1]).slice(0, 130)) + "</td>" + n(b[2]) + used.map(function (c) { return n(num(b[1][c[0]])); }).join("") + (rest ? n(b[3]) : "") + "</tr>"; }).join("") + "</tbody></table></div>";
}

/** The last days, by agent, as HTML ("" when there are none). */
export function daysHtml(agents) {
  var days = agents && agents.days && typeof agents.days === "object" ? agents.days : {};
  var rows = [];
  Object.keys(days).sort().reverse().slice(0, 14).forEach(function (d) {
    var names = days[d] && typeof days[d] === "object" ? days[d] : {};
    var sum = function (n) { var t = 0; for (var k in names[n]) t += Number(names[n][k]) || 0; return t; };
    Object.keys(names).sort(function (x, y) { return sum(y) - sum(x); }).slice(0, 41).forEach(function (n) { rows.push([d, n, names[n]]); });
  });
  return rows.length ? partsTable(rows, agents.unmatchedHidden === true, true) : "";
}

/** What became of every request, as HTML: the rows sum to the total. */
export function requestsHtml(s) {
  var num = function (v) { v = Number(v); return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0; };
  var rows = [["freeAllowed", "Served free: people, free agents, free files"], ["wouldCharge", "Watched: served, and would be charged"], ["asked", "Told to pay, no payment sent (402)"], ["powSolved", "Solved the proof-of-work, got the page"], ["paidServed", "Paid, got the page"],
    ["paymentRefused", "Payment refused (402)"], ["paymentUsedBefore", "Payment the service says was used before: it may have been charged, not proven (402)"], ["paymentReused", "Payment that had already bought a page (402)"], ["paymentNotTaken", "Payment good but the page failed or the client left, nothing settled"], ["paymentNoAnswer", "Payment not checked: the payment service gave no answer (503)"], ["paymentPending", "Told to come back: the payment's outcome is not known yet (503)"], ["clientLeft", "Client left before an answer"]];
  var total = num(s && s.requests), sum = 0, out = "";
  rows.forEach(function (r) { var v = num(s && s[r[0]]); sum += v; if (v) out += "<tr><td>" + escapeHtml(r[1]) + "</td><td class=\"n\">" + v + "</td></tr>"; });
  if (total > sum) out += "<tr><td>Being answered now, or counted by an earlier version</td><td class=\"n\">" + (total - sum) + "</td></tr>";
  return "<div class=\"agentbox\"><table>" + out + "<tr><td><strong>All requests</strong></td><td class=\"n\"><strong>" + Math.max(total, sum) + "</strong></td></tr></table></div>";
}

/** Payments keep failing (alerts.js), as HTML. */
export function alertHtml(alert) {
  if (!alert || typeof alert !== "object") return "";
  return "<div class=\"notice alert\" role=\"alert\"><strong>Payments are failing</strong><p>" + escapeHtml(String(alert.text || "").slice(0, 700)) + "</p></div>";
}

/** The record of payments (payments.js) as HTML, the newest first: every
 *  value is escaped, at most 100 rows. */
export function paymentsHtml(payments, hidden) {
  if (!Array.isArray(payments)) return hidden === true ? "<div class=\"hint\">Shown only on a private page: set TOLLBOOTH_ADMIN_TOKEN and sign in.</div>" : "";
  if (!payments.length) return "<div class=\"hint\">none yet</div>";
  var e = function (v, max) { return escapeHtml(String(v === undefined || v === null ? "" : v).slice(0, max)); };
  var td = function (v) { return "<td>" + v + "</td>"; };
  return "<div class=\"scroll\"><table><thead><tr><th>Time (UTC)</th><th>Agent</th><th>Path</th><th>Amount</th><th>Paying wallet</th><th>Transaction</th><th>Outcome</th></tr></thead><tbody>" + payments.slice(0, 100).map(function (p) {
    p = p && typeof p === "object" ? p : {};
    var outcome = String(p.outcome) === "unknown" ? (p.unproven ? "not proven" : "not known") + ": check the wallet" : p.outcome;
    // How to settle the question, for the owner.
    var mark = String(p.outcome) === "unknown" && p.id ? "<div class=\"detail\">look it up, then: agent402-tollbooth payments mark " + e(p.id, 24) + " settled (or not-taken)</div>" : p.id ? "<div class=\"detail\">id " + e(p.id, 24) + "</div>" : "";
    return "<tr>" + td(e(String(p.at || "").replace("T", " ").replace(/\..*$/, ""), 30)) + td(e(p.agent, 70)) + td(e(p.path, 210)) + td(e(p.amount, 70)) + td(e(p.payer, 110)) + td(e(p.transaction, 150) + (p.network ? "<div class=\"detail\">" + e(p.network, 50) + "</div>" : ""))
      + td(e(outcome, 40) + (p.note ? "<div class=\"detail\">" + e(p.note, 170) + "</div>" : "") + mark) + "</tr>";
  }).join("") + "</tbody></table></div>";
}

/** The notices a stats snapshot carries (a configuration problem, a gate that
 *  is observing while set to charge), as HTML. Each line is escaped. */
export function noticesHtml(notices) {
  var list = Array.isArray(notices) ? notices.slice(0, 20) : [];
  if (!list.length) return "";
  return "<div class=\"notice\" role=\"alert\"><strong>Check this gate</strong><ul>" + list.map(function (n) { return "<li>" + escapeHtml(String(n).slice(0, 800)) + "</li>"; }).join("") + "</ul></div>";
}

/**
 * The dashboard page.
 * @param {{ signedIn?: boolean }} [opts] signedIn: the page was opened with a
 *   token or a session, so it offers a sign-out button.
 */
export function dashboardHtml(opts = {}) {
  const signedIn = Boolean(opts && opts.signedIn);
  // A private page's curl needs the token: a place for it, never the token.
  const key = signedIn ? " -H 'Authorization: Bearer &lt;your TOLLBOOTH_ADMIN_TOKEN&gt;'" : "";
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>agent402-tollbooth: live stats</title>
<style>
  :root{--bg:#0b0e14;--card:#131826;--text:#e6e9f0;--muted:#8b93a7;--accent:#4ade80;--line:#1e2638;--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
  *{box-sizing:border-box;margin:0}body{background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,sans-serif}
  .wrap{max-width:920px;margin:0 auto;padding:40px 20px}
  h1{font-size:1.4rem;display:flex;align-items:center;gap:10px}
  .badge{font:700 14px/1 var(--mono);color:var(--accent);background:#000;border:1px solid #1f4a1d;border-radius:8px;padding:8px 10px}
  .sub{color:var(--muted);margin:6px 0 24px;font-size:.9rem}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:14px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px}
  .k{color:var(--muted);font-size:.8rem;text-transform:uppercase;letter-spacing:.04em}
  .v{font:800 1.8rem/1.1 var(--mono);margin-top:8px}
  .v.accent{color:var(--accent)}
  .spark{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin-top:18px}
  .spark .row{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;gap:12px;flex-wrap:wrap}
  .spark h2{font-size:.95rem;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;font-weight:600}
  .spark .meta{display:flex;gap:16px;align-items:center;font:600 .8rem/1 var(--mono);color:var(--muted)}
  .spark .meta b{color:var(--text);font-weight:700;margin-left:6px}
  .spark .meta .paid{color:#4ade80}
  .spark .windows{display:flex;gap:6px}
  .spark .w{font:600 .8rem/1 var(--mono);color:var(--muted);background:transparent;border:1px solid var(--line);border-radius:8px;padding:6px 10px;cursor:pointer}
  .spark .w.active{color:var(--accent);border-color:#1f4a1d;background:#000}
  .spark svg{display:block;width:100%;height:80px}
  .ratios{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:14px;margin-top:18px}
  .ratios .card .v{font-size:1.5rem}
  .ratios .card .hint{color:var(--muted);font-size:.75rem;margin-top:6px;font-family:var(--mono)}
  .probes{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin-top:18px}
  .probes h2{font-size:.95rem;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;font-weight:600;margin-bottom:6px}
  .probes .sub{color:var(--muted);font-size:.8rem;margin-bottom:14px}
  .probe{margin-top:10px}
  .probe .label{color:var(--muted);font-size:.78rem;letter-spacing:.04em;text-transform:uppercase;display:flex;align-items:center;justify-content:space-between;gap:8px}
  .probe .copy{font:600 .7rem/1 var(--mono);color:var(--muted);background:transparent;border:1px solid var(--line);border-radius:6px;padding:5px 8px;cursor:pointer}
  .probe .copy:hover{color:var(--accent);border-color:#1f4a1d}
  .probe .copy.done{color:var(--accent);border-color:#1f4a1d}
  .probe pre{background:#000;border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin-top:6px;overflow-x:auto;font:600 .82rem/1.45 var(--mono);color:var(--text)}
  .agents{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin-top:18px}
  .agents h2{font-size:.95rem;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;font-weight:600;margin-bottom:6px}
  .agents .sub{color:var(--muted);font-size:.8rem;margin-bottom:4px}
  .agentbox{margin-top:14px}
  .agentbox h3{font-size:.85rem;font-weight:600}
  .agentbox .hint{color:var(--muted);font-size:.75rem;margin:2px 0 6px}
  .agentbox table{width:100%;border-collapse:collapse;font:600 .8rem/1.4 var(--mono)}
  .agentbox td{border-top:1px solid var(--line);padding:5px 0;word-break:break-all;vertical-align:top}
  .agentbox td.n{text-align:right;white-space:nowrap;padding-left:12px;width:1%}
  .agentbox td.none{color:var(--muted);font-weight:400}
  .agentbox .detail{color:var(--muted);font-weight:400;font-size:.72rem;margin-top:2px}
  .agents .hint{color:var(--muted);font-size:.8rem}
  .scroll{overflow-x:auto;margin-top:8px}
  .agentbox th{text-align:left;color:var(--muted);font-weight:600;padding:5px 0;vertical-align:bottom}
  .agentbox th.n{text-align:right;padding-left:12px}
  .agentbox .scroll td{word-break:normal}
  #payments table{width:100%;border-collapse:collapse;font:600 .75rem/1.4 var(--mono)}
  #payments th{text-align:left;color:var(--muted);font-weight:600;padding:5px 10px 5px 0;white-space:nowrap}
  #payments td{border-top:1px solid var(--line);padding:5px 10px 5px 0;vertical-align:top;overflow-wrap:anywhere;min-width:84px}
  #payments .detail{color:var(--muted);font-weight:400;font-size:.72rem}
  .notice{background:#2a1f05;border:1px solid #a16207;border-radius:14px;padding:14px 18px;margin:0 0 18px;color:#fde68a;font-size:.9rem}
  .notice.alert{background:#2c0d0d;border-color:#dc2626;color:#fecaca}
  .notice ul{margin:6px 0 0 18px}
  .signout{float:right}
  .signout button{font:600 .75rem/1 var(--mono);color:var(--muted);background:transparent;border:1px solid var(--line);border-radius:8px;padding:6px 10px;cursor:pointer}
  footer{color:var(--muted);font-size:.8rem;margin-top:28px}
  a{color:var(--accent)}
</style></head>
<body><div class="wrap">
  ${signedIn ? '<form class="signout" method="post" action="/__tollbooth/logout"><button type="submit">Sign out</button></form>' : ""}
  <h1><span class="badge">402</span> agent402-tollbooth <span id="mode"></span></h1>
  <div class="sub">Live pay-per-crawl stats · refreshes every 5s · <span id="since"></span></div>
  <div id="alert"></div>
  <div id="notices"></div>
  <div class="grid" id="grid"></div>
  <div class="spark">
    <div class="row">
      <h2>Requests / poll</h2>
      <div class="meta">
        <span>rate<b id="ratenow">-</b></span>
        <span>peak<b id="ratepeak">-</b></span>
        <span class="paid">paid<b id="paidnow">-</b></span>
      </div>
      <div class="windows" id="windows">
        <button class="w" data-n="12">1m</button>
        <button class="w active" data-n="60">5m</button>
        <button class="w" data-n="180">15m</button>
      </div>
    </div>
    <svg viewBox="0 0 720 80" preserveAspectRatio="none" id="sparksvg" aria-hidden="true">
      <polygon id="sparkfill" fill="#4ade80" fill-opacity="0.08" points=""/>
      <polyline id="sparkline" fill="none" stroke="#4ade80" stroke-width="1.5" points=""/>
      <polyline id="sparkpaid" fill="none" stroke="#facc15" stroke-width="1.2" stroke-dasharray="2 3" points=""/>
    </svg>
  </div>
  <div class="ratios">
    <div class="card"><div class="k">Bot share</div><div class="v" id="botpct">-</div><div class="hint">charged + would-charge</div></div>
    <div class="card"><div class="k">Paid conversion</div><div class="v accent" id="paidpct">-</div><div class="hint">of all requests, paid or solved</div></div>
    <div class="card"><div class="k">Paid with money</div><div class="v accent" id="usdcpct">-</div><div class="hint">of those, the settled payments</div></div>
  </div>
  <div class="agents">
    <h2>What became of each request</h2>
    <div class="sub">Every request is in one row, so the rows sum to the total.</div>
    <div id="requests"></div>
  </div>
  <div class="agents">
    <h2>Who is crawling</h2>
    <div class="sub">Counts per agent, in observe mode and when charging. No visitor address is kept. Search engines, link previews and monitors are free and shown in groups of their own.</div>
    <div id="agents"></div>
  </div>
  <div class="agents" id="daysbox" hidden>
    <h2>By day</h2>
    <div class="sub">Named agents, the last 14 days, at most 40 names a day.</div>
    <div id="days" class="agentbox"></div>
  </div>
  <div class="agents" id="paymentsbox" hidden>
    <h2>Payments</h2>
    <div class="sub">The newest 100 of those this gate keeps. Settled: the money arrived. Not known: sent for settlement with no answer, so it may have arrived. Refused and not taken: no money moved.</div>
    <div id="payments"></div>
  </div>
  <div class="probes" id="probes">
    <h2>Operator probes</h2>
    <div class="sub">Copy-paste curls: verify the gate is doing what these counters say.</div>
    <div class="probe">
      <div class="label"><span>Raw stats JSON (scrape this for metrics / alerts)</span><button class="copy" data-target="p1">copy</button></div>
      <pre id="p1">curl -s${key} &lt;origin&gt;/__tollbooth/stats | jq</pre>
    </div>
    <div class="probe">
      <div class="label"><span>Probe as a known bot: should see 402 (or pass-through in observe mode)</span><button class="copy" data-target="p2">copy</button></div>
      <pre id="p2">curl -i -A 'GPTBot/1.0' &lt;origin&gt;/</pre>
    </div>
    <div class="probe">
      <div class="label"><span>Probe as a browser: should be free</span><button class="copy" data-target="p3">copy</button></div>
      <pre id="p3">curl -i -A 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' &lt;origin&gt;/</pre>
    </div>
    <div class="probe">
      <div class="label"><span>Inspect the 402 challenge body (PoW or x402 instructions)</span><button class="copy" data-target="p4">copy</button></div>
      <pre id="p4">curl -s -A 'GPTBot/1.0' &lt;origin&gt;/ | jq .</pre>
    </div>
    <div class="probe">
      <div class="label"><span>KPI grep: a single-line dashboard for a shell</span><button class="copy" data-target="p5">copy</button></div>
      <pre id="p5">curl -s${key} &lt;origin&gt;/__tollbooth/stats | jq '{requests, charged, powSolved, x402Paid, mppPaid, tempoPaid, outcomeUnknown}'</pre>
    </div>
  </div>
  <footer>Raw JSON: <a href="/__tollbooth/stats">/__tollbooth/stats</a>.</footer>
</div>
<script>
${escapeHtml.toString()}
${agentsHtml.toString()}
${partsTable.toString()}
${daysHtml.toString()}
${requestsHtml.toString()}
${alertHtml.toString()}
${noticesHtml.toString()}
${paymentsHtml.toString()}
const cards=[
  ["requests","Requests",false],
  ["freeAllowed","Served free (people, search engines, previews, monitors)",false],
  ["wouldCharge","Would charge (observe)","accent"],
  ["charged","Charged (402)","accent"],
  ["powSolved","Proof-of-work paid","accent"],
  ["x402Paid","Paid via x402","accent"],
  ["mppPaid","Paid via MPP","accent"],
  ["tempoPaid","Paid via MPP on Tempo","accent"],
  ["notKnown","Payment outcome not known (may have been paid)",false],
  ["difficultyNow","PoW difficulty",false]
];
// Rolling poll-delta series for the sparkline. We retain up to MAX_POINTS
// raw deltas (one per 5s tick) and the active window selector controls how
// many of the tail points are plotted. Built client-side, no server-side
// timeseries store needed, and the data dies with the tab.
var MAX_POINTS=180; // 15 minutes at one poll per 5s
// Parallel deltas: total requests AND paid requests (PoW + USDC). Both are
// computed off the same tick cadence so they share an x-axis and a single
// y-scale. paidSeries is the dashed overlay, "is the bot traffic actually
// paying, or just arriving?" at a glance, no math required.
var series=[]; var paidSeries=[]; var lastRequests=null; var lastPaid=null; var activeWindow=60;
function drawSpark(){
  var poly=document.getElementById("sparkline");
  var fill=document.getElementById("sparkfill");
  var paid=document.getElementById("sparkpaid");
  if(!poly||!fill) return;
  var pts=series.slice(-activeWindow);
  var ppts=paidSeries.slice(-activeWindow);
  if(!pts.length){poly.setAttribute("points","");fill.setAttribute("points","");if(paid)paid.setAttribute("points","");return;}
  // Shared y-scale across both series so the paid overlay is comparable to
  // the total. max>=1 keeps a zero-traffic chart from collapsing to NaN.
  var max=1; for(var i=0;i<pts.length;i++){if(pts[i]>max)max=pts[i];}
  for(var i2=0;i2<ppts.length;i2++){if(ppts[i2]>max)max=ppts[i2];}
  var stepX=pts.length>1?720/(pts.length-1):0;
  var coords=[];
  for(var j=0;j<pts.length;j++){
    var x=(j*stepX).toFixed(1);
    var y=(80-(pts[j]/max)*76-2).toFixed(1);
    coords.push(x+","+y);
  }
  poly.setAttribute("points",coords.join(" "));
  fill.setAttribute("points","0,80 "+coords.join(" ")+" "+(720).toFixed(1)+",80");
  if(paid){
    var pcoords=[];
    for(var k=0;k<ppts.length;k++){
      var px=(k*stepX).toFixed(1);
      var py=(80-(ppts[k]/max)*76-2).toFixed(1);
      pcoords.push(px+","+py);
    }
    paid.setAttribute("points",pcoords.join(" "));
  }
}
// Operator meta: rate-now is the mean of the last 12 deltas (≈1m at 5s/tick),
// peak is the max delta inside the active window. Both answer "what's
// happening right now?" without forcing operators to eyeball the sparkline.
function updateMeta(){
  var lastN=series.slice(-12);
  var sum=0; for(var i=0;i<lastN.length;i++) sum+=lastN[i];
  // Per-poll → per-minute: deltas are 5s apart, so * (60/5) = *12 / N points.
  // Use *12 directly on the sum: 12 polls/minute / lastN.length gives per-min.
  var perMin=lastN.length?Math.round((sum/lastN.length)*12):0;
  var winPts=series.slice(-activeWindow);
  var peak=0; for(var j=0;j<winPts.length;j++){if(winPts[j]>peak)peak=winPts[j];}
  var paidLast=paidSeries.slice(-12);
  var psum=0; for(var k=0;k<paidLast.length;k++) psum+=paidLast[k];
  var paidPerMin=paidLast.length?Math.round((psum/paidLast.length)*12):0;
  var elR=document.getElementById("ratenow"); if(elR) elR.textContent=perMin+"/min";
  var elP=document.getElementById("ratepeak"); if(elP) elP.textContent=peak+"/poll";
  var elPd=document.getElementById("paidnow"); if(elPd) elPd.textContent=paidPerMin+"/min";
}
function bindWindows(){
  var bs=document.querySelectorAll("#windows .w");
  for(var i=0;i<bs.length;i++){
    (function(b){
      b.addEventListener("click",function(){
        activeWindow=Number(b.getAttribute("data-n"))||60;
        for(var j=0;j<bs.length;j++) bs[j].classList.remove("active");
        b.classList.add("active");
        drawSpark();
        updateMeta();
      });
    })(bs[i]);
  }
}
async function tick(){
  try{
    const resp=await fetch("/__tollbooth/stats",{cache:"no-store",credentials:"same-origin"});
    // A session that ended: load the page again, which shows the sign-in form.
    if(resp.status===401){ if(!window.__tbReloaded){ window.__tbReloaded=true; window.location.reload(); } return; }
    const s=await resp.json();
    document.getElementById("alert").innerHTML=alertHtml(s.alert);
    document.getElementById("notices").innerHTML=noticesHtml(s.notices);
    document.getElementById("requests").innerHTML=requestsHtml(s);
    var byDay=daysHtml(s.agents);
    document.getElementById("daysbox").hidden=!byDay;
    document.getElementById("days").innerHTML=byDay;
    // Those whose verdict came later are counted where the verdict put them.
    s.notKnown=Math.max(0,(Number(s.outcomeUnknown)||0)-(Number(s.outcomeResolved)||0));
    // Counters are always numbers, coerce, never trust raw JSON from the
    // configured stats endpoint (a compromised collector with httpStatsSink
    // could otherwise inject HTML through this innerHTML sink).
    document.getElementById("grid").innerHTML=cards.map(function(c){
      var k=c[0],label=c[1],acc=c[2];
      if((k==="tempoPaid"||k==="notKnown") && !(Number(s[k])>0)) return "";
      if(k==="wouldCharge" && !(Number(s.wouldCharge)>0) && !s.observe) return "";
      var v=Number(s[k]); if(!Number.isFinite(v)) v=0;
      var lbl=String(label).replace(/[&<>"']/g,function(ch){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch];});
      return '<div class="card"><div class="k">'+lbl+'</div><div class="v '+(acc||"")+'">'+v+'</div></div>';
    }).join("");
    // Derived operator ratios, computed client-side so the gate stays a
    // pure counter store. All inputs are coerced numbers (see render loop
    // above), so a malicious snapshot can't smuggle non-numerics here.
    var reqs=Number(s.requests)||0;
    var botish=(Number(s.charged)||0)+(Number(s.wouldCharge)||0);
    var pct=reqs?Math.round((botish/reqs)*100):0;
    document.getElementById("botpct").textContent=pct+"%";
    // Paid conversion: of all requests, what share actually settled (either
    // PoW or USDC). Answers "is the gate converting traffic into payment?"
    var pow=Number(s.powSolved)||0, usd=(Number(s.x402Paid)||0)+(Number(s.mppPaid)||0)+(Number(s.tempoPaid)||0), paid=pow+usd;
    var paidPct=reqs?Math.round((paid/reqs)*100):0;
    document.getElementById("paidpct").textContent=paidPct+"%";
    // Paid-in-USDC share: of *paid* requests, how many settled in USDC vs PoW.
    // Answers "are bots paying me real money, or just grinding compute?" ", "
    // when there are no paid requests yet (avoids 0/0 NaN).
    document.getElementById("usdcpct").textContent=paid?Math.round((usd/paid)*100)+"%":"\u2014";
    document.getElementById("mode").textContent=s.observe?" \u00B7 OBSERVE":"";
    if(s.since)document.getElementById("since").textContent="since "+new Date(s.since).toLocaleString();
    // Per-agent tables: every name is escaped by agentsHtml before it is written.
    document.getElementById("agents").innerHTML=agentsHtml(s.agents);
    var pay=paymentsHtml(s.payments,s.paymentsHidden);
    document.getElementById("paymentsbox").hidden=!pay;
    document.getElementById("payments").innerHTML=pay;
    // Roll the series: delta of total requests since the last tick is the
    // per-poll arrival rate. First tick seeds lastRequests/lastPaid with no
    // plot: we need a baseline to subtract on tick #2.
    var now=Number(s.requests); if(!Number.isFinite(now)) now=0;
    var nowPaid=(Number(s.powSolved)||0)+(Number(s.x402Paid)||0)+(Number(s.mppPaid)||0)+(Number(s.tempoPaid)||0);
    if(lastRequests!==null){
      var delta=Math.max(0,now-lastRequests);
      var pDelta=Math.max(0,nowPaid-lastPaid);
      series.push(delta);
      paidSeries.push(pDelta);
      if(series.length>MAX_POINTS) series.shift();
      if(paidSeries.length>MAX_POINTS) paidSeries.shift();
      drawSpark();
      updateMeta();
    }
    lastRequests=now;
    lastPaid=nowPaid;
  }catch(e){/* keep last values */}
}
// Operator probes, replace the literal <origin> placeholder with the actual
// host so what the operator copies is what they can run, no edit step. Done
// once on load; probe text doesn't change after.
function initProbes(){
  var origin=window.location.origin;
  var pres=document.querySelectorAll("#probes pre");
  for(var i=0;i<pres.length;i++){
    pres[i].textContent=pres[i].textContent.replace(/&lt;origin&gt;/g,origin).replace(/<origin>/g,origin);
  }
  var btns=document.querySelectorAll("#probes .copy");
  for(var j=0;j<btns.length;j++){
    (function(b){
      b.addEventListener("click",function(){
        var t=document.getElementById(b.getAttribute("data-target"));
        if(!t) return;
        var txt=t.textContent;
        // Prefer the modern Clipboard API; fall back to a hidden textarea
        // selection for older browsers / non-secure contexts (file://).
        var done=function(){
          b.classList.add("done");
          var orig=b.textContent; b.textContent="copied";
          setTimeout(function(){b.classList.remove("done");b.textContent=orig;},1200);
        };
        if(navigator.clipboard&&navigator.clipboard.writeText){
          navigator.clipboard.writeText(txt).then(done,function(){});
        }else{
          var ta=document.createElement("textarea");
          ta.value=txt;ta.style.position="fixed";ta.style.left="-9999px";
          document.body.appendChild(ta);ta.select();
          try{document.execCommand("copy");done();}catch(e){}
          document.body.removeChild(ta);
        }
      });
    })(btns[j]);
  }
}
bindWindows();
initProbes();
tick();setInterval(tick,5000);
</script>
</body></html>`;
}
