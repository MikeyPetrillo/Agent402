/* The stored theme is applied before first paint by /js/theme-init.js, the one
   script in <head> that runs synchronously; this file loads deferred. */
// Shared, site-wide chrome behavior: the hamburger menu toggle and
// reveal-on-scroll. Every page rendered through ledgerShell() loads this
// (CSP hardening, 2026-08-16 - was two inline <script> blocks; the burger
// button's onclick="a402ToggleMenu()" attribute is ALSO gone, since an
// inline event-handler attribute is exactly as CSP-blocked as an inline
// <script> tag - the click is now wired here instead).
document.addEventListener('DOMContentLoaded', function(){
  // This script tag loads in <head>, before <body> (and the burger button
  // it wires up) has been parsed - querying for .ml-burger at top-level
  // script-load time would find nothing and silently wire up no listener
  // at all. DOMContentLoaded guarantees the button already exists.
  // The tap menu (below 1100px). The burger opens and closes it; Escape and a
  // tap outside it close it, Escape returning focus to the burger; while it is
  // open the page under it holds still (html.ml-menu-open body, ledger-chrome.js).
  var root = document.documentElement;
  var burger = document.querySelector('.ml-burger');
  var menu = document.getElementById('ml-mobile-menu');
  function menuOpen(){ return root.classList.contains('ml-menu-open'); }
  function setMenu(open){
    try {
      root.classList.toggle('ml-menu-open', open);
      if (burger) {
        burger.setAttribute('aria-expanded', open ? 'true' : 'false');
        burger.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
      }
    } catch (e) {}
  }
  function toggleMenu(){ setMenu(!menuOpen()); }
  if (burger) burger.addEventListener('click', toggleMenu);
  document.addEventListener('keydown', function(e){
    if (e.key !== 'Escape' || !menuOpen()) return;
    setMenu(false);
    if (burger) burger.focus();
  });
  document.addEventListener('click', function(e){
    if (!menuOpen()) return;
    var t = e.target;
    if ((menu && menu.contains(t)) || (burger && burger.contains(t))) return;
    setMenu(false);
  });
  // Header dropdowns (a disclosure, groupTriggerHtml in ledger-chrome.js): the
  // section word is a link; the caret button beside it opens its panel on a
  // click, Enter or Space, and ArrowDown opens it and moves to its first link.
  // The caret is out of the Tab order (tabindex -1, so the bar is one stop
  // per section and main is reached in fewer presses): ArrowDown on the
  // section word opens the panel and moves to its first link, as on the caret.
  // Hover shows the panel too (CSS); focus alone never does. The button's
  // aria-expanded follows whether the panel shows. Escape closes an open panel
  // and returns focus to the button (a hovered panel stays shut until the
  // pointer leaves and comes back); focus leaving the group or a click outside
  // it closes it.
  var groups = Array.prototype.slice.call(document.querySelectorAll('.mlnav-g'));
  function closeOthers(keep){ groups.forEach(function(g){ if (g !== keep && g.a402Close) g.a402Close(); }); }
  groups.forEach(function(g){
    var t = g.querySelector('.mlnav-toggle'), dd = g.querySelector('.mlnav-dd');
    if (!t || !dd) return;
    function sync(){ try { t.setAttribute('aria-expanded', getComputedStyle(dd).display === 'none' ? 'false' : 'true'); } catch (e) {} }
    function later(){ setTimeout(sync, 0); }
    function open(){ closeOthers(g); g.classList.remove('mlnav-shut'); g.classList.add('mlnav-open'); sync(); }
    function close(){
      var wasOpen = g.classList.contains('mlnav-open') || t.getAttribute('aria-expanded') === 'true';
      g.classList.remove('mlnav-open');
      if (wasOpen && g.matches(':hover')) g.classList.add('mlnav-shut');
      sync();
    }
    g.a402Close = function(){ if (g.classList.contains('mlnav-open')) { g.classList.remove('mlnav-open'); sync(); } };
    t.addEventListener('click', function(){ if (g.classList.contains('mlnav-open')) close(); else open(); });
    function openToFirst(e){
      if (e.key !== 'ArrowDown') return;
      e.preventDefault();
      open();
      var first = dd.querySelector('a[href]');
      if (first) first.focus();
    }
    t.addEventListener('keydown', openToFirst);
    var word = t.previousElementSibling;
    if (word && word.tagName === 'A') word.addEventListener('keydown', openToFirst);
    g.addEventListener('mouseenter', function(){ g.classList.remove('mlnav-shut'); later(); });
    g.addEventListener('mouseleave', function(){ g.classList.remove('mlnav-shut'); later(); });
    g.addEventListener('focusout', function(e){
      if (g.contains(e.relatedTarget)) return;
      g.classList.remove('mlnav-open');
      later();
    });
    g.addEventListener('keydown', function(e){
      if (e.key !== 'Escape' || t.getAttribute('aria-expanded') !== 'true') return;
      close(); t.focus();
    });
  });
  document.addEventListener('click', function(e){
    groups.forEach(function(g){ if (!g.contains(e.target) && g.a402Close) g.a402Close(); });
  });
  // Tab bars that scroll sideways (spec C-9): a bar holding more than it shows
  // fades at the edge that hides items (ml-cue-r, ml-cue-l), so a reader sees
  // there is more; the classes follow the scroll and the width.
  try {
    var cueBars = Array.prototype.slice.call(document.querySelectorAll('.ml-tabs-in, .ml-seg, .ml-strip, .mfb-tabs, [data-scroll-cue]'));
    var cue = function(el){
      var more = el.scrollWidth - el.clientWidth > 1;
      el.classList.toggle('ml-cue-l', more && el.scrollLeft > 1);
      el.classList.toggle('ml-cue-r', more && el.scrollLeft < el.scrollWidth - el.clientWidth - 1);
    };
    cueBars.forEach(function(el){ cue(el); el.addEventListener('scroll', function(){ cue(el); }, { passive: true }); });
    window.addEventListener('resize', function(){ cueBars.forEach(cue); }, { passive: true });
  } catch (e) {}
  // Section tabs: on a phone the strip scrolls sideways; bring the current tab
  // into view without moving the page.
  try {
    var tabsIn = document.querySelector('.ml-tabs-in'), cur = tabsIn && tabsIn.querySelector('[aria-current]');
    if (cur && tabsIn.scrollWidth > tabsIn.clientWidth) tabsIn.scrollLeft = Math.max(0, cur.getBoundingClientRect().left - tabsIn.getBoundingClientRect().left + tabsIn.scrollLeft - (tabsIn.clientWidth - cur.offsetWidth) / 2);
  } catch (e) {}
});

/* a402: reveal-on-scroll for every top-level header/section, site-wide. Was
   opt-in per-page via [data-reveal] (only the homepage set it, so every
   other page never got the effect at all); now applied here in the ONE
   shared script every page already loads, so it needs zero duplication -
   no per-page script block, no per-page attribute to remember to set.
   Anonymous function expression on purpose, not a declaration - avoids a
   leading-"function" source line, the exact shape test-theme.js's
   markup-safety assertions guard against. Class added here (JS), never
   baked into static CSS as a default-hidden state, so a throw/no-run leaves
   every section fully visible instead of stuck at opacity:0. The observer's
   own first callback decides visibility, not a separate getBoundingClientRect
   measurement taken before the map canvas/webfonts settle layout (that
   early-measurement bug made most sections read as already-above-the-fold
   and never animate). ONE-SHOT: once a section reveals, it is unobserved and
   never re-hidden. An earlier version toggled ml-reveal-in on every
   intersection change (added AND removed), meant to let a reload deep in the
   page still animate sections into view - but a reload doesn't need the
   removal half, only the addition: a section already in view on the
   observer's first callback reveals immediately either way. The removal
   half had a real, reported bug: a tall section scrolling past the top edge
   drops under the 8% threshold *while still partially on screen*, so it
   visibly faded out and shifted down 18px in front of the user mid-scroll -
   "content going off screen" on a normal scroll, not a rendering glitch.
   Revealed content now stays revealed, matching how every other
   scroll-reveal effect on the web works. querySelectorAll('header,section')
   only reaches pages whose top-level blocks are actually <section>
   elements - roughly half this site's page templates are, the rest use
   plain <div> wrappers and get no reveal effect from this alone; converting
   those is separate, per-template work, not something a shared script can
   retrofit onto markup that was never semantic to begin with.
   FIRST MATCH IS EXEMPT (2026-08-15): every page's first header/section is
   its hero - the block already sitting in the viewport on page load, on
   every template checked (marketplace/tools/sell/leaderboard/skills/docs/
   status/home). Hiding it behind opacity:0 first, same as every other
   section, meant it always had to wait on the observer's first callback -
   measured live at 100-300ms of near-zero opacity even though the content
   was already fully in view, a real flash-of-blank-hero on every load, not
   a scroll-triggered effect at all. The fix is DOM-order, not a
   getBoundingClientRect check - that's the deliberate difference from the
   early-measurement bug described above: no layout read before webfonts/map
   settle, so it can't misjudge a below-fold section as already visible.
   [data-reveal-eager] OPT-IN EXEMPTION (2026-08-16): some pages have a
   SECOND section that's also reliably above the fold on load (found on
   /pricing - the tier cards sit directly under a short hero, both visible
   together on an ordinary viewport) and got the same flash the hero fix
   above already solved for index 0. Rather than guessing "how many leading
   sections are above the fold" generically (which would need either an
   unsafe early layout read, or a blanket exemption for e.g. the first N
   sections that's WRONG on every page where section N+1 really is below
   the fold), this is a deliberate, explicit, per-section opt-in a page
   template sets only when it knows its own layout - same DOM-order safety
   property as the hero fix (no getBoundingClientRect), just marked by the
   page author instead of inferred by position. */
document.addEventListener('DOMContentLoaded',function(){try{if(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches)return;var els=document.querySelectorAll('header,section,[data-reveal]');if(els.length<2||!window.IntersectionObserver)return;var rest=Array.prototype.slice.call(els,1).filter(function(el){return !el.hasAttribute('data-reveal-eager');});if(!rest.length)return;rest.forEach(function(el){el.classList.add('ml-reveal');});var io=new IntersectionObserver(function(entries){entries.forEach(function(e){if(e.isIntersecting){e.target.classList.add('ml-reveal-in');io.unobserve(e.target);}});},{threshold:.08});rest.forEach(function(el){io.observe(el);});
/* SAFETY NET (2026-08-16) - a single large scroll jump (trackpad flick, End
   key, scrollbar-track click - all ordinary user actions) can move a short
   section from below the viewport to above it within one rendered frame, so
   the IntersectionObserver above never sees it cross the threshold and it
   stays at opacity:0 forever - proven live on /marketplace's "Markets by
   chain" section, reachable on ANY page since every <section> opts in.
   Revealed-content-stays-revealed elements are unobserve()'d, but a
   never-intersected element stays observed with no further callbacks ever
   firing for it, so subsequent normal scrolling does not self-heal it either.
   This directly measures position instead of trusting IO fired: on a
   debounced scroll (and once shortly after load, in case fonts/layout
   settled late) reveal anything not yet revealed whose top edge has reached
   or passed the viewport bottom - i.e. it is visible now OR already scrolled
   past. Never force-reveals a section still below the viewport, so the
   intended scroll-in effect for normal scrolling is untouched. */
var revealPassed=function(){rest.forEach(function(el){if(el.classList.contains('ml-reveal-in'))return;if(el.getBoundingClientRect().top<window.innerHeight){el.classList.add('ml-reveal-in');io.unobserve(el);}});};
var revealTimer=null;
window.addEventListener('scroll',function(){clearTimeout(revealTimer);revealTimer=setTimeout(revealPassed,150);},{passive:true});
setTimeout(revealPassed,500);
}catch(e){}});
document.addEventListener('DOMContentLoaded',function(){try{var btns=document.querySelectorAll('.ml-theme-toggle');if(!btns.length)return;function setTheme(light){try{if(light){document.documentElement.removeAttribute('data-theme');localStorage.setItem('a402-theme','light');}else{document.documentElement.setAttribute('data-theme','dark');localStorage.setItem('a402-theme','dark');}}catch(e){}}Array.prototype.forEach.call(btns,function(b){b.addEventListener('click',function(){setTheme(document.documentElement.getAttribute('data-theme')==='dark');});});}catch(e){}});
/* a402: wrap. Lines are shaped by CSS, not by script: every text block wraps
   with text-wrap: pretty and every heading and short label with balance
   (ledger-chrome.js), so a block never ends on a lone word and no line is cut
   short to hold a tail together. The passes below keep words whole: a code
   name breaks at its own seams, a short hyphenated word stays on one line, a
   block that still ends on one word or a sliver holds its last words together
   only where a read-back shows no other line ends short, and a prose cell of
   a scrolling table keeps a reading width.
   Text only: tags and attributes are untouched, and with no script the page
   wraps the same way. scripts/test-wrap-quality.js measures the result in
   Chromium. */
/* Exposed so a page that renders text after load (the report view) can run them too. */
/* a402: code tokens break at punctuation, never mid-word. Inline code (not a
   <pre> block) gets a <wbr> after each _ . / - : ? & = , inside a token, and
   between camelCase words of a token longer than 24 characters, so a
   parameter name or route wraps at its own seams instead of splitting a word
   (a shorter camelCase name stays whole). Copied text is unchanged.
   A short name in a table cell gets no seams: one there would let the table
   squeeze its column, so it stays whole and a wide table scrolls instead.
   A hash or an address (0x and hex digits, or an unbroken run of more than 24
   letters and digits that is a tenth digits or more) has no words: it gets no
   camelCase seam, and when it is wider than the room its block has (the
   table's own scroller, or the block's measure) it breaks where each line
   ends, starting on the line the sentence is on, instead of setting the
   column's width or leaving a short piece of itself on a line alone. */
/* Every edit the passes below make is measured at one viewport width, so each
   records how to take itself back (a402Undo, newest last). When the width
   changes (a rotated phone, a resized window) the edits are undone newest
   first and the passes run again against the new measure; a node the page
   has since rewritten is left as it is. */
var a402Undo=[];
/* One Range serves every measure below: each sets it and reads its rects at once. A new Range per word stays live until it
   is collected, and the browser moves every live Range on each edit of the page, so a pass's edits (and taking them back
   on a change of width) slowed with the count. */
var a402Rng=null,a402Range=function(){return a402Rng||(a402Rng=document.createRange());};
window.a402BreakCode=function(root){try{
  /* A code phrase of 4+ words holds its last three together (when they are short) in a nowrap span, so it never ends on one word. Copied text is unchanged. */
  var holdTail=function(el){var ln=el.lastChild;if(!ln||ln.nodeType!==3)return null;var d=ln.data,re=/\S+/g,m,toks=[];while((m=re.exec(d)))toks.push(m);var w=0,at=-1;for(var q=toks.length-1;q>0;q--){if(/[\p{L}\p{N}]/u.test(toks[q][0]))w++;if(w>=3){at=toks[q].index;break;}}if(at<0||d.length-at>32)return null;var sp=document.createElement('span');sp.style.whiteSpace='nowrap';sp.textContent=d.slice(at);ln.data=d.slice(0,at);el.appendChild(sp);return sp;};
  var hashLike=function(r){if(/^0x[0-9a-fA-F]+$/.test(r))return true;var n=r.replace(/[^0-9]/g,'').length;return n>=4&&n*10>=r.length;};
  /* The alphanumeric run around offset k of d, when it is a hash. */
  var inHash=function(d,k){var a=k,b=k;while(a>0&&/[A-Za-z0-9]/.test(d.charAt(a-1)))a--;while(b<d.length&&/[A-Za-z0-9]/.test(d.charAt(b)))b++;return b-a>24&&hashLike(d.slice(a,b));};
  /* The width a token has to fit: its table's scroller less the cell's padding, else its block's measure. */
  var roomFor=function(el){var blk=el.parentElement;while(blk&&blk!==document.body&&/^inline/.test(getComputedStyle(blk).display))blk=blk.parentElement;if(!blk)return Infinity;var cs=getComputedStyle(blk),pad=parseFloat(cs.paddingLeft||0)+parseFloat(cs.paddingRight||0);for(var a=blk.parentElement;a&&a!==document.body;a=a.parentElement){var ox=getComputedStyle(a).overflowX;if(ox==='auto'||ox==='scroll')return a.clientWidth-pad;}return blk.clientWidth-pad;};
  var els=(root||document).querySelectorAll('code,kbd,samp'),cellCodes=[];
  for(var i=0;i<els.length;i++){var el=els[i];if(el.closest('pre')||el.getAttribute('data-wbr'))continue;
    el.setAttribute('data-wbr','1');
    /* A token that is text only is put back whole before the next measure. */
    if(!el.children.length){(function(el,txt,ws){a402Undo.push(function(){if(!el.isConnected||el.textContent!==txt)return;el.textContent=txt;el.style.whiteSpace=ws;el.removeAttribute('data-wbr');});})(el,el.textContent,el.style.whiteSpace);}
    /* In a table cell a name stays whole (a short token or phrase), with a closing mark after it ("(or <code>NAME</code>)")
       on its line; a long one wraps like inline code, at its seams. */
    /* A phrase of code (it holds a space) in a cell that is a sentence (not a row of items joined by a dot) breaks at its
       spaces like the words around it, never at a hyphen, so a line never ends early waiting for the whole phrase. */
    var cellOf=el.closest('td,th');if(cellOf&&/\s/.test(el.textContent.trim())&&el.textContent.trim().length<=40&&cellOf.textContent.trim().length>el.textContent.trim().length+12&&cellOf.textContent.indexOf(' \u00b7 ')<0){if(!el.children.length)el.textContent=el.textContent.replace(/([\-\u2013])(?=\S)/g,'$1\u2060');continue;}
    if(cellOf){var tx=el.textContent.trim();if(tx.length<=40){el.style.whiteSpace='nowrap';var nx=el.nextSibling;if(nx&&nx.nodeType===3&&/^[)\]},.;:!?]/.test(nx.data)){(function(t,was){t.data='\u2060'+was;a402Undo.push(function(){if(t.data==='\u2060'+was)t.data=was;});})(nx,nx.data);}if(!el.children.length&&/[\/_]/.test(tx))cellCodes.push(el);continue;}}
    var whole=el.textContent.trim();
    if(!el.children.length&&/^[A-Za-z0-9]{25,}$/.test(whole)&&(hashLike(whole)||!/[a-z0-9][A-Z][a-z]/.test(whole))){var hw=0,hr=el.getClientRects();for(var h=0;h<hr.length;h++)hw+=hr[h].width;if(hw>roomFor(el)){el.style.setProperty('word-break','break-all','important');(function(el){a402Undo.push(function(){el.style.removeProperty('word-break');});})(el);}continue;}
    var held=holdTail(el);
    var tw=document.createTreeWalker(el,NodeFilter.SHOW_TEXT),nodes=[];for(var n=tw.nextNode();n;n=tw.nextNode())if(!held||!held.contains(n))nodes.push(n);
    nodes.forEach(function(t){var d=t.data;if(d.length<9)return;
      var parts=[],from=0;
      for(var k=1;k<d.length-1;k++){var a=d.charAt(k-1),b=d.charAt(k);
        var c2=d.charAt(k-2)||'';var punct=/[_.\/:?&=,-]/.test(a)&&/[^\s_.\/:?&=,-]/.test(b)&&/\S/.test(c2)&&c2!==a;
        var camel=d.length>24&&/[a-z0-9]/.test(a)&&/[A-Z]/.test(b)&&/[a-z]/.test(d.charAt(k+1)||'')&&!inHash(d,k);
        if(punct||camel){parts.push(d.slice(from,k));from=k;}}
      if(!parts.length)return;parts.push(d.slice(from));
      var f=document.createDocumentFragment();parts.forEach(function(x,j){if(j)f.appendChild(document.createElement('wbr'));f.appendChild(document.createTextNode(x));});
      t.parentNode.replaceChild(f,t);});
  }
  /* A short name in a cell stays whole while its table fits. Where the table is wider than its scroller, a name
     with a / or _ breaks after those (a <wbr>, so no hyphen is drawn) into pieces of 10 characters or more, and
     its cell keeps at least 7em, so the table fits without one column narrowing to a word. All tables are read
     before any is changed. */
  var over=[];cellCodes.forEach(function(el){var sc=null;for(var a=el.closest('table');a&&a!==document.body;a=a.parentElement){var ox=getComputedStyle(a).overflowX;if(ox==='auto'||ox==='scroll'){sc=a;break;}}
    /* Only a table in its own scroller: a table with none lays out as it always has. */
    if(sc&&sc.scrollWidth>sc.clientWidth+1)over.push(el);});
  over.forEach(function(el){var td=el.closest('td,th'),mw=td.style.minWidth;
    var d=el.textContent,bits=d.replace(/([\/_])(?=[^\/_])/g,'$1\u0000').split('\u0000'),parts=[];
    /* Pieces of 10 characters or more: a column never narrows to a short piece of a name. */
    bits.forEach(function(x){if(parts.length&&parts[parts.length-1].length<10)parts[parts.length-1]+=x;else parts.push(x);});
    if(parts.length>1&&parts[parts.length-1].length<10)parts[parts.length-2]+=parts.pop();if(parts.length<2)return;
    /* Each piece stays whole (a name with a space, "POST /v1/fund", breaks only at its seams). */
    var f=document.createDocumentFragment();parts.forEach(function(x,j){if(j)f.appendChild(document.createElement('wbr'));var sp=document.createElement('span');sp.style.whiteSpace='nowrap';sp.textContent=x;f.appendChild(sp);});
    el.style.whiteSpace='';el.textContent='';el.appendChild(f);td.style.minWidth='7em';
    a402Undo.push(function(){td.style.minWidth=mw;});});
}catch(e){}};
/* Cells and code seams are measured, so the passes wait for the web fonts (the fallback face measures differently).
   A font starts loading at the first layout that needs it, and before that layout document.fonts.status
   still reads "loaded"; a forced layout starts every fetch, so the status read after it is the real one. */
window.a402BindWidows=function(root){void document.documentElement.offsetHeight;if(document.fonts&&document.fonts.status!=='loaded'&&document.fonts.ready){document.fonts.ready.then(function(){a402BindNow(root);},function(){a402BindNow(root);});return;}a402BindNow(root);};
/* A prose cell of a table that scrolls in its own wrapper keeps a reading width: the table would otherwise
   squeeze its widest column to a word or two per line, so a cell of a sentence or more gets a floor of about
   20em on a phone and 14em wider (a phrase of four words or more, 14em and 10em), and the table scrolls
   sideways instead. A short label of three words or less that would still break (a name, a role) stays on
   one line. */
var a402CellMeasure=function(root){try{var cells=(root||document).querySelectorAll('td,th'),todo=[];
  /* A cell that is only a list of code names ("a, b, c") is a list: it takes .ml-codelist, and on a phone each name gets its own line.
     Each separator between the names goes in a span.ml-sep, which the codelist rule hides where the names stack. */
  for(var j=0;j<cells.length;j++){var d=cells[j],codes=0,other=false;if(d.classList.contains('ml-codelist'))continue;for(var n=d.firstChild;n;n=n.nextSibling){if(n.nodeType===1&&/^(CODE|KBD|SAMP)$/.test(n.tagName))codes++;else if(n.nodeType===1||(n.nodeType===3&&/[^\s,;·|/]/.test(n.data)))other=true;}if(codes>=3&&!other){for(var m=d.firstChild;m;m=m.nextSibling){if(m.nodeType===3&&m.data){var sp=document.createElement('span');sp.className='ml-sep';d.insertBefore(sp,m);sp.appendChild(m);m=sp;}}d.classList.add('ml-codelist');}}
  var phone=!!(window.matchMedia&&window.matchMedia('(max-width: 600px)').matches);
  var scrolls=function(e){for(var a=e.parentElement;a&&a!==document.body;a=a.parentElement){var ox=getComputedStyle(a).overflowX;if(ox==='auto'||ox==='scroll')return true;}return false;};
  var wraps=function(c){var r=a402Range();r.selectNodeContents(c);var rs=r.getClientRects(),t=null;for(var k=0;k<rs.length;k++){if(!rs[k].height)continue;if(t!==null&&rs[k].top>t+rs[k].height/2)return true;t=t===null?rs[k].top:t;}return false;};
  var linesOf=function(c){var r=a402Range();r.selectNodeContents(c);var rs=r.getClientRects(),tops=[];for(var k=0;k<rs.length;k++){if(!rs[k].height)continue;var y=rs[k].top,h=rs[k].height/2,f=false;for(var q=0;q<tops.length;q++)if(Math.abs(tops[q]-y)<h){f=true;break;}if(!f)tops.push(y);}return tops.length;};
  var nowrap=[];
  for(var i=0;i<cells.length;i++){var c=cells[i];if(c.style.minWidth||c.style.whiteSpace||/(?:^|;)\s*(?:min-width|white-space)\s*:/.test(c.getAttribute('data-style')||'')||c.classList.contains('ml-codelist'))continue;var t=(c.textContent||'').replace(/\s+/g,' ').trim();
    var em=t.length>=48&&t.indexOf(' ')>0?(phone?20:14):t.length>=20&&t.split(' ').length>=4?(phone?14:10):0;if(!scrolls(c))continue;
    /* A cell of more than six lines in a scrolling table is prose: pretty, not balanced (a balanced block that long
       may take a line more than its words need). */
    if(t.length>120&&!c.style.textWrapStyle&&linesOf(c)>6){(function(c){c.style.textWrapStyle='pretty';a402Undo.push(function(){c.style.textWrapStyle='';});})(c);}
    if(em)todo.push([c,em]);else if(t.length<=24&&t.split(' ').length<=3&&!c.querySelector('pre,input,select,button')&&wraps(c))nowrap.push(c);}
  todo.forEach(function(x){x[0].style.minWidth=x[1]+'em';a402Undo.push(function(){x[0].style.minWidth='';});});
  nowrap.forEach(function(c){c.style.whiteSpace='nowrap';a402Undo.push(function(){c.style.whiteSpace='';});});
}catch(e){}};
/* A short hyphenated word in prose ("proof-of-work", "pay-per-call") or a short range ("$0.001-$0.005") stays on one
   line: a word joiner (U+2060) after each hyphen or dash of one of 24 characters or less takes away the break it offers. A longer
   compound, code, and form fields keep their breaks. Copied text drops the joiners (the copy handler below). */
/* In a table set as rows of cards (a phone), a balanced cell whose names are held whole (a code name on one line) can
   take a line more than its words need laid in order: such a cell of three lines or more fills its lines in order
   instead, when that takes fewer. */
var a402CellFill=function(root){try{var cs=(root||document).querySelectorAll('td');
  var cnt=function(c){var r=a402Range();r.selectNodeContents(c);var rs=r.getClientRects(),tops=[];for(var k=0;k<rs.length;k++){if(!rs[k].height)continue;var y=rs[k].top,h=rs[k].height/2,f=false;for(var q=0;q<tops.length;q++)if(Math.abs(tops[q]-y)<h){f=true;break;}if(!f)tops.push(y);}return tops.length;};
  /* Every cell is read before any is changed; only the cells of three lines or more are tried. */
  var try_=[];for(var i=0;i<cs.length;i++){var c=cs[i];if(!c.querySelector('code')||c.style.textWrapStyle)continue;var tb=c.closest('table');if(!tb||getComputedStyle(tb).display==='table')continue;var st=getComputedStyle(c);if(!/balance/.test(st.textWrapStyle||st.textWrap||''))continue;var n0=cnt(c);if(n0>=3)try_.push([c,n0]);}
  for(var j=0;j<try_.length;j++){var c=try_[j][0];c.style.textWrapStyle='auto';if(cnt(c)<try_[j][1]){(function(c){a402Undo.push(function(){c.style.textWrapStyle='';});})(c);}else c.style.textWrapStyle='';}
}catch(e){}};
var a402HoldHyphens=function(root){var tw=null,done=false;
  var SKIP='code,pre,kbd,samp,script,style,textarea,input,select,option,svg,[data-wrap="off"]';
  var TOK=/(^|\s)(\S+)(?=\s|$)/g;
  var RE=/(^|[^\p{L}\p{N}_\-\u2013\u2060$])([\p{L}\p{N}$][\p{L}\p{N}$_.,]*(?:[\-\u2013][\p{L}\p{N}$][\p{L}\p{N}$_.,]*)+)(?![\p{L}\p{N}_\-\u2013\u2060])/gu;
  return function(until){try{if(done)return false;if(!tw)tw=document.createTreeWalker(root&&root!==document?root:document.body,NodeFilter.SHOW_TEXT);
    for(var n=tw.nextNode();n;n=tw.nextNode()){var d=n.data;if(!/[\-\u2013?=\u2026:\[\]{}*|\/._]/.test(d))continue;var pe=n.parentElement;if(!pe||pe.closest(SKIP))continue;
      var next=!/[\-\u2013]/.test(d)?d:d.replace(RE,function(m,pre,w){return w.replace(/[.,]+$/,'').length>24?m:pre+w.replace(/([\-\u2013])/g,'$1\u2060');});
      /* A literal in prose (a query such as ?key=..., a value such as 0x0...0, a shape such as tools:[...], a pattern such as
         convert-*, a series id such as NY.GDP.MKTP.CD) of 24 characters or less stays whole; words joined by a slash
         alone (crypto/x402) may still break after it, as a list does: a joiner sits at each seam where a mark meets a letter. */
      /* Not in a laid-out table: a longer unbroken piece there moves every column's edge; a table set as rows of cards (a
         phone) is read as prose. */
      var cell=pe.closest('td,th'),tbl=cell&&cell.closest('table');if(!tbl||getComputedStyle(tbl).display!=='table')next=next.replace(TOK,function(m,pre,t){var a=t.match(/^[(\["']*/)[0],z=t.slice(a.length).match(/[.,;)'"]*$/)[0],c=t.slice(a.length,t.length-z.length);
        /* A list of names joined by slashes too long for one hold (Base/Polygon/Arbitrum One/OP Mainnet/...) may break after
           each slash, as a list breaks after its commas; a path or an address is left as it is. */
        if(c.length>24&&/^[\p{L}\p{N}]/u.test(c)&&c.indexOf('://')<0&&(c.match(/[\p{L}\p{N}]\/[\p{L}\p{N}]/gu)||[]).length>=2)return pre+a+c.replace(/([\p{L}\p{N}])\/(?=[\p{L}\p{N}])/gu,'$1/\u200B')+z;
        if(c.length<3||c.length>24||!(/[?=\u2026:\[\]{}*|]/.test(c.slice(1,-1))||/-[^\p{L}\p{N}\u2060]/u.test(c)||/\p{L}[._]\p{L}/u.test(c)))return m;
        var o='';for(var i=0;i<c.length;i++){o+=c.charAt(i);var x=c.charAt(i),y=c.charAt(i+1);if(y&&x!=='\u2060'&&y!=='\u2060'&&(!/[\p{L}\p{N}]/u.test(x)||!/[\p{L}\p{N}]/u.test(y)))o+='\u2060';}
        return pre+a+o+z;});
      /* Two literals joined by "or" or "and" (?country=FR&q=... or ?country=NO&q=...): the word stays with the first. */
      next=next.replace(/(\S*[?=]\u2060\S*) (or|and) (?=\S*[?=]\u2060)/g,'$1\u00A0$2 ');
      /* An ellipsis between two names ("message_start ... message_stop") stays with both. */
      next=next.replace(/ \u2026 /g,'\u00A0\u2026\u00A0');
      /* A suffix after a code name ("<code>POW_SECRET</code>-signed") stays with the name. */
      if(/^[\-\u2013][\p{L}\p{N}]/u.test(next)&&n.previousSibling&&n.previousSibling.nodeType===1)next=next.charAt(0)+'\u2060'+next.slice(1);
      if(next!==d){(function(node,was,now){node.data=now;a402Undo.push(function(){if(node.data===now)node.data=was;});})(n,d,next);}
      if(until&&performance.now()>=until)return true;}
    done=true;return false;}catch(e){done=true;return false;}};};
/* A short function word (an article, a preposition, a conjunction, a pronoun such as "its") never ends a line: where one
   does, the space after it becomes a no-break space, so it moves to the next line with the word it introduces ("one call /
   at a time" reads "one call at / a time"). Only the gaps where a line ends on one are changed, so every other line keeps
   its shape; the pass runs twice, for a line that a first hold sent a function word to the end of. Prose only: code, form
   fields and labels kept on one line keep their text. Copied text gets plain spaces back (the copy handler below).
   DESIGN.md "Wrap": a line never ends on a function word. */
var a402HoldPhrases=function(root){var tw=null,done=false,found=[],groups=null;
  var SKIP='code,pre,kbd,samp,script,style,textarea,input,select,option,svg,button,.btn,[data-wrap="off"]';
  /* Built at run time: an engine without lookbehind skips the pass instead of failing to parse this file. */
  var RE=null;try{RE=new RegExp('(?<![\\p{L}\\p{N}_\\-\\u2060./@#&])(?:a|an|the|of|to|in|on|at|for|by|and|or|with|from|per|one|your|its|no|is|as|it|be|if|than|via|into|onto|over|our|we|each|every|any|not)( )(?=[^\\s])','giu');}catch(e){}
  var mid=function(n,a,b,last){var r=a402Range();r.setStart(n,a);r.setEnd(n,b);var rs=r.getClientRects(),x=null;for(var k=0;k<rs.length;k++)if(rs[k].height){x=rs[k];if(!last)break;}return x?(x.top+x.bottom)/2:null;};
  /* A block's lines: how many, and how many end under 60% of the widest (a line pulled short). */
  var blockOf=function(e){while(e&&e!==document.body&&/^inline/.test(getComputedStyle(e).display))e=e.parentElement;return e;};
  var shape=function(el){var r=a402Range();r.selectNodeContents(el);var rs=r.getClientRects(),L=[];
    for(var k=0;k<rs.length;k++){var x=rs[k];if(!x.width||!x.height)continue;var m=(x.top+x.bottom)/2,f=null;for(var q=0;q<L.length;q++)if(Math.abs(L[q].m-m)<x.height/2){f=L[q];break;}
      if(f){f.l=Math.min(f.l,x.left);f.r=Math.max(f.r,x.right);}else L.push({m:m,l:x.left,r:x.right});}
    var w=0,k2;for(k2=0;k2<L.length;k2++)w=Math.max(w,L[k2].r-L[k2].l);L.sort(function(a,b){return a.m-b.m;});var sh=0,right=0;for(k2=0;k2<L.length-1;k2++)if(L[k2].r-L[k2].l<0.6*w)sh++;for(k2=0;k2<L.length;k2++)right=Math.max(right,L[k2].r);var lw=L.length?(L[L.length-1].r-L[L.length-1].l)/(w||1):1,fw=L.length?(L[0].r-L[0].l)/(w||1):1;return {n:L.length,short:sh,right:right,box:el.getBoundingClientRect().right,last:lw,first:fw};};
  /* Words on a short block's last line (a block of three lines or fewer): a hold never leaves one word there alone. */
  var lastWords=function(el){var tw2=document.createTreeWalker(el,NodeFilter.SHOW_TEXT),ys=[];for(var t=tw2.nextNode();t;t=tw2.nextNode()){var re=/\S+/g,m;while((m=re.exec(t.data))){if(!/[\p{L}\p{N}]/u.test(m[0]))continue;var r=a402Range();r.setStart(t,m.index);r.setEnd(t,m.index+m[0].length);var rs=r.getClientRects();if(rs.length)ys.push((rs[rs.length-1].top+rs[rs.length-1].bottom)/2);}}
    if(!ys.length)return 0;var y=Math.max.apply(null,ys),n=0;for(var k=0;k<ys.length;k++)if(Math.abs(ys[k]-y)<4)n++;return n;};
  /* The held word and the word after it sit on one line: a pair too wide for a line would split inside the second word. */
  var pair=function(x){var node=x[0],at=x[3],d=node.data,e=at+1;while(e<d.length&&!/[ \t\n\r]/.test(d.charAt(e)))e++;var st=at-1;while(st>0&&!/[ \t\n\r\u00A0]/.test(d.charAt(st-1)))st--;
    var r=a402Range();r.setStart(node,st);r.setEnd(node,e);var rs=r.getClientRects(),t=null;for(var k=0;k<rs.length;k++){if(!rs[k].height)continue;var m=(rs[k].top+rs[k].bottom)/2;if(t!==null&&Math.abs(m-t)>rs[k].height/2)return false;t=m;}return true;};
  return function(until){try{if(done||!RE)return false;if(!tw)tw=document.createTreeWalker(root&&root!==document?root:document.body,NodeFilter.SHOW_TEXT);
    for(var n=tw.nextNode();n;n=tw.nextNode()){var d=n.data;if(d.length<4||d.indexOf(' ')<0)continue;var pe=n.parentElement;if(!pe||pe.closest(SKIP))continue;
      RE.lastIndex=0;var m;while((m=RE.exec(d))){var sp=m.index+m[0].length-1;var a=mid(n,m.index,sp,true),b=mid(n,sp+1,sp+2,false);
        /* The word after the gap starts a new line: the line ends on the function word. */
        if(a!==null&&b!==null&&b-a>2)found.push([n,sp]);}
      if(until&&performance.now()>=until)return true;}
    /* Every gap is read before any is changed, so no read sees another's edit. The blocks are then bound eight at a
       time, in short turns: each group's shapes are read, its holds made, its shapes read again, and a block a hold gives a
       line more, or that then has a line ending short (under 60% of its widest) or a line past its box, that grows wider (a
       flex item), whose last line falls under a quarter of its widest or first line under two fifths (a heading opening on
       one word), whose short last line is left one word alone, or where a held pair no longer fits a line, gets its holds
       taken back: a hold never costs a block its shape. */
    if(!groups){groups={blocks:[],edits:[],at:0};for(var k=0;k<found.length;k++){var bl=blockOf(found[k][0].parentElement);var gi=groups.blocks.indexOf(bl);if(gi<0){groups.blocks.push(bl);groups.edits.push([]);gi=groups.blocks.length-1;}groups.edits[gi].push(found[k]);}}
    var undo=function(list){for(var u=list.length-1;u>=0;u--)if(list[u][0].data===list[u][2])list[u][0].data=list[u][1];};
    while(groups.at<groups.blocks.length){var from=groups.at,to=Math.min(groups.blocks.length,from+8),bs=groups.blocks.slice(from,to);
      var before=bs.map(function(bl){var x=shape(bl);x.lw=x.n<=3?lastWords(bl):9;return x;});
      var applied=bs.map(function(bl,q){var done1=[];groups.edits[from+q].sort(function(x,y){return y[1]-x[1];}).forEach(function(e){var node=e[0],at=e[1],was=node.data;if(was.charAt(at)!==' ')return;var now=was.slice(0,at)+'\u00A0'+was.slice(at+1);node.data=now;done1.push([node,was,now,at]);});return done1;});
      var bad=bs.map(function(bl,q){var s1=shape(bl),s0=before[q];return s1.n>s0.n||s1.short>0||(s1.right>s1.box+1&&s1.right>s0.right+1)||s1.box>s0.box+1||(s1.last<0.27&&s1.last<s0.last)||(s1.n>1&&s1.first<0.4&&s1.first<s0.first-0.01)||(s1.n<=3&&s1.n>1&&s0.lw>1&&lastWords(bl)<2)||!applied[q].every(pair);});
      bs.forEach(function(bl,q){if(bad[q]){undo(applied[q]);return;}
        applied[q].forEach(function(x){a402Undo.push(function(){if(x[0].data===x[2])x[0].data=x[1];});});});
      groups.at=to;if(until&&performance.now()>=until&&groups.at<groups.blocks.length)return true;}
    done=true;return false;}catch(e){done=true;return false;}};};
/* A block that still ends on one word or a sliver (under a quarter of its widest line) after the passes above: the gap
   before its last word is made a no-break space, then the next, up to ten, and each try is read back. A try is kept
   only when the last line then holds two words or more and a quarter of the block, the held words share one line,
   the block and its table are no wider, and no other line ends under 60% of the widest one that did not before; otherwise every edit of the try is taken back. Only those blocks are read
   twice, so no line is ever pulled short to hold a tail. A block no hold mends, and one with a line that ends early, reflows whole (reflow, below). */
var a402FixRags=function(root){var els=null,i=0;
  var BLOCK=/^(block|list-item|table-cell|table-caption|flow-root|inline-block)$/;
  var SKIP='pre,code,kbd,samp,script,style,textarea,select,option,svg,button,.btn,nav,[data-wrap="off"]';
  var lines=function(el){var r=a402Range();r.selectNodeContents(el);var rs=r.getClientRects(),L=[];
    for(var k=0;k<rs.length;k++){var x=rs[k];if(!x.width||!x.height)continue;var m=(x.top+x.bottom)/2,f=null;for(var q=0;q<L.length;q++)if(m>=L[q].t&&m<=L[q].b){f=L[q];break;}
      if(f){f.l=Math.min(f.l,x.left);f.r=Math.max(f.r,x.right);f.t=Math.min(f.t,x.top);f.b=Math.max(f.b,x.bottom);}else L.push({t:x.top,b:x.bottom,l:x.left,r:x.right});}
    L.sort(function(a,b){return a.t-b.t;});return L;};
  var tokens=function(el){var tw=document.createTreeWalker(el,NodeFilter.SHOW_TEXT),ns=[];for(var n=tw.nextNode();n;n=tw.nextNode()){if(!n.parentElement.closest(SKIP)||n.parentElement.closest('code,kbd,samp'))ns.push(n);}
    var out=[];for(var k=ns.length-1;k>=0&&out.length<12;k--){var d=ns[k].data,re=/[^\s]+/g,m,arr=[];while((m=re.exec(d)))arr.push(m);
      for(var z=arr.length-1;z>=0&&out.length<12;z--){if(!/[\p{L}\p{N}]/u.test(arr[z][0]))continue;out.push({n:ns[k],a:arr[z].index,e:arr[z].index+arr[z][0].length});}}return out;};
  var top=function(t){var r=a402Range();r.setStart(t.n,t.a);r.setEnd(t.n,t.e);var rs=r.getClientRects();for(var k=0;k<rs.length;k++)if(rs[k].height)return (rs[k].top+rs[k].bottom)/2;return 0;};
  /* A cell keeps its box: a hold that moves a column's edge would reflow every other cell of the table. */
  var sameBox=function(el,r0){var r=el.getBoundingClientRect();return Math.abs(r.left-r0.left)<0.5&&Math.abs(r.width-r0.width)<0.5;};
  /* The held words sit on one line: a tail too wide for a line would be split inside a word instead. */
  var whole=function(a,b){var r=a402Range();r.setStart(a.n,a.a);r.setEnd(b.n,b.e);var rs=r.getClientRects(),t=null,one=true;for(var k=0;k<rs.length;k++){if(!rs[k].height)continue;var m=(rs[k].top+rs[k].bottom)/2;if(t!==null&&Math.abs(m-t)>rs[k].height/2){one=false;break;}t=m;}if(one)return true;
    /* Across lines, every line may only end after a hyphen of a long name (a word of more than 24 characters may break
       there): any other break would be inside a word. */
    var el0=r.commonAncestorContainer;if(el0.nodeType===3)el0=el0.parentNode;var tw=document.createTreeWalker(el0,NodeFilter.SHOW_TEXT),on=false,prev=null,pc='';for(var n=tw.nextNode();n;n=tw.nextNode()){if(n===a.n)on=true;if(!on)continue;
      var s0i=n===a.n?a.a:0,e0i=n===b.n?b.e:n.data.length;for(var i=s0i;i<e0i;i++){var c=n.data.charAt(i);if(/\s/.test(c)&&c!=='\u00A0'){pc=c;continue;}var q=a402Range();q.setStart(n,i);q.setEnd(n,i+1);var x=q.getClientRects()[0];if(!x||!x.height){pc=c;continue;}var y=(x.top+x.bottom)/2;if(prev!==null&&Math.abs(y-prev)>x.height/2&&pc!=='-'&&pc!=='\u2013')return false;prev=y;pc=c;}
      if(n===b.n)break;}return true;};
  /* The last word is alone when its middle and the word before it are more than half an em apart: a superscript citation rides on its line.
     A sliver is read against 27% of the widest line, a margin over DESIGN.md's quarter: these line boxes hold a word's trailing space.
     A fix that leaves the first line under two fifths of the widest in a block of four words or more (a heading opening on one
     word) is not kept. */
  var shape=function(el){var L=lines(el);if(L.length<2)return null;var w=0;for(var k=0;k<L.length;k++)w=Math.max(w,L[k].r-L[k].l);
    var short=0;for(var k=0;k<L.length-1;k++)if(L[k].r-L[k].l<0.6*w)short++;var last=L[L.length-1],tk=tokens(el);
    var one=tk.length>=3&&tk[0].n&&Math.abs(top(tk[0])-top(tk[1]))>0.5*parseFloat(getComputedStyle(el).fontSize);var nw=(el.textContent.match(/[\p{L}\p{N}]\S*/gu)||[]).length;return {rag:last.r-last.l<0.27*w||one,short:short,n:L.length,first:nw>=4?(L[0].r-L[0].l)/(w||1):1};};
  /* The edits that make the gap between token b (earlier) and token a (later) a no-break: every space in the text
     between them, when that text holds no letter or digit (spaces, a bracket, an arrow) and at least one space. */
  var gap=function(el,b,a){var segs=[],tw=document.createTreeWalker(el,NodeFilter.SHOW_TEXT),on=false;
    for(var n=tw.nextNode();n;n=tw.nextNode()){if(n===b.n){on=true;segs.push([n,b.e,n===a.n?a.a:n.data.length]);if(n===a.n)break;continue;}if(!on)continue;if(n===a.n){segs.push([n,0,a.a]);break;}segs.push([n,0,n.data.length]);}
    /* A gap with no breaking space (one an earlier pass held, or a code seam) needs no edit, and the words before it can still be held. */
    var txt='';for(var k=0;k<segs.length;k++)txt+=segs[k][0].data.slice(segs[k][1],segs[k][2]);if(/[\p{L}\p{N}]/u.test(txt))return null;if(!/[ \t\n\r]/.test(txt))return [];
    var ed=[];for(var k=0;k<segs.length;k++){var x=segs[k],mid=x[0].data.slice(x[1],x[2]);if(!/[ \t\n\r]/.test(mid))continue;ed.push({n:x[0],s:x[1],e:x[2],t:mid.replace(/[ \t\n\r]+/g,'\u00A0')});}return ed;};
  /* A line that ends early: under 60% of the block's widest line although the next line's first word would fit on it (the
     shape text-wrap: pretty leaves when it pulls words down to fill a last line, or a unit held whole, such as a command,
     moves down entire). Read the way DESIGN.md "Wrap" reads it, a word at a time; a balanced block (a heading, a cell, a
     label) evens its lines on purpose and is never read for it. */
  /* Every word's boxes, a word being a run of non-space text (a held space still parts two words). */
  var words=function(el){var B=[],tw=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
    for(var n=tw.nextNode();n;n=tw.nextNode()){var re=/\S+/g,m;while((m=re.exec(n.data))){var r=a402Range();r.setStart(n,m.index);r.setEnd(n,m.index+m[0].length);
      var rs=r.getClientRects();for(var q=0;q<rs.length;q++)if(rs[q].width>0&&rs[q].height>0)B.push({t:rs[q].top,b:rs[q].bottom,l:rs[q].left,r:rs[q].right});}}return B;};
  /* The lines a balanced block's words fill when laid one after another (their own widths, the gaps the lines show, the
     median gap at a break): a balanced block may use as many lines as that and no more, so a hold there never adds one. */
  var greedy=function(el,cs){var bs=words(el).sort(function(a,b){return ((a.t+a.b)-(b.t+b.b))/2||a.l-b.l;}),gs=[],k;
    for(k=1;k<bs.length;k++)if(Math.abs(bs[k].t-bs[k-1].t)<2)gs.push(Math.max(0,bs[k].l-bs[k-1].r));
    var gp=gs.length?gs.sort(function(a,b){return a-b;})[gs.length>>1]:parseFloat(cs.fontSize)*0.32,cw=el.clientWidth-parseFloat(cs.paddingLeft)-parseFloat(cs.paddingRight),n=1,cur=0;
    for(k=0;k<bs.length;k++){var w=bs[k].r-bs[k].l,g=k&&Math.abs(bs[k].t-bs[k-1].t)<2?Math.max(0,bs[k].l-bs[k-1].r):gp;if(k&&cur+g+w>cw-1){n++;cur=w;}else cur+=(k?g:0)+w;}return n;};
  var early=function(el,cs){if(/balance/.test(cs.textWrapStyle||cs.textWrap||'')||/pre|nowrap/.test(cs.whiteSpace)||el.querySelector('br'))return false;
    var L0=lines(el);if(L0.length<2)return false;var w0=0,k;for(k=0;k<L0.length;k++)w0=Math.max(w0,L0[k].r-L0[k].l);
    var any=false;for(k=0;k<L0.length-1;k++)if(L0[k].r-L0[k].l<0.6*w0){any=true;break;}if(!any)return false;
    var B=words(el);B.sort(function(a,b){return (a.t+a.b)-(b.t+b.b);});var L=[];
    for(k=0;k<B.length;k++){var x=B[k],mid=(x.t+x.b)/2,f=null;for(var z=0;z<L.length;z++)if(mid>=L[z].t&&mid<=L[z].b){f=L[z];break;}
      if(f){if(x.l<f.l){f.fw=x.r-x.l;f.l=x.l;}f.r=Math.max(f.r,x.r);f.t=Math.min(f.t,x.t);f.b=Math.max(f.b,x.b);}else L.push({t:x.t,b:x.b,l:x.l,r:x.r,fw:x.r-x.l});}
    L.sort(function(a,b){return a.t-b.t;});var w=0;for(k=0;k<L.length;k++)w=Math.max(w,L[k].r-L[k].l);
    var fs=parseFloat(cs.fontSize),cw=el.clientWidth-parseFloat(cs.paddingLeft)-parseFloat(cs.paddingRight);
    for(k=0;k<L.length-1;k++){var lw=L[k].r-L[k].l;if(lw<0.6*w&&lw+fs*0.32+L[k+1].fw<cw-2&&L[k+1].fw<cw*0.9)return true;}return false;};
  /* A block the holds above do not mend, or one with a line that ends early, reflows whole instead: first with plain line
     filling in place of text-wrap: pretty (a block that ends early only because pretty filled its last line), then narrowed
     a step of 2.5% at a time up to a fifth of its width, in either filling, the way pretty reflows a paragraph's end. The
     first shape whose last line holds two words or more and a quarter of the block, with no line ending early (a ragged
     block that already had one may keep it), no more lines ending short and at most a tenth more lines (one, in a block
     of under ten), is kept (through the style object; undone with the other edits when the
     width changes); otherwise the block is left as it was. A block in a table keeps its width (the table would change). */
  var reflow=function(el,cs,s0,er0,tb,wasEarly){var mw=el.style.maxWidth,tws=el.style.textWrapStyle,good=function(){var s1=shape(el);return s1&&!s1.rag&&!(s1.first<0.4&&s1.first<s0.first-0.01)&&s1.short<=s0.short&&s1.n<=s0.n+Math.max(1,Math.ceil(s0.n/10))&&(wasEarly||!early(el,getComputedStyle(el)));};
    var keep=function(){(function(e,a,b){a402Undo.push(function(){e.style.maxWidth=a;e.style.textWrapStyle=b;});})(el,mw,tws);return true;};
    var pretty=/pretty/.test(cs.textWrapStyle||cs.textWrap||'');var fills=pretty?['','auto']:[''];
    for(var f=0;f<fills.length;f++){el.style.textWrapStyle=fills[f]?fills[f]:tws;if(fills[f]&&good())return keep();if(tb)continue;
      for(var k=1;k<=8;k++){el.style.setProperty('max-width',Math.floor(er0.width*(1-0.025*k))+'px','important');if(good())return keep();}el.style.maxWidth=mw;}
    el.style.maxWidth=mw;el.style.textWrapStyle=tws;return false;};
  return function(until){try{if(!els)els=(root&&root!==document?root:document.body).querySelectorAll('p,li,dd,dt,td,th,h1,h2,h3,h4,h5,h6,figcaption,blockquote,label,div,span');
    for(;i<els.length;i++){if(until&&performance.now()>=until)return true;var el=els[i];if(el.closest(SKIP)||!el.closest('main,footer'))continue;var cs=getComputedStyle(el);
      if(!BLOCK.test(cs.display)||/pre|nowrap/.test(cs.whiteSpace))continue;var own=false;for(var c=el.firstChild;c;c=c.nextSibling){if(c.nodeType===3&&/\S/.test(c.data)){own=true;break;}if(c.nodeType===1&&!c.matches(SKIP)&&/\S/.test(c.textContent)&&getComputedStyle(c).display==='inline'){own=true;break;}}if(!own)continue;
      var kids=el.children,blocky=false;for(var k=0;k<kids.length;k++){var d=getComputedStyle(kids[k]).display;if(d!=='inline'&&d!=='none'&&!/^inline-/.test(d)){blocky=true;break;}}if(blocky)continue;
      var s0=shape(el);if(!s0)continue;var e0=early(el,cs);if(!s0.rag&&!e0)continue;
      var tk=tokens(el),undo=[],ok=false,tb=el.closest('table'),tw0=tb?tb.getBoundingClientRect().width:0,er0=el.getBoundingClientRect();
      /* A balanced block (a cell, a label) evens its lines on purpose: a hold there is also kept when it ends the rag without a
         line more than its words need laid one after another. */
      var bal=/balance/.test(cs.textWrapStyle||cs.textWrap||'');
      for(var j=1;s0.rag&&j<tk.length&&j<=10;j++){var ed=gap(el,tk[j],tk[j-1]);if(!ed)break;
        for(var y=ed.length-1;y>=0;y--){var g=ed[y],was=g.n.data,now=was.slice(0,g.s)+g.t+was.slice(g.e);g.n.data=now;undo.push([g.n,was,now]);
          var dl=now.length-was.length;for(var q=j-1;q>=0;q--)if(tk[q].n===g.n&&tk[q].a>=g.e){tk[q].a+=dl;tk[q].e+=dl;}}
        var s1=shape(el);if(s1&&!s1.rag&&!(s1.first<0.4&&s1.first<s0.first-0.01)&&(s1.short<=s0.short&&s1.n<=s0.n+1&&(bal||e0||!early(el,cs))||bal&&s1.n<=s0.n&&greedy(el,cs)>=s1.n)&&whole(tk[j],tk[0])&&(!tb||tb.getBoundingClientRect().width<=tw0+0.5&&sameBox(el,er0))&&el.getBoundingClientRect().right<=er0.right+0.5){ok=true;break;}}
      if(ok){for(var u=0;u<undo.length;u++)(function(x){a402Undo.push(function(){if(x[0].data===x[2])x[0].data=x[1];});})(undo[u]);}
      else{for(var u=undo.length-1;u>=0;u--)if(undo[u][0].data===undo[u][2])undo[u][0].data=undo[u][1];
        /* A ragged block reflows first with its last two words held together (a long last word, such as a path, then
           travels with the word before it), then as it is. */
        if(!bal){var held=[],t2=s0.rag?tokens(el):[],ed2=t2.length>=3?gap(el,t2[1],t2[0]):null;
          if(ed2)for(var y=ed2.length-1;y>=0;y--){var g=ed2[y],was=g.n.data,now=was.slice(0,g.s)+g.t+was.slice(g.e);g.n.data=now;held.push([g.n,was,now]);}
          if(held.length&&reflow(el,cs,s0,er0,tb,s0.rag&&e0)&&whole(t2[1],t2[0])){for(var u=0;u<held.length;u++)(function(x){a402Undo.push(function(){if(x[0].data===x[2])x[0].data=x[1];});})(held[u]);}
          else{for(var u=held.length-1;u>=0;u--)if(held[u][0].data===held[u][2])held[u][0].data=held[u][1];reflow(el,cs,s0,er0,tb,s0.rag&&e0);}}}}
    return false;}catch(e){return false;}};};
/* Card names in one row break alike. A name's closing parenthetical (its tier or wire, .ml-name-q) is one unit; where it takes a
   second line in one card of a row, it takes its own line in every card of that row whose name has one, so the row's headings
   match. A row with a card whose name has none is left as it is. Undone on a change of width. */
var a402EvenHeads=function(root){try{var qs=(root||document).querySelectorAll('.ml-card .ml-name-q');if(qs.length<2)return;
  var rows={},keys=[],grids=[];
  for(var i=0;i<qs.length;i++){var q=qs[i],card=q.closest('.ml-card'),h=q.closest('h2,h3,h4');if(!card||!h||!card.parentElement)continue;
    var gi=grids.indexOf(card.parentElement);if(gi<0){gi=grids.length;grids.push(card.parentElement);}
    var k=gi+':'+Math.round(card.getBoundingClientRect().top);if(!rows[k]){rows[k]={grid:card.parentElement,top:card.getBoundingClientRect().top,qs:[]};keys.push(k);}
    var hr=h.getClientRects()[0],qr=q.getBoundingClientRect();rows[k].qs.push({q:q,down:!!hr&&qr.top>hr.top+2});}
  keys.forEach(function(k){var r=rows[k];if(r.qs.length<2)return;
    var cards=[].filter.call(r.grid.children,function(c){return Math.round(c.getBoundingClientRect().top)===Math.round(r.top);});if(cards.length!==r.qs.length)return;
    if(!r.qs.some(function(x){return x.down;}))return;
    r.qs.forEach(function(x){if(x.down)return;var was=x.q.style.display;x.q.style.display='block';a402Undo.push(function(){if(x.q.isConnected)x.q.style.display=was;});});});
}catch(e){}};
/* The whole document runs in turns of about 12 ms, the browser given the thread between them (a402Turns), so a long page never holds it.
   A part of the page drawn after load (a report, an account panel) runs at once, unless a pass over the document is running (the first
   pass or a re-measure): it then waits in a402Queue and runs when that pass ends. A change of width while the turns run starts over (a402Rebind). */
var a402Busy=false,a402Queue=[];
var a402BindNow=function(root){if(root&&root!==document){if(a402Busy){if(a402Queue.indexOf(root)<0)a402Queue.push(root);return;}a402CellMeasure(root);if(window.a402BreakCode)window.a402BreakCode(root);a402HoldHyphens(root)(0);a402HoldPhrases(root)(0);a402HoldPhrases(root)(0);a402FixRags(root)(0);a402FixRags(root)(0);return;}
  var run=++a402Run;
  a402Turns(run,[function(){a402CellMeasure(document);return false;},function(){if(window.a402BreakCode)window.a402BreakCode(document);return false;},function(){a402CellFill(document);return false;},a402HoldHyphens(document),a402HoldPhrases(document),a402HoldPhrases(document),a402FixRags(document),a402FixRags(document),function(){a402EvenHeads(document);return false;}]);};
/* Run `steps` in order in short turns. A step is called with the turn's end (a clock time) and says whether it has more to do; 'fonts' waits for
   the web fonts before the next step. A newer run (a402Run) ends this one where it stands. When the last step ends, the parts that waited
   for the pass are bound (one no longer in the page is dropped). */
var a402Run=0;
/* The document's passes say where they stand on <html data-wrap-passes>: "running" from a pass's first turn, "done" once its
   last step and the parts that waited for it are bound. A measure of the page (scripts/test-wrap-quality.js) waits for "done". */
var a402Mark=function(v){try{document.documentElement.setAttribute('data-wrap-passes',v);}catch(e){}};
var a402Turns=function(run,steps){var k=0;a402Busy=true;a402Mark('running');var go=function(){if(run!==a402Run)return;var until=performance.now()+12;while(k<steps.length){var more=false;try{more=steps[k](until);}catch(e){}if(more==='fonts'){k++;document.fonts.ready.then(go,go);return;}if(!more)k++;if(performance.now()>=until)break;}if(k<steps.length){setTimeout(go,0);return;}
  a402Busy=false;var waited=a402Queue;a402Queue=[];for(var q=0;q<waited.length;q++){try{if(waited[q].isConnected)a402BindNow(waited[q]);}catch(e){}}a402Mark('done');};go();};
document.addEventListener('DOMContentLoaded',function(){window.a402BindWidows(document);});
/* The measure changed: take every edit back, newest first, and run the passes again (a cell's reading width and a code name's
   seams depend on the width). Only a change of width counts (a phone's address bar resizes the height on every scroll).
   The work runs in turns of about 12 ms with the browser given the thread between them; a newer change of width starts over,
   and takes back what the last run left. Like the first pass, the measuring waits for the web fonts. */
var a402Stale=[];
window.a402Rebind=function(){var run=++a402Run;a402Stale=a402Stale.concat(a402Undo);a402Undo=[];
  var steps=[function(u){while(a402Stale.length){if(performance.now()>=u)return true;try{a402Stale.pop()();}catch(e){}}return false;},
    function(){void document.documentElement.offsetHeight;return document.fonts&&document.fonts.status!=='loaded'&&document.fonts.ready?'fonts':false;},
    function(){a402CellMeasure(document);if(window.a402BreakCode)window.a402BreakCode(document);a402CellFill(document);return false;},a402HoldHyphens(document),a402HoldPhrases(document),a402HoldPhrases(document),a402FixRags(document),a402FixRags(document),function(){a402EvenHeads(document);return false;}];
  a402Turns(run,steps);};
(function(){var w=window.innerWidth,t=null;var later=function(){if(window.innerWidth===w)return;clearTimeout(t);t=setTimeout(function(){if(window.innerWidth===w)return;w=window.innerWidth;window.a402Rebind();},200);};window.addEventListener('resize',later);window.addEventListener('orientationchange',later);})();
/* A day strip (/status .bars) reads on touch too: a tap or click on the strip writes the nearest bar's title (its date and probe count) into a line under it, read out by a screen reader. */
document.addEventListener('click',function(e){try{var strip=e.target&&e.target.closest&&e.target.closest('.bars');if(!strip)return;var bars=strip.querySelectorAll('[title]');if(!bars.length)return;var r=strip.getBoundingClientRect();var i=Math.min(bars.length-1,Math.max(0,Math.floor((e.clientX-r.left)/r.width*bars.length)));var out=strip.nextElementSibling&&strip.nextElementSibling.classList.contains('bar-read')?strip.nextElementSibling:null;if(!out){out=document.createElement('p');out.className='bar-read';out.setAttribute('aria-live','polite');out.style.cssText='font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);margin:var(--sp-1) 0 0;';strip.parentNode.insertBefore(out,strip.nextSibling);}out.textContent=bars[i].getAttribute('title');}catch(err){}});
/* Copied text reads as the page does: the joiners and no-break spaces in the text are layout, not text, so a copy drops the joiners and gives the spaces back. */
document.addEventListener('copy',function(e){try{var sel=window.getSelection();if(!sel||sel.isCollapsed||!e.clipboardData)return;var t=sel.toString();if(!/[\u2060\u00A0]/.test(t))return;e.clipboardData.setData('text/plain',t.replace(/\u2060/g,'').replace(/\u00A0/g,' '));e.preventDefault();}catch(err){}});

/* Keyboard access to sideways-scrolling code and tables (WCAG 2.1.1): a <pre>
   or table wrapper (a listed class, or any element in main whose content is wider than its box and that scrolls sideways, whatever its class is named) wider than its box gets tabindex=0, role=region and a label, so arrow keys scroll it once it has focus and a screen reader names it. Checked
   after load and on resize, since the same block can fit on one screen and
   overflow on another. */
(function(){function mark(){try{var seen=new Set(document.querySelectorAll('pre, .tablewrap, .pg-table-wrap, .wx-scroll, .tp-tw, .sk-scroll, .sk-tt-wrap, .gp-tw, .lb-scroll, .rv-tablewrap, .ml-docs-tw, [data-style*="overflow-x:auto"], main [class*="scroll"], main [class*="table"], main [class*="-tw"], main [class*="wrap"], [data-a402-scroller]'));var m=document.querySelector('main');if(m){var all=m.getElementsByTagName('*');for(var i=0;i<all.length;i++){var el=all[i];if(seen.has(el)||el.checkVisibility&&!el.checkVisibility({contentVisibilityAuto:true}))continue;if(el.scrollWidth>el.clientWidth+1)seen.add(el);}}seen.forEach(function(p){if(p.tagName!=='PRE'&&!/^(auto|scroll)$/.test(getComputedStyle(p).overflowX))return;var over=p.scrollWidth>p.clientWidth+1;if(over&&!p.hasAttribute('tabindex')){p.setAttribute('tabindex','0');p.setAttribute('data-a402-scroller','');if(!p.hasAttribute('role'))p.setAttribute('role','region');if(!p.hasAttribute('aria-label')&&!p.hasAttribute('aria-labelledby'))p.setAttribute('aria-label',p.tagName==='PRE'?'Code, scrolls sideways':'Table, scrolls sideways');}else if(!over&&p.hasAttribute('data-a402-scroller')){p.removeAttribute('tabindex');p.removeAttribute('data-a402-scroller');if(p.getAttribute('role')==='region')p.removeAttribute('role');if(/scrolls sideways$/.test(p.getAttribute('aria-label')||''))p.removeAttribute('aria-label');}});}catch(e){}}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mark);else mark();
var t=null;var later=function(){clearTimeout(t);t=setTimeout(mark,200);};window.addEventListener('resize',later);window.addEventListener('load',later);try{if(document.fonts&&document.fonts.ready)document.fonts.ready.then(later);}catch(e){}
/* Report bodies and tables are drawn after load: mark them when they arrive. */
try{new MutationObserver(later).observe(document.body||document.documentElement,{childList:true,subtree:true});}catch(e){}
/* A block off screen under content-visibility:auto (a long archive's entries) is not measured, which would lay it out: it
   is marked when it nears the view and is drawn. */
document.addEventListener('contentvisibilityautostatechange',later,true);})();

/* A link to a collapsed <details> (a page's shared notes, #about-figures) opens it on arrival. */
(function(){function open(){try{var id=decodeURIComponent(location.hash.slice(1));if(!id)return;var el=document.getElementById(id);var d=el&&(el.tagName==='DETAILS'?el:el.closest('details'));if(d&&!d.open){d.open=true;el.scrollIntoView();}}catch(e){}}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',open);else open();
window.addEventListener('hashchange',open);})();

/* Code blocks (DESIGN.md "Code blocks"): every .ml-code gets a copy button. It is
   a real <button> (Tab reaches it, Enter and Space press it), named for what it
   copies, and a polite live region says the copy happened (or that it did not).
   The button exists only once this script runs, so a page with no script shows
   the plain <pre>. Exposed so a page that draws a block after load can wire it. */
window.a402CodeBlocks=function(root){try{
  var live=function(){var l=document.querySelector('.ml-code-live');if(!l){l=document.createElement('div');l.className='ml-code-live ml-sr';l.setAttribute('role','status');l.setAttribute('aria-live','polite');document.body.appendChild(l);}return l;};
  var say=function(t){var l=live();l.textContent='';setTimeout(function(){l.textContent=t;},40);};
  var copy=function(text){if(navigator.clipboard&&window.isSecureContext)return navigator.clipboard.writeText(text);return new Promise(function(ok,no){try{var ta=document.createElement('textarea');ta.value=text;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.top='0';ta.style.opacity='0';document.body.appendChild(ta);ta.select();var done=document.execCommand('copy');document.body.removeChild(ta);if(done)ok();else no(new Error('copy refused'));}catch(e){no(e);}});};
  var blocks=(root||document).querySelectorAll('.ml-code');
  for(var i=0;i<blocks.length;i++){(function(b){
    if(b.getAttribute('data-copy'))return;var pre=b.querySelector('pre');if(!pre)return;b.setAttribute('data-copy','1');
    var btn=document.createElement('button');btn.type='button';btn.className='ml-code-copy';btn.textContent='Copy';
    var nm=b.getAttribute('data-name');btn.setAttribute('aria-label',nm?'Copy '+nm:'Copy code');
    var t=null;
    btn.addEventListener('click',function(){copy(pre.textContent).then(function(){btn.textContent='Copied';btn.classList.add('is-done');say('Copied to the clipboard');},function(){btn.textContent='Select to copy';say('Copy failed: select the code to copy it');}).then(function(){clearTimeout(t);t=setTimeout(function(){btn.textContent='Copy';btn.classList.remove('is-done');},1600);});});
    var head=b.querySelector('.ml-code-head');(head&&head.parentNode===b?head:b).appendChild(btn);
    live();
  })(blocks[i]);}
}catch(e){}};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){window.a402CodeBlocks(document);});else window.a402CodeBlocks(document);
/* a402: source tag. A visit that lands with utm_source=<name> (a short
   lower-case token) keeps that name for a card checkout: the storefront
   scripts send it with the checkout request (the server keeps only a name it
   lists), and this page's links to the report, monitor and credits
   storefronts carry the tag forward, in place of the tag a link of ours
   names for its own page (src/sale-source.js), so the visit's source is the
   one counted. Nothing is stored in the browser. */
window.a402Source=function(){try{var v=new URLSearchParams(location.search).get('utm_source')||'';return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(v)?v:'';}catch(e){return '';}};
window.a402TagLinks=function(root){try{var s=window.a402Source();if(!s)return;var links=root.querySelectorAll('a[href]');for(var i=0;i<links.length;i++){var m=/^(\/(?:reports|monitors|credits)(?:\/[^?#]*)?)(?:\?utm_source=[a-z0-9][a-z0-9_-]{0,31})?(#.*)?$/.exec(links[i].getAttribute('href')||'');if(m)links[i].setAttribute('href',m[1]+'?utm_source='+s+(m[2]||''));}}catch(e){}};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){window.a402TagLinks(document);});else window.a402TagLinks(document);
/* Tap targets on a touch screen (DESIGN.md "Controls and focus"): a link that stands on its own (its parent holds no
   text of its own: a nav link, a link in a row of links, a link alone in a cell or an item) takes the 44px floor through
   a class (.ml-tap44, .ml-tap44b for a block link); a link inside a sentence is pressed as part of its line and keeps
   its box. Read once at load, on a coarse pointer only; scripts/test-tap-targets.js measures the result. */
(function(){function own(el){if(!el)return false;for(var n=el.firstChild;n;n=n.nextSibling)if(n.nodeType===3&&/[A-Za-z0-9]/.test(n.nodeValue))return true;return false;}
function run(){try{if(!window.matchMedia||!window.matchMedia('(pointer: coarse)').matches)return;var links=document.querySelectorAll('a[href]');for(var i=0;i<links.length;i++){var a=links[i],p=a.parentElement;if(!p||a.classList.contains('btn')||a.closest('pre,code'))continue;if(own(p))continue;if(p.parentElement&&getComputedStyle(p).display==='inline'&&own(p.parentElement))continue;var d=getComputedStyle(a).display;a.classList.add(d==='block'||d==='flex'||d==='list-item'?'ml-tap44b':'ml-tap44');}}catch(e){}}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run);else run();})();
