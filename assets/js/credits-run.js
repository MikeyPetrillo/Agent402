// "Run with my credits" (src/credits-run.js): draws a tool's form with its
// example filled in, runs it on a press and shows the answer. Used on a tool's
// own page ([data-credits-run]) and by the search on the balance page
// (credits-start.js). The run names a balance by its key id: no key is read,
// sent or put in an address, and nothing is kept in the browser unless the page
// says so (data-run-memory, src/credits-last-answer.js: the id, tool,
// price and time of each run whose answer may still be read, and a form left half way to sign in). Every value
// from the server is set as text; a picture is shown only from its own bytes.
// External file (site CSP drops inline script).
(function () {
  var API = "/credits/account/run";
  function el(tag, text, cls) { var e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
  function money(n) { var v = Math.round(Number(n || 0) * 1e4) / 1e4; return "$" + v.toFixed(4).replace(/0{1,2}$/, ""); }
  // A balance is cut, never rounded up: it is not shown as more than it holds.
  function left(n) { return money(Math.floor(Number(n || 0) * 1e4 + 1e-3) / 1e4); }
  function pressId() { var b = new Uint8Array(16); window.crypto.getRandomValues(b); return Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); }
  function link(text, href) { var a = el("a", text); a.href = href; return a; }

  // ---- the presses, kept in this browser while the page allows it ----------------
  // Every run whose answer was not seen yet stays, whatever is run after it: a
  // refused run takes away only its own record. Past RUNS_MAX the oldest seen
  // one goes first. A tab names its own runs by their ids (sessionStorage), so
  // a reload shows the answer this tab was on.
  var LAST = "a402-run:last", TYPED = "a402-run:typed", RUNS_MAX = 12;
  // The server knows a press for a day (src/credits-start.js PRESS_NOTED_MS): an older one is never sent again.
  var PRESS_LIFE_MS = 23 * 3600000, TYPED_LIFE_MS = 3600000, SEEN_LIFE_MS = 600000;
  function keeps() { return !!document.querySelector("[data-run-memory]"); }
  function drop(k) { try { localStorage.removeItem(k); } catch (e) {} }
  function put(k, v) { if (keeps()) try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function live(v, life) { return !!v && /^[a-z0-9][a-z0-9-]{0,99}$/.test(v.tool) && Date.now() - v.at >= 0 && Date.now() - v.at < life; }
  function kept(k, life) {
    var v = null;
    if (!keeps()) return null;
    try { v = JSON.parse(localStorage.getItem(k)); } catch (e) {}
    if (live(v, life)) return v;
    drop(k);
    return null;
  }
  // Newest first; one past its time is removed here.
  function runs() {
    var v = null, was = 0;
    if (!keeps()) return [];
    try { v = JSON.parse(localStorage.getItem(LAST)); } catch (e) {}
    v = v ? [].concat(v) : []; was = v.length;
    v = v.filter(function (r) { return live(r, r && r.seen ? SEEN_LIFE_MS : PRESS_LIFE_MS); }).sort(function (a, b) { return b.at - a.at; });
    if (v.length !== was || !was) keepRuns(v);
    return v;
  }
  function keepRuns(list) {
    while (list.length > RUNS_MAX) {
      var i = list.length - 1;
      while (i > 0 && !list[i].seen) i--;
      list.splice(i > 0 ? i : list.length - 1, 1);
    }
    if (list.length) put(LAST, list); else drop(LAST);
    ownRuns(list);
  }
  // This tab's own runs, of the ones still kept.
  function ownRuns(list, add) {
    var ids = [];
    try { ids = JSON.parse(sessionStorage.getItem(LAST)) || []; } catch (e) {}
    ids = (add ? [add] : []).concat(ids).filter(function (id, i, all) { return all.indexOf(id) === i && list.some(function (r) { return r.press === id; }); });
    try { if (ids.length) sessionStorage.setItem(LAST, JSON.stringify(ids)); else sessionStorage.removeItem(LAST); } catch (e) {}
    return ids;
  }
  function forget() { drop(LAST); drop(TYPED); ownRuns([]); }
  // Signed out or cleared in another tab: gone from this one too.
  window.addEventListener("storage", function (e) { if (e.key === null || e.key === LAST) { try { if (!localStorage.getItem(LAST)) ownRuns([]); } catch (x) {} } });
  function keepPress(press, tool, price) {
    if (!keeps()) return;
    var list = runs().filter(function (r) { return r.press !== press; });
    list.unshift({ press: press, tool: tool, price: price, at: Date.now() });
    keepRuns(list);
    ownRuns(list, press);
  }
  // Answered on the page: from now on only its answer is worth asking for again.
  // An answer drawn in a tab nobody is looking at is not seen until they do.
  function pressSeen(press) {
    if (document.hidden) { document.addEventListener("visibilitychange", function () { pressSeen(press); }, { once: true }); return; }
    var list = runs();
    list.forEach(function (r) { if (r.press === press) r.seen = 1; });
    keepRuns(list);
  }
  function pressOver(press) { keepRuns(runs().filter(function (r) { return r.press !== press; })); }
  // What this page has to show: this tab's last run first (else the browser's),
  // then every other one whose answer was not seen. slug: only that tool's.
  function toShow(slug) {
    var list = runs().filter(function (r) { return !slug || r.tool === slug; }), own = ownRuns(runs());
    var mine = list.filter(function (r) { return own.indexOf(r.press) >= 0; })[0], first = mine || list[0];
    return first ? [first].concat(list.filter(function (r) { return r !== first && !r.seen; })) : [];
  }
  function nameOf(tool, names) { return (names && names[tool] && names[tool].name) || label(tool); }
  // The runs left before their answers, asked about by their ids. A tool's own
  // page shows each of its own; the balance page shows the last one, and says
  // which others wait and where.
  function showLast(host, before, slug, name) {
    kept(TYPED, TYPED_LIFE_MS); // too old: removed here, whichever tool it was typed for
    var list = toShow(slug), one = null;
    (slug ? list : list.slice(0, 1)).forEach(function (v, i) { var b = showRun(host, before, v, i > 0, name); one = one || b; });
    if (!slug && list.length > 1) waiting(host, before, list.slice(1));
    return one;
  }
  // Another person may have left runs in this browser: only this account's are named.
  function waiting(host, before, all) {
    fetch(API + "/again", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ presses: all.map(function (r) { return { press: r.press, slug: r.tool }; }) }) })
      .then(function (r) { return r.json(); })
      .then(function (j) { var list = all.filter(function (r) { return j.mine && j.mine.indexOf(r.press) >= 0; }); if (list.length) say(list); })
      .catch(function () {});
    function say(list) {
    var tools = list.map(function (r) { return r.tool; }).filter(function (t, i, all) { return all.indexOf(t) === i; });
    var p = el("p", (list.length === 1 ? "1 more answer" : list.length + " more answers") + " not seen yet: ", "cx-waiting"), as = [];
    tools.forEach(function (t, i) { var a = link(nameOf(t), "/tools/" + encodeURIComponent(t) + "#run-with-credits"); as.push(a); if (i) p.appendChild(document.createTextNode(", ")); p.appendChild(a); });
    p.appendChild(document.createTextNode(list.length === 1 ? ". Open it to look." : ". Open each to look."));
    host.insertBefore(p, before && before.parentNode === host ? before : null);
    window.a402CreditsRun.tools(tools).then(function (names) { as.forEach(function (a, i) { a.textContent = nameOf(tools[i], names); }); }).catch(function () {});
    }
  }
  function showRun(host, before, v, more, name) {
    var title = more ? "An earlier answer" : "Your last answer";
    var box = el("section", null, "cx-box cx-last"), h = el("h3", title), said = el("p", "", "cx-said"), out = el("div", null, "cx-out"), row = el("div", null, "cx-row"), clear = el("button", "Clear", "btn btn-secondary btn-sm"), tries = 0, gone = false;
    clear.type = "button"; row.appendChild(clear);
    said.setAttribute("role", "status"); said.setAttribute("aria-live", "polite");
    out.hidden = true; box.hidden = true;
    [h, said, out, row].forEach(function (x) { box.appendChild(x); });
    host.insertBefore(box, before || null);
    function close() { gone = true; box.remove(); }
    clear.addEventListener("click", function () { pressOver(v.press); close(); });
    // Told: a new run may take this box off the page.
    function told() { box.setAttribute("data-told", ""); pressSeen(v.press); }
    function ask() {
      if (gone || !box.isConnected) return;
      fetch(API + "/again", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ press: v.press, slug: v.tool }) })
        .then(function (r) { return r.json().then(function (j) {
          // Not an answer of ours (answerOf): asked again, and nothing is removed.
          if (!j || typeof j.error !== "string" && !(r.status === 200 && (j.answer || j.shown)) || r.status >= 500 && !/\s/.test(j.error || "")) throw new Error("answer");
          j._status = r.status; return j;
        }); })
        .then(function (j) {
          if (gone) return;
          // The server names the tool of a run on this account; no other run is named.
          var tool = j.name || name || "Your run", what = (j.name || name ? tool + ", " : "") + new Date(v.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) + ". ";
          if (j._status === 200 && (j.answer || j.shown)) {
            h.textContent = title;
            said.className = "cx-said"; said.textContent = what + (j.chargedUsd != null ? money(j.chargedUsd) + " charged, once." : "");
            if (j.answer) showAnswer(out, j.answer, v.tool); else showShown(out, j.shown, v.tool);
            box.hidden = false; told(); return;
          }
          var unknown = j.unknown && !j.name;
          // Seen before and no longer held: nothing to tell.
          if (v.seen && j._status !== 429 && !j.working) { if (j._status < 500 && j._status !== 401 || j.name) pressOver(v.press); close(); return; }
          // Not this account's, and not left by this tab: another person's, so nothing is said.
          if (unknown && Date.now() - v.at >= 20000 && ownRuns(runs()).indexOf(v.press) < 0) { close(); return; }
          // Pressed a moment ago: it may still be on its way to us.
          if (unknown && Date.now() - v.at < 20000 && tries++ < 6) { setTimeout(ask, 4000); return; }
          box.hidden = false;
          if (j.working || j._status === 429) {
            h.textContent = "Still working";
            said.textContent = tool + " is still running. Its answer shows here, and it is charged once at most.";
            if (++tries < 60) setTimeout(ask, 4000); else said.textContent = tool + " has not finished yet. Reload this page to look again; it is charged once at most.";
            return;
          }
          h.textContent = more ? "An earlier run" : "Your last run";
          said.className = "cx-said";
          if (j._status === 401) { said.textContent = "Sign in to see the answer of the run you left. "; said.appendChild(link("Sign in", "/credits/account" + (name ? "?tool=" + encodeURIComponent(v.tool) : ""))); return; }
          if (unknown) { said.textContent = what + "We have no record of this run on this account, so it most likely never reached us. A charge would show on your balance."; box.setAttribute("data-told", ""); return; } // not marked seen: it may be another person's
          said.textContent = what + (j.error || "It could not be read right now.");
          // Its own end, whatever it was, is told; a fault of ours is asked again next time.
          if (j._status < 500 || j.name) told();
        }).catch(function () { if (!gone && ++tries < 5) setTimeout(ask, 4000); });
    }
    ask();
    return box;
  }
  // An answer drawn under the edge of the screen is brought into view.
  function reveal(said, out) {
    if (out.hidden || out.getBoundingClientRect().top < window.innerHeight * 0.75) return;
    var still = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    said.style.scrollMarginTop = "90px";
    said.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
  }
  // A refusal that came with no sentence of its own, in words.
  function refusal(status) {
    if (status === 413) return "This is too long for one run, so it was not run and nothing was taken from your balance. Shorten it and press again.";
    if (status === 408 || status === 415 || status === 429 || status === 503) return "We could not take this run just now, so nothing was taken from your balance. Try again in a moment.";
    return "";
  }
  // An answer this server wrote: what was asked for, or a refusal in our own
  // words. Anything else came from the way here (the host's edge answers 502
  // {"status":"error","message":"Application failed to respond"} while the server
  // restarts, a proxy answers a page of its own): the run may have been made and
  // charged, so it is thrown as a dropped connection is, and the press is kept.
  function answerOf(r) {
    return r.json().catch(function () { return null; }).then(function (j) {
      if (!j || typeof j !== "object") j = {};
      var word = typeof j.error === "string" ? j.error : "";
      if (!/\s/.test(word) && !(r.status === 200 && (j.answer || j.shown))) {
        // Turned away at our door with a machine's word ("payload-too-large", "busy"), or too long for any door: not run.
        if (!refusal(r.status) || !(word || r.status === 413 || r.status === 415)) throw new Error("answer");
        j.error = refusal(r.status);
      }
      j._status = r.status; return j;
    });
  }
  // The words for a run whose answer was lost, asked for again and turned away
  // before it was looked up (signed out, too many at once, a new price): it says
  // nothing of that run, so its press is kept. "" when the answer ends the press.
  function stillWaits(j) {
    if (j._status === 409 && j.priceUsd) return "The price is now " + j.price + ". Press again to get your earlier run's answer; if it never ran, it runs at that price. It is charged once at most.";
    if (j._status === 401) return "Sign in again to get your earlier run's answer. It is charged once at most.";
    return [403, 408, 429, 503].indexOf(j._status) >= 0 ? "We could not look up your earlier run just now. Press again in a moment to get its answer; it is charged once at most." : "";
  }

  // ---- the answer, in words -----------------------------------------------------
  function label(key) {
    var s = String(key).replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, function (m, a, b) { return a + " " + b; }).trim();
    s = s.split(" ").map(function (w) { return /^[A-Z]{2,}$/.test(w) ? w : w.toLowerCase(); }).join(" ").replace(/\b(url|id|ip|usd|pdf|html|json|api|dns|ssl|http)\b/g, function (w) { return w.toUpperCase(); });
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  // A string holding a file's bytes: [mime, base64], or null.
  var MAGIC = [["iVBORw0KGgo", "image/png"], ["/9j/", "image/jpeg"], ["R0lGOD", "image/gif"], ["JVBERi0", "application/pdf"]];
  function fileIn(v) {
    if (typeof v !== "string" || v.length < 60) return null;
    var m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+\/=\s]+)$/i.exec(v);
    if (m) return [m[1].toLowerCase(), m[2]];
    for (var i = 0; i < MAGIC.length; i++) if (v.indexOf(MAGIC[i][0]) === 0 && /^[A-Za-z0-9+\/=\s]+$/.test(v)) return [MAGIC[i][1], v];
    if (v.length > 2000 && /^[A-Za-z0-9+\/=]+$/.test(v)) return ["application/octet-stream", v];
    return null;
  }
  // The name a file answer gives itself, as a plain file name. Marks nobody can
  // see are taken out first (control characters, a soft hyphen, zero-width and
  // text-direction marks, fillers, variation selectors, tag characters): one can
  // make "receipt.exe" read as "receiptexe." or as another file's name.
  var UNSEEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|\udb40[\udc00-\udfff]/g;
  function fileName(o) {
    var n = o && (o.filename || o.fileName);
    if (typeof n === "string") n = n.slice(0, 1000).replace(UNSEEN, "").trim();
    return typeof n === "string" && /^[^\/\\:*?"<>|\u0000-\u001f]{1,120}$/.test(n) && n.charAt(0) !== "." ? n : "";
  }
  function words(v, files, pad, depth, holder) {
    if (v === null || v === undefined || v === "") return "none";
    if (typeof v === "boolean") return v ? "yes" : "no";
    if (typeof v !== "object") {
      var f = fileIn(v);
      if (f) {
        var t0 = holder && (holder.contentType || holder.mimeType);
        files.push([f[0] === "application/octet-stream" && typeof t0 === "string" ? t0.split(";")[0].trim().toLowerCase() : f[0], f[1], fileName(holder)]);
        return "see the file";
      }
      return String(v);
    }
    if (depth > 12) return JSON.stringify(v);
    var inner = pad + "  ";
    if (Array.isArray(v)) {
      if (!v.length) return "none";
      return "\n" + v.map(function (x, i) {
        var t = words(x, files, inner, depth + 1);
        return pad + (x !== null && typeof x === "object" ? (i + 1) + "." + (t.charAt(0) === "\n" ? t : " " + t) : "- " + t);
      }).join("\n");
    }
    var keys = Object.keys(v);
    if (!keys.length) return "none";
    return "\n" + keys.map(function (k) {
      var t = words(v[k], files, inner, depth + 1, v);
      if (t.charAt(0) !== "\n" && t.indexOf("\n") >= 0) t = "\n" + t;
      return pad + label(k) + ":" + (t.charAt(0) === "\n" ? "" : " ") + t;
    }).join("\n");
  }
  function copyButton(text, name) {
    var b = el("button", name, "btn btn-secondary");
    b.type = "button";
    b.addEventListener("click", function () {
      function said(t) { b.textContent = t; setTimeout(function () { b.textContent = name; }, 2000); }
      function no() { said("Not copied: select the text above"); }
      try { navigator.clipboard.writeText(text).then(function () { said("Copied"); }, no); } catch (e) { no(); }
    });
    return b;
  }
  var EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "application/pdf": "pdf", "audio/mpeg": "mp3", "audio/wav": "wav", "video/mp4": "mp4", "audio/mp3": "mp3", "audio/ogg": "ogg", "video/webm": "webm", "text/csv": "csv", "application/zip": "zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx", "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx" };
  function showFile(out, type, b64, name, own) {
    if (/^image\/(png|jpeg|gif|webp)$/.test(type)) {
      var img = el("img");
      img.alt = "The picture this run made";
      img.src = "data:" + type + ";base64," + b64;
      out.appendChild(img);
    }
    var a = link("Download the file", "#");
    a.className = "btn btn-secondary";
    a.setAttribute("download", own || name + "." + (EXT[type] || "bin"));
    // Saved, never opened as a page of this site: the bytes carry no type of their own.
    var raw = atob(b64.replace(/\s+/g, "")), bytes = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    a.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    var row = el("div", null, "cx-row");
    row.appendChild(a);
    out.appendChild(row);
  }
  function region(text, name) { var p = el("pre", text); p.tabIndex = 0; p.setAttribute("role", "region"); p.setAttribute("aria-label", name); return p; }
  // The one text a person ran the tool for, and the rest of the answer:
  // { text, rest }, or null when the answer has no such part. The chat shapes
  // first, then a field named for what it holds. A field that only repeats
  // the input is not an answer.
  var MAIN = ["answer", "translation", "translatedText", "translated", "markdown", "transcript", "summary", "text", "content", "output", "result"];
  function mainText(j, input) {
    if (!j || typeof j !== "object" || Array.isArray(j)) return null;
    function parts(list) { return (Array.isArray(list) ? list : []).map(function (p) { return p && typeof p.text === "string" && p.thought !== true && (!p.type || /^(text|output_text)$/.test(p.type)) ? p.text : ""; }).filter(Boolean).join("\n\n"); }
    function without(k) { var o = {}; Object.keys(j).forEach(function (x) { if (x !== k) o[x] = j[x]; }); return o; }
    var c = Array.isArray(j.choices) && j.choices[0] && j.choices[0].message, t = "";
    if (c) { t = typeof c.content === "string" ? c.content : parts(c.content); return t.trim() ? { text: t, rest: without("choices") } : null; }
    if (Array.isArray(j.candidates) && j.candidates[0] && j.candidates[0].content) { t = parts(j.candidates[0].content.parts); return t.trim() ? { text: t, rest: without("candidates") } : null; }
    if (Array.isArray(j.content)) { t = parts(j.content); if (t.trim()) return { text: t, rest: without("content") }; }
    if (Array.isArray(j.output)) { t = j.output.map(function (o) { return o && o.type === "message" ? parts(o.content) : ""; }).filter(Boolean).join("\n\n"); if (t.trim()) return { text: t, rest: without("output") }; }
    var given = Object.keys(input || {}).map(function (k) { return input[k]; });
    for (var i = 0; i < MAIN.length; i++) {
      var v = j[MAIN[i]];
      if (typeof v === "string" && v.trim() && given.indexOf(v) < 0 && !fileIn(v)) return { text: v, rest: without(MAIN[i]) };
    }
    return null;
  }
  function fold(name, text, about, copy) {
    var d = el("details"), r = el("div", null, "cx-row");
    d.appendChild(el("summary", name));
    d.appendChild(region(text.length > 200000 ? text.slice(0, 200000) + "\n..." : text, about));
    r.appendChild(copyButton(text, copy));
    d.appendChild(r);
    return d;
  }
  // A ready example's answer (src/credits-start.js `show`), with the same controls.
  function showShown(out, s, slug) {
    out.textContent = "";
    var m = s.kind === "image" ? /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/i.exec(s.src || "") : null;
    if (m) { showFile(out, m[1], m[2], slug); var img = out.querySelector("img"); if (img && s.alt) img.alt = s.alt; }
    else {
      out.appendChild(region(s.text || "", "The answer"));
      var row = el("div", null, "cx-row"); row.appendChild(copyButton(s.text || "", "Copy the answer")); out.appendChild(row);
    }
    if (s.ai) out.appendChild(el("p", "AI-generated."));
    out.hidden = false;
  }
  // ---- a long answer, laid out (READABLE_VIEWS in src/credits-run.js) -------------
  function at(v, path) { return String(path).split(".").reduce(function (o, k) { return o !== null && typeof o === "object" ? o[k] : undefined; }, v); }
  function has(v) { return !(v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)); }
  // One value in a sentence's room: an object as "label: value", a list one to a line.
  function brief(v) {
    if (Array.isArray(v)) return v.map(brief).join("\n");
    if (v !== null && typeof v === "object") return Object.keys(v).filter(function (k) { return k !== "url" && !(k === "slug" && v.name) && has(v[k]); }).map(function (k) { return k === "name" || k === "state" ? String(v[k]) : label(k) + ": " + brief(v[k]); }).join(", ");
    return words(v, [], "", 0);
  }
  function drawView(view, json) {
    var box = el("div", null, "cx-view");
    view.forEach(function (s) {
      var rows = s.at ? at(json, s.at) : null, texts = [].concat.apply([], (s.text || []).map(function (p) { return at(json, p); })).filter(has);
      if (!Array.isArray(rows)) rows = [];
      if (!rows.length && !texts.length && !s.none) return;
      var sec = el(s.open ? "section" : "details"), name = s.title + (s.items && rows.length ? " (" + rows.length + ")" : "");
      sec.appendChild(el(s.open ? "h3" : "summary", name));
      texts.forEach(function (t) { sec.appendChild(el("p", String(t))); });
      if (!rows.length) { if (s.none) sec.appendChild(el("p", s.none)); }
      else if (s.table) {
        var t = el("table"), h = el("tr"), head = el("thead"), body = el("tbody");
        t.setAttribute("aria-label", s.title);
        s.table.forEach(function (c) { var th = el("th", c[1]); th.scope = "col"; h.appendChild(th); });
        rows.forEach(function (r) {
          var tr = el("tr");
          s.table.forEach(function (c) { var v = at(r, c[0]), td = el("td", has(v) ? brief(v) : "not known"); if (c[2] && has(at(r, c[2]))) td.appendChild(el("small", brief(at(r, c[2])))); tr.appendChild(td); });
          body.appendChild(tr);
        });
        head.appendChild(h); t.appendChild(head); t.appendChild(body); sec.appendChild(t);
      } else rows.forEach(function (r) {
        var d = el("details"), dl = el("dl");
        d.appendChild(el("summary", s.items.map(function (c) { return Array.isArray(c) ? brief(at(r, c[0])) + " " + c[1] : brief(at(r, c)); }).join(": ")));
        s.fields.forEach(function (f) { var v = at(r, f[0]); if (has(v)) { dl.appendChild(el("dt", f[1])); dl.appendChild(el("dd", brief(v))); } });
        d.appendChild(dl); sec.appendChild(d);
      });
      box.appendChild(sec);
    });
    return box;
  }
  function showAnswer(out, a, slug, input, view) {
    out.textContent = "";
    if (a.file) showFile(out, a.type, a.file, slug);
    else {
      // What the person asked for stands first and is what copies; the rest is folded.
      var main = mainText(a.json, input), files = [], text = a.json === undefined ? String(a.text || "") : words(main ? main.rest : a.json, files, "", 0).replace(/^\n/, "");
      files.forEach(function (f) { showFile(out, f[0], f[1], slug, f[2]); });
      var drawn = view && a.json !== null && typeof a.json === "object" ? drawView(view, a.json) : null;
      if (drawn && drawn.firstChild) {
        // Laid out for a person: the whole answer copies as words.
        var whole = words(a.json, [], "", 0).replace(/^\n/, ""), r0 = el("div", null, "cx-row");
        out.appendChild(drawn);
        r0.appendChild(copyButton(whole, "Copy the answer"));
        out.appendChild(r0);
      } else {
        if (main || !files.length) {
          var first = main ? main.text : text, row = el("div", null, "cx-row");
          out.appendChild(region(first || "The run finished with an empty answer.", "The answer"));
          row.appendChild(copyButton(first, "Copy the answer"));
          out.appendChild(row);
        }
        if ((main || files.length) && text && text !== "none") out.appendChild(fold("About this answer", text, "More about the answer", "Copy these details"));
      }
      if (a.json !== undefined) {
        var raw = JSON.stringify(a.json, null, 2), data = fold("The same answer as data (JSON)", raw, "The answer as data", "Copy the data");
        var save = link("Save the data", URL.createObjectURL(new Blob([raw], { type: "application/octet-stream" })));
        save.className = "btn btn-secondary"; save.setAttribute("download", slug + ".json");
        data.querySelector(".cx-row").appendChild(save);
        out.appendChild(data);
      }
    }
    if (a.ai) out.appendChild(el("p", "AI-generated."));
    out.hidden = false;
  }

  // The question a chat's messages ask, when they are one message in words; else null.
  function asked1(v, shape) {
    var m = Array.isArray(v) && v.length === 1 ? v[0] : null;
    if (!m || typeof m !== "object" || m.role !== "user" || Object.keys(m).length !== 2) return null;
    if (shape !== "parts") return typeof m.content === "string" ? m.content : null;
    var p = Array.isArray(m.parts) && m.parts.length === 1 ? m.parts[0] : null;
    return p && typeof p.text === "string" && Object.keys(p).length === 1 ? p.text : null;
  }

  // ---- the form -------------------------------------------------------------------
  var made = 0;
  // opts: keyId (the balance page's balance; absent on a tool page, which asks
  // which balances this person holds once the form is used), onRun(answer).
  function draw(host, cfg, opts) {
    opts = opts || {};
    var id = "cx" + (++made), box = el("form", null, "cx-box"), press = null, pressedAt = 0, asked = null, pick = null, controls = [], lost = false;
    // Another input is another run. One whose answer was cut off on the way is
    // shown under the form before it is left.
    function another() {
      if (press && lost && keeps() && box.parentNode) runs().forEach(function (r) { if (r.press === press) showRun(box.parentNode, box.nextSibling, r, false, cfg.name); });
      press = null; lost = false;
    }
    box.noValidate = true;
    // The packs page, told which tool to link back to.
    var packs = "/credits?tool=" + encodeURIComponent(cfg.slug);
    var more = null;
    // A chat asks one question; everything else its tool takes stays folded.
    var chats = cfg.fields.some(function (f) { return f.type === "chat" || f.question; });
    cfg.fields.forEach(function (f, i) {
      var d = el("div", null, "cx-field"), c, v = f.value, name = id + "-" + i;
      var l = el("label", f.question ? "Your question" : label(f.key) + (f.required ? "" : " (optional)"));
      l.htmlFor = name;
      if (f.choices || f.type === "boolean") {
        c = el("select");
        (f.required && v !== undefined ? [] : [""]).concat(f.choices || ["true", "false"]).forEach(function (o) { var x = el("option", f.type === "boolean" && o ? (o === "true" ? "Yes" : "No") : o || "Not set"); x.value = o; c.appendChild(x); });
      } else if (f.type === "json" || f.type === "lines" || f.type === "chat" || f.question || (f.type === "string" && typeof v === "string" && (v.length > 80 || v.indexOf("\n") >= 0))) c = el("textarea");
      else { c = el("input"); c.type = "text"; if (f.type === "number" || f.type === "integer") c.inputMode = "decimal"; }
      c.id = name; c.name = f.key; c.autocomplete = "off";
      if (f.type === "chat") { l.textContent = "Your question"; c.value = asked1(v, f.shape) || ""; }
      else if (v !== undefined) c.value = f.type === "lines" ? v.join("\n") : typeof v === "string" ? v : JSON.stringify(v, null, f.type === "json" ? 1 : 0);
      var err = el("p", "", "cx-err"); err.id = name + "e"; err.setAttribute("aria-live", "polite");
      var by = [err.id];
      d.appendChild(l); d.appendChild(c); d.appendChild(err);
      var help = (f.type === "lines" ? "One per line. " : "") + (f.help && !f.question && f.type !== "chat" ? f.help.charAt(0).toUpperCase() + f.help.slice(1) : "");
      if (help) { var p = el("p", help.trim()); p.id = name + "h"; by.unshift(p.id); d.appendChild(p); }
      c.setAttribute("aria-describedby", by.join(" "));
      if (f.required) c.setAttribute("aria-required", "true");
      c.addEventListener("input", function () { another(); wrong(k, ""); });
      var k = { f: f, el: c, err: err, value: function () { return k.el.value; }, put: function (t) { k.el.value = t; } };
      if (f.type === "chat") chatBox(k, d, l, name);
      controls.push(k);
      if (chats ? f.type === "chat" || f.question : v !== undefined || f.required) box.appendChild(d);
      else {
        if (!more) { more = el("details", null, "cx-field"); more.appendChild(el("summary", "More options")); }
        more.appendChild(d);
      }
    });
    if (more) box.appendChild(more);
    if (cfg.modelBacked) box.appendChild(el("p", "A model makes this answer, so check anything that matters."));
    if (cfg.slow) box.appendChild(el("p", "This one can take a minute or more. Keep the page open."));
    var row = el("div", null, "cx-row"), btn = el("button", "", "btn btn-primary"), said = el("p", "", "cx-said"), out = el("div", null, "cx-out");
    btn.type = "button";
    function priced(text) { btn.textContent = "Run with my credits for " + text; }
    priced(cfg.price);
    said.setAttribute("role", "status"); said.setAttribute("aria-live", "polite");
    out.hidden = true;
    row.appendChild(btn); box.appendChild(row); box.appendChild(said); box.appendChild(out);
    host.appendChild(box);

    function say(text, bad, links) {
      said.textContent = text || ""; said.className = "cx-said" + (bad ? " bad" : "");
      (links || []).forEach(function (a, i) { said.appendChild(document.createTextNode(i ? " or " : " ")); said.appendChild(a); });
      if (links && links.length) said.appendChild(document.createTextNode("."));
    }
    // One question in words, or the messages the tool takes as code: the same
    // field in two views, each written from the other.
    function chatBox(k, d, l, name) {
      var words = k.el, code = el("textarea"), b = el("button", "Show as code", "btn btn-secondary btn-sm"), row = el("div", null, "cx-row");
      code.id = name + "c"; code.hidden = true; code.spellcheck = false; code.className = "cx-code";
      code.setAttribute("aria-describedby", k.err.id); code.setAttribute("aria-required", "true");
      code.addEventListener("input", function () { another(); wrong(k, ""); });
      b.type = "button"; row.appendChild(b);
      d.insertBefore(code, k.err); d.appendChild(row);
      function asCode(t) { return t.trim() ? JSON.stringify([k.f.shape === "parts" ? { role: "user", parts: [{ text: t }] } : { role: "user", content: t }], null, 1) : ""; }
      function show(el1) { k.el = el1; words.hidden = el1 !== words; code.hidden = el1 !== code; l.htmlFor = el1.id; l.textContent = el1 === words ? "Your question" : "Messages, as code"; b.textContent = el1 === words ? "Show as code" : "Show as a question"; }
      function toWords(t) {
        var q = null;
        if (!t.trim()) q = ""; else try { q = asked1(JSON.parse(t), k.f.shape); } catch (e) {}
        if (q === null) return false;
        words.value = q; show(words); return true;
      }
      b.addEventListener("click", function () {
        wrong(k, "");
        if (k.el === words) { code.value = asCode(words.value); show(code); }
        else if (!toWords(code.value)) { wrong(k, "This holds more than one question in words, so it stays as code."); return; }
        k.el.focus();
      });
      k.value = function () { return k.el === words ? asCode(words.value) : code.value; };
      k.put = function (t) { if (!toWords(t)) { code.value = t; show(code); } };
    }
    function wrong(k, text) { k.err.textContent = text; if (text) k.el.setAttribute("aria-invalid", "true"); else k.el.removeAttribute("aria-invalid"); }
    function read() {
      var o = {}, first = null;
      controls.forEach(function (k) {
        var f = k.f, raw = k.value(), t = raw.trim(), bad = "";
        if (!t) { if (f.required) bad = "Fill this in first."; }
        else if (f.type === "number" || f.type === "integer") { var n = Number(t); if (!isFinite(n)) bad = "This takes a number."; else o[f.key] = n; }
        else if (f.type === "boolean") o[f.key] = t === "true";
        else if (f.type === "lines") o[f.key] = raw.split("\n").map(function (x) { return x.trim(); }).filter(Boolean);
        else if (f.type === "json" || f.type === "chat") { try { o[f.key] = JSON.parse(t); } catch (e) { if (/^[[{"]/.test(t) || (f.value !== undefined && typeof f.value !== "string")) bad = "This could not be read. Keep its brackets and quotes as in the example."; else o[f.key] = raw; } }
        else o[f.key] = raw;
        wrong(k, bad);
        if (bad && !first) first = k.el;
      });
      if (!first) return o;
      var d = first.closest("details"); if (d) d.open = true;
      first.focus();
      return null;
    }
    function signIn() { say("Sign in with your email to run this. Nothing was taken from your credits.", false, [link("Sign in", "/credits/account?tool=" + encodeURIComponent(cfg.slug)), link("buy credits by card", packs)]); }
    // Which balances pay, asked once the form is used and never on arrival.
    function balances() {
      if (opts.keyId) return Promise.resolve([{ keyId: opts.keyId }]);
      if (asked) return asked;
      asked = fetch(API + "/balances.json", { credentials: "same-origin" }).then(function (r) { if (!r.ok) throw new Error("balances"); return r.json(); }).then(function (j) {
        if (!j.signedIn) { asked = null; return null; }
        if (j.balances.length > 1 && !pick) {
          var d = el("div", null, "cx-field"), l = el("label", "Pay from");
          pick = el("select"); pick.id = id + "-from"; l.htmlFor = pick.id;
          j.balances.forEach(function (b) { var o = el("option", b.name + " (" + left(b.balanceUsd) + " left)"); o.value = b.keyId; pick.appendChild(o); });
          pick.addEventListener("change", another);
          d.appendChild(l); d.appendChild(pick); box.insertBefore(d, row);
        }
        return j.balances;
      });
      asked.catch(function () { asked = null; });
      return asked;
    }
    if (!opts.keyId) {
      var first = function () { box.removeEventListener("focusin", first); balances().then(function (b) { if (b === null && !said.textContent) signIn(); }).catch(function () {}); };
      box.addEventListener("focusin", first);
    }
    // Left to sign in or pay: what was typed comes back with the buyer.
    host.addEventListener("click", function (e) {
      var a = e.target.closest && e.target.closest("a[href]");
      if (!a || !/^(\/credits(\/account)?\?|#buy-pack$)/.test(a.getAttribute("href"))) return;
      var typed = {};
      controls.forEach(function (k) { typed[k.f.key] = k.value(); });
      put(TYPED, { tool: cfg.slug, typed: typed, at: Date.now() });
    });
    var back = kept(TYPED, TYPED_LIFE_MS);
    // On the balance page it is only read: the form it was typed in, on the tool's
    // own page, takes it back and removes it.
    if (back && back.tool === cfg.slug && back.typed) { controls.forEach(function (k) { if (typeof back.typed[k.f.key] === "string") k.put(back.typed[k.f.key]); }); if (!opts.keyId) drop(TYPED); }
    // Enter in a field spends nothing: it goes on to the button, which carries the price.
    box.addEventListener("submit", function (e) { e.preventDefault(); btn.focus(); });
    function busy(on) { if (on) btn.setAttribute("aria-disabled", "true"); else btn.removeAttribute("aria-disabled"); }
    btn.addEventListener("click", function () {
      if (btn.getAttribute("aria-disabled") === "true") return;
      var input = read();
      if (!input) { say("Check the field above. Nothing was taken from your credits.", true); return; }
      if (press && Date.now() - pressedAt > PRESS_LIFE_MS) { press = null; lost = false; say("That run was over a day ago, so its answer can no longer be read. If it was charged, the charge shows on your balance. Press again to run it new.", true); return; }
      Array.prototype.forEach.call(document.querySelectorAll(".cx-last[data-told]"), function (x) { x.remove(); });
      var sent = false, answered = false;
      busy(true); out.hidden = true; out.textContent = ""; say("Running...");
      try { box.dispatchEvent(new Event("a402-run")); } catch (e) {}
      balances().then(function (b) {
        if (b === null) { busy(false); signIn(); return; }
        if (!b.length) { busy(false); say("No credits are left on this account, and nothing was charged to your card.", true, [link("Buy credits by card", packs)]); return; }
        // One id per press, kept until that press is answered: a press whose
        // answer was lost asks for the same run again, never a second charge.
        if (!press) { press = pressId(); pressedAt = Date.now(); }
        var asking = press;
        keepPress(asking, cfg.slug, cfg.price); sent = true;
        return fetch(API, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: cfg.slug, input: input, key: pick ? pick.value : b[0].keyId, priceUsd: cfg.priceUsd, press: press }) })
          .then(answerOf)
          .then(function (j) {
            answered = true;
            busy(false);
            if (j._status === 200 && j.answer) {
              press = null; lost = false; pressSeen(asking);
              try { showAnswer(out, j.answer, cfg.slug, input, cfg.view); } catch (e) { out.textContent = ""; out.appendChild(region(JSON.stringify(j.answer.json || j.answer.text || "", null, 2), "The answer")); out.hidden = false; }
              say("Done." + (j.chargedUsd != null ? " " + money(j.chargedUsd) + " charged." : "") + (j.balanceUsd != null ? " " + left(j.balanceUsd) + " left." : ""));
              if (pick && j.balanceUsd != null) { var o = pick.options[pick.selectedIndex]; o.textContent = o.textContent.replace(/\(\$[\d.]+ left\)$/, "(" + left(j.balanceUsd) + " left)"); }
              if (opts.onRun) opts.onRun(j);
              reveal(said, out);
              return;
            }
            if (j._status === 409 && j.priceUsd) { cfg.priceUsd = j.priceUsd; priced(j.price); }
            if (j._status === 401) asked = null;
            var waits = lost ? stillWaits(j) : "";
            if (waits) { say(waits, true, j._status === 401 ? [link("Sign in", "/credits/account?tool=" + encodeURIComponent(cfg.slug))] : null); return; }
            // Still running under this press: it is asked again as the same one.
            if (j._status !== 409 || j.priceUsd) { press = null; lost = false; pressOver(asking); }
            if (j._status === 401) { signIn(); return; }
            say(j.error, true, j._status === 402 ? [link("Add credits or change a limit", opts.keyId ? "#buy-pack" : "/credits/account?tool=" + encodeURIComponent(cfg.slug))] : null);
          });
      }).catch(function () {
        busy(false);
        if (answered) return;
        // Dropped before the run was sent: there is no answer to come back for.
        if (!sent && !press) { say("We could not be reached, so nothing was run and nothing was taken. Check your connection and press again.", true); return; }
        lost = true;
        say("The connection dropped. Press again to get this run's answer; it is charged once at most.", true);
      });
    });
    // For a second way to pay on a tool's own page (assets/js/wallet-pay.js): this
    // form's row of buttons and its input, so the page has one set of fields.
    box.a402Form = {
      row: row,
      read: read,
      fill: function (o) { controls.forEach(function (k) { var v = o[k.f.key]; k.put(v === undefined ? "" : k.f.type === "lines" && Array.isArray(v) ? v.join("\n") : typeof v === "string" ? v : JSON.stringify(v, null, k.f.type === "json" ? 1 : 0)); wrong(k, ""); }); },
      lock: function (on) { Array.prototype.forEach.call(box.querySelectorAll(".cx-field input,.cx-field textarea,.cx-field select"), function (c) { if (c === pick) return; if (c.tagName === "SELECT") c.disabled = !!on; else c.readOnly = !!on; }); },
      clear: function () { out.hidden = true; out.textContent = ""; say(""); }
    };
    return box;
  }
  window.a402CreditsRun = {
    draw: draw, showShown: showShown, showLast: showLast, forget: forget, answerOf: answerOf, stillWaits: stillWaits, reveal: reveal, keepPress: keepPress, pressSeen: pressSeen, pressOver: pressOver,
    // How a search's tools run from the page: { slug: config | { free } | {} }.
    tools: function (slugs) { return fetch(API + "/tools.json?slugs=" + slugs.map(encodeURIComponent).join(","), { credentials: "omit" }).then(function (r) { return r.ok ? r.json() : { tools: {} }; }).then(function (j) { return j.tools || {}; }); }
  };
  Array.prototype.forEach.call(document.querySelectorAll("[data-credits-run]"), function (s) {
    try { var cfg = JSON.parse(s.getAttribute("data-credits-run")); var buy = s.querySelector('a[href="/credits"]'); if (buy) buy.href = "/credits?tool=" + encodeURIComponent(cfg.slug); showLast(s, draw(s, cfg).nextSibling, cfg.slug, cfg.name); s.hidden = false; if (location.hash === "#" + s.id) s.scrollIntoView(); } catch (e) {}
  });
})();
