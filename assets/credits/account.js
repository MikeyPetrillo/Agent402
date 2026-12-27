// /credits/account behavior: the sign-in form (an email, then the emailed
// six-digit code on the same page; a pack chosen on /credits rides along and
// its checkout opens as soon as the code signs in), and once signed in a new
// purchase and the balances with their history, top-up, spending limits, CSV,
// refund, new-key and revoke actions. Every
// value from the server is set as text, never as markup. The key is never put
// in a URL: actions name the key id, and a new key arrives in a POST answer.
// External file (site CSP drops inline script).
(function () {
  var root = document.getElementById("app");
  if (!root || !root.hasAttribute("data-api")) return;
  var API = root.getAttribute("data-api") || "/credits/account";
  // The packs on sale now, as the server rendered them on the page.
  var PACKS = (function () { try { var v = JSON.parse(root.getAttribute("data-packs") || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; } })();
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
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j._status = r.status; return j; }); });
  }

  // The pack chosen on /credits (?pack=), carried through the sign-in.
  var chosenPack = new URLSearchParams(location.search).get("pack") || "";
  // The utm_source this page was opened with, in the shape src/sale-source.js
  // keeps (the server drops any name not on its list); never stored.
  var saleSource = (function () { try { var v = new URLSearchParams(location.search).get("utm_source") || ""; return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(v) ? v : ""; } catch (e) { return ""; } })();
  // Both ride the sign-in, so the emailed link (opened with neither in its
  // address) lands in a session that still holds them.
  function signInBody(email) { var b = { email: email }; if (chosenPack) b.pack = chosenPack; if (saleSource) b.source = saleSource; return b; }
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
    if (b.disabled) return [b.revoked ? "Key revoked" : "Switched off", "off"];
    return ["Active", "ok"];
  }
  function msg(card, text, bad) { var m = card.querySelector(".acct-msg"); m.textContent = text || ""; m.className = "acct-msg" + (bad ? " bad" : ""); }
  function historyBlock(keyId, wrap) {
    fetch(API + "/history.json?key=" + encodeURIComponent(keyId), { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (hist) {
      if (!hist) return;
      wrap.textContent = "";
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
          h("tbody", null, byTool.map(function (t) { return h("tr", null, [h("td", null, [h("code", { text: t.tool })]), h("td", { text: String(t.calls) }), h("td", { text: usdFine(t.spentUsd) })]); })),
        ])]) : h("p", { text: "No calls yet." }),
      ]));
      var rows = (hist.holds || []).concat(hist.rows || []);
      var NAMES = { charge: "Charge", purchase: "Purchase", starter: "Starter balance (promotional)", topup: "Top-up", refund: "Refund", hold: "Held for a call", key: "New key issued", revoked: "Key revoked", repaid: "Charge repaid" };
      wrap.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Activity" }),
        rows.length ? h("div", { class: "tablewrap" }, [h("table", null, [
          h("thead", null, [h("tr", null, [h("th", { text: "Date" }), h("th", { text: "What" }), h("th", { text: "Tool" }), h("th", { text: "Amount" })])]),
          h("tbody", null, rows.slice(0, 100).map(function (r) {
            var sign = r.type === "charge" || r.type === "refund" || r.type === "hold" ? "-" : r.type === "key" || r.type === "revoked" ? "" : "+";
            return h("tr", null, [h("td", { text: String(r.at).slice(0, 16).replace("T", " ") }), h("td", { text: NAMES[r.type] || r.type }), h("td", null, r.tool ? [h("code", { text: r.tool })] : []), h("td", { text: r.type === "key" || r.type === "revoked" ? "" : sign + usdFine(r.amountUsd) })]);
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
          post("/refund", { key: b.keyId }).then(function (j) { msg(card, j.message || j.error || "", j._status >= 400); if (j._status < 400) setTimeout(load, 1200); else btn.disabled = false; })
            .catch(function () { btn.disabled = false; msg(card, "Could not take the refund request.", true); });
        } }, ["Refund the unspent balance"])]),
      ]);
  }
  function balanceCard(b, packs, lowNoticeUsd) {
    var st = stateOf(b);
    var open = !b.disabled && !b.refund;
    var card = h("div", { class: "acct-card", "data-key": b.keyId });
    card.appendChild(h("div", { class: "acct-head" }, [h("h2", { class: "acct-name", text: balanceName(b) }), h("span", { class: "acct-state " + st[1], text: st[0] })]));
    card.appendChild(h("div", { class: "acct-amt", text: usdFine(b.balanceUsd) }));
    // The balance in calls (src/credits-coverage.js callsLeft): by the tools this key used most, else the typical jobs.
    if (b.callsLeft && b.callsLeft.text) card.appendChild(h("p", { class: "acct-calls", text: b.callsLeft.text + "." }));
    card.appendChild(h("div", { class: "acct-meta" }, [
      h("span", { text: "Key id " + b.keyId }), b.use === "personal" ? h("span", { text: "Personal use" }) : null, h("span", { text: b.starter === true ? "Given " + usd(b.starterUsd) + " (promotional)" : "Loaded " + usd(b.loadedUsd) }), h("span", { text: "Spent " + usdFine(b.spentUsd) }),
      b.heldUsd > 0 ? h("span", { text: "Held " + usdFine(b.heldUsd) }) : null, h("span", { text: callsText(b.calls) }),
    ]));
    var actions = h("div", { class: "acct-row" });
    if (open && b.starter === true) actions.appendChild(h("p", { text: "A starter balance cannot be topped up. Buy credits below as a balance of their own." }));
    if (open && b.starter !== true) {
      var fits = packs.filter(function (p) { return p.usd <= b.roomUsd + 1e-9; });
      var sel = h("select", { id: "pack-" + b.keyId, disabled: fits.length ? null : true }, fits.length ? fits.map(function (p) { return h("option", { value: p.id, text: "Add " + usd(p.usd) }); }) : [h("option", { text: "No room under the cap" })]);
      actions.appendChild(h("label", { for: "pack-" + b.keyId }, ["Top up (room for " + usd(b.roomUsd) + ")", sel]));
      actions.appendChild(h("button", { class: "btn btn-primary", type: "button", disabled: fits.length ? null : true, onclick: function (e) {
        var btn = e.currentTarget; btn.disabled = true; msg(card, "Opening checkout...");
        post("/top-up", { key: b.keyId, pack: sel.value }).then(function (j) {
          if (j.url) { location.href = j.url; return; }
          btn.disabled = false; msg(card, j.error || "Could not start checkout.", true);
        }).catch(function () { btn.disabled = false; msg(card, "Could not start checkout.", true); });
      } }, ["Add to balance"]));
    }
    actions.appendChild(h("a", { class: "btn btn-secondary", href: API + "/history.csv?key=" + encodeURIComponent(b.keyId), download: "agent402-credits-" + b.keyId + ".csv" }, ["Download CSV"]));
    card.appendChild(actions);
    card.appendChild(h("div", { class: "acct-msg", "aria-live": "polite" }));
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
          }).catch(function () { btn.disabled = false; msg(card, "Could not issue a new key.", true); });
        } }, ["Issue a new key"])]),
        keyBox,
      ]));
      card.appendChild(refundSection(b, card));
      var lim = b.limits || {};
      var daily = h("input", { type: "number", min: "0", step: "0.01", inputmode: "decimal", id: "daily-" + b.keyId, value: lim.dailyUsd != null ? String(lim.dailyUsd) : "", placeholder: "No limit" });
      var perCall = h("input", { type: "number", min: "0", step: "0.001", inputmode: "decimal", id: "call-" + b.keyId, value: lim.perCallUsd != null ? String(lim.perCallUsd) : "", placeholder: "No limit" });
      card.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Spending limits" }),
        h("p", { text: "Set the most this key may spend in a day (UTC) and on one call. A credits call past either limit is refused and the key is not charged. Leave a field empty for no limit." }),
        h("div", { class: "acct-row" }, [
          h("label", { for: "daily-" + b.keyId }, ["Per day (USD)", daily]),
          h("label", { for: "call-" + b.keyId }, ["Per call (USD)", perCall]),
          h("button", { class: "btn btn-secondary", type: "button", onclick: function (e) {
            var btn = e.currentTarget; btn.disabled = true;
            post("/limits", { key: b.keyId, dailyUsd: daily.value === "" ? null : Number(daily.value), perCallUsd: perCall.value === "" ? null : Number(perCall.value) }).then(function (j) {
              btn.disabled = false; msg(card, j._status === 200 ? "Limits saved." : j.error || "Could not save the limits.", j._status !== 200);
            }).catch(function () { btn.disabled = false; msg(card, "Could not save the limits.", true); });
          } }, ["Save limits"]),
        ]),
      ]));
      card.appendChild(h("div", { class: "acct-section" }, [
        h("h3", { text: "Revoke the key" }),
        h("p", { text: "Stop the key working at once, for example if it leaked. Nothing is spent; the balance stays refundable to the payment method that paid, from this page." }),
        h("div", { class: "acct-row" }, [h("button", { class: "btn btn-secondary", type: "button", onclick: function (e) {
          if (!window.confirm("Revoke this key? It stops working at once.")) return;
          var btn = e.currentTarget; btn.disabled = true;
          post("/revoke", { key: b.keyId }).then(function (j) { msg(card, j.message || j.error || "", j._status >= 400); if (j._status < 400) setTimeout(load, 1200); else btn.disabled = false; })
            .catch(function () { btn.disabled = false; msg(card, "Could not revoke the key.", true); });
        } }, ["Revoke the key"])]),
      ]));
      var lowUsd = typeof b.lowNoticeUsd === "number" ? b.lowNoticeUsd : lowNoticeUsd;
      var cb = h("input", { type: "checkbox", checked: b.lowNotice ? true : null, onchange: function () { post("/low-notice", { key: b.keyId, on: cb.checked }); } });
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
    var asked = addTo ? post("/top-up", { key: addTo, pack: pack }) : post("/buy", saleSource ? { pack: pack, source: saleSource } : { pack: pack });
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
  function buyBlock(packs, cont, useNote, balances) {
    var want = cont || chosenPack;
    var card = h("div", { class: "acct-card" });
    var mine = addable(balances);
    var usdOf = function (id) { for (var i = 0; i < packs.length; i++) if (packs[i].id === id) return packs[i].usd; return 0; };
    var sel = h("select", { id: "buy-pack", disabled: packs.length ? null : true }, packs.length ? packs.map(function (p) { return h("option", { value: p.id, selected: p.id === want ? true : null, text: usd(p.usd) }); }) : [h("option", { text: "Not on sale" })]);
    // A returning buyer adds to the balance they hold unless they choose otherwise.
    var to = mine.length ? h("select", { id: "buy-to" }, mine.map(function (b) { return h("option", { value: b.keyId, text: balanceName(b) + " (" + usdFine(b.balanceUsd) + " left)" }); }).concat([h("option", { value: "", text: "A separate balance with its own key" })])) : null;
    var chose = false;
    function aim() { if (to && !chose) to.value = defaultTarget(balances, usdOf(sel.value)); }
    if (to) { to.addEventListener("change", function () { chose = true; }); sel.addEventListener("change", aim); }
    card.appendChild(h("div", { class: "acct-section", style: "margin-top:0" }, [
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
        card.appendChild(h("div", { class: "acct-head" }, [h("span", { class: "acct-id", text: a.app }), h("span", { class: "acct-state ok", text: "Connected" })]));
        card.appendChild(h("div", { class: "acct-meta" }, [
          h("span", { text: balanceName(allBalances.filter(function (x) { return x.keyId === a.keyId; })[0] || { keyId: a.keyId }) }), h("span", { text: "Spent today " + usdFine(a.spentTodayUsd) + " of " + usd(a.capUsd) }),
          h("span", { text: "Connected " + when(a.createdAt) }), h("span", { text: "Last used " + when(a.lastUsedAt) }),
          a.lastNetwork ? h("span", { text: "From " + a.lastNetwork }) : null,
        ]));
        var cap = h("input", { id: "cap-" + a.id, inputmode: "decimal", value: Number(a.capUsd).toFixed(2), "aria-label": "Daily cap in USD" });
        card.appendChild(h("div", { class: "acct-row" }, [
          h("label", { for: "cap-" + a.id }, ["Daily cap (USD, up to " + usd(c.capMaxUsd) + ")", cap]),
          h("button", { class: "btn btn-secondary", type: "button", onclick: function () {
            post("/connected/cap", { id: a.id, capUsd: cap.value }).then(function (j) { msg(card, j.ok ? "Cap saved: " + usd(j.capUsd) + " a day." : j.error || "Could not change the cap.", !j.ok); });
          } }, ["Save cap"]),
          h("button", { class: "btn btn-secondary", type: "button", onclick: function (e) {
            if (!window.confirm("Disconnect " + a.app + "? It stops paying from your credits at once.")) return;
            var btn = e.currentTarget; btn.disabled = true;
            post("/connected/revoke", { id: a.id }).then(function (j) { if (j.ok) connectedApps(wrap); else { btn.disabled = false; msg(card, j.error || "Could not disconnect.", true); } });
          } }, ["Disconnect"]),
        ]));
        card.appendChild(h("div", { class: "acct-msg", "aria-live": "polite" }));
        sec.appendChild(card);
      });
      bind(wrap);
    }).catch(function () {});
  }
  // The balance the start examples run on (src/credits-start.js): the one just
  // topped up, else the newest open one with few calls; a link that names an
  // example takes any open one.
  var justAdded = "";
  function startOn(balances) {
    var S = window.a402CreditsStart;
    if (!S) return null;
    var open = balances.filter(function (b) { return !b.disabled && !b.refund && b.balanceUsd > 0; }).sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
    var b = open.filter(function (x) { return justAdded && x.keyId === justAdded; })[0] || open.filter(function (x) { return (x.calls || 0) < S.few(); })[0] || (S.asked() ? open[0] : null);
    return b ? { keyId: b.keyId, open: S.asked(), many: open.length > 1, name: balanceName(b) } : null;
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
  // What a top-up that landed said, kept across the redraw that follows it.
  var addedNote = "";
  function render(s) {
    root.textContent = "";
    var head = h("div", { class: "acct-head" }, [
      h("p", { class: "acct-msg", text: "Signed in as " + s.email }),
      h("button", { class: "btn btn-secondary btn-sm", type: "button", onclick: function () { post("/sign-out").then(function () { location.reload(); }); } }, ["Sign out"]),
    ]);
    root.appendChild(head);
    if (addedNote) root.appendChild(h("p", { class: "acct-msg", role: "status", text: addedNote }));
    var topup = new URLSearchParams(location.search).get("topup");
    if (topup) {
      var note = h("p", { class: "acct-msg", "aria-live": "polite", text: "Adding your top-up..." });
      root.appendChild(note);
      fetch("/api/credits/claim?session=" + encodeURIComponent(topup)).then(function (r) { return r.json(); }).then(function (c) {
        if (c.status === "topped_up") { justAdded = c.keyId || ""; addedNote = usd(c.addedUsd) + " added. Balance now " + usdFine(c.balanceUsd) + "."; note.textContent = addedNote; history.replaceState(null, "", location.pathname); load(); return; }
        note.className = "acct-msg bad";
        note.textContent = topupNotAdded(c);
      }).catch(function () {});
    }
    allBalances = s.balances || [];
    // Connected apps sit above the balances, so an app user sees first what
    // pays for their app (the section is absent while the connector is off).
    var apps = h("div");
    var on = s.continuePack ? null : startOn(allBalances);
    if (on) {
      // After a run the balance's card is drawn again from the server: amount, spent, calls and history.
      var sec = window.a402CreditsStart.mount(root, { keyId: on.keyId, open: on.open, onRun: function () {
        fetch(API + "/session.json", { credentials: "same-origin" }).then(function (r) { return r.status === 200 ? r.json() : null; }).then(function (t) {
          var b = t && (t.balances || []).filter(function (x) { return x.keyId === on.keyId; })[0];
          var old = root.querySelector('.acct-card[data-key="' + on.keyId + '"]');
          if (!b || !old) return;
          allBalances = t.balances;
          old.replaceWith(balanceCard(b, t.packs || [], t.lowNoticeUsd));
          bind(root);
        }).catch(function () {});
      } });
      if (sec && on.many) sec.insertBefore(h("p", { text: "Runs are paid from: " + on.name + "." }), sec.querySelector(".st-choices"));
    }
    root.appendChild(apps);
    connectedApps(apps);
    var buy = buyBlock(s.packs || [], s.continuePack || "", s.useNote, allBalances);
    root.insertBefore(buy, s.continuePack ? apps : null);
    var list = h("div", { class: "acct-bal" });
    root.appendChild(list);
    if (!s.balances.length) list.appendChild(h("p", { class: "lede", text: "No balance is on this email yet." }));
    s.balances.forEach(function (b) { list.appendChild(balanceCard(b, s.packs || [], s.lowNoticeUsd)); });
    root.appendChild(h("p", { class: "note", text: "Each balance holds at most " + usd(s.capUsd) + ". Credits never expire and carry no fees. " + (s.inactiveNote || "") }));
    bind(root);
  }
  function load() {
    fetch(API + "/session.json", { credentials: "same-origin" }).then(function (r) { return r.status === 200 ? r.json() : null; }).then(function (s) { if (s) render(s); else signInForm(); }).catch(function () { signInForm(); });
  }
  load();
})();
