/**
 * Deterministic layout QA (pure, browser-safe): the in-page audit Ripple adds to Hyperframes' own layout audit, and
 * the mapping of the raw audit issues to QaIssues (source "layout").
 *
 * The composed Hyperframes HTML is opened in the same headless Chrome the renderer uses (`hyperframes inspect`, see
 * node/layout-check.ts) and seeked to settled times. Hyperframes reports text overflowing its box
 * (`text_box_overflow`), text off the frame (`canvas_overflow`), a shape running off the frame
 * (`panel_out_of_canvas`) and text colliding with text (`content_overlap`). RIPPLE_LAYOUT_AUDIT adds, per sample:
 *
 *   ripple_text_over_product  text whose box covers > 20 % of itself with the product's opaque pixels
 *   ripple_overlaps_logo      text / badge / CTA overlapping the logo's opaque pixels
 *   ripple_off_frame          logo / CTA partly outside the frame (shapes: Hyperframes' panel_out_of_canvas)
 *
 * Elements: product = <img> whose id / class / data-var-src says product|hero|packshot; logo = <img> saying logo;
 * CTA = id / class containing "cta"; badge = id / class containing "badge". Elements under [data-layout-ignore] or
 * with effective opacity < 0.5 are skipped.
 */
import { TEXT_OVERFLOWS_JS } from "@ripple/design";
import type { QaIssue, QaIssueKind } from "./schema";

/** One issue as `hyperframes inspect --json` returns it (only the fields used here). */
export interface HfLayoutIssue {
  code: string;
  severity?: string;
  time: number;
  selector?: string;
  containerSelector?: string;
  text?: string;
  message?: string;
  overflow?: Partial<Record<"left" | "right" | "top" | "bottom", number>>;
  times?: number[];
}

/** In-page script: wraps window.__hyperframesLayoutAudit (set later by `hyperframes inspect`) to append Ripple's checks. */
export const RIPPLE_LAYOUT_AUDIT = String.raw`(function () {
  var hf;
  function opacityOf(el) {
    var o = 1;
    for (var e = el; e && e.nodeType === 1; e = e.parentElement) {
      var cs = getComputedStyle(e);
      if (cs.display === "none" || cs.visibility === "hidden") return 0;
      o *= parseFloat(cs.opacity || "1");
      if (e.hasAttribute && e.hasAttribute("data-layout-ignore")) return 0;
    }
    return o;
  }
  function selectorOf(el) {
    if (el.id) return "#" + el.id;
    var c = typeof el.className === "string" ? el.className.trim().split(/\s+/)[0] : "";
    return el.tagName.toLowerCase() + (c ? "." + c : "");
  }
  function tagOf(el) { return ((el.id || "") + " " + (typeof el.className === "string" ? el.className : "") + " " + (el.getAttribute("data-var-src") || "") + " " + (el.getAttribute("alt") || "")).toLowerCase(); }
  function box(r) { return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; }
  function area(r) { return r ? Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top) : 0; }
  function inter(a, b) { return { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) }; }
  function textBox(el) { var r = document.createRange(); r.selectNodeContents(el); return box(r.getBoundingClientRect()); }
  function ownText(el) {
    var t = "";
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3) t += n.nodeValue;
    return t.trim();
  }
  var alpha = {};
  function opaqueBox(img) {
    var r = img.getBoundingClientRect();
    if (!img.naturalWidth || !img.naturalHeight) return box(r);
    var key = img.currentSrc || img.src;
    var f = alpha[key];
    if (f === undefined) {
      try {
        var w = Math.min(256, img.naturalWidth), h = Math.max(1, Math.round((w * img.naturalHeight) / img.naturalWidth));
        var c = document.createElement("canvas"); c.width = w; c.height = h;
        var x = c.getContext("2d"); x.drawImage(img, 0, 0, w, h);
        var d = x.getImageData(0, 0, w, h).data, x0 = w, y0 = h, x1 = -1, y1 = -1;
        for (var yy = 0; yy < h; yy++) for (var xx = 0; xx < w; xx++) if (d[(yy * w + xx) * 4 + 3] > 40) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy; }
        f = x1 < 0 ? null : { l: x0 / w, t: y0 / h, r: (x1 + 1) / w, b: (y1 + 1) / h };
      } catch (e) { f = { l: 0, t: 0, r: 1, b: 1 }; }
      alpha[key] = f;
    }
    if (!f) return null;
    var cs = getComputedStyle(img), fit = cs.objectFit, iw = img.naturalWidth, ih = img.naturalHeight, bw = r.width, bh = r.height, cw = bw, ch = bh, s;
    if (fit === "contain" || fit === "scale-down") { s = Math.min(bw / iw, bh / ih); cw = iw * s; ch = ih * s; }
    else if (fit === "cover") { s = Math.max(bw / iw, bh / ih); cw = iw * s; ch = ih * s; }
    else if (fit === "none") { cw = iw; ch = ih; }
    var pos = (cs.objectPosition || "50% 50%").split(/\s+/).map(function (p) { return /%$/.test(p) ? parseFloat(p) / 100 : p === "left" || p === "top" ? 0 : p === "right" || p === "bottom" ? 1 : 0.5; });
    var cx = r.left + (bw - cw) * (pos[0] == null ? 0.5 : pos[0]), cy = r.top + (bh - ch) * (pos[1] == null ? 0.5 : pos[1]);
    return { left: cx + f.l * cw, top: cy + f.t * ch, right: cx + f.r * cw, bottom: cy + f.b * ch };
  }
  function frameBox() {
    var root = document.querySelector("[data-composition-id][data-width][data-height]");
    if (!root) return { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    var r = root.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.left + parseFloat(root.getAttribute("data-width")), bottom: r.top + parseFloat(root.getAttribute("data-height")) };
  }
  function rippleAudit(opts) {
    var time = opts && typeof opts.time === "number" ? opts.time : 0, out = [], frame = frameBox();
    var all = Array.prototype.slice.call(document.querySelectorAll("body *"));
    var texts = [], products = [], logos = [], marks = [];
    all.forEach(function (el) {
      var tag = el.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "svg" || tag === "path") return;
      var isImg = tag === "IMG", t = tagOf(el);
      var kindProduct = isImg && /product|hero|packshot/.test(t), kindLogo = isImg && /logo/.test(t);
      var kindCta = !isImg && /(^|[-_ ])cta([-_ ]|$)/.test(t) && !/row|wrap|label/.test(el.id || "");
      var kindBadge = !isImg && /badge/.test(t);
      var txt = !isImg && ownText(el);
      if (!kindProduct && !kindLogo && !kindCta && !kindBadge && !txt) return;
      if (opacityOf(el) < 0.5) return;
      var r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      if (kindProduct) { var p = opaqueBox(el); if (p) products.push({ el: el, box: p }); }
      if (kindLogo) { var l = opaqueBox(el); if (l) logos.push({ el: el, box: l }); }
      if (kindCta || kindBadge) marks.push({ el: el, box: box(r), what: kindCta ? "cta" : "badge" });
      if (txt) texts.push({ el: el, box: textBox(el), text: txt });
    });
    function issue(code, el, other, message, rect, extra) {
      var o = { code: code, severity: "error", time: time, selector: selectorOf(el), containerSelector: other ? selectorOf(other) : undefined, text: (el.textContent || "").trim().slice(0, 160), message: message, rect: rect };
      for (var k in extra || {}) o[k] = extra[k];
      out.push(o);
    }
    texts.forEach(function (t) {
      var a = area(t.box);
      if (!a) return;
      products.forEach(function (p) {
        if (p.el.contains(t.el)) return;
        var ov = area(inter(t.box, p.box));
        if (ov / a > 0.2) issue("ripple_text_over_product", t.el, p.el, "Text sits on the product (" + Math.round((100 * ov) / a) + "% of the text box).", t.box, { share: ov / a });
      });
    });
    texts.concat(marks).forEach(function (t) {
      var a = area(t.box);
      logos.forEach(function (l) {
        if (l.el === t.el || l.el.contains(t.el) || t.el.contains(l.el)) return;
        var ov = area(inter(t.box, l.box)), la = area(l.box);
        if (a && la && ov / Math.min(a, la) > 0.08) issue("ripple_overlaps_logo", t.el, l.el, "Overlaps the logo (" + Math.round((100 * ov) / Math.min(a, la)) + "% of the smaller box).", t.box, { share: ov / Math.min(a, la) });
      });
    });
    logos.map(function (l) { return { el: l.el, box: l.box, what: "logo" }; }).concat(marks.filter(function (m) { return m.what === "cta"; })).forEach(function (m) {
      var o = { left: frame.left - m.box.left, right: m.box.right - frame.right, top: frame.top - m.box.top, bottom: m.box.bottom - frame.bottom };
      var worst = Math.max(o.left, o.right, o.top, o.bottom);
      if (worst > 4) issue("ripple_off_frame", m.el, null, "The " + m.what + " runs off the frame.", m.box, { overflow: { left: Math.max(0, o.left), right: Math.max(0, o.right), top: Math.max(0, o.top), bottom: Math.max(0, o.bottom) } });
    });
    // Design-doc text layers: the editor's own overflow rule (design text-overflow.ts), so QA flags exactly what the
    // layers panel shows as "overflows".
    Array.prototype.slice.call(document.querySelectorAll('[data-layer-kind="text"][data-layer-id]')).forEach(function (el) {
      var id = el.getAttribute("data-layer-id"), c = document.getElementById("C-" + id);
      if (!c || opacityOf(el) < 0.5 || opacityOf(c) < 0.5) return;
      if (!overflows(c)) return;
      var r = c.getBoundingClientRect(), t = textBox(c);
      out.push({ code: "ripple_text_overflow", severity: "error", time: time, selector: "#layer-" + id, text: (c.textContent || "").trim().slice(0, 160), message: "Text overflows its box.", rect: box(r),
        overflow: { top: Math.max(0, r.top - t.top), bottom: Math.max(0, t.bottom - r.bottom), left: Math.max(0, r.left - t.left), right: Math.max(0, t.right - r.right) } });
    });
    return out;
  }
  ${TEXT_OVERFLOWS_JS}
  Object.defineProperty(window, "__hyperframesLayoutAudit", {
    configurable: true,
    get: function () {
      if (!hf) return undefined;
      return function (opts) {
        var a = [];
        try { a = hf(opts) || []; } catch (e) { a = []; }
        try { a = a.concat(rippleAudit(opts)); } catch (e) { a.push({ code: "ripple_audit_error", severity: "info", time: (opts && opts.time) || 0, selector: "", message: String(e) }); }
        return a;
      };
    },
    set: function (f) { hf = f; },
  });
  window.__rippleLayoutAudit = rippleAudit;
})();`;

/** Codes that become QA issues, with the kind they map to. Everything else (bg overflow, info) is ignored. */
const CODE_KIND: Record<string, QaIssueKind> = {
  text_box_overflow: "fit",
  clipped_text: "clipped",
  canvas_overflow: "clipped",
  panel_out_of_canvas: "clipped",
  content_overlap: "overlap",
  text_occluded: "overlap",
  ripple_text_over_product: "overlap",
  ripple_overlaps_logo: "overlap",
  ripple_off_frame: "clipped",
  ripple_text_overflow: "fit",
};

/** "#ad-offer" → "offer", "#ec-cta" → "cta", "img.rp-logo" → "logo". */
export function layoutElementName(selector: string | undefined): string {
  const s = (selector ?? "").split(/[\s>]+/).pop() ?? "";
  const id = s.replace(/^[a-z]+(?=[.#])/i, "").replace(/^[#.]/, "");
  const name = id
    .replace(/^(ad|ec|rp|hf|el|layer|design|dz)[-_]/i, "")
    .replace(/[-_](move|kin|hero|par|inner|wrap|img|text|label|inv|light)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  return name || "element";
}

const px = (n: number | undefined) => `${Math.round(n ?? 0)}px`;

function overflowText(o: HfLayoutIssue["overflow"]): string {
  if (!o) return "";
  return (["top", "bottom", "left", "right"] as const).filter((k) => (o[k] ?? 0) > 1).map((k) => `${k} ${px(o[k])}`).join(", ");
}

function noteFor(i: HfLayoutIssue, other: string): string {
  const quote = i.text ? ` "${i.text.replace(/\s+/g, " ").slice(0, 70)}${i.text.length > 70 ? "…" : ""}"` : "";
  const ov = overflowText(i.overflow);
  switch (i.code) {
    case "ripple_text_overflow":
      return `text${quote} overflows its box (spills ${ov || "out"})`;
    case "text_box_overflow":
      return `text${quote} does not fit its ${other} (spills ${ov || "out"})`;
    case "clipped_text":
      return `text${quote} is cut off by its ${other}`;
    case "canvas_overflow":
      return `text${quote} runs off the frame (${ov || "edge"})`;
    case "panel_out_of_canvas":
      return `shape runs off the frame (${ov || "edge"})`;
    case "content_overlap":
    case "text_occluded":
      return `text${quote} collides with ${other}`;
    case "ripple_text_over_product":
      return `text${quote} sits on the product`;
    case "ripple_overlaps_logo":
      return `overlaps the logo`;
    case "ripple_off_frame":
      return `runs off the frame (${ov || "edge"})`;
    default:
      return i.message ?? i.code;
  }
}

/**
 * Raw audit issues (all samples, uncollapsed) → QaIssues: one per code + element + other element, first/last time
 * seen. Severity high when the problem holds on ≥ 2 samples or on the last sample (settled), medium when it shows
 * on a single mid-animation sample only (an entrance crossing the edge). A shape barely past the edge (≤ 8 px) and
 * container/background overflow are ignored.
 */
export function layoutQaIssues(raw: HfLayoutIssue[], o: { lastSample?: number } = {}): QaIssue[] {
  const groups = new Map<string, { first: HfLayoutIssue; times: Set<number> }>();
  for (const i of raw) {
    const kind = CODE_KIND[i.code];
    if (!kind) continue;
    if (i.code === "panel_out_of_canvas" && Math.max(0, ...Object.values(i.overflow ?? {}).map((v) => v ?? 0)) <= 8) continue;
    const key = `${i.code}|${i.selector ?? ""}|${i.containerSelector ?? ""}`;
    const g = groups.get(key) ?? { first: i, times: new Set<number>() };
    for (const t of i.times?.length ? i.times : [i.time]) g.times.add(Math.round(t * 100) / 100);
    groups.set(key, g);
  }
  const out: QaIssue[] = [];
  for (const { first: i, times } of groups.values()) {
    const ts = [...times].sort((a, b) => a - b);
    const settled = ts.length >= 2 || (o.lastSample !== undefined && Math.abs(ts[ts.length - 1]! - o.lastSample) < 0.02);
    const element = layoutElementName(i.selector);
    const other = i.code === "canvas_overflow" || i.code === "panel_out_of_canvas" ? "frame" : i.containerSelector ? layoutElementName(i.containerSelector) : "box";
    out.push({
      t: ts[0]!, ...(ts.length > 1 ? { t_end: ts[ts.length - 1]! } : {}),
      element, kind: CODE_KIND[i.code]!, severity: settled ? "high" : "medium", source: "layout",
      note: noteFor(i, other).slice(0, 400),
    });
  }
  return out.sort((a, b) => a.t - b.t || a.element.localeCompare(b.element));
}
