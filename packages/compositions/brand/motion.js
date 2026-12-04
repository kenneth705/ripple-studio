/* Rippling motion tokens + helpers for Ripple Studio compositions.
 * Loaded once by every template root: <script src="assets/brand/motion.js"></script> (after GSAP).
 *
 * Root variables reach sub-compositions through data-var-text / data-var-src / var(--id), but a
 * sub-composition's window.__hyperframes.getVariables() only returns ITS OWN declarations. So each
 * root calls RP.publish() at init; scene and block scripts read the root values with RP.vars().
 * Everything here is deterministic (no clocks, no Math.random).
 */
(function () {
  var RP = (window.RP = window.RP || {});

  /* Easing by role (see hyperframes motion guide): arrivals land on a long tail, exits accelerate. */
  RP.ease = {
    arrive: "expo.out",     /* titles, cards landing */
    settle: "power4.out",   /* UI rows, smaller elements */
    move: "power2.inOut",   /* camera moves, colour floods, wipes */
    exit: "power3.in",      /* leaving the frame */
    pop: "back.out(1.6)",   /* badges / stickers only, never body UI */
    drift: "sine.inOut",    /* slow background drift */
  };
  RP.dur = { in: 0.6, out: 0.32, cut: 0.18, word: 0.08, row: 0.07, hold: 2 };

  /* Root publishes its resolved variables + aspect for the whole page. */
  RP.publish = function () {
    var v = (window.__hyperframes && window.__hyperframes.getVariables && window.__hyperframes.getVariables()) || {};
    window.__rpVars = v;
    var html = document.documentElement;
    Object.keys(v).forEach(function (k) {
      var val = v[k];
      if (typeof val === "string" && val.length < 40 && /^[a-z0-9-]+$/i.test(val)) html.setAttribute("data-v-" + k.replace(/_/g, "-"), val);
      if (typeof val === "boolean") html.setAttribute("data-v-" + k.replace(/_/g, "-"), val ? "true" : "false");
    });
    return v;
  };
  RP.vars = function () { return window.__rpVars || {}; }; /* root must call RP.publish() first (end of root <body>) */
  RP.get = function (id, fallback) {
    var v = RP.vars();
    return v[id] === undefined || v[id] === null || v[id] === "" ? fallback : v[id];
  };
  /* WCAG contrast between two #rrggbb colours (same maths as core brand.contrastRatio). Legibility choices use
   * these to pick between the BRAND's colours / logos instead of hard-coded ones. */
  RP.luminance = function (hex) {
    var m = /^#?([0-9a-f]{6})/i.exec(String(hex || ""));
    if (!m) return 0;
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
      .map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
      .reduce(function (acc, v, i) { return acc + v * [0.2126, 0.7152, 0.0722][i]; }, 0);
  };
  RP.contrast = function (a, b) {
    var x = RP.luminance(a), y = RP.luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  RP.pickReadable = function (bg, candidates) {
    var best = candidates[0], score = -1;
    candidates.forEach(function (c) { var s = RP.contrast(bg, c); if (s > score + 1e-9) { best = c; score = s; } });
    return best;
  };
  /* "r, g, b" of a #rrggbb colour (for rgba() strings built in script). */
  RP.rgb = function (hex) {
    var n = parseInt(String(hex || "#000000").replace("#", "").slice(0, 6), 16) || 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255].join(", ");
  };
  /* Brand ink for dark scrims / backings: the gradient floor pushed toward black ("20, 6, 18" for Rippling). */
  RP.inkRgb = function () {
    var deep = String(RP.get("brand_primary_deep", "#4a0039")).toLowerCase();
    if (deep === "#4a0039") return "20, 6, 18";
    var n = parseInt(deep.replace("#", "").slice(0, 6), 16) || 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (v) { return Math.round(v * 0.27 + 4); }).join(", ");
  };
  RP.aspect = function () { return document.documentElement.getAttribute("data-aspect") || "9x16"; };

  /* Escape text before building markup from a variable. */
  RP.esc = function (s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };

  /* Split text into word spans inside el. *word* marks an emphasis word (gets class rp-hl).
   * Returns the array of word spans. Spaces stay real text nodes so lines wrap naturally. */
  RP.splitWords = function (el, text) {
    if (!el) return [];
    var src = text === undefined ? el.textContent : text;
    var parts = String(src).trim().split(/\s+/);
    el.innerHTML = parts
      .map(function (w) {
        var hl = /^\*.*\*[.,!?:;]*$/.test(w);
        var clean = w.replace(/\*/g, "");
        return '<span class="rp-w' + (hl ? " rp-hl" : "") + '" style="display:inline-block">' + RP.esc(clean) + "</span>";
      })
      .join(" ");
    return Array.prototype.slice.call(el.querySelectorAll(".rp-w"));
  };

  /* Group words into caption chunks of n words (UGC captions without word timings). */
  RP.chunks = function (text, n) {
    var words = String(text || "").trim().split(/\s+/).filter(Boolean);
    var out = [];
    for (var i = 0; i < words.length; i += n) out.push(words.slice(i, i + n).join(" "));
    return out;
  };

  /* Typewriter: reveal a string character by character on a timeline (deterministic). */
  RP.typeOn = function (tl, el, text, at, cps) {
    var str = String(text);
    var proxy = { n: 0 };
    el.textContent = "";
    tl.fromTo(proxy, { n: 0 }, {
      n: str.length,
      duration: Math.max(0.2, str.length / (cps || 22)),
      ease: "none",
      onUpdate: function () { el.textContent = str.slice(0, Math.round(proxy.n)); },
    }, at);
    return at + Math.max(0.2, str.length / (cps || 22));
  };
})();
