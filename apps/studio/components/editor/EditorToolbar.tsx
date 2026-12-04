"use client";
/**
 * Contextual toolbar for the selected layer (ported from Ad Maker). Type controls offer the design's declared fonts
 * plus safe generics; colour and size preview live in the frame and commit as one design op.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { fontSizeToPx, pxToFontSize, type CampaignDesign, type DesignLayer, type DesignOpInput, type Frame, type PreviewStyle } from "@ripple/design";
import { IcAlignC, IcAlignL, IcAlignR, IcCase, IcDown, IcEye, IcEyeOff, IcImage, IcTrash, IcUp } from "./editor-icons";

const WEIGHTS: Array<[number, string]> = [
  [300, "Light"],
  [400, "Regular"],
  [500, "Medium"],
  [600, "Semibold"],
  [700, "Bold"],
  [800, "Extra bold"],
  [900, "Black"],
];

/** #rgb / #rrggbb / rgb(a)() → #rrggbb for the native picker (alpha dropped). */
export function toHex6(color: string | undefined): string {
  if (!color) return "#ffffff";
  const c = color.trim();
  if (/^#[0-9a-fA-F]{6}/.test(c)) return c.slice(0, 7).toLowerCase();
  if (/^#[0-9a-fA-F]{3,4}$/.test(c)) return `#${[...c.slice(1, 4)].map((d) => d + d).join("")}`.toLowerCase();
  const m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(c);
  if (m) return `#${[m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)).toString(16).padStart(2, "0")).join("")}`;
  return c === "black" ? "#000000" : "#ffffff";
}

/** Solid colours already used by the design (the brand palette in practice), most used first. */
export function designPalette(design: CampaignDesign): string[] {
  const counts = new Map<string, number>();
  const add = (c: string | undefined) => {
    if (!c || !/^(#|rgb)/.test(c.trim())) return;
    const hex = toHex6(c);
    counts.set(hex, (counts.get(hex) ?? 0) + 1);
  };
  add(design.background.color);
  for (const l of design.layers) {
    add(l.style.color);
    if (l.style.background && !l.style.background.startsWith("linear")) add(l.style.background);
  }
  for (const c of ["#ffffff", "#000000"]) if (!counts.has(c)) counts.set(c, 0);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c).slice(0, 8);
}

function ColorControl({ label, value, palette, onPreview, onCommit }: { label: string; value: string | undefined; palette: string[]; onPreview: (hex: string) => void; onCommit: (hex: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const commit = useRef(onCommit);
  commit.current = onCommit;
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const onChange = () => commit.current(el.value);
    el.addEventListener("change", onChange);
    return () => el.removeEventListener("change", onChange);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <div className="ed-pop-anchor" ref={ref}>
      <button type="button" className="ed-tb-btn ed-swatch-btn" title={label} aria-label={label} onClick={() => setOpen((o) => !o)}>
        <span className="ed-swatch" style={{ background: value ?? "#fff" }} />
      </button>
      {open && (
        <div className="ed-pop" role="dialog" aria-label={label}>
          <div className="label">In this design</div>
          <div className="ed-palette">
            {palette.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Use ${c}`}
                title={c}
                className={toHex6(value) === c ? "on" : ""}
                style={{ background: c }}
                onClick={() => {
                  onCommit(c);
                  setOpen(false);
                }}
              />
            ))}
          </div>
          <label className="ed-custom">
            <input ref={input} type="color" defaultValue={toHex6(value)} onInput={(e) => onPreview((e.target as HTMLInputElement).value)} />
            <span className="muted">Custom colour</span>
          </label>
        </div>
      )}
    </div>
  );
}

function SizeControl({ px, onPreview, onCommit }: { px: number; onPreview: (px: number) => void; onCommit: (px: number) => void }) {
  const [draft, setDraft] = useState(String(px));
  const pending = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => setDraft(String(px)), [px]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const step = (d: number) => {
    const next = Math.max(4, Math.min(600, (pending.current ?? px) + d));
    pending.current = next;
    setDraft(String(next));
    onPreview(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const v = pending.current;
      pending.current = null;
      if (v !== null && v !== px) onCommit(v);
    }, 450);
  };
  const commitDraft = () => {
    const n = Math.round(Number(draft));
    if (Number.isFinite(n) && n >= 4 && n <= 600 && n !== px) onCommit(n);
    else setDraft(String(px));
  };
  const big = px >= 40 ? 4 : 1;
  return (
    <div className="ed-size" title="Text size (px at full size)">
      <button type="button" aria-label="Smaller text" onClick={() => step(-big)}>
        −
      </button>
      <input value={draft} aria-label="Text size" className="num" onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ""))} onBlur={commitDraft} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      <button type="button" aria-label="Bigger text" onClick={() => step(big)}>
        +
      </button>
    </div>
  );
}

function Toggle({ on, label, onClick, children }: { on: boolean; label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" className={`ed-tb-btn${on ? " on" : ""}`} aria-label={label} aria-pressed={on} title={label} onClick={onClick}>
      {children}
    </button>
  );
}

export function EditorToolbar({
  design,
  layer,
  name,
  frame,
  hint,
  onCommit,
  onPreview,
  onReplaceMedia,
  onReorder,
  onDelete,
}: {
  design: CampaignDesign;
  layer: DesignLayer | null;
  name: string;
  frame: Frame;
  hint: string;
  onCommit: (ops: DesignOpInput[], label: string) => void;
  onPreview: (layerId: string, style: PreviewStyle | null) => void;
  onReplaceMedia: (layerId: string) => void;
  onReorder: (dir: "forward" | "backward") => void;
  onDelete: () => void;
}) {
  const palette = useMemo(() => designPalette(design), [design]);
  const fonts = useMemo(() => [...new Set(design.fonts.map((f) => f.family))], [design.fonts]);
  if (!layer) return <div className="ed-toolbar hint">{hint}</div>;
  const s = layer.style;
  const id = layer.id;
  const style = (patch: Record<string, unknown>, label: string) => onCommit([{ op: "setStyle", layerId: id, style: patch }], label);
  const isText = layer.kind === "text";
  const fill = s.background && !s.background.startsWith("linear") ? s.background : undefined;
  return (
    <div className="ed-toolbar" data-testid="editor-toolbar" data-layer-id={id}>
      <span className="ed-tb-name">{name}</span>
      {isText && (
        <>
          <select className="ed-select" aria-label="Font" value={s.fontFamily ?? "sans-serif"} onChange={(e) => style({ fontFamily: e.target.value }, `${name} font`)}>
            {fonts.length > 0 && (
              <optgroup label="Brand fonts">
                {fonts.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="Fallback">
              <option value="sans-serif">System sans</option>
              <option value="serif">System serif</option>
            </optgroup>
          </select>
          <select className="ed-select" aria-label="Weight" value={s.fontWeight ?? 400} onChange={(e) => style({ fontWeight: Number(e.target.value) }, `${name} weight`)}>
            {WEIGHTS.map(([w, l]) => (
              <option key={w} value={w}>
                {l}
              </option>
            ))}
          </select>
          <SizeControl px={fontSizeToPx(s.fontSize ?? 4, frame)} onPreview={(px) => onPreview(id, { fontSize: pxToFontSize(px, frame) })} onCommit={(px) => style({ fontSize: pxToFontSize(px, frame) }, `${name} size`)} />
          <span className="ed-sep" />
          <ColorControl label="Text colour" value={s.color} palette={palette} onPreview={(c) => onPreview(id, { color: c })} onCommit={(c) => style({ color: c }, `${name} colour`)} />
          {fill && <ColorControl label="Fill" value={fill} palette={palette} onPreview={() => undefined} onCommit={(c) => style({ background: c }, `${name} fill`)} />}
          <span className="ed-sep" />
          <Toggle on={(s.textAlign ?? "left") === "left"} label="Align left" onClick={() => style({ textAlign: "left" }, `${name} align`)}>
            <IcAlignL />
          </Toggle>
          <Toggle on={s.textAlign === "center"} label="Align centre" onClick={() => style({ textAlign: "center" }, `${name} align`)}>
            <IcAlignC />
          </Toggle>
          <Toggle on={s.textAlign === "right"} label="Align right" onClick={() => style({ textAlign: "right" }, `${name} align`)}>
            <IcAlignR />
          </Toggle>
          <Toggle on={s.textTransform === "uppercase"} label="Uppercase" onClick={() => style({ textTransform: s.textTransform === "uppercase" ? null : "uppercase" }, `${name} case`)}>
            <IcCase />
          </Toggle>
        </>
      )}
      {(layer.kind === "image" || layer.kind === "video") && (
        <button type="button" className="btn btn-sm" onClick={() => onReplaceMedia(id)}>
          <IcImage size={13} /> Replace {layer.kind === "video" ? "video" : "image"}…
        </button>
      )}
      <span className="ed-sep" />
      <button type="button" className="ed-tb-btn" aria-label="Bring forward" title="Bring forward" onClick={() => onReorder("forward")}>
        <IcUp />
      </button>
      <button type="button" className="ed-tb-btn" aria-label="Send backward" title="Send backward" onClick={() => onReorder("backward")}>
        <IcDown />
      </button>
      <button
        type="button"
        className="ed-tb-btn"
        aria-label={layer.visible ? "Hide layer" : "Show layer"}
        title={layer.visible ? "Hide layer" : "Show layer"}
        onClick={() => onCommit([{ op: "setVisible", layerId: id, visible: !layer.visible }], `${name} ${layer.visible ? "hidden" : "shown"}`)}
      >
        {layer.visible ? <IcEye /> : <IcEyeOff />}
      </button>
      <button type="button" className="ed-tb-btn danger" aria-label="Delete layer" title="Delete layer (⌫)" onClick={onDelete}>
        <IcTrash />
      </button>
    </div>
  );
}
