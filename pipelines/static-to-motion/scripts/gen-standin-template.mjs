#!/usr/bin/env node
/**
 * Generates the stand-in static-to-motion template (test-fixtures/template/) used for B4's own testing.
 * It follows docs/contracts.md §4 (three roots, same variable set, data-var-* bindings, template.json with
 * `source` hints). B3's real template replaces it; the pipeline binds by `source` hints, not by this file.
 *   node pipelines/static-to-motion/scripts/gen-standin-template.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../test-fixtures/template");
const DURATION = 8;

const VARS = [
  { id: "headline", type: "string", label: "Headline", default: "Hey there!", source: "brief.approved_copy.headline" },
  { id: "subhead", type: "string", label: "Sub-copy", default: "", source: "brief.approved_copy.subhead", required: false },
  { id: "body", type: "string", label: "Body", default: "", source: "brief.approved_copy.body", required: false },
  { id: "offer", type: "string", label: "Incentive badge", default: "", source: "brief.approved_copy.offer", required: false },
  { id: "signoff", type: "string", label: "Sign-off", default: "", source: "brief.approved_copy.extra.signoff", required: false },
  { id: "cta_text", type: "string", label: "CTA", default: "Book a demo", source: "brief.approved_copy.cta_text" },
  { id: "disclosure", type: "string", label: "Disclosure", default: "", source: "brief.approved_copy.disclosure", required: false },
  { id: "brand_primary", type: "color", label: "Brand primary", default: "#7a1e5a", source: "brand.colors.primary" },
  { id: "brand_accent", type: "color", label: "Brand accent", default: "#f2a516", source: "brand.colors.accent" },
  { id: "brand_text", type: "color", label: "Text", default: "#111111", source: "brand.colors.text" },
  { id: "headline_color", type: "color", label: "Headline colour", default: "#7a1e5a", source: "derived:headline_color" },
  { id: "palette_1", type: "color", label: "Palette 1", default: "#f2a516", source: "analysis.palette[0]" },
  { id: "palette_2", type: "color", label: "Palette 2", default: "#c2185b", source: "analysis.palette[1]" },
  { id: "palette_3", type: "color", label: "Palette 3", default: "#7a1e5a", source: "analysis.palette[2]" },
  { id: "copy_scale", type: "number", label: "Copy scale", default: 1, min: 0.5, max: 1.4, source: "derived:copy_scale" },
  { id: "treatment", type: "enum", label: "Treatment", default: "subtle", source: "params.treatment",
    options: [{ value: "subtle", label: "Subtle motion" }, { value: "product", label: "Product focus" }, { value: "reinterpretation", label: "Reinterpretation" }] },
  { id: "logo_src", type: "string", label: "Logo", default: "assets/placeholder-transparent.png", media: true, media_kind: "image", source: "asset_role:logo_cutout", required: false },
  { id: "background_src", type: "string", label: "Background plate", default: "assets/placeholder-bg.png", media: true, media_kind: "image", source: "asset_role:background_plate" },
  { id: "background_alt_src", type: "string", label: "Alternate background", default: "assets/placeholder-bg.png", media: true, media_kind: "image", source: "asset_role:background_alt", required: false },
  { id: "background_video_src", type: "string", label: "Background clip", default: "assets/placeholder.mp4", media: true, media_kind: "video", source: "asset_role:background_clip", required: false },
  { id: "product_src", type: "string", label: "Product cutout", default: "assets/placeholder-transparent.png", media: true, media_kind: "image", source: "asset_role:product_cutout" },
];

// Per-aspect layout boxes (px). Text column, product box, logo, cta row, disclosure.
const LAYOUT = {
  "9:16": { w: 1080, h: 1920, file: "index.html", res: "portrait",
    logo: [80, 90, 420, 110], head: [80, 230, 920, 150], copy: [80, 400, 900, 560], product: [140, 990, 800, 600],
    offer: [690, 960, 330, 330], cta: [80, 1640, 920, 120], disc: [80, 1800, 920, 80], hs: 112, cs: 46 },
  "4:5": { w: 1080, h: 1350, file: "index-4x5.html", res: "portrait",
    logo: [64, 60, 360, 86], head: [64, 168, 640, 130], copy: [64, 310, 600, 640], product: [600, 470, 440, 640],
    offer: [800, 150, 240, 240], cta: [64, 1150, 560, 100], disc: [64, 1268, 952, 60], hs: 92, cs: 36 },
  "1:1": { w: 1080, h: 1080, file: "index-1x1.html", res: "square",
    logo: [56, 48, 320, 76], head: [56, 140, 600, 110], copy: [56, 262, 560, 560], product: [600, 230, 450, 600],
    offer: [820, 70, 210, 210], cta: [56, 880, 540, 90], disc: [56, 1000, 968, 56], hs: 80, cs: 30 },
};

const box = ([x, y, w, h]) => `left:${x}px;top:${y}px;width:${w}px;height:${h}px;`;
const attr = (s) => s.replace(/&/g, "&amp;").replace(/'/g, "&#39;");

function root(aspect) {
  const L = LAYOUT[aspect];
  const decl = VARS.map(({ source, required, media, media_kind, ...v }) => v);
  return `<!doctype html>
<html lang="en" data-resolution="${L.res}"
  data-composition-variables='${attr(JSON.stringify(decl))}'>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${L.w}, height=${L.h}" />
    <script src="assets/vendor/gsap.min.js"></script>
    <style>
      :root { --brand_primary:#7a1e5a; --brand_accent:#f2a516; --brand_text:#111; --headline_color:#7a1e5a;
              --palette_1:#f2a516; --palette_2:#c2185b; --palette_3:#7a1e5a; --copy_scale:1; }
      * { margin:0; padding:0; box-sizing:border-box; }
      html, body { width:${L.w}px; height:${L.h}px; overflow:hidden; background:#fff; }
      #root { position:relative; width:${L.w}px; height:${L.h}px; font-family:Inter, sans-serif; color:var(--brand_text); overflow:hidden; background:#fff; }
      .layer { position:absolute; left:0; top:0; width:${L.w}px; height:${L.h}px; }
      .fill { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; }
      #bg-grad { background: radial-gradient(120% 80% at 85% 100%, var(--palette_3) 0%, var(--palette_2) 38%, var(--palette_1) 70%, #fff 100%); background-size:160% 160%; }
      #bgv-wrap { opacity:0; }
      #alt-wrap { opacity:0; }
      .box { position:absolute; }
      #logo-box { ${box(L.logo)} }
      #logo-img { width:100%; height:100%; object-fit:contain; object-position:left center; }
      #head-box { ${box(L.head)} display:flex; align-items:flex-end; }
      #headline { font-size:calc(${L.hs}px * var(--copy_scale)); font-weight:800; line-height:1.02; letter-spacing:-0.03em; color:var(--headline_color); }
      #headline .w { display:inline-block; white-space:pre; }
      #copy-box { ${box(L.copy)} }
      #copy-panel { position:absolute; inset:-28px -32px; border-radius:36px; background:rgba(255,255,255,0.88); opacity:0; }
      #copy-inner { position:relative; }
      .copy { font-size:calc(${L.cs}px * var(--copy_scale)); line-height:1.28; font-weight:500; letter-spacing:-0.01em; margin-bottom:0.7em; }
      #signoff { font-weight:800; }
      #product-box { ${box(L.product)} }
      #product-shadow { position:absolute; left:15%; right:15%; bottom:-2%; height:8%; border-radius:50%; background:rgba(0,0,0,0.22); filter:blur(18px); }
      #product-img { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; object-position:center bottom; }
      #shine { position:absolute; inset:0; overflow:hidden; mix-blend-mode:screen; -webkit-mask-size:contain; mask-size:contain; -webkit-mask-repeat:no-repeat; mask-repeat:no-repeat; -webkit-mask-position:center bottom; mask-position:center bottom; }
      #shine i { position:absolute; top:-20%; left:-60%; width:35%; height:140%; background:linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.75) 50%, rgba(255,255,255,0) 100%); }
      #offer-box { ${box(L.offer)} display:flex; align-items:center; justify-content:center; }
      #offer-badge { width:100%; height:100%; border-radius:50%; background:var(--brand_primary); color:#fff; display:flex; align-items:center; justify-content:center; text-align:center; padding:12%; box-shadow:0 18px 40px rgba(0,0,0,0.25); }
      #offer { font-size:${Math.round(L.offer[2] * 0.12)}px; font-weight:800; line-height:1.08; letter-spacing:-0.01em; }
      #cta-box { ${box(L.cta)} display:flex; align-items:center; gap:28px; }
      #cta-pill { height:${Math.round(L.cta[3] * 0.82)}px; padding:0 ${Math.round(L.cta[3] * 0.45)}px; border-radius:999px; background:var(--brand_primary); color:#fff; display:flex; align-items:center; font-size:${Math.round(L.cta[3] * 0.34)}px; font-weight:700; white-space:nowrap; }
      #disc-box { ${box(L.disc)} }
      #disclosure { display:inline-block; font-size:${aspect === "9:16" ? 20 : 15}px; line-height:1.3; color:rgba(0,0,0,0.72); background:rgba(255,255,255,0.72); padding:6px 12px; border-radius:10px; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${DURATION}" data-width="${L.w}" data-height="${L.h}">
      <div id="bg" class="clip layer" data-start="0" data-duration="${DURATION}" data-track-index="0" data-track-kind="graphics" style="z-index:1">
        <div id="bg-grad" class="fill"></div>
        <img id="bg-img" class="fill" src="assets/placeholder-bg.png" data-var-src="background_src" alt="" />
        <div id="alt-wrap" class="fill"><img id="alt-img" class="fill" src="assets/placeholder-bg.png" data-var-src="background_alt_src" alt="" /></div>
      </div>
      <div id="bgv-wrap" class="layer" style="z-index:2">
        <video id="bgv" class="clip fill" data-start="0" data-duration="${DURATION}" data-playback-rate="0.6" data-track-index="1" muted playsinline src="assets/placeholder.mp4" data-var-src="background_video_src"></video>
      </div>
      <div id="fg" class="clip layer" data-start="0" data-duration="${DURATION}" data-track-index="2" data-track-kind="graphics" style="z-index:3" data-layout-allow-overlap>
        <div id="product-box" class="box"><div id="product-inner" style="position:absolute;inset:0"><div id="product-shadow"></div><img id="product-img" src="assets/placeholder-transparent.png" data-var-src="product_src" alt="" /><div id="shine"><i id="shine-bar"></i></div></div></div>
        <div id="logo-box" class="box"><img id="logo-img" src="assets/placeholder-transparent.png" data-var-src="logo_src" alt="" /></div>
        <div id="head-box" class="box"><h1 id="headline" data-var-text="headline">Hey there!</h1></div>
        <div id="copy-box" class="box"><div id="copy-panel"></div><div id="copy-inner">
          <p id="subhead" class="copy" data-var-text="subhead"></p>
          <p id="body" class="copy" data-var-text="body"></p>
          <p id="signoff" class="copy" data-var-text="signoff"></p>
        </div></div>
        <div id="offer-box" class="box"><div id="offer-badge"><span id="offer" data-var-text="offer"></span></div></div>
        <div id="cta-box" class="box"><div id="cta-pill"><span id="cta" data-var-text="cta_text">Book a demo</span></div></div>
        <div id="disc-box" class="box"><p id="disclosure" data-var-text="disclosure"></p></div>
      </div>
    </div>
    <script>
      (function () {
        var v = (window.__hyperframes && window.__hyperframes.getVariables && window.__hyperframes.getVariables()) || {};
        var R = document.documentElement.style;
        ["brand_primary","brand_accent","brand_text","headline_color","palette_1","palette_2","palette_3"].forEach(function (k) { if (v[k]) R.setProperty("--" + k, v[k]); });
        if (typeof v.copy_scale === "number") R.setProperty("--copy_scale", String(v.copy_scale));
        var T = v.treatment || "subtle";
        var sh = document.getElementById("shine"), ps = document.getElementById("product-img").getAttribute("src");
        if (typeof v.product_src === "string" && v.product_src) ps = v.product_src;
        sh.style.webkitMaskImage = "url(" + ps + ")"; sh.style.maskImage = "url(" + ps + ")";
        gsap.set("#shine-bar", { rotation: 18 });
        var D = ${DURATION};
        function setText(id, key) { var el = document.getElementById(id); if (el && typeof v[key] === "string") el.textContent = v[key]; return el; }
        ["subhead","body","signoff","offer","disclosure","headline"].forEach(function (k) { setText(k, k); });
        setText("cta", "cta_text");
        ["subhead","body","signoff"].forEach(function (k) { var el = document.getElementById(k); if (!el.textContent.trim()) el.style.display = "none"; });
        if (!document.getElementById("offer").textContent.trim()) document.getElementById("offer-box").style.display = "none";
        if (!document.getElementById("disclosure").textContent.trim()) document.getElementById("disc-box").style.display = "none";
        // Fit copy: shrink until the column fits its box (deterministic, layout only).
        function fit() {
          var box = document.getElementById("copy-box"), inner = document.getElementById("copy-inner");
          var s = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--copy_scale")) || 1;
          for (var i = 0; i < 40 && inner.scrollHeight > box.clientHeight; i++) { s *= 0.96; R.setProperty("--copy_scale", String(s)); }
          var hb = document.getElementById("head-box"), h = document.getElementById("headline");
          var fs = parseFloat(getComputedStyle(h).fontSize);
          for (var j = 0; j < 30 && (h.scrollWidth > hb.clientWidth || h.offsetHeight > hb.clientHeight); j++) { fs *= 0.95; h.style.fontSize = fs + "px"; }
        }
        fit();
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
        // Split headline into words for kinetic type.
        var hl = document.getElementById("headline");
        var words = hl.textContent.split(/(\\s+)/);
        hl.textContent = "";
        words.forEach(function (w) { var s = document.createElement("span"); s.className = "w"; s.textContent = w; hl.appendChild(s); });
        var W = ${L.w}, H = ${L.h};
        var tl = gsap.timeline({ paused: true });
        var copyEls = ["#subhead", "#body", "#signoff"];
        if (T === "subtle") {
          tl.fromTo("#bg-img", { scale: 1.0 }, { scale: 1.07, duration: D, ease: "none" }, 0);
          tl.fromTo("#logo-img", { opacity: 0 }, { opacity: 1, duration: 0.6 }, 0.2);
          tl.fromTo("#headline .w", { opacity: 0, y: 30 }, { opacity: 1, y: 0, duration: 0.7, stagger: 0.08, ease: "power3.out" }, 0.35);
          tl.fromTo(copyEls, { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.7, stagger: 0.35, ease: "power2.out" }, 0.9);
          tl.fromTo("#product-inner", { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 1.0, ease: "power2.out" }, 1.0);
          tl.to("#product-inner", { y: -14, duration: 1.5, ease: "sine.inOut", repeat: 3, yoyo: true }, 2.0);
          tl.fromTo("#offer-badge", { opacity: 0, scale: 0.6 }, { opacity: 1, scale: 1, duration: 0.6, ease: "back.out(1.8)" }, 2.2);
          tl.fromTo("#cta-pill", { opacity: 0, y: 20 }, { opacity: 1, y: 0, duration: 0.6, ease: "power2.out" }, 2.8);
          tl.fromTo("#disclosure", { opacity: 0 }, { opacity: 1, duration: 0.6 }, 3.0);
        } else if (T === "product") {
          var pb = document.getElementById("product-box");
          var cx = W / 2 - (pb.offsetLeft + pb.offsetWidth / 2), cy = H / 2 - (pb.offsetTop + pb.offsetHeight / 2);
          var big = Math.min(W * 0.9 / pb.offsetWidth, H * 0.6 / pb.offsetHeight);
          tl.fromTo("#bg-img", { scale: 1.12, opacity: 0.35 }, { scale: 1.0, opacity: 1, duration: 3.2, ease: "power2.inOut" }, 0);
          tl.fromTo("#product-inner", { x: cx, y: cy + 260, scale: big * 0.7, opacity: 0, rotation: -6 }, { x: cx, y: cy, scale: big, opacity: 1, rotation: 0, duration: 1.1, ease: "power3.out" }, 0.1);
          tl.fromTo("#shine-bar", { xPercent: 0 }, { xPercent: 520, duration: 0.9, ease: "power2.inOut" }, 1.0);
          tl.to("#product-inner", { x: 0, y: 0, scale: 1, duration: 1.0, ease: "power3.inOut" }, 2.1);
          tl.fromTo("#logo-img", { opacity: 0 }, { opacity: 1, duration: 0.5 }, 2.4);
          tl.fromTo("#headline .w", { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.6, stagger: 0.07, ease: "power3.out" }, 2.6);
          tl.fromTo(copyEls, { opacity: 0, x: -40 }, { opacity: 1, x: 0, duration: 0.6, stagger: 0.25, ease: "power2.out" }, 3.0);
          tl.fromTo("#offer-badge", { opacity: 0, scale: 0.2, rotation: -25 }, { opacity: 1, scale: 1, rotation: 0, duration: 0.7, ease: "back.out(2)" }, 3.6);
          tl.fromTo("#shine-bar", { xPercent: 0 }, { xPercent: 520, duration: 0.9, ease: "power2.inOut", immediateRender: false }, 4.6);
          tl.fromTo("#cta-pill", { opacity: 0, scale: 0.8 }, { opacity: 1, scale: 1, duration: 0.5, ease: "back.out(1.6)" }, 4.2);
          tl.to("#product-inner", { y: -12, duration: 1.2, ease: "sine.inOut", repeat: 2, yoyo: true }, 4.4);
          tl.fromTo("#disclosure", { opacity: 0 }, { opacity: 1, duration: 0.5 }, 4.6);
        } else {
          gsap.set("#bgv-wrap", { opacity: 1 });
          gsap.set("#alt-wrap", { opacity: 1 });
          gsap.set("#copy-panel", { opacity: 1 });
          var hb2 = document.getElementById("head-box");
          var ws = hl.querySelectorAll(".w"), wl = ws[0].offsetLeft, wr = ws[ws.length - 1].offsetLeft + ws[ws.length - 1].offsetWidth;
          var tw = Math.max(1, wr - wl), sc = Math.min(1.25, (W * 0.88) / tw);
          var hx = W / 2 - (hb2.offsetLeft + wl) - (tw * sc) / 2, hy = H / 2 - (hb2.offsetTop + hb2.offsetHeight / 2);
          gsap.set("#head-box", { transformOrigin: "0% 50%" });
          tl.fromTo("#bg-grad", { backgroundPosition: "0% 0%" }, { backgroundPosition: "100% 100%", duration: D, ease: "none" }, 0);
          tl.fromTo("#head-box", { x: hx, y: hy, scale: sc }, { x: hx, y: hy, scale: sc, duration: 0.01 }, 0);
          tl.fromTo("#headline .w", { opacity: 0, y: 80, rotation: 8 }, { opacity: 1, y: 0, rotation: 0, duration: 0.5, stagger: 0.12, ease: "back.out(2)" }, 0.15);
          tl.to("#head-box", { x: 0, y: 0, scale: 1, duration: 0.9, ease: "power3.inOut" }, 1.5);
          tl.fromTo("#copy-panel", { scaleY: 0, transformOrigin: "50% 0%" }, { scaleY: 1, duration: 0.6, ease: "power3.out" }, 2.0);
          tl.fromTo(copyEls, { opacity: 0, y: 30 }, { opacity: 1, y: 0, duration: 0.5, stagger: 0.2, ease: "power2.out" }, 2.3);
          tl.fromTo("#product-inner", { opacity: 0, scale: 0.3, rotation: 25, y: 120 }, { opacity: 1, scale: 1, rotation: 0, y: 0, duration: 1.1, ease: "back.out(1.4)" }, 2.0);
          tl.fromTo("#shine-bar", { xPercent: 0 }, { xPercent: 520, duration: 0.9, ease: "power2.inOut" }, 3.2);
          tl.fromTo("#logo-img", { opacity: 0, x: -30 }, { opacity: 1, x: 0, duration: 0.6 }, 2.8);
          tl.fromTo("#offer-badge", { opacity: 0, scale: 2.2, rotation: 20 }, { opacity: 1, scale: 1, rotation: -8, duration: 0.5, ease: "power4.in" }, 3.4);
          tl.fromTo("#cta-pill", { opacity: 0, y: 30 }, { opacity: 1, y: 0, duration: 0.5, ease: "power2.out" }, 4.0);
          tl.to("#cta-pill", { scale: 1.06, duration: 0.5, ease: "sine.inOut", repeat: 5, yoyo: true }, 4.6);
          tl.to("#product-inner", { y: -14, rotation: 2, duration: 1.4, ease: "sine.inOut", repeat: 1, yoyo: true }, 3.4);
          tl.fromTo("#disclosure", { opacity: 0 }, { opacity: 1, duration: 0.5 }, 4.2);
        }
        tl.to({}, { duration: 0.01 }, D - 0.05);
        window.__timelines = window.__timelines || {};
        window.__timelines["main"] = tl;
      })();
    </script>
  </body>
</html>
`;
}

fs.mkdirSync(out, { recursive: true });
for (const aspect of Object.keys(LAYOUT)) fs.writeFileSync(path.join(out, LAYOUT[aspect].file), root(aspect));
const spec = {
  name: "static-to-motion-standin",
  workflow: "static-to-motion",
  version: "0.1.0-standin",
  roots: { "9:16": "index.html", "4:5": "index-4x5.html", "1:1": "index-1x1.html" },
  duration_s: DURATION,
  scenes: [{ id: "main", start_s: 0, duration_s: DURATION }],
  variables: VARS.map((v) => ({ id: v.id, type: v.type, media: !!v.media, ...(v.media_kind ? { media_kind: v.media_kind } : {}), source: v.source, required: v.required ?? true })),
};
fs.writeFileSync(path.join(out, "template.json"), JSON.stringify(spec, null, 2) + "\n");
console.log("wrote", out);
