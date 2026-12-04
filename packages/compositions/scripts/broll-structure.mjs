#!/usr/bin/env node
// Generator for the structure-driven B-roll template (templates/broll-structure/).
//
// Hyperframes variables cannot change data-duration, so a cut whose shot count and timing come from a reference
// video is generated per project: N shot scenes (compositions/shot-<n>.html) at the reference's timings, a music
// bed for the full length, and the three aspect roots. Copy, text position and text timing stay variables
// (scene_<n>_kicker / _text / _sub / _pos / _text_in / _text_out), so the studio can edit them without a rebuild.
//
//   import { structuredTemplateFiles } from ".../scripts/broll-structure.mjs"   (the localized-broll pipeline)
//   node packages/compositions/scripts/broll-structure.mjs                     rewrite the checked-in skeleton
//                                                                               (3 shots), then run build.mjs
//
// Plan: { shots: [{ duration_s, mode: "footage"|"card", fit: "cover"|"contain", transition_in: "cut"|"fade" }] }
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATE_NAME = "broll-structure";
export const FPS = 30;
export const ASPECT_ROOTS = [
  { aspect: "9:16", slug: "9x16", file: "index.html", h: 1920 },
  { aspect: "4:5", slug: "4x5", file: "index-4x5.html", h: 1350 },
  { aspect: "1:1", slug: "1x1", file: "index-1x1.html", h: 1080 },
];
export const TEXT_POSITIONS = ["top", "upper_left", "center", "lower_left", "bottom"];
const PLACEHOLDERS = 5;

/** Round to the frame grid and print without float noise. */
const frame = (s) => Math.round(s * FPS) / FPS;
const num = (s) => Number(s.toFixed(3));

/**
 * Shot timings on the frame grid: starts are cumulative frame-rounded boundaries, so the cut never drifts from the
 * reference however many shots there are. Returns [{start_s, duration_s}] and the total.
 */
export function shotTimings(durations) {
  let t = 0;
  const out = durations.map((d) => {
    const start = frame(t);
    t += d;
    const end = frame(t);
    return { start_s: num(start), duration_s: num(Math.max(1 / FPS, end - start)) };
  });
  const last = out.at(-1);
  return { shots: out, total_s: last ? num(last.start_s + last.duration_s) : 0 };
}

function variablesFor(plan) {
  const vars = [];
  plan.shots.forEach((s, i) => {
    const n = i + 1;
    if (s.mode !== "card")
      vars.push({ id: `scene_${n}_media`, type: "string", media: true, media_kind: "video", label: `Shot ${n} footage`, default: `assets/placeholder/broll-placeholder-${(i % PLACEHOLDERS) + 1}.mp4`, source: `asset_role:broll_clip#scene_${n}`, description: `Muted. >= ${s.duration_s} s.` });
    vars.push(
      { id: `scene_${n}_kicker`, type: "string", label: `Shot ${n} kicker`, default: "", source: "structure", required: false },
      { id: `scene_${n}_text`, type: "string", label: `Shot ${n} text`, default: s.mode === "card" ? "Title" : "", source: "structure", required: false },
      { id: `scene_${n}_sub`, type: "string", label: `Shot ${n} second line`, default: "", source: "structure", required: false },
      ...(s.mode === "card" ? [{ id: `scene_${n}_cta`, type: "string", label: `Shot ${n} call to action`, default: "", source: "brief.approved_copy.cta_text", required: false }] : []),
      { id: `scene_${n}_pos`, type: "enum", options: TEXT_POSITIONS.map((p) => ({ value: p, label: p.replace("_", " ") })), label: `Shot ${n} text position`, default: s.mode === "card" ? "center" : "lower_left", source: "structure", required: false },
      { id: `scene_${n}_text_in`, type: "number", label: `Shot ${n} text in (s)`, default: 0.3, source: "structure", required: false },
      { id: `scene_${n}_text_out`, type: "number", label: `Shot ${n} text out (s)`, default: num(s.duration_s), source: "structure", required: false },
    );
    if (s.mode !== "card") vars.push({ id: `scene_${n}_focus`, type: "number", label: `Shot ${n} crop focus (0-100)`, default: 50, source: "structure", required: false });
  });
  vars.push(
    { id: "music_src", type: "string", media: true, media_kind: "audio", label: "Music bed", default: "assets/placeholder/music-placeholder-30s.m4a", source: "asset_role:music", required: false },
    { id: "brand_accent", type: "color", label: "Brand accent", default: "#f0a030", source: "brand.colors.accent" },
  );
  return vars;
}

/** Same declaration shape scripts/build.mjs writes (so the skeleton round-trips byte for byte). */
function declFromSpec(v) {
  const d = { id: v.id, type: v.type, label: v.label ?? v.id, default: v.default };
  if (v.type === "enum") d.options = v.options;
  if (v.description) d.description = v.description;
  return d;
}

function rootHtml(plan, timings, total, vars) {
  const attr = "data-composition-variables='[\n" + vars.map(declFromSpec).map((d) => "      " + JSON.stringify(d).replace(/'/g, "&#39;")).join(",\n") + "\n    ]'";
  const hosts = timings
    .map(
      (t, i) =>
        `      <div id="shot-${i + 1}" data-composition-id="shot-${i + 1}" data-composition-src="compositions/shot-${i + 1}.html" data-start="${t.start_s}" data-duration="${t.duration_s}"\n` +
        `        data-track-index="1" data-track-kind="graphics" data-width="1080" data-height="1920" style="z-index: 1"></div>`,
    )
    .join("\n");
  return `<!doctype html>
<!-- AUTHORED ROOT (9:16). -->
<!-- broll-structure: GENERATED by scripts/broll-structure.mjs (${plan.shots.length} shots, ${total} s). The shot count and
     timing follow the reference video's structure; copy, text position and timing are variables. -->
<html lang="en" data-aspect="9x16" ${attr}>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=1080, height=1920" />
    <script src="assets/brand/vendor/gsap.min.js"></script>
    <script src="assets/brand/motion.js"></script>
    <link rel="stylesheet" href="assets/brand/brand.css" />
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: 1080px; height: 1920px; overflow: hidden; background: #0c0c0e; }
      #root { position: relative; width: 1080px; height: 1920px; overflow: hidden; }
      /* Shared shot classes (root CSS is not scoped, so scenes can use these). */
      .bs-move { position: absolute; inset: 0; }
      .bs-media { position: absolute; left: 0; top: 0; width: 100%; height: 100%; object-fit: cover; }
      /* "contain" = band framing for wide screen / UI footage: a large centre band cropped around the focus point,
         over a dimmed full-bleed copy of the same clip (no letterbox bars, UI stays readable). */
      .bs-media.bs-contain { top: 19%; height: 62%; box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55); }
      html[data-aspect="4x5"] .bs-media.bs-contain { top: 12%; height: 76%; }
      html[data-aspect="1x1"] .bs-media.bs-contain { top: 9%; height: 82%; }
      .bs-media.bs-backdrop { opacity: 0.22; }
      .bs-ground { position: absolute; inset: 0; background: radial-gradient(120% 80% at 50% 40%, #232327 0%, #0c0c0e 70%); }
      .bs-scrim { position: absolute; inset: 0; pointer-events: none; }
      .bs-dip { position: absolute; inset: 0; background: #000; opacity: 0; }
      .bs-text { position: absolute; left: var(--rp-pad); right: var(--rp-pad); display: flex; }
      .bs-text.p-top { top: var(--rp-safe-top); justify-content: center; text-align: center; }
      .bs-text.p-upper_left { top: var(--rp-safe-top); justify-content: flex-start; text-align: left; }
      .bs-text.p-center { top: 0; bottom: 0; align-items: center; justify-content: center; text-align: center; }
      .bs-text.p-lower_left { bottom: var(--rp-safe-bottom); justify-content: flex-start; text-align: left; }
      .bs-text.p-bottom { bottom: var(--rp-safe-bottom); justify-content: center; text-align: center; }
      .bs-plate { display: inline-flex; flex-direction: column; gap: 10px; max-width: 100%; padding: 26px 34px 28px; border-radius: 14px;
        background: rgba(12, 12, 14, 0.72); border-left: 6px solid var(--brand_accent, #f0a030); color: #fff; font-family: var(--rp-font); }
      .bs-card .bs-plate { background: transparent; border-left: 0; padding: 0; align-items: center; }
      .bs-card .bs-plate::before { content: ""; width: 96px; height: 6px; border-radius: 3px; background: var(--brand_accent, #f0a030); margin-bottom: 14px; }
      .bs-kicker { font-size: var(--rp-fs-fine); font-weight: 650; letter-spacing: 0.16em; text-transform: uppercase; color: var(--brand_accent, #f0a030); }
      .bs-title { font-size: var(--rp-fs-h3); font-weight: 800; line-height: 1.05; letter-spacing: -0.01em; text-transform: uppercase; text-wrap: balance; }
      .bs-card .bs-title { font-size: var(--rp-fs-h1); }
      .bs-cta { margin-top: 18px; padding: 16px 34px; border-radius: 999px; background: var(--brand_accent, #f0a030); color: #111; font-size: var(--rp-fs-small); font-weight: 700; letter-spacing: 0.01em; }
      .bs-sub { font-size: var(--rp-fs-small); font-weight: 500; line-height: 1.25; color: rgba(255, 255, 255, 0.86); text-wrap: balance; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${total}" data-width="1080" data-height="1920">
${hosts}

      <audio id="music" class="clip" data-start="0" data-duration="${total}" data-track-index="6" data-volume="0.9"
        data-fade-in="0.5" data-fade-out="1.5" data-var-src="music_src" src="assets/placeholder/music-placeholder-30s.m4a"></audio>
    </div>
    <script>
      RP.publish();
      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = gsap.timeline({ paused: true });
    </script>
  </body>
</html>
`;
}

function shotHtml(s, i, t) {
  const n = i + 1;
  const id = `shot-${n}`;
  const D = t.duration_s;
  const card = s.mode === "card";
  const media = card
    ? `    <div class="bs-ground"></div>`
    : `${s.fit === "contain" ? `    <video id="${id}-backdrop" class="clip bs-media bs-backdrop" data-start="0" data-duration="${D}" data-track-index="1" muted playsinline
      data-var-src="scene_${n}_media" src="assets/placeholder/broll-placeholder-${(i % PLACEHOLDERS) + 1}.mp4"></video>\n` : ""}    <div class="bs-move" id="${id}-move">
      <video id="${id}-video" class="clip bs-media${s.fit === "contain" ? " bs-contain" : ""}" data-start="0" data-duration="${D}" data-track-index="0" muted playsinline
        data-var-src="scene_${n}_media" src="assets/placeholder/broll-placeholder-${(i % PLACEHOLDERS) + 1}.mp4"></video>
    </div>`;
  return `<!--
  broll-structure / ${id} (${t.start_s}-${num(t.start_s + D)} s): ${card ? "title card on a dark ground" : `footage (scene_${n}_media, ${s.fit ?? "cover"})`}.
  Text beat: scene_${n}_kicker / scene_${n}_text / scene_${n}_sub at scene_${n}_pos, shown scene_${n}_text_in..scene_${n}_text_out.
  GENERATED by scripts/broll-structure.mjs.
-->
<template>
  <style>
    #root { position: absolute; inset: 0; overflow: hidden; background: #0c0c0e; }
  </style>
  <div id="root" data-composition-id="${id}"${card ? ' class="bs-card"' : ""}>
${media}
    <div class="bs-scrim" id="${id}-scrim"></div>
    <div class="bs-text p-lower_left" id="${id}-text">
      <div class="bs-plate" id="${id}-plate">
        <div class="bs-kicker" id="${id}-kicker" data-var-text="scene_${n}_kicker"></div>
        <div class="bs-title" id="${id}-title" data-var-text="scene_${n}_text"></div>
        <div class="bs-sub" id="${id}-sub" data-var-text="scene_${n}_sub"></div>${card ? `\n        <div class="bs-cta" id="${id}-cta" data-var-text="scene_${n}_cta"></div>` : ""}
      </div>
    </div>
    <div class="bs-dip" id="${id}-dip"></div>
  </div>
  <script>
    (function () {
      var E = RP.ease;
      var D = ${D};
      var tl = gsap.timeline({ paused: true });
      var q = function (s) { return document.getElementById("${id}-" + s); };
${card ? "" : `      var focus = Math.max(0, Math.min(100, Number(RP.get("scene_${n}_focus", 50))));
      q("video").style.objectPosition = focus + "% 50%";
      // Gentle settle so held frames never look frozen; the footage carries the reference's own camera move.
      tl.fromTo("#${id}-move", { scale: 1.04 }, { scale: 1.0, duration: D, ease: "none" }, 0);
`}${s.transition_in === "fade" ? `      tl.fromTo("#${id}-dip", { opacity: 1 }, { opacity: 0, duration: Math.min(0.5, D / 3), ease: "power1.out" }, 0);\n` : ""}
      var kicker = String(RP.get("scene_${n}_kicker", "")), title = String(RP.get("scene_${n}_text", "")), sub = String(RP.get("scene_${n}_sub", ""));
      q("kicker").style.display = kicker ? "" : "none";
      q("title").style.display = title ? "" : "none";
      q("sub").style.display = sub ? "" : "none";${card ? `\n      var cta = String(RP.get("scene_${n}_cta", ""));\n      q("cta").style.display = cta ? "" : "none";` : ""}
      var pos = String(RP.get("scene_${n}_pos", "${card ? "center" : "lower_left"}"));
      if (${JSON.stringify(TEXT_POSITIONS)}.indexOf(pos) < 0) pos = "lower_left";
      q("text").className = "bs-text p-" + pos;
      if (kicker || title || sub) {
        var tin = Math.max(0, Math.min(D - 0.5, Number(RP.get("scene_${n}_text_in", 0.3)) || 0));
        var tout = Math.max(tin + 0.5, Math.min(D, Number(RP.get("scene_${n}_text_out", D)) || D));
        q("scrim").style.background = pos.indexOf("left") >= 0 || pos === "bottom" || pos === "top"
          ? "linear-gradient(" + (pos === "top" || pos === "upper_left" ? "180deg" : "0deg") + ", rgba(0,0,0,0.45) 0%, rgba(0,0,0,0) 45%)"
          : "radial-gradient(90% 55% at 50% 50%, rgba(0,0,0,0.42) 0%, rgba(0,0,0,0.1) 100%)";
        tl.fromTo("#${id}-plate", { opacity: 0, y: 18 }, { opacity: 1, y: 0, duration: 0.45, ease: E.arrive }, tin);
        tl.fromTo("#${id}-scrim", { opacity: 0 }, { opacity: 1, duration: 0.45, ease: "power2.out" }, tin);
        if (tout < D - 0.05) {
          tl.to("#${id}-plate", { opacity: 0, y: -8, duration: 0.25, ease: E.exit }, tout - 0.25);
          tl.to("#${id}-scrim", { opacity: 0, duration: 0.3, ease: "power2.in" }, tout - 0.25);
        }
      } else {
        q("plate").style.opacity = "0";
      }
      window.__timelines["${id}"] = tl;
    })();
  </script>
</template>
`;
}

/** 4:5 / 1:1 roots from the 9:16 root: the same transform scripts/build.mjs applies. */
export function deriveAspectRoot(root, slug, h) {
  return root
    .replace(/(<html\b[^>]*?)data-aspect="9x16"/, `$1data-aspect="${slug}"`)
    .replace(/data-height="1920"/g, `data-height="${h}"`)
    .replace(/height: 1920px/g, `height: ${h}px`)
    .replace(/height=1920/g, `height=${h}`)
    .replace("<!-- AUTHORED ROOT (9:16). -->", `<!-- GENERATED from index.html by scripts/build.mjs: do not edit. ${slug} root. -->`);
}

/**
 * Every generated file of a structured cut, keyed by template-relative path: template.json, the three roots and
 * compositions/shot-<n>.html. Placeholders, brand files etc. come from the checked-in templates/broll-structure/.
 */
export function structuredTemplateFiles(plan) {
  if (!plan?.shots?.length) throw new Error("broll-structure: plan needs at least one shot");
  for (const s of plan.shots) if (!(s.duration_s > 0)) throw new Error("broll-structure: every shot needs a positive duration_s");
  const { shots: timings, total_s } = shotTimings(plan.shots.map((s) => s.duration_s));
  const vars = variablesFor({ shots: plan.shots.map((s, i) => ({ ...s, duration_s: timings[i].duration_s })) });
  const spec = {
    name: TEMPLATE_NAME,
    workflow: "localized-broll",
    version: "1.0.0",
    roots: { "9:16": "index.html", "4:5": "index-4x5.html", "1:1": "index-1x1.html" },
    duration_s: total_s,
    scenes: timings.map((t, i) => ({ id: `shot-${i + 1}`, start_s: t.start_s, duration_s: t.duration_s, ...(plan.shots[i].mode === "card" ? {} : { media_variable: `scene_${i + 1}_media` }) })),
    variables: vars,
  };
  const root = rootHtml(plan, timings, total_s, vars);
  const files = { "template.json": JSON.stringify(spec, null, 2) + "\n", "index.html": root };
  for (const a of ASPECT_ROOTS.slice(1)) files[a.file] = deriveAspectRoot(root, a.slug, a.h);
  plan.shots.forEach((s, i) => (files[`compositions/shot-${i + 1}.html`] = shotHtml(s, i, timings[i])));
  return { files, spec, total_s, timings };
}

/** The checked-in skeleton: three shots (footage, footage + fade, title card), so the template renders standalone. */
export const SKELETON_PLAN = {
  shots: [
    { duration_s: 3, mode: "footage", fit: "cover", transition_in: "cut" },
    { duration_s: 3, mode: "footage", fit: "contain", transition_in: "fade" },
    { duration_s: 3, mode: "card", transition_in: "cut" },
  ],
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "templates", TEMPLATE_NAME);
  const { files } = structuredTemplateFiles(SKELETON_PLAN);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  console.log(`wrote ${Object.keys(files).length} files to templates/${TEMPLATE_NAME}/ (run build.mjs next)`);
}
