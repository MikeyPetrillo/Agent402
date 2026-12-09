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
  function toggleMenu(){
    try {
      var open = document.documentElement.classList.toggle('ml-menu-open');
      var b = document.querySelector('.ml-burger');
      if (b) {
        b.setAttribute('aria-expanded', open ? 'true' : 'false');
        b.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
      }
    } catch (e) {}
  }
  var burger = document.querySelector('.ml-burger');
  if (burger) burger.addEventListener('click', toggleMenu);
  // Header dropdowns open on hover and focus (CSS). Each trigger's
  // aria-expanded follows whether its panel shows, and Escape closes an open
  // panel (focus returns to its trigger) until focus leaves the group or the
  // pointer comes back.
  Array.prototype.forEach.call(document.querySelectorAll('.mlnav-g'), function(g){
    var t = g.querySelector('a[aria-expanded]'), dd = g.querySelector('.mlnav-dd');
    if (!t || !dd) return;
    function sync(){ try { t.setAttribute('aria-expanded', getComputedStyle(dd).display === 'none' ? 'false' : 'true'); } catch (e) {} }
    function later(){ setTimeout(sync, 0); }
    function reopen(){ g.classList.remove('mlnav-shut'); later(); }
    g.addEventListener('mouseenter', reopen);
    g.addEventListener('mouseleave', later);
    g.addEventListener('focusin', later);
    g.addEventListener('focusout', function(e){ if (!g.contains(e.relatedTarget)) g.classList.remove('mlnav-shut'); later(); });
    g.addEventListener('keydown', function(e){
      if (e.key !== 'Escape' || t.getAttribute('aria-expanded') !== 'true') return;
      g.classList.add('mlnav-shut'); t.focus(); sync();
    });
  });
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
/* a402: widow control. text-wrap: pretty in Chromium only keeps a single word
   off the last line; a block still ends on two short words or a sliver of a
   line. This binds the last few words of each text block with no-break
   spaces so its last line holds at least 3 words and about a third of the
   block's measure, measured as rendered (never more than 97% of it, so the
   bound tail always fits a line). Text only: tags, code, buttons and
   attributes are untouched, and with no script the page simply wraps as before.
   scripts/test-wrap-quality.js measures the result in Chromium. */
/* Exposed so a page that renders text after load (the report view) can bind it too. */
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
window.a402BreakCode=function(root){try{
  /* A code phrase of 4+ words holds its last three together (when they are short) in a nowrap span, so it never ends on one word. Copied text is unchanged. */
  var holdTail=function(el){var ln=el.lastChild;if(!ln||ln.nodeType!==3)return null;var d=ln.data,re=/\S+/g,m,toks=[];while((m=re.exec(d)))toks.push(m);var w=0,at=-1;for(var q=toks.length-1;q>0;q--){if(/[\p{L}\p{N}]/u.test(toks[q][0]))w++;if(w>=3){at=toks[q].index;break;}}if(at<0||d.length-at>32)return null;var sp=document.createElement('span');sp.style.whiteSpace='nowrap';sp.textContent=d.slice(at);ln.data=d.slice(0,at);el.appendChild(sp);return sp;};
  var hashLike=function(r){if(/^0x[0-9a-fA-F]+$/.test(r))return true;var n=r.replace(/[^0-9]/g,'').length;return n>=4&&n*10>=r.length;};
  /* The alphanumeric run around offset k of d, when it is a hash. */
  var inHash=function(d,k){var a=k,b=k;while(a>0&&/[A-Za-z0-9]/.test(d.charAt(a-1)))a--;while(b<d.length&&/[A-Za-z0-9]/.test(d.charAt(b)))b++;return b-a>24&&hashLike(d.slice(a,b));};
  /* The width a token has to fit: its table's scroller less the cell's padding, else its block's measure. */
  var roomFor=function(el){var blk=el.parentElement;while(blk&&blk!==document.body&&/^inline/.test(getComputedStyle(blk).display))blk=blk.parentElement;if(!blk)return Infinity;var cs=getComputedStyle(blk),pad=parseFloat(cs.paddingLeft||0)+parseFloat(cs.paddingRight||0);for(var a=blk.parentElement;a&&a!==document.body;a=a.parentElement){var ox=getComputedStyle(a).overflowX;if(ox==='auto'||ox==='scroll')return a.clientWidth-pad;}return blk.clientWidth-pad;};
  var els=(root||document).querySelectorAll('code,kbd,samp');
  for(var i=0;i<els.length;i++){var el=els[i];if(el.closest('pre')||el.getAttribute('data-wbr'))continue;
    el.setAttribute('data-wbr','1');
    /* A token that is text only is put back whole before the next measure. */
    if(!el.children.length){(function(el,txt,ws){a402Undo.push(function(){if(!el.isConnected||el.textContent!==txt)return;el.textContent=txt;el.style.whiteSpace=ws;el.removeAttribute('data-wbr');});})(el,el.textContent,el.style.whiteSpace);}
    /* In a table cell a name stays whole (a short token or phrase); a long one wraps like inline code, at its seams. */
    if(el.closest('td,th')){var tx=el.textContent.trim();if(tx.length<=40){el.style.whiteSpace='nowrap';continue;}}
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
}catch(e){}};
/* Tails are measured, so binding waits for the web fonts (the fallback face measures differently).
   A font starts loading at the first layout that needs it, and before that layout document.fonts.status
   still reads "loaded"; a forced layout starts every fetch, so the status read after it is the real one. */
window.a402BindWidows=function(root){void document.documentElement.offsetHeight;if(document.fonts&&document.fonts.status!=='loaded'&&document.fonts.ready){document.fonts.ready.then(function(){a402BindNow(root);},function(){a402BindNow(root);});return;}a402BindNow(root);};
/* A prose cell of a table that scrolls in its own wrapper keeps a reading width: on a phone the table would
   otherwise squeeze its widest column to a word or two per line, so a cell of a sentence or more gets a
   floor of about 20em (a phrase of four words or more, 14em) and the table scrolls sideways instead.
   Short cells (a name, a price) are untouched, and so is a wider screen, where the table has room. */
var a402CellMeasure=function(root){try{var cells=(root||document).querySelectorAll('td,th'),todo=[];
  /* A cell that is only a list of code names ("a, b, c") is a list: it takes .ml-codelist, and on a phone each name gets its own line. */
  for(var j=0;j<cells.length;j++){var d=cells[j],codes=0,other=false;for(var n=d.firstChild;n;n=n.nextSibling){if(n.nodeType===1&&/^(CODE|KBD|SAMP)$/.test(n.tagName))codes++;else if(n.nodeType===1||(n.nodeType===3&&/[^\s,;·|/]/.test(n.data)))other=true;}if(codes>=3&&!other)d.classList.add('ml-codelist');}
  if(!(window.matchMedia&&window.matchMedia('(max-width: 600px)').matches))return;
  var scrolls=function(e){for(var a=e.parentElement;a&&a!==document.body;a=a.parentElement){var ox=getComputedStyle(a).overflowX;if(ox==='auto'||ox==='scroll')return true;}return false;};
  for(var i=0;i<cells.length;i++){var c=cells[i];if(c.style.minWidth||c.classList.contains('ml-codelist'))continue;var t=(c.textContent||'').replace(/\s+/g,' ').trim();var em=t.length>=48&&t.indexOf(' ')>0?20:t.length>=20&&t.split(' ').length>=4?14:0;if(em&&scrolls(c))todo.push([c,em]);}
  todo.forEach(function(x){x[0].style.minWidth=x[1]+'em';a402Undo.push(function(){x[0].style.minWidth='';});});
}catch(e){}};
/* Two passes: binding a table cell changes its column, which moves its neighbours' lines, so the second pass binds against the settled layout. */
/* The whole document is bound in turns of about 12 ms, the browser given the thread between them (a402Turns), so a long page never holds it for the
   whole pass: each pass still reads every tail before it writes any, so the text ends bound as one unbroken pass binds it. A part of the page drawn
   after load (a report, an account panel) is bound at once, as before, unless a pass over the document is running (the first binding or a
   re-measure): it then waits in a402Queue and is bound when that pass ends, so it never edits text the pass has read and not yet written.
   A change of width while the turns run starts over (a402Rebind). */
var a402Busy=false,a402Queue=[];
var a402BindNow=function(root){if(root&&root!==document){if(a402Busy){if(a402Queue.indexOf(root)<0)a402Queue.push(root);return;}a402CellMeasure(root);if(window.a402BreakCode)window.a402BreakCode(root);a402BindPass(root);a402BindPass(root);return;}
  var run=++a402Run;var pass=function(){var p=null,made=false;return [function(u){if(!made){made=true;p=a402BindPass(document,true);}return p?p.read(u):false;},function(u){return p?p.write(u):false;}];};
  a402Turns(run,[function(){a402CellMeasure(document);return false;},function(){if(window.a402BreakCode)window.a402BreakCode(document);return false;}].concat(pass(),pass()));};
/* Run `steps` in order in short turns. A step is called with the turn's end (a clock time) and says whether it has more to do; 'fonts' waits for
   the web fonts before the next step. A newer run (a402Run) ends this one where it stands. When the last step ends, the parts that waited
   for the pass are bound (one no longer in the page is dropped). */
var a402Run=0;
var a402Turns=function(run,steps){var k=0;a402Busy=true;var go=function(){if(run!==a402Run)return;var until=performance.now()+12;while(k<steps.length){var more=false;try{more=steps[k](until);}catch(e){}if(more==='fonts'){k++;document.fonts.ready.then(go,go);return;}if(!more)k++;if(performance.now()>=until)break;}if(k<steps.length){setTimeout(go,0);return;}
  a402Busy=false;var waited=a402Queue;a402Queue=[];for(var q=0;q<waited.length;q++){try{if(waited[q].isConnected)a402BindNow(waited[q]);}catch(e){}}};go();};
var a402BindPass=function(root,sliced){try{
  var SEL='p,li,h1,h2,h3,h4,dd,dt,td,th,figcaption,blockquote,label,[class*="lede"],[class*="intro"],[class*="meta"]';
  var OPAQUE=/^(CODE|PRE|KBD|SAMP|SCRIPT|STYLE|TEXTAREA|BUTTON|SELECT|svg|SVG|IMG|BR)$/;
  var INLINE=/^inline$|^contents$/;
  var BLOCK=/^(block|list-item|table-cell|flow-root)$/;
  var WS=/[ \t\n\r\f]+/g;
  var plans=[];
  var collect=function(el){var segs=[];var walk=function(n){for(var c=n.firstChild;c;c=c.nextSibling){if(c.nodeType===3){segs.push({node:c,text:c.data});}else if(c.nodeType===1){if(OPAQUE.test(c.tagName)&&!/^(block|list-item|flex|grid|table|flow-root)$/.test(getComputedStyle(c).display)){var cw=0,cr=c.getClientRects();for(var u=0;u<cr.length;u++)cw+=cr[u].width;segs.push({node:null,el:c,text:c.textContent||'x',w:cw});continue;}var d=getComputedStyle(c).display;if(d==='none')continue;if(INLINE.test(d)){walk(c);}else if(/^inline-/.test(d)){segs.push({node:null,el:c,text:c.textContent||'x'});}else{segs.push({node:null,text:c.textContent||'x'});}}}};walk(el);return segs;};
  var els=(root||document).querySelectorAll(SEL);
  /* The rendered width of the text from string offset x to the end: text by
     Range, inline code by its boxes; a block child in the tail is never bound. */
  var tailW=function(map,x,last){var W=0;for(var q=0;q<map.length;q++){var g=map[q];var a=Math.max(x,g.start),b=Math.min(last+1,g.start+g.len);if(b<=a)continue;var rs;if(g.node){var r=document.createRange();r.setStart(g.node,a-g.start);r.setEnd(g.node,b-g.start);rs=r.getClientRects();}else if(g.el){rs=g.el.getClientRects();}else return Infinity;for(var u=0;u<rs.length;u++)W+=rs[u].width;}return W;};
  /* Reads first (every block's tail measured), writes after, so the page lays out once. */
  /* `until` (a clock time) ends a turn of the reads or the writes early; each says whether it has more to do. */
  var i=0;var read=function(until){for(;i<els.length;i++){if(until&&performance.now()>=until)return true;var el=els[i];if(el.a402Split||!el.closest('main,footer')||el.closest('pre,code,[data-wrap="off"]'))continue;var cs=getComputedStyle(el);if(!BLOCK.test(cs.display)||/pre|nowrap/.test(cs.whiteSpace))continue;var w=el.clientWidth-parseFloat(cs.paddingLeft||0)-parseFloat(cs.paddingRight||0);if(!(w>0))continue;
    var segs=collect(el);
    /* A block that closes the element (a nested list after a list item's lead sentence) is measured on its own: the tail bound here is the text before it. */
    var e2=segs.length,blk=false;while(e2>0){var gq=segs[e2-1];if(gq.node&&!/\S/.test(gq.text)){e2--;continue;}if(!gq.node&&!gq.el){blk=true;e2--;continue;}break;}if(blk)segs=segs.slice(0,e2);
    var s='',map=[];segs.forEach(function(g){map.push({node:g.node,el:g.el,w:g.w,start:s.length,len:g.text.length});s+=g.text;});
    var first=s.search(/[^ \t\n\r\f]/);if(first<0)continue;var last=s.replace(/[ \t\n\r\f]+$/,'').length-1;
    var segAt=(function(map){return function(x){for(var q=map.length-1;q>=0;q--)if(map[q].start<=x)return map[q];return null;};})(map);
    var runs=[],m;WS.lastIndex=0;while((m=WS.exec(s))){if(m.index>first&&m.index<last){var g0=segAt(m.index);if(g0&&g0.node)runs.push({a:m.index,b:m.index+m[0].length});}}
    /* A short cell of a table that scrolls in its own wrapper (a name, a date, a type) stays whole: the table scrolls instead of splitting it. */
    var cell=/^T[DH]$/.test(el.tagName)&&runs.length<=3&&(function(e){for(var a=e.parentElement;a&&a!==document.body;a=a.parentElement){var ox=getComputedStyle(a).overflowX;if(ox==='auto'||ox==='scroll')return true;}return false;})(el);
    if(runs.length<1&&!cell)continue;
    /* The tail of j words, measured, for the last few runs. */
    var widths=[],wc=[],nw=0;for(var j=1;j<=Math.min(runs.length,24);j++){var rb=runs[runs.length-j].b,re2=j===1?last+1:runs[runs.length-j+1].a;widths.push(tailW(map,rb,last));/* an arrow or a lone dash is not a word; words a first pass already joined still count one by one */nw+=s.slice(rb,re2).split(/[\s\u00A0]+/).filter(function(t){return /[\p{L}\p{N}]/u.test(t);}).length;wc.push(nw);}
    var whole=(runs.length===1||cell)?tailW(map,first,last):0;
    /* A long token (half the measure or more) before the tail (a URL, a host name, inline code) too wide to join it: when the tail alone is short, the token joins it and breaks at its own seams, so its last piece rides on the last line ("protection." / "outlook.com, max_age: 86400."). */
    var ext=(function(){var lo=w*0.33,hi=w*0.97,jb=0;for(var j=1;j<=widths.length;j++){if(widths[j-1]>hi){jb=j;break;}if(wc[j-1]>=3&&widths[j-1]>=lo)return null;}if(jb<2||cell||widths[jb-1]-widths[jb-2]<w*0.5)return null;
      var R=runs.length,ta=runs[R-jb].b,te=runs[R-jb+1].a,seams=[],piece=-1;
      for(var x=ta+1;x<te;x++){var g=segAt(x);if(g&&g.node&&segAt(x-1)===g&&/[_.\/:?&=,-]/.test(s.charAt(x-1))&&/[^\s_.\/:?&=,\-⁠ ]/.test(s.charAt(x)))seams.push(x);}
      if(seams.length)piece=tailW(map,seams[seams.length-1],last);
      /* Inline code already broken at its seams (a <wbr>) splits after its last one. */
      for(var q=map.length-1;q>=0;q--){var gc=map[q];if(!gc.el||gc.start<ta||gc.start>=te||!/^(CODE|KBD|SAMP)$/.test(gc.el.tagName))continue;var wbs=gc.el.querySelectorAll('wbr');if(!wbs.length)break;if(seams.length&&seams[seams.length-1]>=gc.start+gc.len)break;var rr=document.createRange();rr.setStartAfter(wbs[wbs.length-1]);rr.setEnd(gc.el,gc.el.childNodes.length);var cw2=0,crs=rr.getClientRects();for(var u=0;u<crs.length;u++)cw2+=crs[u].width;piece=cw2+tailW(map,gc.start+gc.len,last);seams=[];break;}
      if(piece<0||piece>hi)return null;return {j:jb,seams:seams,from:runs[R-jb+1].b};})();
    /* The block's words, counted as the tail's are. */
    var tot=s.slice(first,last+1).split(/[\s\u00A0]+/).filter(function(t){return /[\p{L}\p{N}]/u.test(t);}).length;
    plans.push({el:el,w:w,s:s,map:map,first:first,last:last,segAt:segAt,runs:runs,widths:widths,wc:wc,tot:tot,whole:whole,cell:cell,ext:ext});}return false;};
  var write=function(p){
    var s=p.s,map=p.map,first=p.first,last=p.last,segAt=p.segAt,runs=p.runs;
    /* Bind the fewest last words that make a tail of 3+ words and a third of the measure; never more than 97% of it, so the tail always fits a line. */
    var lo=p.w*0.33,hi=p.w*0.97,k=0;
    for(var j=1;j<=p.widths.length;j++){var chunk=p.widths[j-1];var words=p.wc[j-1];if(chunk>hi)break;k=j-1;if(words>=3&&chunk>=lo){break;}if(j===runs.length)k=j-1;}
    /* Two words (a short label or cell) stay together when both fit the line. */
    /* A block of five words or fewer never opens on one word alone ("Five" / "steps, no account"): the tail gives a word back, so it splits 2 + 2 or 2 + 3. */
    if(p.tot>=4&&p.tot<=5&&k>=1&&k<p.wc.length&&p.tot-p.wc[k]===1)k--;
    if(runs.length===1)k=p.whole<=hi?1:0;
    if(p.cell&&p.whole<=320){k=runs.length;hi=Infinity;}
    if(p.ext)k=p.ext.j-1;
    /* Inline code inside the bound tail stays whole too, when it fits the bound line. */
    var from=p.ext?p.ext.from:k<runs.length?runs[runs.length-k-1].b:first;
    map.forEach(function(g){if(g.el&&/^(CODE|KBD|SAMP)$/.test(g.el.tagName)&&g.start>=from&&g.w<=hi){(function(c,ws){a402Undo.push(function(){c.style.whiteSpace=ws;});})(g.el,g.el.style.whiteSpace);g.el.style.whiteSpace='nowrap';/* a <wbr> still breaks inside nowrap in Chromium */var wb=g.el.querySelectorAll('wbr');for(var q=0;q<wb.length;q++)wb[q].parentNode.removeChild(wb[q]);g.el.normalize();}});
    var edits=[];
    for(var t=1;t<=k;t++){var r2=runs[runs.length-t];var ok=true;for(var x=r2.a;x<r2.b;x++){var g=segAt(x);if(!g||!g.node){ok=false;break;}}if(!ok)continue;for(var y=r2.b-1;y>=r2.a;y--){var g2=segAt(y);edits.push({node:g2.node,off:y-g2.start,op:y===r2.a?'nb':'del'});}}
    /* A hyphen, slash, bar, dash, ellipsis or query mark inside the bound tail, or any seam inside one token ("image_url:{url"), is still a break point ("proof-of-" / "work"): a word joiner after it holds the word together (a spaced dash "result - zero" too: a break is allowed between a hyphen and a no-break space). */
    if(k<1&&!(p.widths.length&&p.widths[0]<=hi)&&!p.cell)return;
    for(var z=from;z<last;z++){var c0=s.charAt(z),c1=s.charAt(z+1);if(c1!=='\u2060'&&c0!=='\u2060'&&(/[-\/\u2026?&=+|\u2013\u2014]/.test(c0)||(/\S/.test(c0)&&/\S/.test(c1)&&!(/[\p{L}\p{N}]/u.test(c0)&&/[\p{L}\p{N}]/u.test(c1))))){var g3=segAt(z);if(g3&&g3.node)edits.push({node:g3.node,off:z-g3.start,op:'wj'});}}
    /* A block whose long token was split is settled: the second pass would read the split token as one wide word. */
    if(p.ext){p.el.a402Split=true;a402Undo.push(function(){p.el.a402Split=false;});p.ext.seams.forEach(function(x){var g4=segAt(x);if(g4&&g4.node)edits.push({node:g4.node,off:x-g4.start,op:'wbr'});});}
    if(!edits.length)return;
    edits.sort(function(a,b){return b.off-a.off;});
    /* The text as it was, per node, and every node this block's edits add. */
    var before=[],made=[];edits.forEach(function(e){for(var q=0;q<before.length;q++)if(before[q][0]===e.node)return;before.push([e.node,e.node.data]);});
    a402Undo.push(function(){var q;for(q=0;q<before.length;q++)if(!before[q][0].isConnected||before[q][0].data!==before[q][2])return;for(q=0;q<made.length;q++)if(made[q].parentNode)made[q].parentNode.removeChild(made[q]);for(q=0;q<before.length;q++)before[q][0].data=before[q][1];p.el.a402Split=false;});
    edits.forEach(function(e){var d=e.node.data;if(e.op==='wbr'){var rest=e.node.splitText(e.off);var wb=document.createElement('wbr');rest.parentNode.insertBefore(wb,rest);made.push(wb,rest);return;}if(e.op==='wj'){e.node.data=d.slice(0,e.off+1)+'\u2060'+d.slice(e.off+1);}else{e.node.data=d.slice(0,e.off)+(e.op==='nb'?'\u00A0':'')+d.slice(e.off+1);}});
    before.forEach(function(b){b[2]=b[0].data;});
  };
  /* A plan is written only onto the text it was read from: its block and every node it measured still in the page, each text node holding the
     characters the read saw. Between a read and its write the page may change under a pass in turns (a part drawn and bound, a redraw, another
     script's edit); offsets into the old text would then cut the new one. Such a block is read once more after the writes and bound then, or left
     as it wraps when it has changed again. */
  var fresh=function(p){if(!p.el.isConnected)return false;for(var q=0;q<p.map.length;q++){var g=p.map[q];if(g.node){if(!g.node.isConnected||g.node.data!==p.s.substr(g.start,g.len))return false;}else if(g.el&&!g.el.isConnected)return false;}return true;};
  var j=0,redo=[],again=0;var writes=function(until){
    if(again===1){if(read(until))return true;again=2;}
    for(;j<plans.length;j++){if(until&&performance.now()>=until)return true;var p=plans[j];if(!fresh(p)){if(!again&&p.el.isConnected)redo.push(p.el);continue;}write(p);}
    if(!again&&redo.length){els=redo;redo=[];i=0;plans=[];j=0;again=1;return true;}
    return false;};
  if(sliced)return {read:read,write:writes};
  read(0);writes(0);
}catch(e){}};
document.addEventListener('DOMContentLoaded',function(){window.a402BindWidows(document);});
/* The measure changed: take every edit back, newest first, and bind again. Only a change of width counts (a phone's address bar resizes the height on every scroll).
   A long page holds a thousand edits, so the work runs in turns of about 12 ms with the browser given the thread between them: the edits are taken back, then each
   pass reads every tail before it writes any (the result is the one a single pass gives). A newer change of width starts over, and takes back what the last run left.
   Like the first binding, the measuring waits for the web fonts: once the edits are taken back a layout is forced, and a face still loading then is waited for. */
var a402Stale=[];
window.a402Rebind=function(){var run=++a402Run;a402Stale=a402Stale.concat(a402Undo);a402Undo=[];
  var pass=function(){var p=null,made=false;return [function(u){if(!made){made=true;p=a402BindPass(document,true);}return p?p.read(u):false;},function(u){return p?p.write(u):false;}];};
  var steps=[function(u){while(a402Stale.length){if(performance.now()>=u)return true;try{a402Stale.pop()();}catch(e){}}return false;},
    function(){void document.documentElement.offsetHeight;return document.fonts&&document.fonts.status!=='loaded'&&document.fonts.ready?'fonts':false;},
    function(){a402CellMeasure(document);if(window.a402BreakCode)window.a402BreakCode(document);return false;}].concat(pass(),pass());
  a402Turns(run,steps);};
(function(){var w=window.innerWidth,t=null;var later=function(){if(window.innerWidth===w)return;clearTimeout(t);t=setTimeout(function(){if(window.innerWidth===w)return;w=window.innerWidth;window.a402Rebind();},200);};window.addEventListener('resize',later);window.addEventListener('orientationchange',later);})();
/* A day strip (/status .bars) reads on touch too: a tap or click on the strip writes the nearest bar's title (its date and probe count) into a line under it, read out by a screen reader. */
document.addEventListener('click',function(e){try{var strip=e.target&&e.target.closest&&e.target.closest('.bars');if(!strip)return;var bars=strip.querySelectorAll('[title]');if(!bars.length)return;var r=strip.getBoundingClientRect();var i=Math.min(bars.length-1,Math.max(0,Math.floor((e.clientX-r.left)/r.width*bars.length)));var out=strip.nextElementSibling&&strip.nextElementSibling.classList.contains('bar-read')?strip.nextElementSibling:null;if(!out){out=document.createElement('p');out.className='bar-read';out.setAttribute('aria-live','polite');out.style.cssText='font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--muted);margin:6px 0 0;';strip.parentNode.insertBefore(out,strip.nextSibling);}out.textContent=bars[i].getAttribute('title');}catch(err){}});
/* Copied text reads as the page does: the joiners and no-break spaces the pass above put in are layout, not text, so a copy drops the joiners and gives the spaces back. */
document.addEventListener('copy',function(e){try{var sel=window.getSelection();if(!sel||sel.isCollapsed||!e.clipboardData)return;var t=sel.toString();if(!/[\u2060\u00A0]/.test(t))return;e.clipboardData.setData('text/plain',t.replace(/\u2060/g,'').replace(/\u00A0/g,' '));e.preventDefault();}catch(err){}});

/* Keyboard access to sideways-scrolling code and tables (WCAG 2.1.1): a <pre>
   or table wrapper wider than its box gets tabindex=0, role=region and a label, so arrow keys scroll it once it has focus and a screen reader names it. Checked
   after load and on resize, since the same block can fit on one screen and
   overflow on another. */
(function(){function mark(){try{document.querySelectorAll('pre, .tablewrap, .pg-table-wrap, .wx-scroll, .tp-tw, .sk-scroll, .sk-tt-wrap, .gp-tw').forEach(function(p){var over=p.scrollWidth>p.clientWidth+1;if(over&&!p.hasAttribute('tabindex')){p.setAttribute('tabindex','0');p.setAttribute('data-a402-scroller','');if(!p.hasAttribute('role'))p.setAttribute('role','region');if(!p.hasAttribute('aria-label')&&!p.hasAttribute('aria-labelledby'))p.setAttribute('aria-label',p.tagName==='PRE'?'Code, scrolls sideways':'Table, scrolls sideways');}else if(!over&&p.hasAttribute('data-a402-scroller')){p.removeAttribute('tabindex');p.removeAttribute('data-a402-scroller');if(p.getAttribute('role')==='region')p.removeAttribute('role');if(/scrolls sideways$/.test(p.getAttribute('aria-label')||''))p.removeAttribute('aria-label');}});}catch(e){}}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mark);else mark();
var t=null;var later=function(){clearTimeout(t);t=setTimeout(mark,200);};window.addEventListener('resize',later);
/* Report bodies and tables are drawn after load: mark them when they arrive. */
try{new MutationObserver(later).observe(document.body||document.documentElement,{childList:true,subtree:true});}catch(e){}})();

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
   storefronts carry the tag forward. Nothing is stored in the browser. */
window.a402Source=function(){try{var v=new URLSearchParams(location.search).get('utm_source')||'';return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(v)?v:'';}catch(e){return '';}};
window.a402TagLinks=function(root){try{var s=window.a402Source();if(!s)return;var links=root.querySelectorAll('a[href]');for(var i=0;i<links.length;i++){var m=/^(\/(?:reports|monitors|credits)(?:\/[^?#]*)?)(#.*)?$/.exec(links[i].getAttribute('href')||'');if(m)links[i].setAttribute('href',m[1]+'?utm_source='+s+(m[2]||''));}}catch(e){}};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){window.a402TagLinks(document);});else window.a402TagLinks(document);
