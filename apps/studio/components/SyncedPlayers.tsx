"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { qaBadge, type RenderQa } from "@ripple/core/qa";
import { clock } from "@/lib/client/format";
import { IconPause, IconPlay, IconRestart } from "./icons";

/**
 * `badge` sits on the frame's corner (e.g. "Mock render"); `tag` is a chip in the caption under the frame, so it never
 * covers the artwork (e.g. "Source"). `reference` videos play in sync but never drive the shared clock.
 */
export type Tile =
  | { kind: "video"; key: string; src: string; poster?: string; ratio: number; title: string; sub?: string; badge?: string; tag?: string; reference?: boolean; qa?: RenderQa }
  | { kind: "image"; key: string; src: string; ratio: number; title: string; sub?: string; badge?: string; tag?: string }
  | { kind: "empty"; key: string; ratio: number; title: string; sub?: string };

/**
 * A row of players with one shared transport: "Play all" plays/pauses every video together,
 * Restart sends all to 0 and plays, and the shared scrubber (or seeking any single video)
 * keeps them in sync. Drift > 120 ms is corrected against the longest video.
 */
export function SyncedPlayers({
  tiles,
  maxHeight = 440,
  fill = false,
}: {
  tiles: Tile[];
  maxHeight?: number;
  /** Size frames to the stage's measured height (the parent must give the stage a bounded height). */
  fill?: boolean;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const vids = useRef<Map<string, HTMLVideoElement>>(new Map());
  const refs = useRef<Set<HTMLVideoElement>>(new Set());
  const internal = useRef(false);
  const [width, setWidth] = useState(800);
  const [floorH, setFloorH] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  const [dur, setDur] = useState(0);
  const [sound, setSound] = useState(false);
  /** Tile whose QA issue list is open. */
  const [qaKey, setQaKey] = useState<string | null>(null);
  const videoCount = tiles.filter((x) => x.kind === "video").length;
  const sig = tiles.map((x) => x.key + ("src" in x ? x.src : "")).join("|");

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      setWidth(e.contentRect.width);
      setFloorH(e.contentRect.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // New set of videos ⇒ reset transport.
  useEffect(() => {
    setPlaying(false);
    setT(0);
    setQaKey((k) => (k && tiles.some((x) => x.key === k) ? k : null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  const all = () => [...vids.current.values()];
  // The clock follows the longest output video; reference videos only follow (unless they are all there is).
  const master = () => {
    const outs = all().filter((v) => !refs.current.has(v));
    return (outs.length ? outs : all()).reduce<HTMLVideoElement | null>((a, v) => (!a || (v.duration || 0) > (a.duration || 0) ? v : a), null);
  };

  const seekAll = useCallback((time: number, except?: HTMLVideoElement) => {
    internal.current = true;
    for (const v of vids.current.values()) {
      if (v === except) continue;
      const target = Math.min(time, Math.max(0, (v.duration || time) - 0.05));
      if (Math.abs(v.currentTime - target) > 0.04) v.currentTime = target;
    }
    setTimeout(() => (internal.current = false), 50);
  }, []);

  const playAll = useCallback(async () => {
    const vs = all();
    const m = master();
    if (m && m.ended) seekAll(0);
    else if (m) seekAll(m.currentTime);
    internal.current = true;
    await Promise.all(vs.map((v) => v.play().catch(() => {})));
    internal.current = false;
    setPlaying(true);
  }, [seekAll]);

  const pauseAll = useCallback(() => {
    internal.current = true;
    all().forEach((v) => v.pause());
    internal.current = false;
    setPlaying(false);
  }, []);

  const restart = useCallback(async () => {
    pauseAll();
    seekAll(0);
    setT(0);
    await playAll();
  }, [pauseAll, seekAll, playAll]);

  const bind = (key: string, reference?: boolean) => (el: HTMLVideoElement | null) => {
    const prev = vids.current.get(key);
    if (prev) refs.current.delete(prev);
    if (el) {
      vids.current.set(key, el);
      if (reference) refs.current.add(el);
    } else vids.current.delete(key);
  };

  const onTime = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    if (v !== master()) return;
    setT(v.currentTime);
    if (!internal.current && playing) {
      for (const o of vids.current.values()) {
        if (o === v || o.ended) continue;
        if (o.currentTime < (o.duration || 0) - 0.1 && Math.abs(o.currentTime - v.currentTime) > 0.12) o.currentTime = Math.min(v.currentTime, o.duration);
      }
    }
  };
  const onMeta = () => setDur(master()?.duration || 0);
  const onSeeked = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    if (internal.current) return;
    seekAll(e.currentTarget.currentTime, e.currentTarget);
  };
  const onEnded = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    if (e.currentTarget !== master()) return;
    // A longer reference keeps running otherwise; stop everything with the output.
    internal.current = true;
    all().forEach((v) => v !== e.currentTarget && v.pause());
    internal.current = false;
    setPlaying(false);
  };

  // Fit all tiles in one row.
  const gap = 16;
  const ratios = tiles.reduce((s, x) => s + x.ratio, 0) || 1;
  // Fill mode: the floor's own height minus its vertical padding and the caption under each frame.
  const byHeight = fill && floorH ? floorH - 24 - 44 : maxHeight;
  const h = Math.max(120, Math.min(maxHeight, byHeight, (width - 24 - gap * (tiles.length - 1)) / ratios));

  let firstVideo = true;
  return (
    <div className={fill ? "synced fill" : "synced"}>
      <div className="stagefloor" ref={wrap}>
        {tiles.map((tile) => {
          const w = Math.round(h * tile.ratio);
          const isFirst = tile.kind === "video" && !tile.reference && firstVideo;
          if (tile.kind === "video" && !tile.reference) firstVideo = false;
          return (
            <div key={tile.key} className="player" style={{ width: w }}>
              <div className={`player-frame ${tile.kind === "image" ? "contain" : ""}`} style={{ height: h }}>
                {tile.kind === "video" && (
                  <video
                    ref={bind(tile.key, tile.reference)}
                    src={tile.src}
                    poster={tile.poster}
                    muted={!(sound && isFirst)}
                    playsInline
                    preload="auto"
                    onTimeUpdate={onTime}
                    onLoadedMetadata={onMeta}
                    onSeeked={onSeeked}
                    onEnded={onEnded}
                    onClick={() => (playing ? pauseAll() : playAll())}
                    style={{ cursor: "pointer" }}
                  />
                )}
                {tile.kind === "image" && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={tile.src} alt={tile.title} />
                )}
                {tile.kind === "empty" && (
                  <div className="empty" style={{ height: "100%", padding: 12 }}>
                    <p style={{ fontSize: 12 }}>Not rendered yet</p>
                  </div>
                )}
                {"badge" in tile && tile.badge && (
                  <div className="badge-corner">
                    <span className="chip">{tile.badge}</span>
                  </div>
                )}
              </div>
              <div className="player-cap">
                <span className="row" style={{ gap: 6, minWidth: 0 }}>
                  <b>{tile.title}</b>
                  {"tag" in tile && tile.tag && <span className="chip ghost">{tile.tag}</span>}
                  {tile.kind === "video" && <QaChip qa={tile.qa} open={qaKey === tile.key} onToggle={() => setQaKey((k) => (k === tile.key ? null : tile.key))} />}
                </span>
                {tile.sub && <span className="muted">{tile.sub}</span>}
              </div>
            </div>
          );
        })}
      </div>
      {videoCount > 0 && (
        <div className="transport">
          <button className="btn btn-primary btn-sm" onClick={() => (playing ? pauseAll() : playAll())} style={{ minWidth: 92 }}>
            {playing ? <IconPause size={12} /> : <IconPlay size={12} />}
            {playing ? "Pause" : videoCount > 1 ? "Play all" : "Play"}
          </button>
          <button className="btn btn-sm icon-btn" onClick={restart} title="Restart all from 0" aria-label="Restart all from 0">
            <IconRestart size={13} />
          </button>
          <input
            className="scrub"
            type="range"
            min={0}
            max={dur || 1}
            step={0.01}
            value={Math.min(t, dur || 1)}
            aria-label="Scrub all"
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              setT(v);
              seekAll(v);
            }}
          />
          <span className="time">
            {clock(t)} / {clock(dur)}
          </span>
          <button className="btn btn-ghost btn-sm" onClick={() => setSound((s) => !s)} aria-pressed={sound} title="Sound plays from the first output video only">
            {sound ? "Sound on" : "Muted"}
          </button>
          {videoCount > 1 && <span className="chip ghost">{videoCount} in sync</span>}
        </div>
      )}
      {(() => {
        const open = tiles.find((x) => x.key === qaKey);
        if (!open || open.kind !== "video" || !open.qa) return null;
        return (
          <QaList
            title={open.title}
            qa={open.qa}
            onSeek={(time) => {
              pauseAll();
              seekAll(time);
              setT(time);
            }}
            onClose={() => setQaKey(null)}
          />
        );
      })()}
    </div>
  );
}

/** QA badge on a player's caption: "QA pass" / "QA: 2 issues"; click opens the issue list under the transport. */
function QaChip({ qa, open, onToggle }: { qa?: RenderQa; open: boolean; onToggle: () => void }) {
  const b = qaBadge(qa);
  if (!b) return null;
  const tone = b.tone === "pass" ? "ok" : b.tone === "fail" ? "err" : b.tone === "warn" ? "warn" : "ghost";
  return (
    <button type="button" className={`chip ${tone} qa-chip`} aria-expanded={open} onClick={onToggle} title={`${b.label}: ${qa?.summary ?? ""}${qa?.fix ? " (auto-fixed)" : ""} — click for details`}>
      {/* Compact on the caption (a 9:16 tile is narrow); the full label is in the tooltip and the list. */}
      {b.tone === "pass" ? "QA ✓" : b.tone === "muted" ? "QA –" : `QA ${qa!.issues.filter((i) => i.severity !== "low").length}`}
      {qa?.fix ? " · fixed" : ""}
    </button>
  );
}

const KIND_LABEL: Record<string, string> = {
  legibility: "Hard to read", overlap: "Overlap", clipped: "Clipped", fit: "Doesn't fit", missing: "Missing", copy: "Copy mismatch", logo: "Logo", cutout: "Cutout", artifact: "Artifact", other: "Other",
};

function QaList({ title, qa, onSeek, onClose }: { title: string; qa: RenderQa; onSeek: (t: number) => void; onClose: () => void }) {
  const issues = [...qa.issues].sort((a, b) => a.t - b.t);
  const meta =
    qa.status === "skipped" ? "skipped" : qa.status === "failed" ? `could not run: ${qa.error ?? "error"}` : `${qa.frames.length} frames watched${qa.model ? ` by ${qa.model}` : ""}${qa.cost_usd ? ` · $${qa.cost_usd.toFixed(3)}` : ""}`;
  return (
    <div className="qa-list" role="region" aria-label={`QA for ${title}`}>
      <div className="qa-head">
        <b>QA · {title}</b>
        <span className="muted">{meta}</span>
        <button className="btn btn-ghost btn-sm" onClick={onClose}>
          Close
        </button>
      </div>
      {qa.summary && <p className="qa-summary">{qa.summary}</p>}
      {qa.fix && <p className="qa-summary">Automatic fix applied: {qa.fix.applied}. This render replaced one that failed QA.</p>}
      {issues.length === 0 ? (
        <p className="muted qa-summary">No issues found.</p>
      ) : (
        <ul>
          {issues.map((i, n) => (
            <li key={n} data-sev={i.severity}>
              <button className="qa-t num" onClick={() => onSeek(i.t)} title="Jump the players to this moment">
                {i.t.toFixed(1)}
                {i.t_end !== undefined && i.t_end > i.t ? `–${i.t_end.toFixed(1)}` : ""}s
              </button>
              <span className={`chip ${i.severity === "high" ? "err" : i.severity === "medium" ? "warn" : "ghost"}`}>{i.severity}</span>
              <span className="qa-what">
                <b>{i.element}</b> · {KIND_LABEL[i.kind] ?? i.kind}
                {i.note ? <span className="muted"> — {i.note}</span> : null}
                {i.source === "contrast" || i.source === "layout" ? <span className="muted"> (measured)</span> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
