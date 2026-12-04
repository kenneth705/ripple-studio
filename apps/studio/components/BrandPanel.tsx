"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Brand, Manifest } from "@ripple/core/schema";
import { CURATED_FONTS, contrastRatio, derivePrimaryDeep, derivePrimaryLight, pickReadable, type PaletteProposal } from "@ripple/core/brand";
import { api, type BrandPresetInfo } from "@/lib/client/api";
import { IconCheck } from "./icons";

/**
 * Brand tab: pick a brand preset for the project (Rippling, No brand, user brands), edit it (logo, colours, font,
 * end-card text), extract a palette from the static or the logo, and preview the end card live. Saving re-runs
 * compose + render only (brand never triggers paid generation).
 */

type ColorKey = keyof Brand["colors"];
const MAIN_COLORS: { key: ColorKey; label: string; hint: string }[] = [
  { key: "primary", label: "Primary", hint: "End card ground, buttons, headlines" },
  { key: "accent", label: "Accent", hint: "Badges, highlights" },
  { key: "secondary", label: "Secondary", hint: "Soft grounds, glow" },
  { key: "background", label: "Background", hint: "Light grounds" },
  { key: "text", label: "Text", hint: "Body copy" },
];
const STOP_COLORS: { key: ColorKey; label: string }[] = [
  { key: "primary_deep", label: "Gradient floor" },
  { key: "primary_light", label: "Gradient highlight" },
];
const HEX = /^#[0-9a-f]{6}$/i;
const fileUrl = (rel?: string) => (rel ? `/api/brand/${rel.split("/").map(encodeURIComponent).join("/")}` : undefined);
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const colorOf = (b: Brand, k: ColorKey) => b.colors[k] ?? (k === "primary_deep" ? derivePrimaryDeep(b.colors.primary) : k === "primary_light" ? derivePrimaryLight(b.colors.primary) : "#000000");

export function BrandPanel({ manifest: m, disabled, onApply }: { manifest: Manifest; disabled: boolean; onApply: (brand: Brand) => Promise<Manifest | null> }) {
  const [presets, setPresets] = useState<BrandPresetInfo[]>([]);
  const [edit, setEdit] = useState<Brand>(m.brand);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const [proposal, setProposal] = useState<(PaletteProposal & { source: string }) | null>(null);
  const [alsoPreset, setAlsoPreset] = useState(true);

  const reload = useCallback(() => api.brands().then((r) => setPresets(r.brands)).catch(() => {}), []);
  useEffect(() => void reload(), [reload]);
  // Project switched / saved elsewhere: start from what the project has.
  useEffect(() => {
    setEdit(m.brand);
    setProposal(null);
    setErr(null);
  }, [m.id, m.brand]);

  const preset = presets.find((p) => p.id === m.brand.preset_id);
  const builtin = !preset || preset.builtin;
  const dirty = !eq(edit, m.brand);
  const differsFromPreset = !!preset && !eq({ ...m.brand, preset_id: preset.id }, preset.brand);
  const hasStatic = m.brief.references.some((r) => /\.(png|jpe?g|webp)$/i.test(r.url));
  const off = disabled || !!busy;

  const set = (patch: Partial<Brand>) => setEdit((b) => ({ ...b, ...patch }));
  const setColor = (k: ColorKey, v: string) => setEdit((b) => ({ ...b, colors: { ...b.colors, [k]: v } }));

  const run = async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label);
    setErr(null);
    try {
      return await fn();
    } catch (e) {
      setErr((e as Error).message);
      return undefined;
    } finally {
      setBusy(null);
    }
  };

  const pick = (p: BrandPresetInfo) => void run("pick", async () => {
    await onApply(p.brand);
  });

  const createBrand = (name: string) => void run("create", async () => {
    const { brand: made } = await api.createBrand(name, { ...edit, name });
    await reload();
    setNaming(null);
    await onApply(made.brand);
  });

  const save = () => void run("save", async () => {
    let b = edit;
    if (!builtin && alsoPreset && preset) b = (await api.updateBrand(preset.id, edit)).brand.brand;
    await onApply(b);
    await reload();
  });

  const upload = (kind: "logo" | "logo_inverse" | "font") => (file: File) => void run(kind, async () => {
    if (!preset || builtin) throw new Error("Create a brand first: built-in brands can't take uploads.");
    const name = kind === "font" ? file.name.replace(/\.(woff2?|ttf|otf)$/i, "").replace(/[-_]+/g, " ") : undefined;
    const { brand: up } = await api.uploadBrandFile(preset.id, kind, file, name);
    setEdit((b) => ({ ...b, logo_asset: up.brand.logo_asset, logo_asset_inverse: up.brand.logo_asset_inverse, fonts: kind === "font" ? up.brand.fonts : b.fonts }));
  });

  const extract = (src: "static" | "logo") => void run("palette", async () => {
    const r = await api.palette(src === "static" ? { project_id: m.id } : { logo: edit.logo_asset! });
    setProposal(r);
  });

  return (
    <div className="brandp">
      <div className="pane-head">
        <span className="label">Project brand</span>
        {differsFromPreset && !dirty && <span className="chip ghost" title="This project changes its brand preset">edited</span>}
      </div>
      <BrandPicker presets={presets} current={m.brand} disabled={off} onPick={pick} onNew={() => setNaming(`${m.brand.preset_id === "none" ? m.name.split(/[\s—–-]/)[0] : edit.name} brand`.slice(0, 40))} />
      {naming !== null && (
        <form
          className="brandp-new"
          onSubmit={(e) => {
            e.preventDefault();
            if (naming.trim()) createBrand(naming.trim());
          }}
        >
          <input className="input" autoFocus value={naming} maxLength={60} aria-label="New brand name" onChange={(e) => setNaming(e.target.value)} />
          <button className="btn btn-primary btn-sm" disabled={off || !naming.trim()}>
            {busy === "create" ? "Creating…" : "Create"}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNaming(null)}>
            Cancel
          </button>
          <span className="hint">Starts from the brand below; logos and fonts can be uploaded once it exists.</span>
        </form>
      )}

      <EndCardPreview brand={edit} cta={m.brief.approved_copy.cta_text} url={m.brief.approved_copy.cta_url ?? edit.website} />

      <section className="brandp-sec">
        <div className="brandp-sec-head">
          <span className="label">Logo</span>
          {!builtin && (
            <span className="row" style={{ gap: 6 }}>
              <FileButton label={edit.logo_asset ? "Replace" : "Upload"} accept=".png,.webp,.svg,image/png,image/webp,image/svg+xml" disabled={off} busy={busy === "logo"} onFile={upload("logo")} />
              {edit.logo_asset && <FileButton label="White version" accept=".png,.webp,.svg,image/png,image/webp,image/svg+xml" disabled={off} busy={busy === "logo_inverse"} onFile={upload("logo_inverse")} ghost />}
              {edit.logo_asset && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={off} onClick={() => set({ logo_asset: undefined, logo_asset_inverse: undefined })} title="Use no logo in this project">
                  Remove
                </button>
              )}
            </span>
          )}
        </div>
        <div className="brandp-logos">
          <LogoTile src={fileUrl(edit.logo_asset)} tone="light" label="On light" />
          <LogoTile src={fileUrl(edit.logo_asset_inverse ?? edit.logo_asset)} tone="dark" label="On primary" ground={edit.colors.primary} />
        </div>
        <div className="hint">
          {builtin ? (
            <>Built-in brand. <button className="linkbtn" onClick={() => setNaming(`${edit.name === "No brand" ? m.name.split(/\s/)[0] : edit.name} brand`)} disabled={off}>Create a brand</button> to use your own logo and font.</>
          ) : edit.logo_asset ? (
            "PNG, WebP or SVG. The white version is made for you; upload one to override it."
          ) : (
            "No logo: the end card shows the line and CTA only."
          )}
        </div>
      </section>

      <section className="brandp-sec">
        <div className="brandp-sec-head">
          <span className="label">Colours</span>
          <span className="row" style={{ gap: 6 }}>
            {hasStatic && (
              <button className="btn btn-ghost btn-sm" disabled={off} onClick={() => extract("static")} title="Propose a palette from the project's reference static">
                {busy === "palette" ? "Reading…" : "From static"}
              </button>
            )}
            {edit.logo_asset && (
              <button className="btn btn-ghost btn-sm" disabled={off} onClick={() => extract("logo")} title="Propose a palette from the logo">
                From logo
              </button>
            )}
          </span>
        </div>
        {proposal && (
          <div className="brandp-proposal">
            <div className="brandp-proposal-sw" title="Proposed primary, accent, secondary, background, text">
              {(["primary", "accent", "secondary", "background", "text"] as const).map((k) => (
                <span key={k} style={{ background: proposal.colors[k] }} title={`${k} ${proposal.colors[k]}`} />
              ))}
            </div>
            <span className="hint grow">
              From the {proposal.source === "logo" ? "logo" : "static"}
              <br />
              {proposal.confidence >= 0.4 ? "Clear brand colour" : "Weak colour signal: check it"}
            </span>
            <button className="btn btn-sm" disabled={off} onClick={() => { setEdit((b) => ({ ...b, colors: proposal.colors })); setProposal(null); }}>
              Apply
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setProposal(null)} aria-label="Dismiss palette">
              ×
            </button>
          </div>
        )}
        {MAIN_COLORS.map((c) => (
          <ColorRow key={c.key} label={c.label} hint={c.hint} value={colorOf(edit, c.key)} disabled={off} onChange={(v) => setColor(c.key, v)} />
        ))}
        <details className="brandp-more">
          <summary>Gradient stops</summary>
          {STOP_COLORS.map((c) => (
            <ColorRow key={c.key} label={c.label} value={colorOf(edit, c.key)} disabled={off} onChange={(v) => setColor(c.key, v)} />
          ))}
        </details>
      </section>

      <section className="brandp-sec">
        <div className="brandp-sec-head">
          <span className="label">Type</span>
          {!builtin && <FileButton label="Upload font" accept=".woff2,.woff,.ttf,.otf" disabled={off} busy={busy === "font"} onFile={upload("font")} ghost />}
        </div>
        <select
          className="input"
          aria-label="Brand font"
          value={edit.fonts.file ? "__file" : edit.fonts.heading}
          disabled={off}
          onChange={(e) => (e.target.value === "__file" ? null : set({ fonts: { heading: e.target.value, body: e.target.value } }))}
        >
          {edit.fonts.file && <option value="__file">{edit.fonts.heading} (uploaded)</option>}
          {CURATED_FONTS.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </section>

      <section className="brandp-sec">
        <div className="brandp-sec-head">
          <span className="label">End card</span>
        </div>
        <div className="seg" role="group" aria-label="End card layout" style={{ marginBottom: 10 }}>
          {(["full", "cta"] as const).map((v) => (
            <button key={v} type="button" aria-pressed={(edit.end_card ?? "full") === v} disabled={off} onClick={() => set({ end_card: v })}>
              {v === "full" ? "Line, logo, tagline, CTA" : "CTA only"}
            </button>
          ))}
        </div>
        <div className="field">
          <label htmlFor="b-tag">Tagline</label>
          <input id="b-tag" className="input" value={edit.tagline ?? ""} maxLength={120} disabled={off} placeholder="Under the logo. Empty = none" onChange={(e) => set({ tagline: e.target.value || undefined })} />
        </div>
        <div className="grid2">
          <div className="field">
            <label htmlFor="b-web">Website</label>
            <input id="b-web" className="input" value={edit.website ?? ""} maxLength={120} disabled={off} placeholder="example.com" onChange={(e) => set({ website: e.target.value || undefined })} />
          </div>
          <div className="field">
            <label htmlFor="b-cta">Default CTA</label>
            <input id="b-cta" className="input" value={edit.cta_text ?? ""} maxLength={60} disabled={off} placeholder="Learn more" onChange={(e) => set({ cta_text: e.target.value || undefined })} />
          </div>
        </div>
        <div className="hint">The project&apos;s Copy tab (CTA, URL) wins over these defaults.</div>
      </section>

      {err && (
        <div className="notice err" role="alert" style={{ margin: "4px 0 10px" }}>
          <span className="grow">{err}</span>
        </div>
      )}

      {dirty && (
        <div className="brandp-save">
          {!builtin && preset && (
            <label className="brandp-check">
              <input type="checkbox" checked={alsoPreset} onChange={(e) => setAlsoPreset(e.target.checked)} /> Also update the “{preset.name}” brand
            </label>
          )}
          <span className="hint grow">Re-composes and re-renders only. No generation.</span>
          <button className="btn btn-ghost btn-sm" disabled={off} onClick={() => setEdit(m.brand)}>
            Revert
          </button>
          <button className="btn btn-primary btn-sm" disabled={off || !Object.values(edit.colors).every((c) => !c || HEX.test(c))} onClick={save}>
            {busy === "save" ? "Saving…" : "Save brand"}
          </button>
        </div>
      )}
    </div>
  );
}

function BrandPicker({ presets, current, disabled, onPick, onNew }: { presets: BrandPresetInfo[]; current: Brand; disabled: boolean; onPick: (p: BrandPresetInfo) => void; onNew: () => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div className="optsel" ref={wrap} style={{ marginBottom: 12 }}>
      <button type="button" className="optsel-btn" aria-haspopup="listbox" aria-expanded={open} disabled={disabled} onClick={() => setOpen((o) => !o)}>
        <BrandDots brand={current} />
        <span className="optsel-main">
          <span className="optsel-label">{current.name}</span>
          <span className="optsel-desc">{describe(current)}</span>
        </span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className="optsel-caret">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="optsel-pop" role="listbox" aria-label="Brands">
          {presets.map((p) => {
            const sel = p.id === current.preset_id;
            return (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={sel}
                className="opt-item"
                onClick={() => {
                  setOpen(false);
                  onPick(p);
                }}
              >
                <span className="opt-check">{sel && <IconCheck size={12} />}</span>
                <BrandDots brand={p.brand} />
                <span className="opt-text">
                  <span className="opt-name">
                    {p.name}
                    {p.builtin && <span className="chip ghost opt-custom">built-in</span>}
                  </span>
                  <span className="opt-desc">{describe(p.brand)}</span>
                </span>
              </button>
            );
          })}
          <div className="opt-sep" />
          <button
            type="button"
            className="opt-item opt-add"
            onClick={() => {
              setOpen(false);
              onNew();
            }}
          >
            <span className="opt-check">+</span>
            <span className="opt-text">
              <span className="opt-name">New brand…</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

const describe = (b: Brand) => [b.logo_asset ? "logo" : "no logo", b.fonts.heading, b.end_card === "cta" ? "CTA-only end card" : b.tagline].filter(Boolean).join(" · ");

function BrandDots({ brand }: { brand: Brand }) {
  return (
    <span className="brand-dots" aria-hidden>
      {[brand.colors.primary, brand.colors.accent, brand.colors.secondary].map((c, i) => (
        <i key={i} style={{ background: c }} />
      ))}
    </span>
  );
}

function ColorRow({ label, hint, value, disabled, onChange }: { label: string; hint?: string; value: string; disabled: boolean; onChange: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const valid = HEX.test(text);
  return (
    <div className="color-row">
      <label className="color-swatch" style={{ background: valid ? text : value }}>
        <input type="color" value={value} disabled={disabled} aria-label={`${label} colour`} onChange={(e) => onChange(e.target.value)} />
      </label>
      <span className="color-name">
        {label}
        {hint && <span className="hint">{hint}</span>}
      </span>
      <input
        className="input mono color-hex"
        value={text}
        disabled={disabled}
        aria-label={`${label} hex`}
        aria-invalid={!valid || undefined}
        spellCheck={false}
        maxLength={7}
        onChange={(e) => {
          const v = e.target.value.trim().replace(/^([0-9a-f])/i, "#$1");
          setText(v);
          if (HEX.test(v)) onChange(v.toLowerCase());
        }}
      />
    </div>
  );
}

function FileButton({ label, accept, disabled, busy, ghost, onFile }: { label: string; accept: string; disabled: boolean; busy: boolean; ghost?: boolean; onFile: (f: File) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className={`btn btn-sm ${ghost ? "btn-ghost" : ""}`} disabled={disabled} onClick={() => ref.current?.click()}>
        {busy ? "Uploading…" : label}
      </button>
      <input
        ref={ref}
        type="file"
        accept={accept}
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) onFile(f);
        }}
      />
    </>
  );
}

function LogoTile({ src, tone, label, ground }: { src?: string; tone: "light" | "dark"; label: string; ground?: string }) {
  return (
    <div className={`logo-tile ${tone}`} style={tone === "dark" && ground ? { background: ground } : undefined}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {src ? <img src={src} alt={`Logo ${label.toLowerCase()}`} /> : <span className="logo-none">No logo</span>}
      <span className="logo-tile-cap">{label}</span>
    </div>
  );
}

/** Live mini end card: same contrast rule as the template (white on dark grounds, brand text + primary logo on light). */
function EndCardPreview({ brand: b, cta, url }: { brand: Brand; cta: string; url?: string }) {
  const c = b.colors;
  const light = contrastRatio(c.primary, "#ffffff") < 3;
  const ink = light ? pickReadable(c.primary, [c.text, "#1b1b1f"]) : "#ffffff";
  const logo = fileUrl(light ? b.logo_asset : (b.logo_asset_inverse ?? b.logo_asset));
  const full = (b.end_card ?? "full") === "full";
  const fontFace = useMemo(() => (b.fonts.file ? `@font-face { font-family: "Brand Preview ${b.preset_id}"; src: url("${fileUrl(b.fonts.file)}"); }` : ""), [b.fonts.file, b.preset_id]);
  const family = b.fonts.file ? `"Brand Preview ${b.preset_id}", Inter, sans-serif` : `"${b.fonts.heading}", Inter, sans-serif`;
  return (
    <div className="ec-prev-wrap">
      {fontFace && <style>{fontFace}</style>}
      <div
        className="ec-prev"
        aria-label="End card preview"
        style={{
          fontFamily: family,
          color: ink,
          background: `radial-gradient(120% 70% at 85% 105%, color-mix(in srgb, ${c.secondary} 28%, transparent) 0%, transparent 60%), radial-gradient(90% 60% at 0% 0%, color-mix(in srgb, ${c.accent} 16%, transparent) 0%, transparent 55%), ${c.primary}`,
        }}
      >
        {full && <div className="ec-prev-line">Your end line.</div>}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {full && logo && <img className="ec-prev-logo" src={logo} alt="" />}
        {full && b.tagline && <div className="ec-prev-tag">{b.tagline}</div>}
        <div className="ec-prev-cta" style={{ background: light ? ink : "#fff", color: light ? c.primary : c.primary }}>
          {cta || b.cta_text || "Learn more"} →
        </div>
        {url && <div className="ec-prev-url">{url}</div>}
      </div>
      <div className="ec-prev-meta">
        <span className="label">End card</span>
        <span className="hint">{b.name}</span>
        <span className="hint">
          {b.fonts.heading}
          {b.fonts.file ? " (uploaded)" : ""}
        </span>
        <span className="hint">Text {light ? "dark on light ground" : "white"} · {contrastRatio(c.primary, ink).toFixed(1)}:1</span>
      </div>
    </div>
  );
}
