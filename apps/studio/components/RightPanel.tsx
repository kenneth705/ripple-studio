"use client";
import { useMemo, useState } from "react";
import type { Manifest, ProgressEvent, RenderRecord } from "@ripple/core/schema";
import { qaBadge } from "@ripple/core/qa";
import type { RunState } from "@/lib/client/useProject";
import { cleanLogLine, friendlyError, hhmmss, secs, timeAgo, usd } from "@/lib/client/format";
import { STAGE_LABELS, browserUrl } from "@/lib/seeds";
import { joinDot, variantLabel } from "@/lib/variants";
import { IconDownload } from "./icons";

const AGENT_NOTE = "Rendered with Hyperframes in the fal Agent sandbox";
const HYPERFRAMES_NOTE = "Rendered with Hyperframes";

/** Render chip copy from RenderRecord.backend (records without a backend field rendered with the Hyperframes CLI). */
export function renderChip(r: Pick<RenderRecord, "backend" | "endpoint_id">): { label: string; title: string } {
  if (r.endpoint_id?.startsWith("mock/")) return { label: "mock render", title: "Placeholder render from the mock pipeline (RIPPLE_BACKEND=mock)" };
  const backend = (r.backend as RenderRecord["backend"] | undefined) ?? "local";
  if (backend === "agent") return { label: "fal Agent render", title: AGENT_NOTE };
  if (backend === "fal") return { label: "fal endpoint", title: "Rendered on the fal Hyperframes endpoint" };
  return { label: "Hyperframes render", title: HYPERFRAMES_NOTE };
}

export function RenderHistory({ manifest: m, pinnedId, onPin }: { manifest: Manifest; pinnedId: string | null; onPin: (r: RenderRecord) => void }) {
  const [showFailed, setShowFailed] = useState(false);
  const all = [...m.renders].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const failed = all.filter((r) => r.status === "failed").length;
  const renders = showFailed ? all : all.filter((r) => r.status !== "failed");
  const anyAgent = renders.some((r) => r.backend === "agent" && r.status === "succeeded");
  return (
    <section>
      {failed > 0 && (
        <div className="filters" style={{ padding: "10px 14px 0", justifyContent: "flex-end" }}>
          <button className="btn btn-ghost btn-sm" aria-pressed={showFailed} onClick={() => setShowFailed((s) => !s)}>
            {showFailed ? "Hide failed" : `Show failed (${failed})`}
          </button>
        </div>
      )}
      {renders.length === 0 ? (
        <p className="muted" style={{ padding: "12px 16px 16px", margin: 0 }}>
          Every render lands here with its variant, render time and a download link.
        </p>
      ) : (
        <div className="render-list">
          {renders.map((r) => (
            <div key={r.id} className="render-item" aria-current={pinnedId === r.id} onClick={() => r.status === "succeeded" && onPin(r)} role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && r.status === "succeeded" && onPin(r)}>
              <div className="render-thumb">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {r.output?.thumbnail.url ? <img src={browserUrl(m.id, r.output.thumbnail.url)} alt="" loading="lazy" /> : <span className="muted">—</span>}
              </div>
              <div className="render-info">
                <div className="top">
                  <span className="row" style={{ gap: 6, minWidth: 0 }}>
                    <b>{r.aspect}</b>
                    <span className="muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{variantLabel(m, r)}</span>
                  </span>
                  {r.status === "succeeded" ? (
                    <span className="row" style={{ gap: 4 }}>
                      {(() => {
                        const b = qaBadge(r.qa);
                        if (!b) return null;
                        const tone = b.tone === "pass" ? "ok" : b.tone === "fail" ? "err" : b.tone === "warn" ? "warn" : "ghost";
                        return (
                          <span className={`chip ${tone}`} title={r.qa?.summary ?? b.label}>
                            {b.label}
                            {r.qa?.fix ? " · fixed" : r.qa?.fixed_by ? " · replaced" : ""}
                          </span>
                        );
                      })()}
                      <span className="chip ghost" title={renderChip(r).title}>
                        {renderChip(r).label}
                      </span>
                    </span>
                  ) : (
                    <span className={`chip ${r.status === "failed" ? "err" : "accent"}`}>{r.status}</span>
                  )}
                </div>
                <div className="meta num">
                  {joinDot(timeAgo(r.created_at), r.output && `${r.output.video.duration.toFixed(1)}s video`, r.latency_ms ? `rendered in ${secs(r.latency_ms)}` : undefined, r.cost_usd ? usd(r.cost_usd) : undefined)}
                </div>
                {r.error && <div className="meta" style={{ color: "var(--err)" }}>{friendlyError(r.error.message, r.error.type)?.slice(0, 160)}</div>}
                {r.status === "succeeded" && r.output && (
                  <div className="actions">
                    <a className="btn btn-sm" href={`${browserUrl(m.id, r.output.video.url)}?download`} download onClick={(e) => e.stopPropagation()}>
                      <IconDownload size={12} /> MP4
                    </a>
                    <a className="btn btn-ghost btn-sm" href={browserUrl(m.id, r.output.thumbnail.url)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                      Poster
                    </a>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {anyAgent && (
        <p className="muted" style={{ padding: "10px 16px 14px", margin: 0, fontSize: 11.5 }}>
          {AGENT_NOTE}.
        </p>
      )}
    </section>
  );
}

type LogLine = { e: ProgressEvent; text: string; n: number };

/** Readable run log: noise dropped, paths and CLI glyphs stripped, repeated lines folded. Collapsed by default. */
export function RunLog({ run }: { run: RunState | null }) {
  const [open, setOpen] = useState(false);
  const lines = useMemo(() => {
    const out: LogLine[] = [];
    for (const e of run?.events ?? []) {
      const text = cleanLogLine(e.error ?? e.message) ?? (e.status === "progress" ? null : e.status);
      if (!text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.text === text && prev.e.stage === e.stage) {
        prev.n++;
        continue;
      }
      out.push({ e, text, n: 1 });
    }
    return out;
  }, [run]);

  return (
    <section style={{ borderTop: "1px solid var(--border)" }}>
      <div className="section" style={{ paddingBottom: open ? 6 : 14, borderBottom: 0 }}>
        <h2 className="section-title" style={{ margin: 0 }}>
          <button className="btn btn-ghost btn-sm" onClick={() => setOpen((o) => !o)} aria-expanded={open} style={{ textTransform: "uppercase", letterSpacing: ".06em", fontSize: 11, padding: 0, height: "auto", color: "var(--muted)" }}>
            {open ? "▾" : "▸"} Run log
          </button>
          {run && (
            <span className={`chip ${run.status === "running" ? "accent" : run.status === "succeeded" ? "ok" : "err"}`} style={{ textTransform: "none", letterSpacing: 0 }}>
              {run.status === "running" ? "live" : `last run ${run.status}`}
            </span>
          )}
        </h2>
      </div>
      {open &&
        (lines.length === 0 ? (
          <p className="muted" style={{ padding: "0 16px 16px", margin: 0 }}>
            Live pipeline events stream here.
          </p>
        ) : (
          <div className="log">
            {lines.map(({ e, text, n }, i) => (
              <div key={i} className="log-item">
                <span className={`dot ${e.status}`} />
                <span className="msg">
                  <b>{STAGE_LABELS[e.stage]}</b>
                  {text}
                  {n > 1 && <span className="muted"> ×{n}</span>}
                  {e.cost_usd && !e.cache_hit ? <span className="muted"> · {usd(e.cost_usd)}</span> : null}
                </span>
                <span className="t">{hhmmss(e.ts)}</span>
              </div>
            ))}
            {run?.error && run.status !== "running" && <div className="notice err" style={{ marginTop: 8 }}>{friendlyError(run.error)}</div>}
          </div>
        ))}
    </section>
  );
}
