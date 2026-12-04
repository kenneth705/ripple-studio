"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AspectRatio, Manifest, Workflow } from "@ripple/core/schema";
import { NO_BRAND_PRESET_ID } from "@ripple/core/brand";
import { api, type BrandPresetInfo } from "@/lib/client/api";
import { importFigmaSvg, isSvgFile, pickBody, pickLabel, type InputPick } from "@/lib/client/upload";
import type { UploadMeta } from "@/lib/uploads";
import { MEDIA_TYPES, acceptAttr, nameFromFile, type MediaType } from "@/lib/media-types";
import { WORKFLOW_DEFS, optionsFor, workflowDef, type CustomOptions, type InputDef } from "@/lib/registry";
import { DropSurface, EmptyDrop, InlineError, PickedCard, RecentStrip, UploadProgress, takesSvg, useRecent, useUploader } from "./InputDrop";
import { OptionSelect } from "./OptionSelect";
import { IconAlert, IconX } from "./icons";

/** "run" = Full run-through (step by step, pauses for approval at every stage); else a single section (a workflow). */
export type NewMode = "run" | Workflow;

export type NewProjectSeed = {
  workflow: Workflow;
  /** Start choice the dialog opens on (default: Full run-through). */
  mode?: NewMode;
  /** Brand preset of the open project (default for "recreate with my brand"). */
  brandId?: string;
  inputs?: Record<string, InputPick>;
  params?: Record<string, string>;
  /** Pending file from a drop / paste elsewhere: uploaded as soon as the dialog opens. */
  file?: { key: string; file: File };
};

const ASPECTS: { id: AspectRatio; w: number; h: number }[] = [
  { id: "9:16", w: 9, h: 16 },
  { id: "4:5", w: 12, h: 15 },
  { id: "1:1", w: 14, h: 14 },
];

const RUN_THROUGH = {
  label: "Full run-through",
  blurb: "Master, then variants, motion, B-roll and UGC. Pauses for your OK at each step.",
};

const workflowOf = (mode: NewMode): Workflow => (mode === "run" ? "static-to-motion" : mode);
const MODES: NewMode[] = ["run", ...WORKFLOW_DEFS.map((w) => w.id)];

/** Media type of a file from its MIME type or extension (the server still sniffs the bytes). */
function mediaOf(f: File): MediaType["id"] | undefined {
  const ext = `.${f.name.split(".").pop()?.toLowerCase() ?? ""}`;
  return Object.values(MEDIA_TYPES).find((t) => t.mime === f.type || t.exts.includes(ext))?.id;
}

/** Every file the "Your ad" slot takes: images, video and Figma SVG (it is re-routed to the matching section). */
const ANY_ACCEPT = `${acceptAttr(Object.keys(MEDIA_TYPES) as MediaType["id"][])},.svg,image/svg+xml`;

type CopyFields = { headline: string; cta_text: string; offer: string; product: string; audience: string; goal: string };
const NO_COPY: CopyFields = { headline: "", cta_text: "", offer: "", product: "", audience: "", goal: "" };

/** Raw bytes of a pick (for the competitor import, which takes the file itself). */
async function pickFile(p: InputPick, held?: File): Promise<File> {
  if (held) return held;
  const url = p.kind === "upload" ? `/api/uploads/${p.meta.file}` : `/api/fixtures/${p.fixture.url.replace(/^fixtures\//, "")}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Couldn't read ${pickLabel(p)} (${res.status}).`);
  return new File([await res.blob()], pickLabel(p), { type: res.headers.get("content-type") ?? "" });
}

/**
 * "Start an ad": drop the ad (static, Figma SVG, video, or a competitor's ad to recreate) → Copy / Brand / Brief
 * (filled in from the ad; type to override) → what to make: Full run-through (default) or one section → options →
 * name → Create. Nothing is generated until a run starts.
 */
export function NewProjectDialog({ seed, custom, onClose, onCreated }: { seed: NewProjectSeed; custom: CustomOptions; onClose: () => void; onCreated: (m: Manifest) => void }) {
  const [mode, setMode] = useState<NewMode>(seed.mode ?? "run");
  const workflow = workflowOf(mode);
  const [inputs, setInputs] = useState<Record<string, InputPick>>(seed.inputs ?? {});
  /** The raw files behind uploads made here (key → file), sent as-is to the competitor import. */
  const files = useRef<Record<string, File>>({});
  const [svg, setSvg] = useState<File | null>(null);
  const [competitor, setCompetitor] = useState(false);
  /** A video dropped as the ad in Full run-through / Motion: it is the ad's motion (resized to every size, no master). */
  const [videoAd, setVideoAd] = useState<{ file: File; url: string; meta?: UploadMeta; error?: string } | null>(null);
  const [params, setParams] = useState<Record<string, string>>(seed.params ?? {});
  const [aspects, setAspects] = useState<AspectRatio[]>(["9:16", "4:5", "1:1"]);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [brands, setBrands] = useState<BrandPresetInfo[]>([]);
  const [brandId, setBrandId] = useState<string>("");
  const [copy, setCopy] = useState<CopyFields>(NO_COPY);
  const [fillOpen, setFillOpen] = useState(false);
  /** A file dropped on a slot that can't take it, re-routed to the section that can. */
  const [pending, setPending] = useState<{ workflow: Workflow; key: string; file: File } | null>(seed.file ? { workflow: seed.workflow, ...seed.file } : null);
  const wf = workflowDef(workflow);
  const primary = wf.inputs[0];
  const drive = wf.inputs.find((i) => i.role === "drives");
  const uploading = useRef(new Set<string>());
  const [, force] = useState(0);
  const svgSlot = !!primary && takesSvg(workflow, primary);

  useEffect(() => {
    api.brands().then((r) => setBrands(r.brands), () => {});
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !creating && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, creating]);

  // Option defaults: the seed's choice, else the first built-in.
  useEffect(() => {
    setParams((p) => Object.fromEntries(wf.groups.map((g) => [g.key, p[g.key] ?? seed.params?.[g.key] ?? g.builtins[0]!.id])));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflow]);

  // Switching section keeps a dropped file when the new section's slot takes it (an image for B-roll's video won't).
  useEffect(() => {
    if (!primary || inputs[primary.key]) return;
    if (videoAd?.meta && primary.accept.includes(videoAd.meta.type)) {
      const meta = videoAd.meta;
      setInputs((cur) => ({ ...cur, [primary.key]: { kind: "upload", meta } }));
      return;
    }
    const fit = Object.entries(inputs).find(([, p]) => p.kind === "upload" && primary.accept.includes(p.meta.type));
    if (fit) {
      setInputs((cur) => ({ ...cur, [primary.key]: fit[1] }));
      if (files.current[fit[0]]) files.current[primary.key] = files.current[fit[0]]!;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflow]);

  // The competitor recreate needs a brand to recreate it with: default to the open project's (unless "No brand").
  const recreateBrand = brandId || (seed.brandId && seed.brandId !== NO_BRAND_PRESET_ID ? seed.brandId : brands.find((b) => b.id !== NO_BRAND_PRESET_ID)?.id) || "";
  const isCompetitor = competitor && svgSlot && !svg && !videoAd;
  const asVideoAd = workflow === "static-to-motion" && !!videoAd;

  // Name follows the dropped ad until the user types one.
  const drivePick = primary ? inputs[primary.key] : undefined;
  useEffect(() => {
    if (nameTouched) return;
    setName(svg ? nameFromFile(svg.name) : asVideoAd ? nameFromFile(videoAd!.file.name) : drivePick ? nameFromFile(pickLabel(drivePick)) : drive ? "" : `${wf.label} project`);
  }, [drivePick, svg, nameTouched, drive, wf.label, asVideoAd, videoAd]);

  const missing = svg ? [] : asVideoAd ? (videoAd!.meta ? [] : wf.inputs.slice(0, 1)) : wf.inputs.filter((i) => i.required && !inputs[i.key]);
  const busy = uploading.current.size > 0;
  const canCreate = !missing.length && !!name.trim() && !creating && !busy && (!isCompetitor || !!recreateBrand);

  /** A file this slot can't take: switch to the first section whose ad slot takes it. */
  const reroute = useCallback(
    (def: InputDef, f: File): boolean => {
      const t = mediaOf(f);
      if (!t || def.accept.includes(t)) return false;
      // A motion ad dropped on Full run-through / Motion: it is the ad's motion, blown out to every size.
      if (workflow === "static-to-motion" && MEDIA_TYPES[t]?.kind === "video") {
        startVideoAd(f);
        return true;
      }
      const to = MODES.find((m) => workflowDef(workflowOf(m)).inputs[0]?.accept.includes(t));
      if (!to) return false;
      setMode(to);
      setPending({ workflow: workflowOf(to), key: workflowDef(workflowOf(to)).inputs[0]!.key, file: f });
      return true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [workflow],
  );

  /** Upload a motion ad into the library (as a video, the B-roll reference slot's limits). */
  const startVideoAd = (f: File) => {
    setVideoAd((cur) => {
      if (cur) URL.revokeObjectURL(cur.url);
      return { file: f, url: URL.createObjectURL(f) };
    });
    uploading.current.add("video-ad");
    force((n) => n + 1);
    void (async () => {
      try {
        const res = await fetch(`/api/uploads?workflow=localized-broll&input=reference`, { method: "POST", headers: { "x-file-name": encodeURIComponent(f.name) }, body: f });
        const body = (await res.json().catch(() => ({}))) as { upload?: UploadMeta; error?: { message?: string } };
        if (!res.ok || !body.upload) throw new Error(body.error?.message ?? `Upload failed (HTTP ${res.status})`);
        const meta = body.upload;
        setVideoAd((cur) => (cur && cur.file === f ? { ...cur, meta } : cur));
      } catch (e) {
        setVideoAd((cur) => (cur && cur.file === f ? { ...cur, error: (e as Error).message } : cur));
      } finally {
        uploading.current.delete("video-ad");
        force((n) => n + 1);
      }
    })();
  };

  /** Typed Copy / Brief (blank fields are read off the ad). */
  const typedPatch = (m: Manifest): Record<string, unknown> | null => {
    const c = Object.fromEntries(Object.entries(copy).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v)) as Partial<CopyFields>;
    if (!Object.keys(c).length) return null;
    const { product, audience, goal, ...lines } = c;
    return {
      brief: {
        ...(product ? { product } : {}),
        ...(audience ? { audience } : {}),
        ...(goal ? { goal } : {}),
        ...(Object.keys(lines).length ? { approved_copy: { ...m.brief.approved_copy, ...lines } } : {}),
      },
    };
  };

  /** After create: typed copy / brief (and the run-through flag where the create route can't carry it). Best effort. */
  const finish = async (m: Manifest, extra: Record<string, unknown> = {}) => {
    const patch = { ...(typedPatch(m) ?? {}), ...extra };
    if (!Object.keys(patch).length) return m;
    try {
      return await api.patch(m.id, patch);
    } catch {
      return m; // e.g. the import is still analysing (409 run_active): the fields stay editable in the panel
    }
  };

  const create = async () => {
    if (!canCreate) return;
    setCreating(true);
    setError(null);
    const step = mode === "run" ? { review_mode: "step" } : null;
    try {
      if (svg) {
        // A Figma frame: imported as editable layers (its frame size sets the format).
        const res = await importFigmaSvg(svg, name);
        return onCreated(await finish(await api.get(res.id), step ? { params: step } : {}));
      }
      if (asVideoAd && videoAd?.meta) {
        // A motion ad: the ad's Motion, rendered in every size picked (no master, no generation).
        const res = await fetch(`/api/projects/import`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ upload_sha: videoAd.meta.id, kind: "video_ad", name: name.trim().slice(0, 120), aspect_ratios: aspects, ...(brandId ? { brand_id: brandId } : {}) }),
        });
        const body = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
        if (!res.ok || !body.id) throw new Error(`Couldn't import the video: ${body.error?.message ?? `HTTP ${res.status}`}`);
        return onCreated(await finish(await api.get(body.id)));
      }
      if (isCompetitor) {
        const pick = inputs[primary!.key]!;
        const file = await pickFile(pick, files.current[primary!.key]);
        const lines = [copy.headline, copy.offer, copy.cta_text].map((l) => l.trim()).filter(Boolean);
        const q = new URLSearchParams({ kind: "reference_ad", name: name.trim().slice(0, 120), brand_id: recreateBrand });
        if (lines.length) q.set("lines", lines.join("\n"));
        const brief = [copy.product && `Product: ${copy.product}`, copy.audience && `Audience: ${copy.audience}`, copy.goal && `Goal: ${copy.goal}`].filter(Boolean).join("\n");
        if (brief) q.set("brief", brief);
        if (step) q.set("review_mode", "step");
        const res = await fetch(`/api/projects/import?${q}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name) },
          body: file,
        });
        const body = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
        if (!res.ok || !body.id) {
          const why = body.error?.message ?? `HTTP ${res.status}`;
          throw new Error(res.status >= 400 && res.status < 500 ? `Couldn't recreate the competitor ad: ${why}` : `Recreate failed: ${why}`);
        }
        return onCreated(await api.get(body.id));
      }
      const created = await api.createNew({
        workflow,
        name: name.trim(),
        params: { ...params, ...(step ?? {}) },
        inputs: Object.fromEntries(Object.entries(inputs).filter(([k]) => wf.inputs.some((i) => i.key === k)).map(([k, p]) => [k, pickBody(p)])),
        aspect_ratios: aspects,
        ...(brandId ? { brand_id: brandId } : {}),
      });
      onCreated(await finish(created));
    } catch (e) {
      setError((e as Error).message);
      setCreating(false);
    }
  };

  const toggleAspect = (a: AspectRatio) => setAspects((cur) => (cur.includes(a) ? (cur.length > 1 ? cur.filter((x) => x !== a) : cur) : ASPECTS.map((x) => x.id).filter((x) => x === a || cur.includes(x))));
  const formatFromFile = !!svg || isCompetitor;
  const set = (k: keyof CopyFields) => (e: React.ChangeEvent<HTMLInputElement>) => setCopy((c) => ({ ...c, [k]: e.target.value }));
  const auto = isCompetitor ? "Written for your brand" : "Read from your ad";
  const typedCount = Object.values(copy).filter((v) => v.trim()).length;

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && !creating && onClose()}>
      <div className="modal modal-new" role="dialog" aria-modal="true" aria-labelledby="new-title">
        <div className="modal-head">
          <h3 id="new-title">Start an ad</h3>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close" disabled={creating}>
            Esc
          </button>
        </div>
        <div className="modal-body">
          {wf.inputs.map((def, i) =>
            i === 0 && asVideoAd ? (
              <div className="field input-field" key={`${workflow}:video-ad`}>
                <div className="input-head">
                  <span className="label">Your ad</span>
                  <span className="chip accent">Required</span>
                  <span className="muted input-role">Motion ad</span>
                </div>
                <div className="drop has-pick">
                  <div className="picked">
                    <div className="picked-media" style={{ aspectRatio: videoAd!.meta ? `${videoAd!.meta.width} / ${videoAd!.meta.height}` : "9 / 16" }}>
                      <video src={videoAd!.url} muted playsInline autoPlay loop />
                    </div>
                    <div className="picked-text">
                      <b title={videoAd!.file.name}>{videoAd!.file.name}</b>
                      <span className="muted">{videoAd!.error ? videoAd!.error : videoAd!.meta ? "Motion ad · resized to every size you pick, no master needed" : "Uploading…"}</span>
                    </div>
                    <button className="btn btn-ghost btn-sm icon-btn picked-x" onClick={() => (URL.revokeObjectURL(videoAd!.url), setVideoAd(null))} aria-label="Remove" title="Remove" disabled={creating}>
                      <IconX size={12} />
                    </button>
                  </div>
                </div>
                <span className="hint">Already animated? It stays as it is and is laid out for 9:16, 4:5 and 1:1 (fitted over a soft blur, nothing cropped).</span>
              </div>
            ) : (
            <InputField
              key={`${workflow}:${def.key}`}
              workflow={workflow}
              def={def}
              primary={i === 0}
              pick={inputs[def.key]}
              svg={i === 0 && svgSlot ? svg : null}
              initialFile={pending && pending.workflow === workflow && pending.key === def.key ? pending.file : undefined}
              disabled={creating}
              onSvg={i === 0 && svgSlot ? (f) => (setSvg(f), setInputs((cur) => Object.fromEntries(Object.entries(cur).filter(([k]) => k !== def.key)))) : undefined}
              onClearSvg={() => setSvg(null)}
              onForeign={i === 0 ? (f) => reroute(def, f) : undefined}
              onFile={(f) => {
                files.current[def.key] = f;
                if (i === 0) setSvg(null);
              }}
              onBusy={(b) => {
                if (b) uploading.current.add(def.key);
                else uploading.current.delete(def.key);
                force((n) => n + 1);
              }}
              onPick={(p) => setInputs((cur) => (p ? { ...cur, [def.key]: p } : Object.fromEntries(Object.entries(cur).filter(([k]) => k !== def.key))))}
            />
            ),
          )}

          {svgSlot && !svg && !asVideoAd && (
            <label className="new-competitor">
              <button type="button" className="toggle" role="switch" aria-checked={competitor} disabled={creating} onClick={() => (setCompetitor((c) => !c), setFillOpen(true))} />
              <span>
                <b>This is a competitor ad — recreate it with my brand</b>
                <span className="muted">Same structure, your logo, colours and new copy. Their name and marks are removed.</span>
              </span>
            </label>
          )}

          <section className="new-fill" data-open={fillOpen}>
            <button type="button" className="new-fill-head" aria-expanded={fillOpen} onClick={() => setFillOpen((o) => !o)}>
              <svg className="caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
                <path d="M3 1.5 6.5 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <b>Copy, brand &amp; brief</b>
              <span className="autofill-tag">{typedCount ? `${typedCount} typed` : "Autofilled from your ad"}</span>
            </button>
            {fillOpen && (
              <div className="new-fill-body">
                <p className="hint">
                  {isCompetitor
                    ? "Your lines replace the competitor's copy. Leave them blank and new copy is written for your brand."
                    : "Leave these blank and they're read off your ad. You can change them later under Copy, Brand and Brief."}
                </p>
                <div className="field">
                  <label htmlFor="np-brand">{isCompetitor ? "Recreate with brand" : "Brand"}</label>
                  <select id="np-brand" className="input" value={isCompetitor ? recreateBrand : brandId} disabled={creating} onChange={(e) => setBrandId(e.target.value)}>
                    {!isCompetitor && <option value="">Read from the ad</option>}
                    {brands
                      .filter((b) => !isCompetitor || b.id !== NO_BRAND_PRESET_ID)
                      .map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="np-headline">Headline</label>
                  <input id="np-headline" className="input" placeholder={isCompetitor ? "e.g. Hey, SF startups" : auto} value={copy.headline} disabled={creating} onChange={set("headline")} />
                </div>
                <div className="grid2">
                  <div className="field">
                    <label htmlFor="np-offer">Offer</label>
                    <input id="np-offer" className="input" placeholder={isCompetitor ? "e.g. $500 off your first bill" : auto} value={copy.offer} disabled={creating} onChange={set("offer")} />
                  </div>
                  <div className="field">
                    <label htmlFor="np-cta">CTA</label>
                    <input id="np-cta" className="input" placeholder={auto} value={copy.cta_text} disabled={creating} onChange={set("cta_text")} />
                  </div>
                </div>
                <div className="grid2">
                  <div className="field">
                    <label htmlFor="np-product">Product</label>
                    <input id="np-product" className="input" placeholder={auto} value={copy.product} disabled={creating} onChange={set("product")} />
                  </div>
                  <div className="field">
                    <label htmlFor="np-aud">Audience</label>
                    <input id="np-aud" className="input" placeholder={auto} value={copy.audience} disabled={creating} onChange={set("audience")} />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="np-goal">Goal</label>
                  <input id="np-goal" className="input" placeholder={auto} value={copy.goal} disabled={creating} onChange={set("goal")} />
                </div>
              </div>
            )}
          </section>

          <span className="label new-step">What do you want to make?</span>
          <div className="mode-cards" role="radiogroup" aria-label="What to make">
            {MODES.map((m) => {
              const d = m === "run" ? RUN_THROUGH : workflowDef(m);
              return (
                <button key={m} type="button" role="radio" aria-checked={m === mode} className={`wf-card ${m === "run" ? "mode-run" : ""}`} onClick={() => setMode(m)} disabled={creating}>
                  <b>
                    {d.label}
                    {m === "run" && <span className="chip accent">Step by step</span>}
                  </b>
                  <span>{d.blurb}</span>
                </button>
              );
            })}
          </div>

          {formatFromFile ? (
            <p className="hint new-note">{svg ? "The Figma frame's size sets the format." : "The format follows the competitor ad."}</p>
          ) : (
            <div className="new-grid">
              {wf.groups.filter(() => !asVideoAd).map((g) => (
                <div className="field" key={g.key}>
                  <span className="label">{g.label}</span>
                  <OptionSelect group={g} options={optionsFor(workflow, g.key, custom)} value={params[g.key]} disabled={creating} onSelect={(o) => setParams((p) => ({ ...p, [g.key]: o.id }))} />
                </div>
              ))}
              <div className="field">
                <span className="label">Aspect ratios</span>
                <div className="aspects aspects-sm">
                  {ASPECTS.map((o) => (
                    <button key={o.id} className="aspect-opt" aria-pressed={aspects.includes(o.id)} onClick={() => toggleAspect(o.id)} disabled={creating}>
                      <div className="aspect-box" style={{ width: o.w, height: o.h }} />
                      <span>{o.id}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          <div className="field">
            <label htmlFor="np-name">Name</label>
            <input
              id="np-name"
              className="input"
              value={name}
              maxLength={120}
              placeholder={primary ? `Named after your ${primary.label.toLowerCase()}` : "Name"}
              disabled={creating}
              onChange={(e) => {
                setNameTouched(true);
                setName(e.target.value);
              }}
              onKeyDown={(e) => e.key === "Enter" && void create()}
            />
          </div>
          {error && (
            <div className="notice err" role="alert">
              <IconAlert /> <span className="grow">{error}</span>
            </div>
          )}
        </div>
        <div className="modal-foot">
          <span className="muted" style={{ fontSize: 12 }}>
            {missing.length
              ? `Add a ${missing[0]!.label.toLowerCase()} to continue.`
              : isCompetitor && !recreateBrand
                ? "Pick the brand to recreate it with."
                : asVideoAd
                  ? "It's already motion: no master. Every size renders now, free."
                  : mode === "run"
                  ? "Builds the master first. Each step waits for your OK."
                  : "Nothing is generated until you press Generate."}
          </span>
          <div className="row">
            <button className="btn btn-ghost" onClick={onClose} disabled={creating}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={() => void create()} disabled={!canCreate}>
              {creating ? <span className="spinner" /> : null}
              {creating ? "Starting…" : isCompetitor ? "Recreate with my brand" : asVideoAd ? "Make every size" : mode === "run" ? "Start run-through" : "Create"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** One declared input: drop / browse / paste, progress, inline errors, Recent. The first one is "Your ad". */
function InputField({
  workflow,
  def,
  primary,
  pick,
  svg,
  initialFile,
  disabled,
  onPick,
  onBusy,
  onSvg,
  onClearSvg,
  onForeign,
  onFile,
}: {
  workflow: Workflow;
  def: InputDef;
  primary: boolean;
  pick: InputPick | undefined;
  /** A Figma frame waiting to be imported on Create. */
  svg: File | null;
  initialFile?: File;
  disabled?: boolean;
  onPick: (p: InputPick | null) => void;
  onBusy: (b: boolean) => void;
  /** Set when this slot also takes a Figma frame SVG (imported as editable layers). */
  onSvg?: (f: File) => void;
  onClearSvg: () => void;
  /** A file of a type this slot doesn't take; true = handled (moved to another section). */
  onForeign?: (f: File) => boolean;
  /** The raw file behind an upload started here. */
  onFile: (f: File) => void;
}) {
  const recent = useRecent(workflow, def);
  const up = useUploader(
    workflow,
    def,
    (meta) => {
      onPick({ kind: "upload", meta });
      void recent.reload();
    },
    !disabled,
  );
  const { start: startUpload, cancel } = up;
  const cb = useRef({ onSvg, onForeign, onFile });
  cb.current = { onSvg, onForeign, onFile };
  const start = useCallback(
    (f: File) => {
      const { onSvg: svgFn, onForeign: foreign, onFile: remember } = cb.current;
      if (svgFn && isSvgFile(f)) return svgFn(f);
      if (foreign?.(f)) return;
      remember(f);
      startUpload(f);
    },
    [startUpload],
  );
  // A file dropped elsewhere (or re-routed from another section) uploads as soon as this slot mounts.
  useEffect(() => {
    if (!initialFile) return;
    start(initialFile);
    return cancel;
  }, [initialFile, start, cancel]);
  const busy = !!up.busy;
  useEffect(() => onBusy(busy), [busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const svgUrl = useMemo(() => (svg ? URL.createObjectURL(svg) : null), [svg]);
  useEffect(() => () => void (svgUrl && URL.revokeObjectURL(svgUrl)), [svgUrl]);

  return (
    <div className="field input-field">
      <div className="input-head">
        <span className="label">{primary ? "Your ad" : def.label}</span>
        <span className={`chip ${def.required ? "accent" : "ghost"}`}>{def.required ? "Required" : "Optional"}</span>
        {primary && <span className="muted input-role">{def.label}</span>}
      </div>
      <DropSurface def={def} onFile={start} disabled={disabled} label={`Upload ${def.label.toLowerCase()}`} className={pick || svg ? "has-pick" : ""} accept={primary ? ANY_ACCEPT : undefined}>
        {up.busy ? (
          <UploadProgress name={up.busy.name} progress={up.busy.progress} onCancel={up.cancel} />
        ) : svg && svgUrl ? (
          <div className="picked">
            <div className="picked-media" style={{ aspectRatio: "4 / 5" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={svgUrl} alt="" />
            </div>
            <div className="picked-text">
              <b title={svg.name}>{svg.name}</b>
              <span className="muted">Figma frame · opens as editable layers</span>
              <span className="picked-hint">Drop, browse or paste to replace</span>
            </div>
            <button
              className="btn btn-ghost btn-sm icon-btn picked-x"
              onClick={(e) => {
                e.stopPropagation();
                onClearSvg();
              }}
              aria-label="Remove"
              title="Remove"
            >
              <IconX size={12} />
            </button>
          </div>
        ) : pick ? (
          <PickedCard pick={pick} onClear={() => onPick(null)} />
        ) : (
          <EmptyDrop def={def} title={primary ? "Drop your ad here" : undefined} />
        )}
      </DropSurface>
      {up.error && <InlineError text={up.error} onDismiss={() => up.setError(null)} />}
      {recent.items.length > 0 && (
        <div className="recent-wrap">
          <span className="hint">Recent</span>
          <RecentStrip items={recent.items} selected={pick} onPick={(p) => onPick(p)} disabled={disabled || busy} max={9} />
        </div>
      )}
      <span className="hint">
        {primary ? "A static, a Figma frame (SVG export) or a video. " : ""}
        {def.hint}
      </span>
    </div>
  );
}
