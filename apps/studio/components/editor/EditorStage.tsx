"use client";
/**
 * The editor canvas (ported from Ad Maker's EditorStage): the compiled HyperFrames preview of the design in a
 * sandboxed iframe, scaled to fit, with a React overlay for selection, move / resize handles, snapping guides, hover
 * outlines and the marquee tool.
 *
 * - Geometry comes from the design itself (boxes are frame percent of the family's frame), so the overlay never waits
 *   on the frame; the bridge reports which layers are on screen at the current time, text overflow, and inline-text
 *   results.
 * - Each commit changes the frame URL. Frames are double-buffered: the previous frame stays visible (with the live
 *   preview applied) until the new one has loaded, seeked and laid out, so an edit never flashes.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  HANDLES,
  boxToScreen,
  clampBox,
  hitTest,
  moveBox,
  parseBridgeMessage,
  parentMsg,
  resizeBox,
  sameBox,
  screenToPct,
  snapBox,
  snapTargets,
  type BridgeLayerRect,
  type CampaignDesign,
  type DesignBox,
  type DesignLayer,
  type Guide,
  type Handle,
  type ParentMessage,
} from "@ripple/design";
import { control } from "./editor-api";

export interface StageApi {
  post: (msg: ParentMessage | Record<string, unknown>) => void;
}
export interface StageReport {
  hidden: Set<string>;
  overflow: Set<string>;
}
export type Tool = "select" | "marquee";

interface Slot {
  key: string;
  src: string;
  ready: boolean;
  seeked: boolean;
}
interface Drag {
  kind: "move" | "resize";
  id: string;
  handle: Handle | null;
  startBox: DesignBox;
  sx: number;
  sy: number;
  moved: boolean;
  box: DesignBox;
}

export interface EditorStageProps {
  src: string;
  /** The design resolved to the family being edited (frame + boxes of that format). */
  view: CampaignDesign;
  tool: Tool;
  time: number;
  playing: boolean;
  selectedId: string | null;
  editingTextId: string | null;
  marquee: DesignBox | null;
  /** Layers a marquee caught (dashed outlines). */
  caught: readonly string[];
  pendingBoxes: Readonly<Record<string, DesignBox>>;
  names: Readonly<Record<string, string>>;
  onSelect: (id: string | null) => void;
  onCommitBox: (id: string, box: DesignBox, kind: "move" | "resize") => void;
  onStartTextEdit: (id: string) => void;
  onTextResult: (id: string, text: string | null) => void;
  onActivateMedia: (id: string) => void;
  onMarquee: (rect: DesignBox | null) => void;
  onTime: (t: number, playing: boolean) => void;
  onReport: (report: StageReport) => void;
}

function handleStyle(h: Handle): React.CSSProperties {
  const x = h.includes("w") ? "0%" : h.includes("e") ? "100%" : "50%";
  const y = h.includes("n") ? "0%" : h.includes("s") ? "100%" : "50%";
  return { left: x, top: y };
}

export const EditorStage = forwardRef<StageApi, EditorStageProps>(function EditorStage(props, ref) {
  const { src, view, tool, time, playing, selectedId, editingTextId, marquee, caught, pendingBoxes, names } = props;
  const frame = view.base;
  const boxRef = useRef<HTMLDivElement>(null);
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const [scale, setScale] = useState(0);
  const [slots, setSlots] = useState<Slot[]>(() => [{ key: src, src, ready: false, seeked: false }]);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [band, setBand] = useState<{ sx: number; sy: number; box: DesignBox } | null>(null);
  const [guides, setGuides] = useState<Guide[]>([]);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [report, setReport] = useState<BridgeLayerRect[] | null>(null);
  const cb = useRef(props);
  cb.current = props;
  const timeRef = useRef(time);
  timeRef.current = time;

  // New URL → a new buffered frame on top of the current one.
  useEffect(() => {
    setSlots((prev) => (prev.some((s) => s.src === src) ? prev : [...prev, { key: src, src, ready: false, seeked: false }]));
  }, [src]);

  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const active = useMemo(() => [...slots].reverse().find((s) => s.ready) ?? null, [slots]);
  const activeRef = useRef(active);
  activeRef.current = active;

  const postTo = useCallback((key: string, msg: unknown) => {
    frames.current.get(key)?.contentWindow?.postMessage(msg, "*");
  }, []);
  const post = useCallback(
    (msg: unknown) => {
      const a = activeRef.current;
      if (a) postTo(a.key, msg);
    },
    [postTo],
  );
  useImperativeHandle(ref, () => ({ post }), [post]);

  const markReady = useCallback(
    (key: string) => {
      setSlots((prev) => {
        const i = prev.findIndex((s) => s.key === key);
        if (i < 0 || prev[i]!.ready) return prev;
        return prev.slice(i).map((s, j) => (j === 0 ? { ...s, ready: true } : s));
      });
      postTo(key, parentMsg.editMode(true));
    },
    [postTo],
  );

  // Fallback: a frame that never reports still replaces the old one.
  useEffect(() => {
    const pending = slots.filter((s) => !s.ready);
    if (!pending.length) return;
    const timer = setTimeout(() => pending.forEach((s) => markReady(s.key)), 3000);
    return () => clearTimeout(timer);
  }, [slots, markReady]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      let key: string | null = null;
      for (const [k, el] of frames.current) if (el.contentWindow && event.source === el.contentWindow) key = k;
      if (!key) return;
      const data = event.data as Record<string, unknown> | null;
      if (data && data.source === "hf-preview") {
        if (data.type === "ready") {
          postTo(key, control.seek(timeRef.current));
          postTo(key, control.pause());
          postTo(key, parentMsg.requestLayout());
          setSlots((prev) => prev.map((s) => (s.key === key ? { ...s, seeked: true } : s)));
        }
        if (data.type === "state" && key === activeRef.current?.key) {
          const fps = Number((data.fps as { numerator?: number } | undefined)?.numerator) || view.fps;
          const f = Number(data.frame);
          if (Number.isFinite(f) && data.isPlaying === true) cb.current.onTime(f / fps, true);
          else if (data.isPlaying === false && cb.current.playing) cb.current.onTime(f / fps, false);
        }
        return;
      }
      const msg = parseBridgeMessage(data);
      if (!msg) return;
      const k = key;
      switch (msg.type) {
        case "layout": {
          const slot = slotsRef.current.find((s) => s.key === k);
          if (slot && !slot.ready && slot.seeked) markReady(k);
          if (k === activeRef.current?.key || !activeRef.current) setReport(msg.layers);
          break;
        }
        case "text-commit":
          cb.current.onTextResult(msg.layerId, msg.text);
          break;
        case "text-cancel":
          cb.current.onTextResult(msg.layerId, null);
          break;
        default:
          break;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [view.fps, postTo, markReady]);

  useEffect(() => {
    if (active) postTo(active.key, parentMsg.requestLayout());
  }, [active, postTo]);

  useEffect(() => {
    const hidden = new Set<string>();
    const overflow = new Set<string>();
    for (const l of report ?? []) {
      if (l.visible === false) hidden.add(l.id);
      if (l.overflow) overflow.add(l.id);
    }
    cb.current.onReport({ hidden, overflow });
  }, [report]);

  // Scrub / play.
  useEffect(() => {
    if (playing) return;
    post(control.seek(time));
    post(control.pause());
    post(parentMsg.requestLayout());
  }, [time, playing, post]);
  useEffect(() => {
    post(playing ? control.play() : control.pause());
    if (!playing) post(parentMsg.requestLayout());
  }, [playing, post]);

  // Inline text editing happens inside the frame.
  useEffect(() => {
    if (!editingTextId || !active) return;
    frames.current.get(active.key)?.focus();
    postTo(active.key, parentMsg.editText(editingTextId));
  }, [editingTextId, active, postTo]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const measure = () => {
      const s = Math.min((box.clientWidth - 8) / frame.width, (box.clientHeight - 8) / frame.height);
      setScale(s > 0 ? s : 0);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [frame.width, frame.height]);

  const hidden = useMemo(() => new Set((report ?? []).filter((l) => l.visible === false).map((l) => l.id)), [report]);
  const layerOf = useCallback((id: string | null): DesignLayer | null => view.layers.find((l) => l.id === id) ?? null, [view]);
  const boxOf = useCallback((l: DesignLayer): DesignBox => (drag && drag.id === l.id && drag.moved ? drag.box : (pendingBoxes[l.id] ?? l.box)), [drag, pendingBoxes]);

  const stageW = frame.width * scale;
  const stageH = frame.height * scale;
  const pointPct = (e: { clientX: number; clientY: number }, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * 100, y: ((e.clientY - r.top) / r.height) * 100 };
  };
  const layersForHit = useMemo(() => view.layers.map((l) => ({ ...l, box: pendingBoxes[l.id] ?? l.box })), [view.layers, pendingBoxes]);

  const beginDrag = (e: ReactPointerEvent<HTMLElement>, id: string, handle: Handle | null) => {
    const layer = layerOf(id);
    if (!layer) return;
    const startBox = pendingBoxes[id] ?? layer.box;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ kind: handle ? "resize" : "move", id, handle, startBox, sx: e.clientX, sy: e.clientY, moved: false, box: startBox });
  };

  const onOverlayDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || editingTextId) return;
    const p = pointPct(e, e.currentTarget);
    if (tool === "marquee") {
      e.currentTarget.setPointerCapture(e.pointerId);
      setBand({ sx: p.x, sy: p.y, box: { x: p.x, y: p.y, w: 0, h: 0 } });
      return;
    }
    const id = hitTest(layersForHit, p, hidden);
    cb.current.onSelect(id);
    if (id) beginDrag(e, id, null);
  };

  const onMove = (e: ReactPointerEvent<HTMLElement>) => {
    const overlay = (e.currentTarget as HTMLElement).closest<HTMLElement>('[data-overlay="true"]');
    if (band && overlay) {
      const p = pointPct(e, overlay);
      const cx = Math.max(0, Math.min(100, p.x));
      const cy = Math.max(0, Math.min(100, p.y));
      setBand({ ...band, box: { x: Math.min(band.sx, cx), y: Math.min(band.sy, cy), w: Math.abs(cx - band.sx), h: Math.abs(cy - band.sy) } });
      return;
    }
    if (!drag) {
      if (overlay && tool === "select") setHoverId(hitTest(layersForHit, pointPct(e, overlay), hidden));
      return;
    }
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 3) return;
    const d = screenToPct(e.clientX - drag.sx, e.clientY - drag.sy, frame, scale);
    const layer = layerOf(drag.id);
    const isMedia = layer?.kind === "image" || layer?.kind === "video";
    const corner = drag.handle !== null && drag.handle.length === 2;
    const keepAspect = drag.handle !== null && (corner ? isMedia !== e.shiftKey : e.shiftKey);
    let box = drag.handle ? resizeBox(drag.startBox, drag.handle, d.dx, d.dy, { frame, keepAspect }) : moveBox(drag.startBox, d.dx, d.dy);
    let g: Guide[] = [];
    if (!e.altKey && !(keepAspect && corner)) {
      const others = view.layers.filter((l) => l.id !== drag.id && l.visible && !hidden.has(l.id)).map((l) => pendingBoxes[l.id] ?? l.box);
      const t = { x: (6 / Math.max(scale, 0.01) / frame.width) * 100, y: (6 / Math.max(scale, 0.01) / frame.height) * 100 };
      const snapped = snapBox(box, snapTargets(others), t, drag.handle);
      box = snapped.box;
      g = snapped.guides;
    }
    box = clampBox(box);
    setGuides(g);
    setDrag({ ...drag, moved: true, box });
    post(parentMsg.previewBox(drag.id, box));
  };

  const onUp = () => {
    if (band) {
      const b = band.box;
      setBand(null);
      cb.current.onMarquee(b.w >= 1 && b.h >= 1 ? b : null);
      return;
    }
    if (!drag) return;
    const d = drag;
    setDrag(null);
    setGuides([]);
    if (d.moved && !sameBox(d.box, d.startBox)) cb.current.onCommitBox(d.id, d.box, d.kind);
  };

  const onDouble = (e: React.MouseEvent<HTMLDivElement>) => {
    if (tool !== "select") return;
    const layer = layerOf(hitTest(layersForHit, pointPct(e, e.currentTarget), hidden));
    if (!layer) return;
    if (layer.kind === "text") cb.current.onStartTextEdit(layer.id);
    else if (layer.kind === "image" || layer.kind === "video") cb.current.onActivateMedia(layer.id);
  };

  const selected = layerOf(selectedId);
  const hover = tool === "select" && hoverId && hoverId !== selectedId ? layerOf(hoverId) : null;
  const chrome = !playing;
  const shownBand = band?.box ?? marquee;

  return (
    <div ref={boxRef} className="ed-stagebox" data-testid="editor-stage-box">
      <div className="ed-stage" style={{ width: stageW, height: stageH, visibility: scale > 0 ? "visible" : "hidden" }} data-testid="editor-stage">
        {slots.map((s) => (
          <iframe
            key={s.key}
            ref={(el) => {
              if (el) frames.current.set(s.key, el);
              else frames.current.delete(s.key);
            }}
            src={s.src}
            title="Design being edited"
            // Same-origin: the frame is our own compiled, validated HTML (no model code) under a strict CSP. A
            // script-only sandbox gets an opaque origin, which the desktop browser pane refuses to load.
            sandbox="allow-scripts allow-same-origin"
            tabIndex={-1}
            className="ed-frame"
            style={{
              width: frame.width,
              height: frame.height,
              transform: `scale(${scale})`,
              pointerEvents: editingTextId && s.key === active?.key ? "auto" : "none",
              visibility: s.ready || (!active && s === slots[slots.length - 1]) ? "visible" : "hidden",
              zIndex: s.ready ? 1 : 0,
            }}
            data-ready={s.ready}
          />
        ))}
        {!active && <div className="ed-loading" aria-hidden />}
        <div
          className={`ed-overlay${tool === "marquee" ? " marquee" : ""}`}
          style={{ pointerEvents: editingTextId ? "none" : undefined }}
          data-overlay="true"
          data-testid="editor-overlay"
          onPointerDown={onOverlayDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onPointerLeave={() => !drag && setHoverId(null)}
          onDoubleClick={onDouble}
        >
          {chrome && hover && !drag && <div className="ed-hover" style={boxToScreen(boxOf(hover), frame, scale)} aria-hidden />}
          {chrome &&
            shownBand &&
            caught.map((id) => {
              const l = layerOf(id);
              return l ? <div key={`c-${id}`} className="ed-caught" style={boxToScreen(boxOf(l), frame, scale)} aria-hidden /> : null;
            })}
          {chrome && selected && !shownBand && (
            <div className={`ed-sel${editingTextId === selected.id ? " typing" : ""}`} style={boxToScreen(boxOf(selected), frame, scale)} data-testid="editor-selection" data-layer-id={selected.id}>
              <span className="ed-sel-tag">{names[selected.id] ?? selected.id}</span>
              {!editingTextId &&
                HANDLES.map((h) => (
                  <span
                    key={h}
                    role="presentation"
                    data-handle={h}
                    className={`ed-handle h-${h}`}
                    style={handleStyle(h)}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      beginDrag(e, selected.id, h);
                    }}
                    onPointerMove={onMove}
                    onPointerUp={onUp}
                  />
                ))}
            </div>
          )}
          {shownBand && (
            <div className="ed-band" style={boxToScreen(shownBand, frame, scale)} data-testid="editor-marquee">
              {!band && <span className="ed-sel-tag">Region · {caught.length} layer{caught.length === 1 ? "" : "s"}</span>}
            </div>
          )}
          {guides.map((g, i) => (
            <div
              key={i}
              className="ed-guide"
              style={g.axis === "x" ? { left: (g.at / 100) * stageW, top: 0, width: 1, height: stageH } : { top: (g.at / 100) * stageH, left: 0, height: 1, width: stageW }}
              aria-hidden
            />
          ))}
        </div>
      </div>
    </div>
  );
});
