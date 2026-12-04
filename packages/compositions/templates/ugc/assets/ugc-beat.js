/* ugc template: beat builder shared by compositions/u1..u4.html (one place, four identical scenes).
 * Loaded by the root after assets/brand/motion.js. Returns the scene's paused timeline; the scene registers it.
 *   UGC.beat({ id, n, era: "then"|"now", dur, caption, captionEnd })
 */
window.UGC = {
  beat: function (o) {
    var R = window.RP, E = R.ease;
    var split = R.get("format", "2015-vs-2026") === "2015-vs-2026";
    var id = o.id, tl = gsap.timeline({ paused: true });
    var mv = "#" + id + "-move", mono = document.getElementById(id + "-mono"), chip = document.getElementById(id + "-chip");
    // scene_kinds: "presenter" (talking head) or "cutaway" (B-roll with the creator's voice baked into the clip).
    var kinds = String(R.get("scene_kinds", "") || "").split(",");
    var cutaway = (kinds[o.n - 1] || "").trim() === "cutaway";
    if (cutaway) {
      // B-roll: framed on its centre, one slow continuous push (no jump cut: the footage carries its own motion).
      var media = document.getElementById(id + "-video");
      if (media) media.style.objectPosition = "50% 50%";
      tl.fromTo(mv, { scale: 1.0 }, { scale: 1.06, duration: o.dur, ease: "none" }, 0);
    } else {
      // Jump cut: a hard punch-in at the beat midpoint, alternating side, slow creep either side.
      var jc = o.dur / 2, side = o.n % 2 ? -26 : 26;
      tl.fromTo(mv, { scale: 1.0, x: 0 }, { scale: 1.03, x: 0, duration: jc, ease: "none" }, 0);
      tl.fromTo(mv, { scale: 1.16, x: side }, { scale: 1.19, x: side, duration: o.dur - jc, ease: "none", immediateRender: false }, jc);
    }
    // 2015 = monochrome for the whole beat; 2026 = mono wiped off into colour on entry.
    if (!split) mono.style.display = "none";
    else if (o.era === "now") tl.fromTo(mono, { clipPath: "inset(0% 0% 0% 0%)" }, { clipPath: "inset(0% 0% 0% 100%)", duration: 0.55, ease: E.move }, 0.12);
    if (!split) chip.style.display = "none";
    else tl.fromTo(chip, { opacity: 0, y: -14, scale: 0.9 }, { opacity: 1, y: 0, scale: 1, duration: 0.35, ease: "back.out(2)" }, 0.05);
    var caps = document.getElementById(id + "-caps");
    // Word-timed captions (caption_<n>_words = JSON [{w,s,e}] from speech-to-text, seconds from the beat start):
    // each 3-word group pops on when its first word is spoken; the word being spoken is highlighted.
    var timed = [];
    try { timed = JSON.parse(o.words || "[]"); } catch (err) { timed = []; }
    timed = (Array.isArray(timed) ? timed : []).filter(function (x) { return x && x.w && typeof x.s === "number" && x.s < o.captionEnd - 0.1; });
    if (timed.length) {
      var groups = [];
      for (var i = 0; i < timed.length; i += 3) groups.push(timed.slice(i, i + 3));
      groups.forEach(function (gw, g) {
        var el = document.createElement("div");
        el.className = "ug-cap rp-caption";
        caps.appendChild(el);
        var box = document.createElement("span");
        box.className = "ug-cap-box";
        el.appendChild(box);
        var spans = R.splitWords(box, gw.map(function (x) { return String(x.w).replace(/\*/g, ""); }).join(" "));
        var s = Math.max(0.1, gw[0].s - 0.05);
        var next = groups[g + 1];
        var e = Math.min(o.captionEnd, next ? Math.max(s + 0.3, next[0].s - 0.05) : Math.max(gw[gw.length - 1].e + 0.35, s + 0.6));
        tl.fromTo(el, { opacity: 0 }, { opacity: 1, duration: 0.01 }, s);
        spans.forEach(function (sp, k) {
          var wd = gw[k], ws = Math.max(s, (wd ? wd.s : s) - 0.03);
          tl.fromTo(sp, { scale: 0.7, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.16, ease: "back.out(2.2)" }, s + k * 0.05);
          tl.set(sp, { attr: { class: "rp-w rp-hl" } }, ws);
          tl.set(sp, { attr: { class: "rp-w" } }, Math.min(e, wd && gw[k + 1] ? gw[k + 1].s - 0.03 : e));
        });
        tl.to(el, { opacity: 0, duration: 0.08, ease: "power2.in" }, Math.max(s, e - 0.08));
        tl.set(el, { visibility: "hidden" }, e);
      });
      return tl;
    }
    // Fallback: 3-word groups of the caption text spread over [0.15, captionEnd]; one group on screen at a time.
    var chunks = R.chunks(o.caption, 3), t0 = 0.15, span = Math.max(0.4, o.captionEnd - t0);
    chunks.forEach(function (c, g) {
      var el = document.createElement("div");
      el.className = "ug-cap rp-caption";
      caps.appendChild(el);
      var box = document.createElement("span");
      box.className = "ug-cap-box";
      el.appendChild(box);
      var words = R.splitWords(box, c);
      var s = t0 + (g * span) / chunks.length, e = t0 + ((g + 1) * span) / chunks.length - 0.02;
      tl.fromTo(el, { opacity: 0 }, { opacity: 1, duration: 0.01 }, s);
      tl.fromTo(words, { scale: 0.7, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.16, ease: "back.out(2.2)", stagger: 0.06 }, s);
      tl.to(el, { opacity: 0, duration: 0.08, ease: "power2.in" }, e - 0.08);
      tl.set(el, { visibility: "hidden" }, e);
    });
    return tl;
  },
};
