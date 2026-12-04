"use client";
/**
 * WYSIWYG editor for a project's design doc (ported from Ad Maker's DesignEditor; Electron IPC → fetch, Zustand →
 * React state, ui/kit → the studio's own classes). Every output size (9:16 / 4:5 / 1:1) is auto-laid-out from the
 * master and can be edited on its own: the size chips switch the canvas to that size's live preview, and direct /
 * prompt edits land in that size only (its overrides) unless "All sizes" is on. The canvas:
 * click selects, drag / handles move and resize (editor-math, snapping), double-click retypes text in place or
 * opens the asset picker for media, the marquee tool (M) selects a region, and any selection takes a prompt that is
 * routed to design ops / image edit / masked plate edit / regenerate (PromptBar → /design/edit).
 *
 * Every direct edit is ONE PATCH /design/ops (one history entry); commits run strictly in order. Undo / redo are the
 * server's (/design/undo, /design/redo), so a paid prompt edit undoes in one step too.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Asset, AspectRatio, Manifest } from "@ripple/core/schema";
import {
  DESIGN_SIZES,
  bestEditTime,
  clampBox,
  familyFor,
  layerNames,
  masterSize,
  nudgeBox,
  parentMsg,
  reorderOps,
  resolveSize,
  RIPPLE_SIZES,
  scopeOpsToSize,
  settledAt,
  settledVisible,
  sizeOverriddenLayers,
  type DesignBox,
  type DesignOpInput,
  type DesignSize,
  type PreviewStyle,
} from "@ripple/design";
import { layersInRect, type EditSelection } from "@/lib/design-edit-plan";
import { api } from "@/lib/client/api";
import { AssetPickerDialog } from "./AssetPickerDialog";
import { designApi, type DesignState } from "./editor-api";
import { EditorStage, type StageApi, type StageReport, type Tool } from "./EditorStage";
import { EditorToolbar } from "./EditorToolbar";
import { IcCursor, IcMarquee, IcPause, IcPlay, IcRedo, IcUndo } from "./editor-icons";
import { LayersPanel } from "./LayersPanel";
import { PromptBar } from "./PromptBar";
import "./editor.css";

/** Sizes to offer: the project's aspects in canonical order (each one is auto-laid-out from the master). */
export function editorSizes(m: Manifest): DesignSize[] {
  if (!m.design) return [];
  const want = new Set<string>(m.aspect_ratios as AspectRatio[]);
  const sizes = DESIGN_SIZES.filter((s) => want.has(s));
  return sizes.length ? sizes : [masterSize(m.design)];
}

/** Ripple sizes the project does not carry yet ("Add the other sizes"). */
export function missingSizes(m: Manifest): DesignSize[] {
  return RIPPLE_SIZES.filter((s) => !(m.aspect_ratios as string[]).includes(s));
}

const fmt = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;

type RefState = { status?: string; step?: { n: number; of: number; label: string } };
/** A competitor recreate is still writing this design: the editor is locked and shows where it is. */
export function recreateLock(m: Pick<Manifest, "params">): { message: string; step?: string } | null {
  const ref = (m.params as { reference?: RefState }).reference;
  if (ref?.status !== "analyzing" && ref?.status !== "recreating") return null;
  const step = ref.step ? `Step ${ref.step.n} of ${ref.step.of}: ${ref.step.label}` : ref.status === "analyzing" ? "Reading the ad into layers" : undefined;
  return { message: "Recreating with your brand…", ...(step ? { step } : {}) };
}

/** Overlay over a design that is still being recreated (editing is off until it finishes). */
export function RecreateOverlay({ lock }: { lock: { message: string; step?: string } }) {
  return (
    <div className="ed-lock" role="status" aria-live="polite" data-testid="recreate-overlay">
      <div className="ed-lock-box">
        <span className="spinner" aria-hidden />
        <b>{lock.message}</b>
        {lock.step && <span>{lock.step}</span>}
        <small className="muted">Editing is off until it finishes; then the master is rendered and checked (QA).</small>
      </div>
    </div>
  );
}

export function DesignEditor({ manifest: m, onManifest, headExtra }: { manifest: Manifest; onManifest: (m: Manifest) => void; headExtra?: React.ReactNode }) {
  const design = m.design!;
  const lock = recreateLock(m);
  const locked = !!lock;
  const sizes = useMemo(() => editorSizes(m), [m]);
  const [sizePick, setSizePick] = useState<DesignSize>(() => (sizes.includes(masterSize(design)) ? masterSize(design) : (sizes[0] ?? "1:1")));
  const size = sizes.includes(sizePick) ? sizePick : (sizes[0] ?? masterSize(design));
  const [applyAll, setApplyAll] = useState(false);
  const view = useMemo(() => resolveSize(design, size), [design, size]);
  const fam = familyFor(view.base.width, view.base.height);
  const overridden = useMemo(() => Object.fromEntries(sizes.map((s) => [s, sizeOverriddenLayers(design, s)])) as Record<DesignSize, string[]>, [design, sizes]);
  const missing = useMemo(() => missingSizes(m), [m]);
  const [adding, setAdding] = useState(false);
  const names = useMemo(() => layerNames(design.layers), [design.layers]);

  const [tool, setTool] = useState<Tool>("select");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [marquee, setMarquee] = useState<DesignBox | null>(null);
  const [time, setTime] = useState(() => bestEditTime(design));
  const [playing, setPlaying] = useState(false);
  const [pending, setPending] = useState<Record<string, DesignBox>>({});
  const [report, setReport] = useState<StageReport>({ hidden: new Set(), overflow: new Set() });
  const [picker, setPicker] = useState<{ layerId: string; kind: "image" | "video" } | null>(null);
  const [hist, setHist] = useState<{ can_undo: boolean; can_redo: boolean; undo_label?: string; redo_label?: string }>({ can_undo: false, can_redo: false });
  const [saving, setSaving] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const stage = useRef<StageApi>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const src = `/api/projects/${encodeURIComponent(m.id)}/design/preview?size=${encodeURIComponent(size)}&v=${encodeURIComponent(m.updated_at)}`;
  const selected = useMemo(() => view.layers.find((l) => l.id === selectedId) ?? null, [view, selectedId]);
  const caught = useMemo(() => (marquee ? layersInRect(view.layers, marquee, report.hidden) : []), [marquee, view.layers, report.hidden]);

  useEffect(() => {
    designApi.state(m.id).then((s) => setHist(s), () => {});
  }, [m.id]);
  // A committed box is in the design once the next manifest arrives.
  useEffect(() => setPending({}), [m.updated_at]);
  useEffect(() => {
    if (selectedId && !design.layers.some((l) => l.id === selectedId)) setSelectedId(null);
  }, [design, selectedId]);

  const take = useCallback(
    (s: DesignState) => {
      onManifest(s.manifest);
      setHist(s);
    },
    [onManifest],
  );

  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const enqueue = useCallback(<T,>(job: () => Promise<T>): Promise<T | null> => {
    if (lockedRef.current) {
      setError("The ad is still being recreated with your brand; edit it when it finishes.");
      return Promise.resolve(null);
    }
    setSaving((n) => n + 1);
    const p = queue.current.then(job).catch((e: Error) => {
      setError(e.message);
      return null;
    });
    queue.current = p.finally(() => setSaving((n) => n - 1));
    return p;
  }, []);

  const commit = useCallback(
    (raw: DesignOpInput[], label: string, box?: { id: string; box: DesignBox }) => {
      if (box) setPending((p) => ({ ...p, [box.id]: box.box }));
      setError(null);
      // Layout edits land in the size on screen (its own overrides), or in every size when "All sizes" is on.
      const ops = scopeOpsToSize(raw, size, applyAll && sizes.length > 1 ? sizes : undefined);
      const scopedLabel = sizes.length > 1 && ops.some((o) => "size" in o && o.size) ? `${label} (${applyAll ? "all sizes" : size})` : label;
      return enqueue(async () => {
        try {
          take(await designApi.ops(m.id, ops, scopedLabel));
        } catch (e) {
          if (box) {
            setPending((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== box.id)));
            stage.current?.post(parentMsg.previewBox(box.id, null));
          }
          throw e;
        }
      });
    },
    [enqueue, m.id, take, size, applyAll, sizes],
  );

  const undo = useCallback(() => enqueue(async () => take(await designApi.undo(m.id))), [enqueue, m.id, take]);
  const redo = useCallback(() => enqueue(async () => take(await designApi.redo(m.id))), [enqueue, m.id, take]);

  const select = useCallback(
    (id: string | null) => {
      setSelectedId(id);
      if (id) setMarquee(null);
      if (!id) return;
      // Picking a layer while the ad plays pauses it (Ad Maker behaviour): edits always apply to the layer's settled
      // (static) state, so a layer that is mid-entrance or off screen jumps to where it has settled.
      if (playing) setPlaying(false);
      const layer = design.layers.find((l) => l.id === id);
      if (layer && !settledVisible(layer, time, design.duration)) setTime(Math.round(settledAt(layer, design.duration) * 30) / 30);
    },
    [design, playing, time],
  );

  const startTextEdit = useCallback(
    (id: string) => {
      setPlaying(false);
      select(id);
      setEditingTextId(id);
    },
    [select],
  );

  const onTextResult = useCallback(
    (id: string, text: string | null) => {
      setEditingTextId((cur) => (cur === id ? null : cur));
      const layer = view.layers.find((l) => l.id === id);
      if (layer && text !== null && text !== layer.text) void commit([{ op: "setText", layerId: id, text }], `Edited ${names[id] ?? id} text`);
    },
    [view, commit, names],
  );

  const deleteLayer = useCallback(
    (id: string) => {
      setSelectedId(null);
      void commit([{ op: "removeLayer", layerId: id }], `Deleted ${names[id] ?? id}`);
    },
    [commit, names],
  );

  const commitBox = useCallback(
    (id: string, box: DesignBox, kind: "move" | "resize") => void commit([{ op: "setBox", layerId: id, box, family: fam }], `${kind === "move" ? "Moved" : "Resized"} ${names[id] ?? id}`, { id, box }),
    [commit, names, fam],
  );

  const preview = useCallback((layerId: string, style: PreviewStyle | null) => stage.current?.post(parentMsg.previewStyle(layerId, style)), []);

  // Keyboard: tools, delete, nudge (live, committed after a pause), undo / redo, play, escape.
  const nudge = useRef<{ id: string; box: DesignBox; timer: ReturnType<typeof setTimeout> } | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (picker || editingTextId) return;
      const t = e.target as HTMLElement | null;
      if (t && t.closest("input, select, textarea, [contenteditable], [role='dialog']")) return;
      if (!t?.closest(".ed-card") && t !== document.body) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        void (e.shiftKey ? redo() : undo());
        return;
      }
      if (mod) return;
      if (e.key === "Escape") {
        if (marquee) setMarquee(null);
        else setSelectedId(null);
        return;
      }
      if (e.key === "m" || e.key === "M") return setTool((x) => (x === "marquee" ? "select" : "marquee"));
      if (e.key === "v" || e.key === "V") return setTool("select");
      if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => !p);
        return;
      }
      if (selected && (e.key === "Delete" || e.key === "Backspace")) {
        e.preventDefault();
        deleteLayer(selected.id);
        return;
      }
      if (selected && e.key === "Enter" && selected.kind === "text") {
        e.preventDefault();
        startTextEdit(selected.id);
        return;
      }
      if (selected && e.key.startsWith("Arrow")) {
        const from = nudge.current?.id === selected.id ? nudge.current.box : (pending[selected.id] ?? selected.box);
        const next = nudgeBox(from, e.key, e.shiftKey, view.base);
        if (!next) return;
        e.preventDefault();
        const box = clampBox(next, 0.1);
        if (nudge.current) clearTimeout(nudge.current.timer);
        stage.current?.post(parentMsg.previewBox(selected.id, box));
        setPending((p) => ({ ...p, [selected.id]: box }));
        const id = selected.id;
        nudge.current = {
          id,
          box,
          timer: setTimeout(() => {
            nudge.current = null;
            void commit([{ op: "setBox", layerId: id, box, family: fam }], `Moved ${names[id] ?? id}`, { id, box });
          }, 450),
        };
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picker, editingTextId, selected, pending, marquee, view.base, fam, undo, redo, deleteLayer, startTextEdit, commit, names]);

  const onPick = useCallback(
    (a: Asset) => {
      const p = picker;
      setPicker(null);
      if (!p) return;
      const layer = design.layers.find((l) => l.id === p.layerId);
      if (layer?.src?.revisionId === a.id) return;
      void commit([{ op: "replaceSrc", layerId: p.layerId, revisionId: a.id }], `Replaced ${names[p.layerId] ?? "image"}`);
    },
    [picker, design, commit, names],
  );

  const sizeSel = { size, ...(applyAll && sizes.length > 1 ? { allSizes: sizes } : {}) };
  const selection: EditSelection | null = marquee
    ? { rect: { x: round(marquee.x), y: round(marquee.y), w: round(marquee.w), h: round(marquee.h) }, family: fam, t: Math.round(time * 100) / 100, ...sizeSel }
    : selectedId
      ? { layerIds: [selectedId], family: fam, ...sizeSel }
      : null;
  const target = marquee ? `Region · ${caught.length} layer${caught.length === 1 ? "" : "s"}` : selectedId ? (names[selectedId] ?? selectedId) : "";
  const placeholder = marquee
    ? "What should change in this region? e.g. “add a potted plant”"
    : selected?.kind === "text"
      ? "e.g. “make it bolder and white”"
      : selected?.role === "logo"
        ? "e.g. “make the logo crisper”"
        : "What should change? e.g. “make it brighter”";

  const refresh = useCallback(
    (s?: DesignState) => {
      if (s) return take(s);
      designApi.state(m.id).then(take, () => {});
    },
    [m.id, take],
  );

  // The editor's "overflows" flags count in the master gate (a high QA issue) for the design as it is.
  const overflowKey = `${size}|${[...report.overflow].sort().join(",")}`;
  const sentOverflow = useRef<string | null>(null);
  useEffect(() => {
    if (locked) return;
    const key = `${m.id}|${m.updated_at}|${overflowKey}`;
    if (sentOverflow.current === key) return;
    const t = setTimeout(() => {
      sentOverflow.current = key;
      const [sz, ids] = overflowKey.split("|");
      api.reportOverflow(m.id, sz!, ids ? ids.split(",") : []).catch(() => {});
    }, 1200);
    return () => clearTimeout(t);
  }, [m.id, m.updated_at, overflowKey, locked]);

  const sub = `${size} · ${view.base.width}×${view.base.height} · ${design.layers.length} layers${saving > 0 ? " · saving…" : ""}`;
  const ownHere = overridden[size] ?? [];
  const selectedOwn = !!selectedId && ownHere.includes(selectedId);
  const addSizes = async () => {
    setAdding(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(m.id)}/design/sizes`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error?.message ?? `${res.status}`);
      onManifest(body.manifest as Manifest);
    } catch (e) {
      setError(`Couldn't add the other sizes: ${(e as Error).message}`);
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className={`card stage-card ed-card${locked ? " ed-locked" : ""}`} data-testid="design-editor" aria-busy={locked || undefined}>
      {lock && <RecreateOverlay lock={lock} />}
      <div className="card-head">
        <h3>
          Editor
          <span className="sub">{sub}</span>
        </h3>
        <div className="row">
          <div className="seg ed-sizes" role="group" aria-label="Size" data-testid="size-chips">
            {sizes.map((s) => (
              <button
                key={s}
                aria-pressed={s === size}
                onClick={() => (setSizePick(s), setMarquee(null))}
                title={overridden[s]?.length ? `${s}: ${overridden[s]!.length} layer${overridden[s]!.length === 1 ? "" : "s"} edited for this size` : `${s}: automatic layout`}
                data-testid={`size-${s}`}
              >
                {s}
                {overridden[s]?.length ? <span className="ed-size-dot" aria-label="has its own edits" /> : null}
              </button>
            ))}
          </div>
          {missing.length > 0 && (
            <button className="btn btn-sm" onClick={() => void addSizes()} disabled={adding} title={`Lay this ad out for ${missing.join(", ")} too (automatic; edit each size afterwards)`} data-testid="add-sizes">
              {adding ? "Adding…" : "Add the other sizes"}
            </button>
          )}
          <div className="seg" role="group" aria-label="Tool">
            <button aria-pressed={tool === "select"} title="Select and move (V)" onClick={() => setTool("select")} style={{ padding: "4px 8px" }}>
              <IcCursor />
            </button>
            <button aria-pressed={tool === "marquee"} title="Marquee a region (M)" onClick={() => setTool("marquee")} style={{ padding: "4px 8px" }} data-testid="tool-marquee">
              <IcMarquee />
            </button>
          </div>
          <div className="seg" role="group" aria-label="History">
            <button disabled={!hist.can_undo} title={hist.undo_label ? `Undo: ${hist.undo_label} (⌘Z)` : "Undo (⌘Z)"} onClick={() => void undo()} style={{ padding: "4px 8px" }} data-testid="undo">
              <IcUndo />
            </button>
            <button disabled={!hist.can_redo} title={hist.redo_label ? `Redo: ${hist.redo_label} (⇧⌘Z)` : "Redo (⇧⌘Z)"} onClick={() => void redo()} style={{ padding: "4px 8px" }}>
              <IcRedo />
            </button>
          </div>
          {headExtra}
        </div>
      </div>
      {sizes.length > 1 && (
        <div className="ed-sizebar" data-testid="size-bar">
          <label className="ed-allsizes" title="Off: edits change only the size on screen. On: moves, text and style go to every size.">
            <input type="checkbox" checked={applyAll} onChange={(e) => setApplyAll(e.target.checked)} data-testid="apply-all-sizes" />
            Apply to all sizes
          </label>
          <span className="muted">
            {applyAll ? "Edits go to every size." : ownHere.length ? `${size} has its own edits (${ownHere.map((id) => names[id] ?? id).join(", ")}).` : `${size} follows the automatic layout. Edits here change only ${size}.`}
          </span>
          {selectedOwn && (
            <button className="btn btn-sm btn-ghost" onClick={() => void commit([{ op: "resetSize", size, layerId: selectedId! }], `Reset ${names[selectedId!] ?? selectedId} in ${size}`)} data-testid="reset-layer-size">
              Reset {names[selectedId!] ?? "layer"} in {size}
            </button>
          )}
          {ownHere.length > 0 && (
            <button className="btn btn-sm btn-ghost" onClick={() => void commit([{ op: "resetSize", size }], `Reset ${size} to auto layout`)} data-testid="reset-size">
              Reset {size} to auto layout
            </button>
          )}
        </div>
      )}
      <EditorToolbar
        design={design}
        layer={marquee ? null : selected}
        name={selected ? (names[selected.id] ?? selected.id) : ""}
        frame={view.base}
        hint={tool === "marquee" ? "Drag over the canvas to select a region, then say what should change there · Esc clears" : "Double-click any text or image to edit · click to select, drag to move · M for marquee"}
        onCommit={(ops, label) => void commit(ops, label)}
        onPreview={preview}
        onReplaceMedia={(id) => {
          const l = design.layers.find((x) => x.id === id);
          if (l && (l.kind === "image" || l.kind === "video")) setPicker({ layerId: id, kind: l.kind });
        }}
        onReorder={(dir) => {
          if (!selected) return;
          const ops = reorderOps(design.layers, selected.id, dir);
          if (ops.length) void commit(ops, `${names[selected.id]} ${dir === "forward" ? "brought forward" : "sent backward"}`);
        }}
        onDelete={() => selected && deleteLayer(selected.id)}
      />
      <div className="ed-body">
        <LayersPanel design={view} names={names} selectedId={selectedId} caught={caught} overflow={report.overflow} onSelect={select} onCommit={(ops, label) => void commit(ops, label)} />
        <div className="ed-main">
          <div
            className="ed-canvas"
            onPointerDown={(e) => {
              if (e.target === e.currentTarget) {
                setSelectedId(null);
                setMarquee(null);
              }
            }}
          >
            <EditorStage
              ref={stage}
              src={src}
              view={view}
              tool={tool}
              time={time}
              playing={playing}
              selectedId={selectedId}
              editingTextId={editingTextId}
              marquee={marquee}
              caught={caught}
              pendingBoxes={pending}
              names={names}
              onSelect={select}
              onCommitBox={commitBox}
              onStartTextEdit={startTextEdit}
              onTextResult={onTextResult}
              onActivateMedia={(id) => {
                const l = design.layers.find((x) => x.id === id);
                if (l && (l.kind === "image" || l.kind === "video")) setPicker({ layerId: id, kind: l.kind });
              }}
              onMarquee={(r) => {
                setMarquee(r);
                if (r) setSelectedId(null);
              }}
              onTime={(t, isPlaying) => {
                setTime(Math.min(t, design.duration));
                if (!isPlaying) setPlaying(false);
              }}
              onReport={setReport}
            />
            {editingTextId && <p className="ed-typing">Typing · Enter saves · Shift+Enter new line · Esc cancels</p>}
          </div>
          {error && (
            <div className="notice err ed-prompt-msg" role="alert">
              {error}
            </div>
          )}
          {selection ? (
            <PromptBar
              projectId={m.id}
              selection={selection}
              target={target}
              placeholder={placeholder}
              onApplied={refresh}
              onClear={() => {
                setSelectedId(null);
                setMarquee(null);
              }}
            />
          ) : (
            <div className="ed-prompt-hint muted">Select a layer or marquee a region, then describe the change. Layout edits are free; image and video edits show their cost before they run.</div>
          )}
        </div>
      </div>
      {design.duration > 0 && (
      <div className="ed-transport" data-testid="editor-transport">
        <button className="btn btn-sm btn-ghost" aria-label={playing ? "Pause" : "Play"} onClick={() => setPlaying((p) => !p)} data-testid="play">
          {playing ? <IcPause /> : <IcPlay />}
        </button>
        <input
          type="range"
          className="ed-scrub"
          min={0}
          max={design.duration}
          step={1 / design.fps}
          value={Math.min(time, design.duration)}
          onChange={(e) => {
            setPlaying(false);
            setTime(Number(e.target.value));
          }}
          aria-label="Time"
        />
        <span className="muted num ed-time">
          {fmt(time)} / {fmt(design.duration)}
        </span>
      </div>
      )}
      {picker && (
        <AssetPickerDialog
          projectId={m.id}
          assets={m.assets}
          kind={picker.kind}
          current={design.layers.find((l) => l.id === picker.layerId)?.src?.revisionId}
          title={`Replace ${names[picker.layerId] ?? "media"}`}
          onPick={onPick}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}

const round = (n: number) => Math.round(n * 100) / 100;
