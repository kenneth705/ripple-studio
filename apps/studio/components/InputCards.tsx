"use client";
import { useEffect, useRef } from "react";
import type { Manifest, Workflow } from "@ripple/core/schema";
import { fileFrom } from "@/lib/client/upload";
import { mb } from "@/lib/media-types";
import { brollCut } from "@/lib/broll-mode";
import { workflowDef, type InputDef } from "@/lib/registry";
import { referenceThumb } from "@/lib/seeds";
import { findVariantProject, REFERENCE_VIDEOS, type ProjectSummary } from "@/lib/variants";
import type { InputPick } from "@/lib/client/upload";
import type { NewProjectSeed } from "./NewProjectDialog";
import { DropSurface, InlineError, RecentStrip, UploadProgress, svgAccept, takesSvg, useRecent, useUploader } from "./InputDrop";

type Ref = Manifest["brief"]["references"][number];

/** Pixel size of a reference: upload metadata, a registry fixture, or "W:H" / "WxH" in its description. */
export function refSize(workflow: Workflow, ref: Ref): { w: number; h: number } | null {
  if (ref.media?.width && ref.media.height) return { w: ref.media.width, h: ref.media.height };
  for (const d of workflowDef(workflow).inputs) {
    const f = d.fixtures?.find((x) => x.url === ref.url);
    if (f) return { w: f.width, h: f.height };
  }
  const m = ref.description?.match(/(\d+)\s*[:x×]\s*(\d+)/);
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

const isVideoUrl = (u: string) => /\.(mp4|mov|webm)$/i.test(u);

/** Reference id a pick would get in a project (uploads are content-addressed). */
const pickRefId = (p: InputPick) => (p.kind === "upload" ? `upload-${p.meta.id.slice(0, 16)}` : p.fixture.id);

/** Setup-tab cards for every input the workflow declares (lib/registry.ts `inputs`). */
export function InputCards({
  manifest: m,
  projects,
  disabled,
  onOpenProject,
  onStartNew,
  onSetInput,
}: {
  manifest: Manifest;
  projects: ProjectSummary[];
  disabled: boolean;
  onOpenProject: (id: string) => void;
  onStartNew: (s: Partial<NewProjectSeed>) => void;
  onSetInput: (key: string, p: InputPick | null) => void;
}) {
  return (
    <>
      {workflowDef(m.workflow).inputs.map((def) =>
        def.role === "drives" ? (
          <DrivingCard key={def.key} m={m} def={def} projects={projects} disabled={disabled} onOpenProject={onOpenProject} onStartNew={onStartNew} />
        ) : (
          <ComparisonCard key={def.key} m={m} def={def} disabled={disabled} onSetInput={onSetInput} />
        ),
      )}
    </>
  );
}

function RefTile({ m, ref, size, fallbackLabel, tag }: { m: Manifest; ref?: Ref; size: { w: number; h: number } | null; fallbackLabel?: string; tag?: string }) {
  const src = ref ? referenceThumb(ref, m.id) : undefined;
  const video = ref && !ref.media?.thumb && isVideoUrl(ref.url);
  const meta = [size ? `${size.w}×${size.h}` : null, ref?.media?.bytes ? mb(ref.media.bytes) : null, ref?.media?.duration_s ? `${Math.round(ref.media.duration_s)} s` : null, tag].filter(Boolean).join(" · ");
  return (
    <div className="picked compact">
      <div className="picked-media" style={{ aspectRatio: size ? `${size.w} / ${size.h}` : "4 / 5" }}>
        {src && (video ? <video src={src} muted preload="metadata" /> : /* eslint-disable-next-line @next/next/no-img-element */ <img src={src} alt="" />)}
      </div>
      <div className="picked-text">
        <b title={ref?.description ?? fallbackLabel}>{(ref?.description ?? fallbackLabel ?? "").split(",")[0]}</b>
        <span className="muted">{meta}</span>
        <span className="picked-hint">Drop, browse or paste a new one</span>
      </div>
    </div>
  );
}

/**
 * The input the pipeline is built from (Static → Motion's reference static). Replacing it starts a NEW project
 * (the New project dialog opens with the file already uploading); this project's paid assets are never touched.
 * Recent: previously uploaded and sample statics; one that already has a project opens it.
 */
function DrivingCard({ m, def, projects, disabled, onOpenProject, onStartNew }: { m: Manifest; def: InputDef; projects: ProjectSummary[]; disabled: boolean; onOpenProject: (id: string) => void; onStartNew: (s: Partial<NewProjectSeed>) => void }) {
  const p = m.params as Record<string, unknown>;
  // Older B-roll projects carry their reference as a comparison input (no driving param): show that one.
  const ref = m.brief.references.find((r) => r.id === p[def.param ?? ""]) ?? (p[def.param ?? ""] ? undefined : m.brief.references.find((r) => r.role === "comparison_reference"));
  const recent = useRecent(m.workflow, def);
  const groupKey = workflowDef(m.workflow).groups[0]?.key;
  const projectFor = (pick: InputPick) => {
    const want = { [def.param ?? "source_reference_id"]: pickRefId(pick) };
    return (groupKey && findVariantProject(projects, m.workflow, { ...want, [groupKey]: p[groupKey] as string })) ?? findVariantProject(projects, m.workflow, want);
  };
  const newWith = (file: File) => onStartNew({ workflow: m.workflow, file: { key: def.key, file } });
  // Sample-cut B-roll project: whatever video sits here is shown for comparison only and never drives the cut.
  const sample = brollCut(m)?.mode === "sample";
  return (
    <div className="field">
      <div className="input-head">
        <span className="label">{def.label}</span>
      </div>
      <DropSurface def={def} onFile={newWith} disabled={disabled} label={`Upload a new ${def.label.toLowerCase()} (starts a new project)`} className="has-pick" accept={takesSvg(m.workflow, def) ? svgAccept(def) : undefined}>
        <RefTile m={m} ref={ref} size={ref ? refSize(m.workflow, ref) : null} tag={sample && ref ? "comparison only, not used" : undefined} />
      </DropSurface>
      <PasteToNew active={!disabled} onFile={newWith} />
      {recent.items.length > 0 && (
        <div className="recent-wrap">
          <span className="hint">Recent</span>
          <RecentStrip
            items={recent.items}
            selected={recent.items.find((x) => pickRefId(x) === ref?.id)}
            note={(x) => (pickRefId(x) === ref?.id ? undefined : projectFor(x) ? undefined : "new")}
            disabled={disabled}
            max={8}
            onPick={(x) => {
              if (pickRefId(x) === ref?.id) return;
              const hit = projectFor(x);
              if (hit) onOpenProject(hit.id);
              else onStartNew({ workflow: m.workflow, inputs: { [def.key]: x } });
            }}
          />
        </div>
      )}
      <span className="hint">
        {sample
          ? "This project is the built-in sample ad: it does not follow a video. Drop your video here to start a project whose shots are re-imagined from it."
          : `A new ${def.label.toLowerCase()} starts a new project; this one keeps its assets.`}
      </span>
    </div>
  );
}

/**
 * ⌘V anywhere on the Setup tab (outside text fields, no dialog open) starts a new project from the pasted file;
 * the dialog's uploader validates it.
 */
function PasteToNew({ active, onFile }: { active: boolean; onFile: (f: File) => void }) {
  usePaste(active, onFile);
  return null;
}

function usePaste(active: boolean, onFile: (f: File) => void) {
  const cb = useRef(onFile);
  cb.current = onFile;
  useEffect(() => {
    if (!active) return;
    const onPaste = (e: ClipboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (document.querySelector(".modal-back")) return; // a dialog owns paste while open
      const f = fileFrom(e.clipboardData);
      if (!f) return;
      e.preventDefault();
      cb.current(f);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [active]);
}

/** Comparison-only reference (B-roll / UGC): replaced in place, regenerates nothing. */
function ComparisonCard({ m, def, disabled, onSetInput }: { m: Manifest; def: InputDef; disabled: boolean; onSetInput: (key: string, p: InputPick | null) => void }) {
  const own = m.brief.references.find((r) => r.role === def.referenceRole);
  const fallback = m.brief.references.find((r) => isVideoUrl(r.url));
  const sample = REFERENCE_VIDEOS[m.workflow];
  const shown = own ?? fallback;
  const recent = useRecent(m.workflow, def);
  const up = useUploader(
    m.workflow,
    def,
    (meta) => {
      onSetInput(def.key, { kind: "upload", meta });
      void recent.reload();
    },
    false,
  );
  const size = shown ? refSize(m.workflow, shown) : sample ? { w: Math.round(sample.ratio * 1000), h: 1000 } : null;
  return (
    <div className="field">
      <div className="input-head">
        <span className="label">{def.label}</span>
        <span className="chip ghost">Optional</span>
        {own && (
          <button className="btn btn-ghost btn-sm input-clear" onClick={() => onSetInput(def.key, null)} disabled={disabled}>
            Remove
          </button>
        )}
      </div>
      <DropSurface def={def} onFile={up.start} disabled={disabled || !!up.busy} label={`Upload ${def.label.toLowerCase()} for comparison`} className="has-pick">
        {up.busy ? (
          <UploadProgress name={up.busy.name} progress={up.busy.progress} onCancel={up.cancel} />
        ) : (
          <RefTile m={m} ref={shown} size={size} fallbackLabel={sample?.sub} tag={own ? "yours" : "sample"} />
        )}
      </DropSurface>
      {up.error && <InlineError text={up.error} onDismiss={() => up.setError(null)} />}
      {recent.items.length > 1 && (
        <div className="recent-wrap">
          <span className="hint">Recent</span>
          <RecentStrip items={recent.items} selected={recent.items.find((x) => own && pickRefId(x) === own.id)} disabled={disabled} max={8} onPick={(x) => onSetInput(def.key, x)} />
        </div>
      )}
      <span className="hint">{def.hint}</span>
    </div>
  );
}
