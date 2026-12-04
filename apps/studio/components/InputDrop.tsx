"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Workflow } from "@ripple/core/schema";
import { acceptAttr, acceptLabel, mb } from "@/lib/media-types";
import type { FixtureRef, InputDef } from "@/lib/registry";
import { fileFrom, pickIsVideo, pickLabel, pickSize, pickThumb, precheck, uploadFile, type InputPick, type UploadHandle, type UploadMeta } from "@/lib/client/upload";
import { IconAlert, IconUpload, IconX } from "./icons";

/** Rules line under a drop zone, from the input's registry limits. */
export function rulesLine(def: InputDef): string {
  return [acceptLabel(def.accept), `up to ${mb(def.maxBytes)}`, def.minSide ? `${def.minSide} px min` : null].filter(Boolean).join(" · ");
}

const isTyping = () => {
  const el = document.activeElement as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
};

/**
 * Upload state machine shared by every drop target: precheck → streaming upload with progress → picked, or an
 * inline error. Paste (⌘V) works while `pasteActive` and the user isn't typing in a field.
 */
export function useUploader(workflow: Workflow, def: InputDef, onDone: (meta: UploadMeta) => void, pasteActive = false) {
  const [busy, setBusy] = useState<{ name: string; progress: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const handle = useRef<UploadHandle | null>(null);
  const done = useRef(onDone);
  done.current = onDone;

  const start = useCallback(
    (file: File) => {
      setError(null);
      const bad = precheck(file, def);
      if (bad) return setError(bad);
      handle.current?.abort();
      setBusy({ name: file.name, progress: 0 });
      const h = uploadFile(file, workflow, def.key, (p) => setBusy((b) => (b ? { ...b, progress: p } : b)));
      handle.current = h;
      h.promise
        .then((meta) => {
          if (handle.current !== h) return;
          setBusy(null);
          done.current(meta);
        })
        .catch((e: Error) => {
          if (handle.current !== h) return;
          setBusy(null);
          if (e.message !== "Upload cancelled.") setError(e.message);
        });
    },
    [workflow, def],
  );
  const cancel = useCallback(() => {
    handle.current?.abort();
    handle.current = null;
    setBusy(null);
  }, []);

  useEffect(() => {
    if (!pasteActive) return;
    const onPaste = (e: ClipboardEvent) => {
      if (isTyping()) return;
      const f = fileFrom(e.clipboardData);
      if (!f) return;
      e.preventDefault();
      start(f);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [pasteActive, start]);

  useEffect(() => () => handle.current?.abort(), []);
  return { busy, error, setError, start, cancel };
}

/** Drag-and-drop + click-to-browse surface. Children render inside it (empty state, preview...). */
export function DropSurface({
  def,
  onFile,
  disabled,
  className = "",
  children,
  label,
  accept,
}: {
  def: InputDef;
  onFile: (f: File) => void;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
  label: string;
  /** File chooser filter override (default: the input's accepted types). */
  accept?: string;
}) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const depth = useRef(0);
  return (
    <div
      className={`drop ${className}`}
      data-over={over || undefined}
      data-disabled={disabled || undefined}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      onClick={() => !disabled && input.current?.click()}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !disabled && (e.preventDefault(), input.current?.click())}
      onDragEnter={(e) => {
        if (disabled || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        depth.current++;
        setOver(true);
      }}
      onDragOver={(e) => {
        if (disabled || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        if (disabled) return;
        const f = fileFrom(e.dataTransfer);
        if (f) onFile(f);
      }}
    >
      <input
        ref={input}
        type="file"
        hidden
        accept={accept ?? acceptAttr(def.accept)}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) onFile(f);
        }}
      />
      {children}
    </div>
  );
}

export function UploadProgress({ name, progress, onCancel }: { name: string; progress: number; onCancel: () => void }) {
  const pct = Math.round(progress * 100);
  return (
    <div className="upl" onClick={(e) => e.stopPropagation()}>
      <div className="upl-row">
        <span className="upl-name">{name}</span>
        <span className="num muted">{pct < 100 ? `${pct}%` : "Checking…"}</span>
        <button className="btn btn-ghost btn-sm icon-btn" onClick={onCancel} aria-label="Cancel upload" title="Cancel">
          <IconX size={12} />
        </button>
      </div>
      <div className="upl-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`Uploading ${name}`}>
        <span style={{ width: `${Math.max(3, pct)}%` }} data-checking={pct >= 100 || undefined} />
      </div>
    </div>
  );
}

export function InlineError({ text, onDismiss }: { text: string; onDismiss?: () => void }) {
  return (
    <div className="notice err upl-err" role="alert">
      <IconAlert /> <span className="grow">{text}</span>
      {onDismiss && (
        <button className="btn btn-ghost btn-sm icon-btn" onClick={onDismiss} aria-label="Dismiss">
          <IconX size={12} />
        </button>
      )}
    </div>
  );
}

/** Recent uploads that fit this input, plus its fixtures (GET /api/uploads). */
export function useRecent(workflow: Workflow, def: InputDef) {
  const [items, setItems] = useState<InputPick[]>([]);
  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/uploads?workflow=${encodeURIComponent(workflow)}&input=${encodeURIComponent(def.key)}`, { cache: "no-store" });
      const body = (await res.json()) as { uploads?: UploadMeta[]; fixtures?: FixtureRef[] };
      setItems([...(body.uploads ?? []).map((meta) => ({ kind: "upload" as const, meta })), ...(body.fixtures ?? []).map((fixture) => ({ kind: "fixture" as const, fixture }))]);
    } catch {}
  }, [workflow, def.key]);
  useEffect(() => {
    void load();
  }, [load]);
  return { items, reload: load };
}

export const samePick = (a: InputPick | null | undefined, b: InputPick | null | undefined) =>
  !!a && !!b && (a.kind === "upload" && b.kind === "upload" ? a.meta.id === b.meta.id : a.kind === "fixture" && b.kind === "fixture" && a.fixture.id === b.fixture.id);

/** Row of small thumbnails; `note(p)` can tag one (e.g. "open"). */
export function RecentStrip({ items, selected, onPick, note, disabled, max = 8 }: { items: InputPick[]; selected?: InputPick | null; onPick: (p: InputPick) => void; note?: (p: InputPick) => string | undefined; disabled?: boolean; max?: number }) {
  if (!items.length) return null;
  return (
    <div className="recent" role="list">
      {items.slice(0, max).map((p) => {
        const key = p.kind === "upload" ? p.meta.id : `fx-${p.fixture.id}`;
        const sel = samePick(p, selected);
        const { w, h } = pickSize(p);
        const n = note?.(p);
        return (
          <button key={key} role="listitem" className="recent-item" aria-pressed={sel} disabled={disabled} onClick={() => onPick(p)} title={`${pickLabel(p)} · ${w}×${h}${p.kind === "fixture" ? " · sample" : ""}`}>
            {pickIsVideo(p) && p.kind === "fixture" ? (
              <video src={pickThumb(p)} muted preload="metadata" />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={pickThumb(p)} alt="" loading="lazy" />
            )}
            {n && <span className="recent-note">{n}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Picked input preview: thumb, name, size; Replace / Remove. */
export function PickedCard({ pick, onClear, compact }: { pick: InputPick; onClear?: () => void; compact?: boolean }) {
  const { w, h } = pickSize(pick);
  const meta = pick.kind === "upload" ? [`${w}×${h}`, mb(pick.meta.bytes), pick.meta.duration_s ? `${Math.round(pick.meta.duration_s)} s` : null] : [`${w}×${h}`, "sample"];
  return (
    <div className={`picked ${compact ? "compact" : ""}`}>
      <div className="picked-media" style={{ aspectRatio: `${w} / ${h}` }}>
        {pickIsVideo(pick) && pick.kind === "fixture" ? (
          <video src={pickThumb(pick)} muted preload="metadata" />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={pickThumb(pick)} alt="" />
        )}
      </div>
      <div className="picked-text">
        <b title={pickLabel(pick)}>{pickLabel(pick)}</b>
        <span className="muted">{meta.filter(Boolean).join(" · ")}</span>
        <span className="picked-hint">Drop, browse or paste to replace</span>
      </div>
      {onClear && (
        <button
          className="btn btn-ghost btn-sm icon-btn picked-x"
          onClick={(e) => {
            e.stopPropagation();
            onClear();
          }}
          aria-label="Remove"
          title="Remove"
        >
          <IconX size={12} />
        </button>
      )}
    </div>
  );
}

export function EmptyDrop({ def, title }: { def: InputDef; title?: string }) {
  return (
    <div className="drop-empty">
      <span className="drop-icon">
        <IconUpload size={18} />
      </span>
      <b>{title ?? `Drop your ${def.label.toLowerCase()} here`}</b>
      <span className="muted">
        or <u>browse</u> · paste with ⌘V
      </span>
      <span className="drop-rules">{rulesLine(def)}</span>
    </div>
  );
}

/** Static → Motion's static slot also takes a Figma frame exported as SVG (imported as editable layers). */
export const takesSvg = (workflow: Workflow, def: InputDef) => workflow === "static-to-motion" && def.role === "drives";
export const svgAccept = (def: InputDef) => `${acceptAttr(def.accept)},.svg,image/svg+xml`;
