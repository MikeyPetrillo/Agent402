// /credits/account behavior: the sign-in form (an email, then the emailed
// six-digit code on the same page; a pack chosen on /credits rides along and
// its checkout opens as soon as the code signs in), and once signed in a new
// purchase and the balances with their history, top-up, spending limits, CSV,
// refund, new-key and revoke actions, and two balances combined into one. Every
// value from the server is set as text, never as markup. The key is never put
// in a URL: actions name the key id, and a new key arrives in a POST answer.
// External file (site CSP drops inline script).
(function () {
  var root = document.getElementById("app");
  if (!root || !root.hasAttribute("data-api")) return;
  var API = root.getAttribute("data-api") || "/credits/account";
  // The packs on sale now, as the server rendered them on the page.
  var PACKS = (function () { try { var v = JSON.parse(root.getAttribute("data-packs") || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; } })();
  // The tool categories a key may be kept from buying, as the server rendered them (src/credits-categories.js).
  var CATEGORIES = (function () { try { var v = JSON.parse(root.getAttribute("data-categories") || "[]"); return Array.isArray(v) ? v.filter(function (c) { return c && typeof c.id === "string" && typeof c.label === "string"; }) : []; } catch (e) { return []; } })();
  function listedPack(id) { for (var i = 0; i < PACKS.length; i++) if (PACKS[i] && PACKS[i].id === id && isFinite(PACKS[i].usd)) return PACKS[i]; return null; }
  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "text") el.textContent = attrs[k];
      else if (k === "class") el.className = attrs[k];
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined && attrs[k] !== false) el.setAttribute(k, attrs[k] === true ? "" : attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) el.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return el;
  }
  // The site's widow and code-seam binding (site-chrome.js), run on text this script draws.
  function bind(el) { try { if (window.a402BindWidows) window.a402BindWidows(el || root); } catch (e) {} }
  // A balance's name: the day it was bought (UTC), as src/credits-account-page.js
  // balanceName draws it; two from one day keep the key id's last four apart.
  var allBalances = [];
  function dayOf(x) { var d = new Date((x && x.createdAt) || ""); return isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }); }
  function balanceName(b) {
    if (b && b.starter === true) return "Starter balance (promotional credit)";
    var mine = dayOf(b), id = String((b && b.keyId) || "");
    if (!mine) return "Balance " + id.slice(-4);
    var twin = allBalances.some(function (o) { return o && o.keyId !== b.keyId && dayOf(o) === mine; });
    return "Balance bought " + mine + (twin ? " (" + id.slice(-4) + ")" : "");
  }
  function usd(n) { return "$" + Number(n || 0).toFixed(2); }
  // Cents, and the fractions of a cent a balance holds (up to four places): $4.998, never $5.00.
  // Cut, never rounded up: a balance is never shown as more than it holds.
  function usdFine(n) { var v = Math.floor(Number(n || 0) * 1e4 + 1e-3) / 1e4; return "$" + v.toFixed(4).replace(/(\.\d\d\d*?)0+$/, "$1"); }
  // The thanks page's button (assets/js/credits-thanks.js), for a key issued here.
  function copyKeyButton(key) {
    return h("button", { class: "btn btn-secondary", type: "button", onclick: function (e) {
      var b = e.currentTarget, no = function () { b.textContent = "Not copied: select the key above"; };
      try { navigator.clipboard.writeText(key).then(function () { b.textContent = "Copied"; setTimeout(function () { b.textContent = "Copy key"; }, 1500); }, no); } catch (x) { no(); }
    } }, ["Copy key"]);
  }
  function callsText(n) { n = Number(n) || 0; return n + (n === 1 ? " call" : " calls"); }
  function post(path, body) {
    return fetch(API + path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) {
        // Not an answer of ours: while the server restarts the host's edge answers
        // 502 {"status":"error","message":"Application failed to respond"}, or a proxy
        // a page of its own. What was asked may have been done: a dropped connection.
        var said = j && typeof j.error === "string" ? j.error : "";
        if (!j || typeof j !== "object" || !r.ok && !said && (r.status >= 500 || !j.message || j.status === "error") || r.status >= 500 && r.status !== 503 && !/\s/.test(said)) throw new Error("answer");
        // Turned away at our door with a machine's word ("busy"): never taken.
        if (!r.ok && said && !/\s/.test(said)) j.error = "We could not take this just now, so nothing changed. Try again in a moment.";
        j._status = r.status; return j;
      }); });
  }

  // The pack chosen on /credits (?pack=), carried through the sign-in.
  var chosenPack = new URLSearchParams(location.search).get("pack") || "";
  // The utm_source this page was opened with, in the shape src/sale-source.js
  // keeps (the server drops any name not on its list); never stored.
  var saleSource = (function () { try { var v = new URLSearchParams(location.search).get("utm_source") || ""; return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(v) ? v : ""; } catch (e) { return ""; } })();
  // The tool the buyer came from, as the server put it on the page (src/credits-run.js toolCameFrom).
  var fromTool = (function () { var e = document.getElementById("back-to-tool"); return e ? e.getAttribute("data-back-tool") || "" : ""; })();
  function withTool(b) { if (fromTool) b.tool = fromTool; return b; }
  // Both ride the sign-in, so the emailed link (opened with neither in its
  // address) lands in a session that still holds them.
  function signInBody(email) { var b = { email: email }; if (chosenPack) b.pack = chosenPack; if (saleSource) b.source = saleSource; return withTool(b); }
  // ---- signed out: the email form, then the code form, from the page's templates
  function signInForm() {
    var tpl = document.getElementById("acct-signin");
    root.textContent = "";
    if (tpl) root.appendChild(tpl.content.cloneNode(true));
    bind(root);
    // A buyer who tapped a pack is still buying it: the page says which one,
    // only for a pack on sale now (the list the server put on the page).
    var pack = listedPack(chosenPack), h1 = document.querySelector(".page-head h1"), lede = document.querySelector(".page-head .lede");
    if (pack && h1 && lede) {
      h1.textContent = "Buy $" + Number(pack.usd) + " of credits";
      lede.textContent = "Sign in with your email, then pay by " + (root.getAttribute("data-pay") || "card") + ". No password and no crypto needed.";
    }
    var form = document.getElementById("acct-signin-form");
    if (!form) return;
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var input = document.getElementById("in-email"), err = document.getElementById("err-email"), btn = form.querySelector("button");
      var email = (input.value || "").trim();
      err.className = "err";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { input.setAttribute("aria-invalid", "true"); err.textContent = "Enter your email address."; input.focus(); return; }
      input.removeAttribute("aria-invalid"); btn.disabled = true;
      post("/sign-in", signInBody(email)).then(function (j) {
        btn.disabled = false;
        if (j._status === 200) { codeForm(j.message); return; }
        err.textContent = j.error || "Something went wrong. Please try again.";
      }).catch(function () { btn.disabled = false; err.textContent = "Something went wrong. Please try again."; });
    });
  }
  function codeForm(sent) {
    var tpl = document.getElementById("acct-code");
    if (!tpl) return;
    root.textContent = "";
    root.appendChild(tpl.content.cloneNode(true));
    var note = document.getElementById("code-sent");
    if (note) note.textContent = sent || "";
    bind(root);
    var form = document.getElementById("acct-code-form"), input = document.getElementById("in-code"), err = document.getElementById("err-code");
    var again = document.getElementById("code-restart");
    if (again) again.addEventListener("click", signInForm);
    input.focus();
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var btn = form.querySelector("button");
      var code = (input.value || "").replace(/[\s-]/g, "");
      err.className = "err";
      if (!/^\d{6}$/.test(code)) { input.setAttribute("aria-invalid", "true"); err.textContent = "Enter the six-digit code from the email."; input.focus(); return; }
      input.removeAttribute("aria-invalid"); btn.disabled = true;
      post("/sign-in/code", { code: code }).then(function (j) {
        if (j._status === 200) { load(); return; }
        btn.disabled = false;
        err.textContent = j.error || "Something went wrong. Please try again.";
        if (j.restart) { input.disabled = true; btn.disabled = true; }
        else { input.value = ""; input.focus(); }
      }).catch(function () { btn.disabled = false; err.textContent = "Something went wrong. Please try again."; });
    });
  }

  // ---- signed in --------------------------------------------------------------
  function stateOf(b) {
    if (b.refund) return b.refund.state === "refunded" ? ["Refunded " + usd(b.refund.amountUsd), "off"] : ["Refund of " + usd(b.refund.amountUsd) + " in progress", "warn"];
    if (b.combinedInto) return ["Combined", "off"];
    if (b.disabled) return [b.revoked ? "Key revoked" : "Switched off", "off"];
    return ["Active", "ok"];
  }
  function msg(card, text, bad) { var m = card.querySelector(".acct-msg"); m.textContent = text || ""; m.className = "acct-msg" + (bad ? " bad" : ""); }
  function historyBlock(keyId, wrap) {
    fetch(API + "/history.json?key=" + encodeURIComponent(keyId), { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (hist) {
      if (!hist) return;
      wrap.textContent = "";
      // A tool by its name, linked to its page; a slug the catalog no longer lists as it is.
      var names = hist.names || {};
      function toolCell(slug) { return Object.prototype.hasOwnProperty.call(names, slug) ? h("a", { href: "/tools/" + encodeURIComponent(slug), text: names[slug] }) : h("code", { text: slug }); }
      // Today against the balance's own limits, and when they reset (hist.today, src/credits.js todayOf).
      var t = hist.today;
      if (t) wrap.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Today" }),
        h("div", { class: "acct-meta" }, [
          h("span", { text: "Spent today " + usdFine(t.spentUsd) }),
          t.heldUsd > 0 ? h("span", { text: "Held " + usdFine(t.heldUsd) }) : null,
          t.dailyLimitUsd != null ? h("span", { text: "Left today " + usdFine(t.leftTodayUsd) + " of " + usd(t.dailyLimitUsd) }) : null,
          h("span", { text: "Resets 00:00 UTC" }),
        ]),
      ]));
      var byTool = hist.byTool || [];
      wrap.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Spent by tool" }),
        byTool.length ? h("div", { class: "tablewrap" }, [h("table", null, [
          h("thead", null, [h("tr", null, [h("th", { text: "Tool" }), h("th", { text: "Calls" }), h("th", { text: "Spent" })])]),
          h("tbody", null, byTool.map(function (t) { return h("tr", null, [h("td", null, [toolCell(t.tool)]), h("td", { text: String(t.calls) }), h("td", { text: usdFine(t.spentUsd) })]); })),
        ])]) : h("p", { text: "No calls yet." }),
      ]));
      var rows = (hist.holds || []).concat(hist.rows || []);
      var NAMES = { charge: "Charge", purchase: "Purchase", starter: "Starter balance (promotional)", topup: "Top-up", refund: "Refund", hold: "Held for a call", key: "New key issued", revoked: "Key revoked", repaid: "Charge repaid", combine: "Moved in from another balance", "combined-out": "Moved to the balance you kept" };
      wrap.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Activity" }),
        rows.length ? h("div", { class: "tablewrap" }, [h("table", { class: "acct-activity" }, [
          h("thead", null, [h("tr", null, [h("th", { text: "Date" }), h("th", { text: "What" }), h("th", { text: "Tool" }), h("th", { text: "Amount" })])]),
          h("tbody", null, rows.slice(0, 100).map(function (r) {
            var sign = r.type === "charge" || r.type === "refund" || r.type === "hold" || r.type === "combined-out" ? "-" : r.type === "key" || r.type === "revoked" ? "" : "+";
            return h("tr", null, [h("td", { text: String(r.at).slice(0, 16).replace("T", " ") }), h("td", { text: NAMES[r.type] || r.type }), h("td", null, r.tool ? [toolCell(r.tool)] : []), h("td", { text: r.type === "key" || r.type === "revoked" ? "" : sign + usdFine(r.amountUsd) })]);
          })),
        ])]) : h("p", { text: "Nothing yet." }),
        hist.historyFrom ? h("p", { text: "The page keeps the latest entries; the totals by tool cover every call." }) : null,
      ]));
      bind(wrap);
    }).catch(function () {});
  }
  function refundSection(b, card) {
    // A starter balance is promotional credit: it says so, with no refund button (src/credits-starter.js).
    if (b.starter === true) return h("div", { class: "acct-section" }, [h("h3", { text: "Refund" }), h("p", { text: b.starterNote || "" })]);
    return h("div", { class: "acct-section" }, [
        h("h3", { text: "Refund" }),
        h("p", { text: "The whole unspent balance (" + usdFine(b.balanceUsd) + ") goes back to the payment method that paid, with no fee, and the balance closes." }),
        h("div", { class: "acct-row" }, [h("button", { class: "btn btn-secondary", type: "button", disabled: b.balanceUsd > 0 ? null : true, onclick: function (e) {
          if (!window.confirm("Refund the unspent balance to the payment method that paid and close this balance?")) return;
          var btn = e.currentTarget; btn.disabled = true;
          post("/refund", { key: b.keyId }).then(function (j) { if (j._status < 400) { done(j.message); return; } msg(card, j.error || j.message, true); btn.disabled = false; })
            .catch(function () { btn.disabled = false; msg(card, "The connection dropped, so we cannot say here whether the refund was made. Reload this page to see; a balance is refunded once at most.", true); });
        } }, ["Refund the unspent balance"])]),
      ]);
  }
  function balanceCard(b, packs, lowNoticeUsd, askTimes) {
    // How long an "Ask me above" request waits and how long a yes lasts, in minutes, as session.json states them.
    var askWait = askTimes && askTimes.wait, askUse = askTimes && askTimes.use;
    var st = stateOf(b);
    var open = !b.disabled && !b.refund;
    var card = h("div", { class: "acct-card", "data-key": b.keyId });
    card.appendChild(h("div", { class: "acct-head" }, [h("h2", { class: "acct-name", text: balanceName(b) }), h("span", { class: "acct-state " + st[1], text: st[0] })]));
    card.appendChild(h("div", { class: "acct-amt", text: usdFine(b.balanceUsd) }));
    // Its money, payments and totals are on the balance it was combined into; its own history stays here.
    if (b.combinedInto) card.appendChild(h("p", { text: usdFine(b.combinedInto.movedUsd) + " moved on " + String(b.combinedInto.at).slice(0, 10) + " to the balance with key id " + b.combinedInto.keyId + ". This key no longer works. The history below stays here." }));
    // The balance in calls (src/credits-coverage.js callsLeft): by the tools this key used most, else the typical jobs.
    if (b.callsLeft && b.callsLeft.text) card.appendChild(h("p", { class: "acct-calls", text: b.callsLeft.text + "." }));
    card.appendChild(h("div", { class: "acct-meta" }, [
      h("span", { text: "Key id " + b.keyId }), b.use === "personal" ? h("span", { text: "Personal use" }) : null, h("span", { text: b.starter === true ? "Given " + usd(b.starterUsd) + " (promotional)" : "Loaded " + usd(b.loadedUsd) }), h("span", { text: "Spent " + usdFine(b.spentUsd) }),
      b.heldUsd > 0 ? h("span", { text: "Held " + usdFine(b.heldUsd) }) : null, h("span", { text: callsText(b.calls) }),
    ]));
    var actions = h("div", { class: "acct-row" });
    if (open && b.starter === true) actions.appendChild(h("p", { text: "A starter balance cannot be topped up. Buy credits above as a balance of their own." }));
    if (open && b.starter !== true) {
      // One form buys credits (buyBlock): this button takes the buyer to it with this balance chosen.
      var fits = packs.filter(function (p) { return p.usd <= b.roomUsd + 1e-9; });
      actions.appendChild(h("button", { class: "btn btn-secondary", type: "button", disabled: fits.length ? null : true, onclick: function () {
        var to = document.getElementById("buy-to"), pack = document.getElementById("buy-pack");
        if (!to || !pack) return;
        if (!fits.some(function (p) { return p.id === pack.value; })) pack.value = fits[fits.length - 1].id;
        to.value = b.keyId;
        to.dispatchEvent(new Event("change"));
        pack.focus();
        pack.closest(".acct-card").scrollIntoView({ block: "center" });
      } }, [fits.length ? "Add to this balance" : "No room to add more"]));
    }
    actions.appendChild(h("a", { class: "btn btn-secondary", href: API + "/history.csv?key=" + encodeURIComponent(b.keyId), download: "agent402-credits-" + b.keyId + ".csv" }, ["Download CSV"]));
    card.appendChild(actions);
    card.appendChild(h("div", { class: "acct-msg", "aria-live": "polite" }));
    // Calls priced above the "Ask me above" amount that wait for a yes
    // (src/credits-approvals.js). The input is drawn as text, as the server read it.
    var waiting = open && Array.isArray(b.approvals) ? b.approvals : [];
    if (waiting.length) {
      var hhmm = function (v) { return String(v || "").slice(11, 16) + " UTC"; };
      card.appendChild(h("div", { class: "acct-section acct-waiting" }, [
        h("h3", { text: "Waiting for you" }),
        h("p", { text: "These credits calls cost more than your \"Ask me above\" amount, so they were not run and the key was not charged. Approving does not run a call: the same call has to be sent again within " + askUse + " minutes, and it is charged only if it succeeds." }),
      ].concat(waiting.map(function (a) {
        var decide = function (decision) { return function (e) {
          var row = e.currentTarget.parentNode, btns = row.querySelectorAll("button");
          for (var i = 0; i < btns.length; i++) btns[i].disabled = true;
          post("/approvals", { key: b.keyId, id: a.id, decision: decision }).then(function (j) {
            if (j._status === 200) { done(j.message); return; }
            if (j.status === "gone") { done(j.error); return; }
            for (var k = 0; k < btns.length; k++) btns[k].disabled = false;
            msg(card, j.error || "Could not save your answer. Reload this page to see if the call still waits.", true);
          }).catch(function () { for (var k = 0; k < btns.length; k++) btns[k].disabled = false; msg(card, "The connection dropped, so your answer may not be saved. Reload this page to see.", true); });
        }; };
        return h("div", { class: "acct-ask", "data-approval": a.id }, [
          h("p", { class: "acct-ask-what", text: a.tool + ": up to " + usdFine(a.priceUsd) + ", asked " + hhmm(a.askedAt) }),
          h("p", { class: "acct-ask-input", text: "Input: " + a.input }),
          a.state === "approved"
            ? h("p", { text: "Approved. Send the same call again by " + hhmm(a.endsAt) + " to run it once." })
            : h("div", { class: "acct-row" }, [
              h("button", { class: "btn btn-primary", type: "button", onclick: decide("approve") }, ["Approve"]),
              h("button", { class: "btn btn-secondary", type: "button", onclick: decide("decline") }, ["Decline"]),
              h("span", { class: "acct-ask-ends", text: "Answer by " + hhmm(a.endsAt) }),
            ]),
        ]);
      }))));
    }
    if (open) {
      var keyBox = h("div");
      card.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Your key" }),
        h("p", { text: "Your key is the long password your apps and code send to pay from this balance. We keep only a scrambled copy of it, so we cannot show it again. Lost it? Issue a new key within ten minutes of signing in: it is shown once, here, and the old key stops working at once. The balance and its history stay." }),
        h("div", { class: "acct-row" }, [h("button", { class: "btn btn-secondary", type: "button", onclick: function (e) {
          if (!window.confirm("Issue a new key? The current key stops working at once.")) return;
          var btn = e.currentTarget; btn.disabled = true;
          post("/new-key", { key: b.keyId }).then(function (j) {
            btn.disabled = false;
            if (j.key) { keyBox.textContent = ""; keyBox.appendChild(h("pre", { class: "acct-key", text: j.key })); keyBox.appendChild(h("div", { class: "acct-row" }, [copyKeyButton(j.key)])); keyBox.appendChild(h("p", { text: "Copy it now: it is not stored and will not be shown again." })); return; }
            msg(card, j.error || "Could not issue a new key.", true);
          }).catch(function () { btn.disabled = false; msg(card, "The connection dropped, so the new key did not reach this page. The old key may have stopped working: issue a new key again.", true); });
        } }, ["Issue a new key"])]),
        keyBox,
      ]));
      card.appendChild(refundSection(b, card));
      var lim = b.limits || {};
      var daily = h("input", { type: "number", min: "0", step: "0.01", inputmode: "decimal", id: "daily-" + b.keyId, value: lim.dailyUsd != null ? String(lim.dailyUsd) : "", placeholder: "No limit" });
      var perCall = h("input", { type: "number", min: "0", step: "0.001", inputmode: "decimal", id: "call-" + b.keyId, value: lim.perCallUsd != null ? String(lim.perCallUsd) : "", placeholder: "No limit" });
      var askAbove = h("input", { type: "number", min: "0", step: "0.001", inputmode: "decimal", id: "ask-" + b.keyId, value: lim.askAboveUsd != null ? String(lim.askAboveUsd) : "", placeholder: "Never ask" });
      // The "May not buy" rule: one box per category, none ticked for any tool.
      var blockedNow = Array.isArray(lim.blockedCategories) ? lim.blockedCategories : [];
      var boxes = CATEGORIES.map(function (c) { return { id: c.id, box: h("input", { type: "checkbox", checked: blockedNow.indexOf(c.id) >= 0 ? true : null }), label: c.label }; });
      var blockedValue = function () { return boxes.filter(function (x) { return x.box.checked; }).map(function (x) { return x.id; }); };
      card.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Spending limits" }),
        h("p", { text: "Set the most this key may spend in a day (UTC) and on one call. A credits call past either limit is refused and the key is not charged. Leave a field empty for no limit." }),
        h("p", { text: "Ask me above: a credits call that costs more than this amount is not run until you approve it. We email you, and it waits here under \"Waiting for you\" for " + askWait + " minutes. After you approve, the same call has to be sent again within " + askUse + " minutes. Leave it empty to never be asked." }),
        h("div", { class: "acct-row acct-limits" }, [
          h("label", { for: "daily-" + b.keyId }, ["Per day (USD)", daily]),
          h("label", { for: "call-" + b.keyId }, ["Per call (USD)", perCall]),
          h("label", { for: "ask-" + b.keyId }, ["Ask me above (USD)", askAbove]),
        ]),
        boxes.length ? h("fieldset", { class: "acct-block" }, [
          h("legend", { text: "May not buy" }),
          h("p", {}, ["Tick a topic to stop this key from buying the tools listed under it on ", h("a", { href: "/tools", text: "the tools page" }), ", where topics are called categories. Some tools also count under a second topic, and a tick on either one stops them. A tool that uses other tools or their data for one payment is stopped too when one of them is in a ticked topic. A stopped credits call is refused and the key is not charged. These are topics of tools, not ways to pay."]),
        ].concat(boxes.map(function (x) { return h("label", { class: "acct-check" }, [x.box, x.label]); }))) : null,
        h("div", { class: "acct-row" }, [
          h("button", { class: "btn btn-secondary", type: "button", onclick: function (e) {
            var btn = e.currentTarget; btn.disabled = true;
            var body = { key: b.keyId, dailyUsd: daily.value === "" ? null : Number(daily.value), perCallUsd: perCall.value === "" ? null : Number(perCall.value), askAboveUsd: askAbove.value === "" ? null : Number(askAbove.value) };
            if (boxes.length) body.blockedCategories = blockedValue();
            post("/limits", body).then(function (j) {
              btn.disabled = false; msg(card, j._status === 200 ? "Limits saved." : j.error || "Could not save the limits.", j._status !== 200);
            }).catch(function () { btn.disabled = false; msg(card, "The connection dropped, so the limits may not be saved. Press Save limits again.", true); });
          } }, ["Save limits"]),
        ]),
      ]));
      card.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Revoke the key" }),
        h("p", { text: "Stop the key working at once, for example if it leaked. Nothing is spent; the balance stays refundable to the payment method that paid, from this page." }),
        h("div", { class: "acct-row" }, [h("button", { class: "btn btn-secondary", type: "button", onclick: function (e) {
          if (!window.confirm("Revoke this key? It stops working at once.")) return;
          var btn = e.currentTarget; btn.disabled = true;
          post("/revoke", { key: b.keyId }).then(function (j) { if (j._status < 400) { done(j.message); return; } msg(card, j.error || j.message, true); btn.disabled = false; })
            .catch(function () { btn.disabled = false; msg(card, "The connection dropped, so the key may still work. Press Revoke the key again.", true); });
        } }, ["Revoke the key"])]),
      ]));
      var lowUsd = typeof b.lowNoticeUsd === "number" ? b.lowNoticeUsd : lowNoticeUsd;
      var cb = h("input", { type: "checkbox", checked: b.lowNotice ? true : null, onchange: function () { post("/low-notice", { key: b.keyId, on: cb.checked }).then(function (j) { if (j._status >= 400) throw new Error("answer"); }).catch(function () { msg(card, "That change may not be saved. Reload this page to see.", true); }); } });
      card.appendChild(h("div", { class: "acct-section" }, [h("label", { class: "acct-check" }, [cb, typeof lowUsd === "number" ? "Low-balance and spending-limit emails (balance under " + usd(lowUsd) + (typeof b.lowNoticeUsd === "number" && b.lowNoticeUsd < lowNoticeUsd ? ", a quarter of what you last added" : "") + ", or a call refused by the daily limit)" : "Low-balance and spending-limit emails"])]));
    }
    // A revoked or switched-off balance keeps its unspent balance refundable.
    if (!open && !b.refund && b.balanceUsd > 0) card.appendChild(refundSection(b, card));
    var hist = h("div");
    card.appendChild(hist);
    historyBlock(b.keyId, hist);
    // The mailto the server built: its subject names the public key id only.
    if (b.feedback && /^mailto:/.test(String(b.feedback.href || ""))) card.appendChild(h("p", { class: "note" }, ["Questions or feedback? ", h("a", { href: b.feedback.href, text: b.feedback.email })]));
    return card;
  }
  // A purchase adds to a balance the buyer already holds (the same key keeps
  // working), or opens a new balance with a key of its own, shown once after paying.
  function startCheckout(card, btn, pack, addTo) {
    if (btn) btn.disabled = true;
    msg(card, "Opening checkout...");
    var asked = addTo ? post("/top-up", withTool({ key: addTo, pack: pack })) : post("/buy", withTool(saleSource ? { pack: pack, source: saleSource } : { pack: pack }));
    asked.then(function (j) {
      if (j.url) { location.href = j.url; return; }
      if (btn) btn.disabled = false; msg(card, j.error || "Could not start checkout.", true);
    }).catch(function () { if (btn) btn.disabled = false; msg(card, "Could not start checkout.", true); });
  }
  // The balances a purchase can add to: open, bought (a starter balance takes
  // no top-up), newest first.
  function addable(balances) {
    return (balances || []).filter(function (b) { return b && !b.disabled && !b.refund && b.starter !== true; })
      .sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
  }
  // Where a pack goes when the buyer has not said: the newest balance with
  // room for it under the cap, else a balance of its own ("").
  function defaultTarget(balances, packUsd) {
    var fit = addable(balances).filter(function (b) { return Number(b.roomUsd) + 1e-9 >= Number(packUsd); })[0];
    return fit ? fit.keyId : "";
  }
  if (typeof window !== "undefined") window.a402CreditsBuyTarget = { addable: addable, defaultTarget: defaultTarget };
  function leftName(b) { return balanceName(b) + " (" + usdFine(b.balanceUsd) + " left)"; }
  function buyBlock(packs, cont, useNote, balances) {
    var want = cont || chosenPack;
    var card = h("div", { class: "acct-card" });
    var mine = addable(balances);
    var usdOf = function (id) { for (var i = 0; i < packs.length; i++) if (packs[i].id === id) return packs[i].usd; return 0; };
    var sel = h("select", { id: "buy-pack", disabled: packs.length ? null : true }, packs.length ? packs.map(function (p) { return h("option", { value: p.id, selected: p.id === want ? true : null, text: usd(p.usd) }); }) : [h("option", { text: "Not on sale" })]);
    // A returning buyer adds to the balance they hold unless they choose otherwise.
    var to = mine.length ? h("select", { id: "buy-to" }, mine.map(function (b) { return h("option", { value: b.keyId, text: leftName(b) }); }).concat([h("option", { value: "", text: "A separate balance with its own key" })])) : null;
    var chose = false;
    function aim() { if (to && !chose) to.value = defaultTarget(balances, usdOf(sel.value)); }
    if (to) { to.addEventListener("change", function () { chose = true; }); sel.addEventListener("change", aim); }
    card.appendChild(h("div", { class: "acct-section" }, [
      h("h2", { text: "Buy credits" }),
      h("p", { text: mine.length
        ? "Adding to a balance you hold keeps its key, so nothing you have set up needs to change. A separate balance comes with a new key of its own, shown once after you pay and emailed to you. Your bank may ask you to confirm the payment."
        : "Your credits come with a key: the long password your apps and code send to pay from the balance. It is shown once after you pay and emailed to you. Your bank may ask you to confirm the payment." }),
      useNote ? h("p", { text: useNote }) : null,
      h("div", { class: "acct-row" }, [
        h("label", { for: "buy-pack" }, ["Pack", sel]),
        to ? h("label", { for: "buy-to" }, ["Add to", to]) : null,
        h("button", { class: "btn btn-primary", type: "button", disabled: packs.length ? null : true, onclick: function (e) {
          var b = to && to.value ? mine.filter(function (x) { return x.keyId === to.value; })[0] : null;
          if (b && Number(b.roomUsd) + 1e-9 < usdOf(sel.value)) { msg(card, "That balance has room for " + usd(b.roomUsd) + " more. Pick a smaller pack, or a separate balance.", true); return; }
          startCheckout(card, e.currentTarget, sel.value, b ? b.keyId : "");
        } }, ["Buy with a card"]),
      ]),
    ]));
    card.appendChild(h("div", { class: "acct-msg", "aria-live": "polite" }));
    aim();
    // Signed in with a pack chosen before signing in: a buyer with no balance
    // to add to goes straight to its checkout; one who holds a balance with
    // room chooses here, with adding to it already selected.
    if (cont) {
      if (to && to.value) msg(card, "You chose " + usd(usdOf(cont)) + ". It is set to add to your balance; press the button to pay.");
      else startCheckout(card, card.querySelector(".btn-primary"), cont, "");
    }
    return card;
  }
  // ---- combine two balances (shown with two or more open bought balances) ------
  // Pick which key stays and which balance moves into it, read what changes,
  // then confirm: the first press asks the server and moves nothing.
  function combineBlock(balances) {
    var mine = addable(balances);
    if (mine.length < 2) return null;
    var card = h("div", { class: "acct-card", id: "combine" });
    function pick(id) { return h("select", { id: id }, mine.map(function (b) { return h("option", { value: b.keyId, text: leftName(b) }); })); }
    function of(id) { return mine.filter(function (b) { return b.keyId === id; })[0]; }
    var keep = pick("combine-keep"), move = pick("combine-move"), panel = h("div", { hidden: true });
    keep.value = mine[0].keyId; move.value = mine[1].keyId;
    // The same balance is never on both sides: the other list steps to the next one.
    function apart(changed, other) { if (changed.value === other.value) other.value = mine.filter(function (b) { return b.keyId !== changed.value; })[0].keyId; panel.hidden = true; panel.textContent = ""; msg(card, ""); }
    keep.addEventListener("change", function () { apart(keep, move); });
    move.addEventListener("change", function () { apart(move, keep); });
    var review = h("button", { class: "btn btn-secondary", type: "button", onclick: function () {
      review.disabled = true; msg(card, "");
      var pair = { keep: keep.value, move: move.value };
      post("/combine", pair).then(function (j) {
        review.disabled = false;
        if (j.status === "ready" && keep.value === pair.keep && move.value === pair.move) { confirmPanel(j, pair); return; }
        if (j.status === "combined") { done(j.message); return; }
        if (j._status >= 400) msg(card, j.error || "These balances cannot be combined right now.", true);
      }).catch(function () { review.disabled = false; msg(card, "The connection dropped. Nothing changed. Try again.", true); });
    } }, ["Review"]);
    function confirmPanel(j, pair) {
      var k = of(pair.keep), m = of(pair.move), lim = k.limits || {};
      var limits = [lim.dailyUsd != null ? usd(lim.dailyUsd) + " a day" : "", lim.perCallUsd != null ? usdFine(lim.perCallUsd) + " a call" : "", lim.askAboveUsd != null ? "an \"Ask me above\" amount of " + usdFine(lim.askAboveUsd) : "", Array.isArray(lim.blockedCategories) && lim.blockedCategories.length ? "its May not buy list of tool topics" : ""].filter(Boolean);
      limits = limits.length > 2 ? limits.slice(0, -1).join(", ") + " and " + limits[limits.length - 1] : limits.join(" and ");
      var title = h("h3", { tabindex: "-1", text: "Check before you combine" });
      var go = h("button", { class: "btn btn-primary", type: "button", onclick: function () {
        go.disabled = true; msg(card, "Combining...");
        post("/combine", { keep: pair.keep, move: pair.move, confirm: true }).then(function (r) {
          if (r.status === "combined") { done(r.message); return; }
          go.disabled = false; msg(card, r.error || "These balances cannot be combined right now.", true);
        }).catch(function () { go.disabled = false; msg(card, "The connection dropped, so we cannot say here whether the balances were combined. Reload this page to see; it is only ever done once.", true); });
      } }, ["Combine them"]);
      panel.textContent = "";
      panel.appendChild(h("div", { class: "acct-section" }, [
        title,
        h("ul", null, [
          h("li", { text: usdFine(j.movedUsd) + " moves to " + balanceName(k) + " (key id " + k.keyId + "), which will hold " + usdFine(j.balanceUsd) + "." }),
          h("li", { text: "The key of " + balanceName(m) + " (key id " + m.keyId + ") stops working at once. Put the key you keep in anything that uses the old one." }),
          h("li", { text: "Apps you connected with your email code keep working. Those that paid from the old balance now pay from the one you keep, each up to its own daily cap." }),
          h("li", { text: (limits ? "The limits of the balance you keep stay: " + limits + "." : "The balance you keep has no limits.") + " Limits and the May not buy list set on the other one end, and calls waiting for your approval on either balance end too." }),
          h("li", { text: (j.finalUsd > 0 ? usdFine(j.finalUsd) + " of the balance was bought from a wallet: that part is final and is not refunded on request. A refund of the rest" : "A refund") + " still goes back to the payment methods that paid, each for its own unspent part." }),
          h("li", { text: "It is one balance from then on: if a payment on either one is disputed or reviewed, the whole balance waits until that is settled. If a payment is lost to a dispute, its full amount comes off this balance." }),
          h("li", { text: "If someone else may have seen the key you keep, cancel and issue a new key for that balance first: whoever has that key can spend all of the combined money." }),
          h("li", { text: "You cannot undo this. Combining costs nothing." }),
        ]),
        h("div", { class: "acct-row" }, [go, h("button", { class: "btn btn-secondary", type: "button", onclick: function () { panel.hidden = true; panel.textContent = ""; msg(card, ""); review.focus(); } }, ["Cancel"])]),
      ]));
      panel.hidden = false; bind(panel); title.focus();
    }
    card.appendChild(h("div", { class: "acct-section" }, [
      h("h2", { text: "Combine balances" }),
      h("p", { text: "Put the money of two balances on one key. You see what changes before anything moves." }),
      h("div", { class: "acct-row" }, [
        h("label", { for: "combine-keep" }, ["Keep this key", keep]),
        h("label", { for: "combine-move" }, ["Move the money from", move]),
        review,
      ]),
    ]));
    card.appendChild(panel);
    card.appendChild(h("div", { class: "acct-msg", "aria-live": "polite" }));
    return card;
  }
  // ---- connected apps (the connector sign-in; absent while it is off) ---------
  function when(v) { return v ? String(v).slice(0, 16).replace("T", " ") + " UTC" : "never"; }
  function connectedApps(wrap) {
    fetch(API + "/connected.json", { credentials: "same-origin" }).then(function (r) { return r.status === 200 ? r.json() : null; }).then(function (c) {
      if (!c) return;
      wrap.textContent = "";
      var sec = h("div", { class: "acct-section" }, [
        h("h2", { text: "Connected apps" }),
        h("p", { text: "Apps you connected with your email code pay for tool calls from one balance, up to a daily cap (UTC day). Change a cap or disconnect an app here; a disconnected app stops paying at once. A call is refused once it would pass either the app's cap or the balance's own daily limit." }),
        c.connectorUrl ? h("p", null, ["To connect Claude, Grok Build or another MCP app, give it this connector address: ", h("code", { text: c.connectorUrl }), ". It asks for your email code, then a balance and a daily cap."]) : null,
      ]);
      wrap.appendChild(sec);
      if (!c.apps || !c.apps.length) { sec.appendChild(h("p", { text: "No apps are connected." })); bind(wrap); return; }
      c.apps.forEach(function (a) {
        var card = h("div", { class: "acct-card", "data-app": a.id });
        // An app whose balance was refunded, closed or switched off is still
        // signed in but pays for nothing, and says so.
        var bal = allBalances.filter(function (x) { return x.keyId === a.keyId; })[0], pays = !!bal && !bal.refund && !bal.disabled;
        card.appendChild(h("div", { class: "acct-head" }, [h("span", { class: "acct-id", text: a.app }), h("span", { class: "acct-state " + (pays ? "ok" : "warn"), text: pays ? "Connected" : "Not paying" })]));
        if (!pays) card.appendChild(h("p", { class: "acct-app-off", text: (bal && bal.refund ? "Its balance was refunded and is closed" : bal && bal.revoked ? "The key of its balance was revoked" : "Its balance is closed") + ", so paid tools do not run in this app. Disconnect it, then connect it again and pick an open balance." }));
        card.appendChild(h("div", { class: "acct-meta" }, [
          h("span", { text: balanceName(bal || { keyId: a.keyId }) }), h("span", { text: "Spent today " + usdFine(a.spentTodayUsd) + " of " + usd(a.capUsd) }),
          h("span", { text: "Connected " + when(a.createdAt) }), h("span", { text: "Last used " + when(a.lastUsedAt) }),
          a.lastNetwork ? h("span", { text: "From " + a.lastNetwork }) : null,
        ]));
        var cap = h("input", { id: "cap-" + a.id, inputmode: "decimal", value: Number(a.capUsd).toFixed(2), "aria-label": "Daily cap in USD" });
        card.appendChild(h("div", { class: "acct-row" }, [
          h("label", { for: "cap-" + a.id }, ["Daily cap (USD, up to " + usd(c.capMaxUsd) + ")", cap]),
          h("button", { class: "btn btn-secondary", type: "button", onclick: function () {
            post("/connected/cap", { id: a.id, capUsd: cap.value }).then(function (j) { msg(card, j.ok ? "Cap saved: " + usd(j.capUsd) + " a day." : j.error || "Could not change the cap.", !j.ok); }).catch(function () { msg(card, "The connection dropped, so the cap may not be saved. Press Save cap again.", true); });
          } }, ["Save cap"]),
          h("button", { class: "btn btn-secondary", type: "button", onclick: function (e) {
            if (!window.confirm("Disconnect " + a.app + "? It stops paying from your credits at once.")) return;
            var btn = e.currentTarget; btn.disabled = true;
            post("/connected/revoke", { id: a.id }).then(function (j) { if (j.ok) connectedApps(wrap); else { btn.disabled = false; msg(card, j.error || "Could not disconnect.", true); } }).catch(function () { btn.disabled = false; msg(card, "The connection dropped, so this app may still be connected. Press Disconnect again.", true); });
          } }, ["Disconnect"]),
        ]));
        card.appendChild(h("div", { class: "acct-msg", "aria-live": "polite" }));
        sec.appendChild(card);
      });
      bind(wrap);
    }).catch(function () {});
  }
  // The balance the examples and the search run on (src/credits-start.js): the
  // one just topped up, else the newest open one.
  var justAdded = "";
  function startOn(balances) {
    var S = window.a402CreditsStart;
    if (!S) return null;
    var open = balances.filter(function (b) { return !b.disabled && !b.refund && b.balanceUsd > 0; }).sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
    var b = open.filter(function (x) { return justAdded && x.keyId === justAdded; })[0] || open[0];
    return b ? { keyId: b.keyId, open: S.asked(), tool: S.askedTool(), many: open.length > 1, name: balanceName(b) } : null;
  }
  // What the page says of a top-up that added nothing. The claim's
  // `refunded` is true only once the refund was sent; false or null means it
  // is still to come (a refund that failed is made by hand), so the page
  // never says "was refunded" of money that has not gone back. Two answers
  // say more: `awaitingApproval` (a payment made in USDC goes back in USDC
  // once we approve the refund) and `held` (the payment is held and no
  // refund is on its way, so the page promises none).
  function topupNotAdded(c) {
    var why = c.status === "over_balance_cap" ? "The top-up did not fit under the cap" : c.status === "topup_refused" ? "This balance could not take the top-up" : c.status === "over_limit" ? "The daily purchase limit was reached" : c.status === "not_completed" ? String(c.error || "This purchase can't be completed right now.").replace(/\.\s*$/, "") : "";
    if (!why) return "The top-up has not been confirmed yet. Reload in a moment.";
    if (c.held === true) return why + ". The top-up was not added.";
    return why + ". " + (c.refunded === true ? "The top-up was not added and was refunded in full." : c.awaitingApproval === true ? "The top-up was not added and will be refunded in full in USDC to the wallet that paid, once we approve the refund." : "The top-up was not added and will be refunded in full to the payment method that paid.");
  }
  // What is left to spend, under the page's title: the sum of the open
  // balances, and how many calls it is about good for when there is one.
  function balanceGlance(balances) {
    var open = balances.filter(function (b) { return !b.disabled && !b.refund; });
    if (!balances.length) return h("div", { class: "acct-now", hidden: true });
    var total = open.reduce(function (n, b) { return n + Number(b.balanceUsd || 0); }, 0);
    var one = open.length === 1 ? open[0] : null;
    return h("div", { class: "acct-now" }, [
      h("p", { class: "acct-now-k", text: "Left to spend" }),
      h("p", { class: "acct-now-amt", text: usdFine(total) }),
      h("p", { class: "acct-now-of", text: !open.length ? "No balance is open. Buy credits below to start a new one." : one ? (one.callsLeft && one.callsLeft.text ? one.callsLeft.text + "." : balanceName(one)) : "Across " + open.length + " balances, listed below." }),
    ]);
  }
  // What a top-up, a refund or a revoked key said, under the amount and kept
  // across the redraw that follows it.
  var pageNote = "", pageNoteNew = false;
  function done(text) { pageNote = text || ""; pageNoteNew = true; load(); }
  function render(s) {
    root.textContent = "";
    var news = document.getElementById("nl-balance"); // the news box below: the address typed for them, the box left unticked
    if (news && !news.value) news.value = s.email;
    var lede = document.querySelector(".page-head .lede"); // the way in; signed in, the amount takes its place
    if (lede) lede.hidden = true;
    var head = h("div", { class: "acct-head" }, [
      h("p", { class: "acct-msg", text: "Signed in as " + s.email }),
      h("button", { class: "btn btn-secondary btn-sm", type: "button", onclick: function () { post("/sign-out").catch(function () {}).then(function () { if (window.a402CreditsRun) window.a402CreditsRun.forget(); location.reload(); }); } }, ["Sign out"]),
    ]);
    root.appendChild(head);
    var said = h("p", { class: "acct-note", role: "status", tabindex: "-1", text: pageNote });
    if (pageNote) root.appendChild(said);
    // Back from a checkout that was left without paying (the cancel address, src/credits.js).
    if (new URLSearchParams(location.search).has("canceled")) root.appendChild(h("p", { class: "acct-note", id: "checkout-note", role: "status", text: "Checkout was canceled. Your card was not charged." }));
    var topup = new URLSearchParams(location.search).get("topup");
    if (topup) {
      var note = h("p", { class: "acct-msg", "aria-live": "polite", text: "Adding your top-up..." });
      root.appendChild(note);
      fetch("/api/credits/claim?session=" + encodeURIComponent(topup)).then(function (r) { return r.json(); }).then(function (c) {
        if (c.status === "topped_up") { justAdded = c.keyId || ""; pageNote = usd(c.addedUsd) + " added" + (c.combined ? " to the balance you combined this one into." : ". Balance now " + usdFine(c.balanceUsd) + "."); note.textContent = pageNote; history.replaceState(null, "", location.pathname + (fromTool ? "?tool=" + encodeURIComponent(fromTool) : "")); load(); return; }
        note.className = "acct-msg bad";
        note.textContent = topupNotAdded(c);
      }).catch(function () { note.className = "acct-msg bad"; note.textContent = topupNotAdded({}); });
    }
    allBalances = s.balances || [];
    // What is left comes first; each balance's own card is further down.
    var glance = balanceGlance(allBalances);
    root.insertBefore(glance, head);
    // Connected apps sit above the balances, so an app user sees first what
    // pays for their app (the section is absent while the connector is off).
    var apps = h("div");
    var on = s.continuePack ? null : startOn(allBalances);
    if (on) {
      // After a run the balance's card is drawn again from the server: amount, spent, calls and history.
      var sec = window.a402CreditsStart.mount(root, { keyId: on.keyId, open: on.open, tool: on.tool, onRun: function () {
        fetch(API + "/session.json", { credentials: "same-origin" }).then(function (r) { return r.status === 200 ? r.json() : null; }).then(function (t) {
          var b = t && (t.balances || []).filter(function (x) { return x.keyId === on.keyId; })[0];
          var old = root.querySelector('.acct-card[data-key="' + on.keyId + '"]');
          if (!b || !old) return;
          allBalances = t.balances;
          glance.replaceWith(glance = balanceGlance(allBalances));
          old.replaceWith(balanceCard(b, t.packs || [], t.lowNoticeUsd, { wait: t.approvalWaitMinutes, use: t.approvalUseMinutes }));
          // The same amount wherever the page names it.
          Array.prototype.forEach.call(document.querySelectorAll("#buy-to option, #combine-keep option, #combine-move option"), function (o) { if (o.value === b.keyId) o.textContent = leftName(b); });
          bind(root);
        }).catch(function () {});
      } });
      if (sec && on.many) sec.insertBefore(h("p", { text: "Runs are paid from: " + on.name + "." }), sec.querySelector(".st-choices"));
    }
    root.appendChild(apps);
    connectedApps(apps);
    var buy = buyBlock(s.packs || [], s.continuePack || "", s.useNote, allBalances);
    root.insertBefore(buy, s.continuePack ? apps : null);
    var combine = combineBlock(allBalances);
    if (combine) root.appendChild(combine);
    var list = h("div", { class: "acct-bal" });
    root.appendChild(list);
    if (!s.balances.length) list.appendChild(h("p", { class: "lede", text: "No balance is on this email yet." }));
    s.balances.forEach(function (b) { list.appendChild(balanceCard(b, s.packs || [], s.lowNoticeUsd, { wait: s.approvalWaitMinutes, use: s.approvalUseMinutes })); });
    root.appendChild(h("p", { class: "note", text: "Each balance holds at most " + usd(s.capUsd) + ". Credits never expire and carry no fees. " + (s.inactiveNote || "") }));
    bind(root);
    // The answer to the press just made, where the amount it changed is.
    if (pageNoteNew && pageNote) { pageNoteNew = false; window.scrollTo(0, 0); said.focus({ preventScroll: true }); }
  }
  function load() {
    fetch(API + "/session.json", { credentials: "same-origin" }).then(function (r) { return r.status === 200 ? r.json() : null; }).then(function (s) { if (s) render(s); else signInForm(); }).catch(function () { signInForm(); });
  }
  load();
})();
