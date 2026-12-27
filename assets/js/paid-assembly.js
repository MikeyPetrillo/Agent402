(function () {
  // "How a paid call works" (src/paid-call-assembly.js). The server renders the
  // whole stack; this only marks the section so its bands arrive on scroll,
  // and only where motion is allowed. Where the browser has CSS scroll-driven
  // animations the mark is all it does. Elsewhere an IntersectionObserver
  // toggles a class per band: no scroll handler, no measuring, no styles set.
  var root = document.querySelector('[data-pa]');
  if (!root || !window.matchMedia) return;
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (reduce.matches) return;
  var css = window.CSS && CSS.supports && CSS.supports('animation-timeline: view()') && CSS.supports('timeline-scope: --a');
  if (!css && !('IntersectionObserver' in window)) return;
  var io = null;
  function listen(mq, fn) { if (mq.addEventListener) mq.addEventListener('change', fn); }
  listen(reduce, function () {
    if (!reduce.matches) return;
    if (io) io.disconnect();
    root.classList.remove('pa-run', 'pa-io', 'pa-seq');
  });
  root.classList.add('pa-run');
  if (css) return;

  var layers = [].slice.call(root.querySelectorAll('.pa-layer'));
  var steps = [].slice.call(root.querySelectorAll('.pa-step'));
  var art = root.querySelector('.pa-art');
  var wide = window.matchMedia('(min-width: 901px) and (min-height: 560px)');
  // Wide: a band lands when its step is 60% up the screen. Narrow: the whole
  // stack builds, one band after another, when it comes that far. The watched
  // box runs from that line up past the top of the page, so a step counts once
  // reached and until scrolled back under the line, and a jump skips no band.
  io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      var on = e.isIntersecting;
      if (e.target === art) {
        if (!wide.matches) layers.forEach(function (l) { l.classList.toggle('is-on', on); });
      } else if (wide.matches) {
        var l = layers[steps.indexOf(e.target)];
        if (l) l.classList.toggle('is-on', on);
      }
    });
  }, { rootMargin: '1000000px 0px -40% 0px' });
  function arm() {
    if (reduce.matches) return;
    io.disconnect();
    root.classList.toggle('pa-seq', !wide.matches);
    steps.forEach(function (s) { io.observe(s); });
    if (art) io.observe(art);
  }
  root.classList.add('pa-io');
  arm();
  listen(wide, arm);
})();
