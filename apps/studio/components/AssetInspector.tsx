"use client";
import { useMemo, useState } from "react";
import type { Asset, Manifest } from "@ripple/core/schema";
import { projectFileUrl } from "@/lib/seeds";
import { humanRole, secs, shortId, usd } from "@/lib/client/format";
import { canRegenerate } from "@ripple/core/policy";
import { orphanAssetIds } from "@/lib/rules";
import { IconLink, IconRegen } from "./icons";

function status(a: Asset, orphan: boolean): { label: string; tone: string } {
  if (a.status === "superseded") return { label: "Superseded", tone: "" };
  if (orphan) return { label: "Unused", tone: "" };
  if (a.status === "failed") return { label: "Failed", tone: "err" };
  if (a.status === "running" || a.status === "pending") return { label: "Generating", tone: "accent" };
  if (a.invalidated) return { label: "Invalidated", tone: "warn" };
  if (a.cache_hit) return { label: "Cached", tone: "info" };
  if (a.parent_asset_id) return { label: "Regenerated", tone: "accent" };
  return { label: "Generated", tone: "ok" };
}

function promptOf(a: Asset): string {
  const i = a.input as Record<string, unknown>;
  for (const k of ["prompt", "line", "text", "headline"]) if (typeof i[k] === "string" && i[k]) return i[k] as string;
  if (typeof i.logo_asset === "string") return `Brand kit: ${String(i.logo_asset).split("/").pop()}`;
  if (typeof i.image_url === "string") return "Conditioned on an input image";
  return "—";
}

/** Parse an LLM reply (string, maybe fenced) or structured output into an object when possible. */
function structured(a: Asset): unknown {
  let o: unknown = a.output ?? a.input;
  if (o && typeof o === "object" && typeof (o as { output?: unknown }).output === "string") o = (o as { output: string }).output;
  if (typeof o === "string") {
    const t = o.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    try {
      return JSON.parse(t);
    } catch {
      return o;
    }
  }
  return o;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** A few readable lines for a text asset (script, shot list, layer analysis); the JSON stays behind "details". */
function textSummary(a: Asset): string[] {
  const o = structured(a);
  if (typeof o === "string") return [clip(o.replace(/\s+/g, " "), 180)];
  if (Array.isArray(o)) return [`${o.length} items`];
  if (!o || typeof o !== "object") return ["—"];
  const out: string[] = [];
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    const key = k.replace(/_/g, " ");
    if (Array.isArray(v)) {
      const first = v[0] as Record<string, unknown> | string | undefined;
      const sample = typeof first === "string" && !/^https?:\/\//.test(first) ? first : first && typeof first === "object" ? (Object.values(first).find((x) => typeof x === "string" && x.length > 3 && !/^https?:\/\//.test(x)) as string | undefined) : undefined;
      out.push(`${v.length} ${key}${sample ? ` — “${clip(sample, 60)}”` : ""}`);
    } else if (typeof v === "string" && v) out.push(`${key}: ${clip(v, 70)}`);
    else if (typeof v === "number" || typeof v === "boolean") out.push(`${key}: ${v}`);
    if (out.length >= 4) break;
  }
  return out.length ? out : ["—"];
}

function Wave({ seed }: { seed: string }) {
  const bars = useMemo(() => {
    let h = 0;
    for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return Array.from({ length: 40 }, (_, i) => {
      h = (h * 1103515245 + 12345) >>> 0;
      return 18 + ((h >>> 8) % 70) * Math.sin((i / 40) * Math.PI);
    });
  }, [seed]);
  return (
    <div className="wave">
      {bars.map((b, i) => (
        <i key={i} style={{ height: `${Math.max(8, b)}%` }} />
      ))}
    </div>
  );
}

function Media({ m, a }: { m: Manifest; a: Asset }) {
  const src = a.local_path ? projectFileUrl(m.id, a.local_path) : null;
  if (a.kind === "text") {
    return (
      <div className="asset-text asset-summary">
        {textSummary(a).map((l, i) => (
          <div key={i}>{l}</div>
        ))}
      </div>
    );
  }
  if (!src) return <span className="muted">No media</span>;
  if (a.kind === "video") {
    return (
      <video
        src={src}
        muted
        loop
        playsInline
        preload="metadata"
        onMouseEnter={(e) => e.currentTarget.play().catch(() => {})}
        onMouseLeave={(e) => {
          e.currentTarget.pause();
          e.currentTarget.currentTime = 0;
        }}
      />
    );
  }
  if (a.kind === "audio") {
    return (
      <div className="asset-audio">
        <Wave seed={a.id} />
        <audio src={src} controls preload="none" />
      </div>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt={a.role} loading="lazy" />;
}

export function AssetInspector({
  manifest: m,
  running,
  onRegenerate,
  freshIds,
  regenerating,
}: {
  manifest: Manifest;
  running: boolean;
  onRegenerate: (a: Asset) => void;
  freshIds: Set<string>;
  regenerating: string | null;
}) {
  const [history, setHistory] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const orphans = useMemo(() => orphanAssetIds(m), [m]);
  const toggleExpand = (id: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const [filter, setFilter] = useState("all");
  const byId = useMemo(() => new Map(m.assets.map((a) => [a.id, a])), [m.assets]);
  const version = (a: Asset) => {
    let n = 1;
    let cur: Asset | undefined = a;
    while (cur?.parent_asset_id && n < 50) {
      cur = byId.get(cur.parent_asset_id);
      n++;
    }
    return n;
  };
  // Current = not superseded and still used by the current script; unused beats live with the superseded versions.
  const visible = m.assets.filter((a) => history || (a.status !== "superseded" && !orphans.has(a.id)));
  const active = m.assets.filter((a) => a.status !== "superseded" && !orphans.has(a.id));
  const invalidated = active.filter((a) => a.invalidated).length;
  const superseded = m.assets.length - active.length;

  // One dense grid: analysis first, then scene order, then shared assets; newest version first.
  const sceneIdx = new Map(m.scenes.map((s) => [s.id, s]));
  const groupOf = (a: Asset) => (!a.scene_id ? (a.kind === "text" ? "analysis" : "shared") : sceneIdx.has(a.scene_id) ? a.scene_id : orphans.has(a.id) ? "unused" : "shared");
  const rank = (a: Asset) => {
    const g = groupOf(a);
    return g === "analysis" ? -1 : g === "shared" ? 1e3 : g === "unused" ? 2e3 : sceneIdx.get(g)!.index;
  };
  const filters = [
    { id: "all", label: "All" },
    ...(visible.some((a) => groupOf(a) === "analysis") ? [{ id: "analysis", label: "Analysis" }] : []),
    ...[...m.scenes].sort((x, y) => x.index - y.index).map((s) => ({ id: s.id, label: `Scene ${s.index + 1}` })),
    ...(visible.some((a) => groupOf(a) === "shared") ? [{ id: "shared", label: "Shared" }] : []),
  ];
  const active_filter = filters.some((f) => f.id === filter) ? filter : "all";
  const shown = visible
    .filter((a) => active_filter === "all" || groupOf(a) === active_filter)
    .sort((x, y) => rank(x) - rank(y) || x.role.localeCompare(y.role) || Number(x.status === "superseded") - Number(y.status === "superseded") || y.created_at.localeCompare(x.created_at));
  const where = (a: Asset) => {
    const g = groupOf(a);
    if (g === "analysis") return "Analysis";
    if (g === "shared") return "Shared across scenes";
    if (g === "unused") return "Unused · from an earlier, longer script";
    const s = sceneIdx.get(g)!;
    return `Scene ${s.index + 1} · ${s.description}`;
  };

  return (
    <div>
      <div className="filters" style={{ padding: "10px 14px 0", justifyContent: "space-between" }}>
        {m.scenes.length > 0 && visible.length > 0 ? (
          <div className="seg" role="group" aria-label="Filter by scene">
            {filters.map((f) => (
              <button key={f.id} aria-pressed={active_filter === f.id} onClick={() => setFilter(f.id)} style={{ padding: "4px 10px" }}>
                {f.label}
              </button>
            ))}
          </div>
        ) : (
          <span />
        )}
        <span className="row" style={{ gap: 8 }}>
          {invalidated > 0 && <span className="chip warn">{invalidated} regenerate on next run</span>}
          <button className="btn btn-ghost btn-sm" aria-pressed={history} onClick={() => setHistory((h) => !h)} disabled={!superseded}>
            {history ? "Hide superseded / unused" : `Show superseded / unused${superseded ? ` (${superseded})` : ""}`}
          </button>
        </span>
      </div>
      {visible.length === 0 ? (
        <div className="empty">
          <h4>No assets yet</h4>
          <p>Every generated layer, clip, voice and script shows up here with its endpoint, prompt, seed, cost and lineage.</p>
        </div>
      ) : (
            <div className="asset-grid">
              {shown.map((a) => {
                const st = status(a, orphans.has(a.id));
                const prompt = promptOf(a);
                const long = prompt.length > 110;
                const isOpen = expanded.has(a.id);
                const offerRegen = canRegenerate(a, m) && !orphans.has(a.id);
                const v = version(a);
                const parent = a.parent_asset_id ? byId.get(a.parent_asset_id) : undefined;
                const refs = a.references.map((r) => byId.get(r)).filter(Boolean) as Asset[];
                return (
                  <article key={a.id} className={`asset ${a.status === "superseded" || orphans.has(a.id) ? "superseded" : ""} ${a.invalidated && a.status !== "superseded" ? "invalidated" : ""} ${freshIds.has(a.id) ? "fresh" : ""}`}>
                    <div className="asset-media">
                      <Media m={m} a={a} />
                      <div className="chips">
                        <span className={`chip ${st.tone}`}>{st.label}</span>
                        <span className="chip">{a.kind}</span>
                      </div>
                    </div>
                    <div className="asset-body">
                      <div className="asset-title">
                        <b>{humanRole(a.role)}</b>
                        <span className="ver">
                          v{v} · <span className="mono">{shortId(a.id)}</span>
                        </span>
                      </div>
                      <div className="where" title={where(a)}>{where(a)}</div>
                      <div className={`prompt ${isOpen ? "open" : ""}`}>{prompt}</div>
                      {long && (
                        <button className="linkish" onClick={() => toggleExpand(a.id)} aria-expanded={isOpen}>
                          {isOpen ? "Show less" : "Show full prompt"}
                        </button>
                      )}
                      <dl className="kv">
                        <dt>Endpoint</dt>
                        <dd className="mono" title={a.endpoint_id}>
                          {a.endpoint_id}
                        </dd>
                        <dt>Seed</dt>
                        <dd className="mono">{a.seed ?? (typeof a.input._nonce === "number" ? `nonce ${a.input._nonce}` : "—")}</dd>
                        <dt>Cost</dt>
                        <dd className="num">
                          {usd(a.cost_usd)}
                          {a.cache_hit ? " · cache hit" : ""}
                        </dd>
                        <dt>Latency</dt>
                        <dd className="num">{a.cache_hit ? "cached" : a.endpoint_id.startsWith("local:") ? "local" : secs(a.latency_ms)}</dd>
                      </dl>
                      {(parent || refs.length > 0) && (
                        <div className="lineage">
                          <IconLink size={11} />
                          {parent && (
                            <span>
                              from v{v - 1} <code>{shortId(parent.id)}</code>
                            </span>
                          )}
                          {parent && refs.length > 0 && <span>·</span>}
                          {refs.length > 0 && <span>uses {refs.map((r) => humanRole(r.role)).join(", ")}</span>}
                        </div>
                      )}
                      <details>
                        <summary>{a.kind === "text" ? "Details (JSON)" : "Details"}</summary>
                        {a.kind === "text" && <pre>{JSON.stringify(structured(a), null, 2)}</pre>}
                        <pre>{JSON.stringify({ depends_on: a.depends_on, input: a.input, input_hash: a.input_hash.slice(0, 16) + "…" }, null, 2)}</pre>
                      </details>
                      <div className="asset-foot">
                        <span className="muted" style={{ fontSize: 11 }}>
                          {a.media?.duration_s ? `${a.media.duration_s.toFixed(1)}s` : ""}
                        </span>
                        {offerRegen && (
                          <button className="btn btn-sm" onClick={() => onRegenerate(a)} disabled={running} title="New seed, bypasses the cache; dependants refresh, then compose + render">
                            {regenerating === a.id ? <span className="spinner" style={{ width: 10, height: 10 }} /> : <IconRegen size={12} />}
                            Regenerate
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
      )}
      <div style={{ height: 4 }} />
    </div>
  );
}

/** Counts for the collapsed "Assets" header: current assets and how many the next run regenerates. */
export function assetCounts(m: Manifest): { current: number; invalidated: number } {
  const orphans = orphanAssetIds(m);
  const active = m.assets.filter((a) => a.status !== "superseded" && !orphans.has(a.id));
  return { current: active.length, invalidated: active.filter((a) => a.invalidated).length };
}
