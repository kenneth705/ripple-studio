"use client";
import { useMemo, useState } from "react";
import { api } from "@/lib/client/api";
import { ASPECTS, type AspectRatio, type Manifest, type RenderRecord } from "@ripple/core/schema";
import { browserUrl, referenceSrc } from "@/lib/seeds";
import { timeAgo } from "@/lib/client/format";
import { REFERENCE_VIDEOS, compareFor, joinDot, renderVariantValue, variantLabel } from "@/lib/variants";
import { SyncedPlayers, type Tile } from "./SyncedPlayers";
import { refSize } from "./InputCards";
import { drivingInput } from "@/lib/registry";
import { DesignEditor, RecreateOverlay, recreateLock } from "./editor/DesignEditor";

export { variantLabel };

const ratio = (a: AspectRatio) => ASPECTS[a].width / ASPECTS[a].height;
const ALL_ASPECTS: AspectRatio[] = ["9:16", "4:5", "1:1"];

const ok = (r: RenderRecord) => r.status === "succeeded";
const newest = (a: RenderRecord, b: RenderRecord) => b.created_at.localeCompare(a.created_at);

/** Reference shown as the first tile: the source static (Static → Motion) or the source ad video (B-roll, UGC). */
export function referenceTile(m: Manifest): Tile | null {
  // A B-roll made from an ad lineage: the master ad it is written from (not a structure sample or the seed footage).
  const master = (m.params as { source_master?: { reference_id?: string; name?: string } }).source_master;
  const still = master && (m.brief.references.find((r) => r.id === master.reference_id) ?? m.brief.references.find((r) => r.role === "source_ad"));
  if (still) {
    const s = refSize("static-to-motion", still); // a static: its own size, or the static fixture's
    return { kind: "image", key: `ref-${still.id}`, src: referenceSrc(still.url, m.id), ratio: s ? s.w / s.h : 0.8, title: "Master ad", sub: master.name, tag: "Master" };
  }
  const drive = drivingInput(m.workflow);
  const driveId = drive?.param ? (m.params as Record<string, unknown>)[drive.param] : undefined;
  // Projects made before their workflow's reference became a driving input (B-roll) fall through to the comparison tile.
  if (drive?.param && (driveId || m.workflow === "static-to-motion")) {
    const ref = m.brief.references.find((r) => r.id === driveId);
    if (!ref) return null;
    const s = refSize(m.workflow, ref);
    if (/\.(mp4|mov|m4v|webm)$/i.test(ref.url))
      return { kind: "video", key: `ref-${ref.id}`, src: referenceSrc(ref.url, m.id), poster: ref.media?.poster ? referenceSrc(ref.media.poster, m.id) : undefined, ratio: s ? s.w / s.h : 1, title: "Reference", sub: ref.description?.split(",")[0], tag: "Source", reference: true };
    return { kind: "image", key: `ref-${ref.id}`, src: referenceSrc(ref.url, m.id), ratio: s ? s.w / s.h : 0.8, title: "Reference", sub: ref.description?.split(",")[0], tag: "Source" };
  }
  // Comparison reference: the user's upload (video or still), else the workflow's sample ad.
  const own = m.brief.references.find((r) => r.role === "comparison_reference");
  if (own) {
    const s = refSize(m.workflow, own);
    const ratio = s ? s.w / s.h : 1;
    const sub = own.description?.split(",")[0];
    if (!/\.(mp4|mov|webm)$/i.test(own.url)) return { kind: "image", key: `ref-${own.id}`, src: referenceSrc(own.url, m.id), ratio, title: "Reference", sub, tag: "Yours" };
    return { kind: "video", key: `ref-${own.id}`, src: referenceSrc(own.url, m.id), poster: own.media?.poster ? referenceSrc(own.media.poster, m.id) : undefined, ratio, title: "Reference", sub, tag: "Yours", reference: true };
  }
  const ref = m.brief.references.find((r) => /\.(mp4|mov|webm)$/i.test(r.url));
  const cfg = REFERENCE_VIDEOS[m.workflow];
  const url = ref?.url ?? cfg?.url;
  if (!url) return null;
  return { kind: "video", key: `ref-${url}`, src: referenceSrc(url, m.id), ratio: cfg?.ratio ?? 1, title: "Reference", sub: cfg?.sub ?? ref?.description, tag: "Source ad", reference: true };
}

type PreviewProps = {
  manifest: Manifest;
  /** Sibling projects (same ad, other treatments / formats), read-only, for the compare view. */
  siblings: Manifest[];
  pinned: RenderRecord | null;
  onUnpin: () => void;
  /** Design-doc projects: the editor saves through its own routes and hands back the new manifest. */
  onManifest?: (m: Manifest) => void;
  /** Open another project (a linked editable master made by "Make editable"). */
  onOpenProject?: (id: string) => void;
};

/**
 * Projects with a design doc open in the live editor (V2); the MP4 render history stays one click away as
 * "Rendered". Everything else shows the render preview exactly as before.
 */
export function Preview(props: PreviewProps) {
  const { manifest: m, pinned, onManifest } = props;
  const [view, setView] = useState<"editor" | "rendered">("editor");
  if (!m.design || !onManifest) return <RenderedPreview {...props} />;
  const showEditor = view === "editor" && !pinned;
  const tabs = (
    <div className="seg" role="tablist" aria-label="Preview view">
      <button role="tab" aria-pressed={showEditor} aria-selected={showEditor} onClick={() => (setView("editor"), pinned && props.onUnpin())} style={{ padding: "4px 10px" }}>
        Editor
      </button>
      <button role="tab" aria-pressed={!showEditor} aria-selected={!showEditor} onClick={() => setView("rendered")} style={{ padding: "4px 10px" }}>
        Rendered{m.renders.some(ok) ? ` · ${m.renders.filter(ok).length}` : ""}
      </button>
    </div>
  );
  return showEditor ? <DesignEditor manifest={m} onManifest={onManifest} headExtra={tabs} /> : <RenderedPreview {...props} headExtra={tabs} />;
}

function RenderedPreview(props: PreviewProps & { headExtra?: React.ReactNode }) {
  const { manifest: m, siblings, pinned, onUnpin, headExtra } = props;
  const [mode, setMode] = useState<"aspects" | "compare">("aspects");
  const [focus, setFocus] = useState<AspectRatio | null>(null);
  const cmp = compareFor(m.workflow);
  const mock = (r: RenderRecord) => (r.endpoint_id?.startsWith("mock/") ? "Mock render" : undefined);
  const refTile = useMemo(() => referenceTile(m), [m]);
  const cur = (m.params as Record<string, unknown>)[cmp.key] as string | undefined;

  const videoTile = (pm: Manifest, r: RenderRecord, title: string, sub?: string, tag?: string): Tile => ({
    kind: "video",
    key: `${pm.id}:${r.id}`,
    src: browserUrl(pm.id, r.output?.video.url) ?? "",
    poster: browserUrl(pm.id, r.output?.thumbnail.url),
    ratio: ratio(r.aspect),
    title,
    sub,
    badge: mock(r),
    tag,
    qa: r.qa,
  });

  // Compare candidates: this project's renders plus its siblings', keyed by the variant each render shows.
  const pool = useMemo(() => [m, ...siblings].flatMap((pm) => pm.renders.filter(ok).map((r) => ({ pm, r, v: renderVariantValue(pm, r) }))), [m, siblings]);
  const compareAspects = ALL_ASPECTS.filter((a) => pool.some((x) => x.r.aspect === a));
  const focusAspect: AspectRatio = focus && compareAspects.includes(focus) ? focus : compareAspects.find((a) => m.aspect_ratios.includes(a)) ?? compareAspects[0] ?? m.aspect_ratios[0];

  let tiles: Tile[] = [];
  let caption = "";
  if (pinned) {
    tiles = [videoTile(m, pinned, pinned.aspect, joinDot(variantLabel(m, pinned), timeAgo(pinned.created_at)))];
    caption = `Viewing ${joinDot(variantLabel(m, pinned), pinned.aspect)} from ${timeAgo(pinned.created_at)}`;
  } else if (mode === "aspects") {
    for (const a of ALL_ASPECTS.filter((x) => m.aspect_ratios.includes(x))) {
      // Prefer the render for the current variant (e.g. the selected market); fall back to the newest.
      const mine = m.renders.filter((x) => ok(x) && x.aspect === a).sort(newest);
      const r = mine.find((x) => renderVariantValue(m, x) === cur) ?? mine[0];
      tiles.push(r ? videoTile(m, r, a, joinDot(variantLabel(m, r), timeAgo(r.created_at))) : { kind: "empty", key: `empty-${a}`, ratio: ratio(a), title: a });
    }
  } else {
    for (const o of cmp.options) {
      const cands = pool.filter((x) => x.v === o.id).sort((x, y) => Number(y.pm.id === m.id) - Number(x.pm.id === m.id) || newest(x.r, y.r));
      const hit = cands.find((x) => x.r.aspect === focusAspect) ?? cands[0];
      // User-added options join the compare row once they have a render (or are the current one).
      if (!hit && !o.builtin && o.id !== cur) continue;
      tiles.push(
        hit
          ? videoTile(hit.pm, hit.r, o.label, joinDot(hit.r.aspect, timeAgo(hit.r.created_at)), o.id === cur ? "current" : undefined)
          : { kind: "empty", key: `empty-${o.id}`, ratio: ratio(focusAspect), title: o.label, sub: focusAspect },
      );
    }
  }
  if (refTile) tiles.unshift(refTile);
  const hasRenders = m.renders.some(ok);

  return (
    <div className="card stage-card" style={recreateLock(m) ? { position: "relative" } : undefined}>
      {recreateLock(m) && <RecreateOverlay lock={recreateLock(m)!} />}
      <div className="card-head">
        <h3>
          Preview
          <span className="sub">{pinned ? caption : mode === "aspects" ? "Reference vs latest render per aspect" : `Reference vs every ${cmp.noun.slice(0, -1).toLowerCase()} at ${focusAspect}`}</span>
        </h3>
        <div className="row">
          {pinned ? (
            <>
              {headExtra}
              <button className="btn btn-sm" onClick={onUnpin}>
                Back to latest
              </button>
            </>
          ) : (
            <>
              {mode === "compare" && compareAspects.length > 1 && (
                <div className="seg" role="group" aria-label="Compare aspect">
                  {compareAspects.map((a) => (
                    <button key={a} aria-pressed={a === focusAspect} onClick={() => setFocus(a)} style={{ padding: "4px 8px" }}>
                      {a}
                    </button>
                  ))}
                </div>
              )}
              {headExtra}
              <div className="seg" role="group" aria-label="Preview mode">
                <button aria-pressed={mode === "aspects"} onClick={() => setMode("aspects")} style={{ padding: "4px 10px" }}>
                  Aspects
                </button>
                <button aria-pressed={mode === "compare"} onClick={() => setMode("compare")} style={{ padding: "4px 10px" }}>
                  {cmp.noun}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
      <EditableNotice manifest={m} onManifest={props.onManifest} onOpenProject={props.onOpenProject} />
      {hasRenders || refTile ? (
        <div className="preview-body">
          <SyncedPlayers tiles={tiles} maxHeight={pinned ? 620 : 560} fill />
          {!hasRenders && (
            <div className="muted" style={{ padding: "0 16px 12px", textAlign: "center" }}>
              Press <b style={{ color: "var(--text)" }}>Generate</b> to analyze the reference, build assets and render every aspect.
            </div>
          )}
        </div>
      ) : (
        <div className="empty">
          <h4>No renders yet</h4>
          <p>Generate runs Analyze → Generate assets → Compose → Render and drops one video per aspect here.</p>
        </div>
      )}
    </div>
  );
}

/** A composed Static → Motion treatment (mirrors pipelines/static-to-motion isMotionProject; client-safe). */
const isMotionComposition = (m: Manifest) => {
  const b = (m.composition.bindings ?? {}) as Record<string, string>;
  const id = b.background_src ?? b.product_src;
  return m.composition.template === "static-to-motion" && !!id && m.assets.some((a) => a.id === id && a.status === "succeeded" && !a.invalidated && !!a.local_path);
};
const hasLayers = (m: Manifest) => !!m.analysis && m.assets.some((a) => a.role === "background_plate" && a.status === "succeeded" && !a.invalidated && !!a.local_path);

/**
 * Static → Motion projects without a design doc. A static upload (its own design master) becomes editable on its
 * first Generate; an analysed project made before that (or a pre-V2 motion child) gets one-click "Make editable":
 * converted in place when it is a waiting upload, else a linked editable master opens (zero fal calls either way).
 */
function EditableNotice({ manifest: m, onManifest, onOpenProject }: { manifest: Manifest; onManifest?: (m: Manifest) => void; onOpenProject?: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (m.workflow !== "static-to-motion" || m.design) return null;
  const motion = isMotionComposition(m);
  const waiting = !motion && m.lineage?.derived_via === "import";
  const ready = hasLayers(m);
  const make = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.makeEditable(m.id);
      if (res.id === m.id) onManifest?.(res.manifest);
      else onOpenProject?.(res.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`notice ${error ? "err" : "info"} editable-notice`} role={error ? "alert" : "status"} data-testid="editable-notice">
      <span className="grow">
        {error ??
          (motion
            ? "Edit this motion: opens an editable copy of it, with the same layers, timing and end card in every size. Double-click any layer to change it; this project and its renders stay as they are."
            : waiting
            ? "Generate reads your static into editable layers (Analyze + Generate). Then double-click any text or image to edit."
            : ready
              ? "Edit this ad like a design: double-click any text or image to change it."
              : "Edit this ad like a design: its layers are read off the static into an editable copy (this project stays as it is).")}
      </span>
      {(ready || !waiting) && (
        <button className="btn btn-primary btn-sm" onClick={() => void make()} disabled={busy} data-testid="make-editable">
          {busy ? <span className="spinner" /> : null}
          {busy ? (motion ? "Opening…" : "Making editable…") : motion ? "Edit this motion" : "Make editable"}
        </button>
      )}
    </div>
  );
}
