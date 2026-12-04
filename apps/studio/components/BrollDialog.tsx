"use client";
/**
 * "Make B-roll" from the lifecycle strip: the B-roll is made from the ad's MASTER (its still and product picture drive
 * the product shots; what the ad is about is read from it, editable). Pick the market, then either let the B-roll
 * design its own cut from the master ("From the master") or follow ANY previous video's structure (renders of this
 * ad's motion first, other renders, uploads, the seed ads). The price of the first Run is shown before anything is
 * created; creating spends nothing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AdUnderstanding } from "@ripple/core/ad-understanding";
import type { SampleVideo } from "@/lib/broll-samples";
import type { DeriveEstimate } from "@/lib/lifecycle";
import { shownOptions } from "@/lib/registry";
import { usd, clock } from "@/lib/client/format";
import { gated } from "./gate";
import { IconAlert } from "./icons";
import s from "./BrollDialog.module.css";

type Read = { understanding: AdUnderstanding; summary: string; cache_hit: boolean; cost_usd: number; model: { endpoint_id: string; model: string }; mock?: boolean };
type SamplePick = { kind: SampleVideo["kind"]; id: string } | null;

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { cache: "no-store", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body?.error?.message ?? `${res.status} ${res.statusText}`), { type: body?.error?.type as string | undefined });
  return body as T;
}

const list = (v: string) => v.split(/[;\n]/).map((x) => x.trim()).filter(Boolean);

export function BrollDialog({
  projectId,
  master,
  motionIds = [],
  defaultMarket,
  onClose,
  onCreated,
}: {
  projectId: string;
  /** The ad's master: what the B-roll is made from (its understanding is read from it). */
  master?: { id: string; name: string; thumbnail?: string };
  /** This ad's motion projects: their renders are listed first as samples. */
  motionIds?: string[];
  defaultMarket?: string;
  onClose: () => void;
  onCreated: (projectId: string) => void;
}) {
  const readId = master?.id ?? projectId;
  const markets = useMemo(() => shownOptions("localized-broll", "market"), []);
  const [market, setMarket] = useState(defaultMarket ?? "london");
  const [read, setRead] = useState<Read | null>(null);
  const [readPrice, setReadPrice] = useState<number | null>(null);
  const [reading, setReading] = useState(true);
  const [u, setU] = useState<AdUnderstanding | null>(null);
  const [mode, setMode] = useState<"new" | "sample">("new");
  const [samples, setSamples] = useState<SampleVideo[] | null>(null);
  const [pick, setPick] = useState<SamplePick>(null);
  const [estimate, setEstimate] = useState<DeriveEstimate | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const runRead = useCallback(
    async (refresh = false) => {
      setReading(true);
      setError(null);
      try {
        const r = await getJson<Read>(`/api/projects/${readId}/understanding`, { method: "POST", body: JSON.stringify(refresh ? { refresh: true } : {}) });
        setRead(r);
        setU(r.understanding);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setReading(false);
      }
    },
    [readId],
  );

  useEffect(() => {
    getJson<{ estimate_usd: number }>(`/api/projects/${readId}/understanding`).then((r) => setReadPrice(r.estimate_usd), () => {});
    void runRead();
    getJson<{ samples: SampleVideo[] }>(`/api/broll/samples?exclude=${encodeURIComponent(projectId)}`).then((r) => setSamples(r.samples), () => setSamples([]));
  }, [projectId, readId, runRead]);

  const sampleParam = mode === "new" || !pick ? "none" : `${pick.kind}:${pick.id}`;
  useEffect(() => {
    let off = false;
    setEstimate(null);
    getJson<{ estimate: DeriveEstimate }>(`/api/projects/${projectId}/derive?to=broll&market=${encodeURIComponent(market)}&sample=${encodeURIComponent(sampleParam)}`).then(
      (r) => !off && setEstimate(r.estimate),
      () => {},
    );
    return () => {
      off = true;
    };
  }, [projectId, market, sampleParam]);

  const edit = <K extends keyof AdUnderstanding>(k: K, v: AdUnderstanding[K]) => u && setU({ ...u, [k]: v });
  const canCreate = !!u && !reading && !creating && (mode === "new" || !!pick);

  const create = async () => {
    if (!u) return;
    setCreating(true);
    setError(null);
    try {
      const r = await gated((override) =>
        getJson<{ projectId: string }>(`/api/projects/${projectId}/derive`, {
          method: "POST",
          body: JSON.stringify({ to: "broll", options: { market }, sample: mode === "new" ? null : pick, understanding: u, ...(override ? { override } : {}) }),
        }),
      );
      if (!r) return setCreating(false);
      onCreated(r.projectId);
    } catch (e) {
      setError((e as Error).message);
      setCreating(false);
    }
  };

  const groups: { title: string; items: SampleVideo[] }[] = samples
    ? [
        // This ad's motion renders first: the B-roll can follow the motion that was just approved.
        { title: "Renders", items: samples.filter((x) => x.kind === "render").sort((a, b) => Number(motionIds.includes(b.project_id ?? "")) - Number(motionIds.includes(a.project_id ?? ""))) },
        { title: "Your uploads", items: samples.filter((x) => x.kind === "upload") },
        { title: "Sample ads", items: samples.filter((x) => x.kind === "fixture") },
      ].filter((g) => g.items.length)
    : [];

  // Portal: the lifecycle strip is a scroll container under the editor; the dialog must sit above everything.
  return createPortal(
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${s.wide}`} role="dialog" aria-modal="true" aria-labelledby="broll-title">
        <div className="modal-head">
          <h3 id="broll-title">Make B-roll from the master ad</h3>
          <button ref={closeRef} className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">
            Esc
          </button>
        </div>
        <div className="modal-body">
          {master && (
            <div className={s.master}>
              <span className={s.masterThumb}>{master.thumbnail && /* eslint-disable-next-line @next/next/no-img-element */ <img src={master.thumbnail} alt="" />}</span>
              <span className={s.masterText}>
                <span className="label">Master ad</span>
                <b title={master.name}>{master.name}</b>
                <span className="hint">Its product goes into the product shots.</span>
              </span>
            </div>
          )}
          <span className="label">What the ad is about</span>
          {reading && (
            <div className={s.skel} aria-live="polite">
              <span className="spinner" /> Reading the ad on fal{readPrice !== null ? ` (≈${usd(readPrice)}, free when already read)` : ""}…
            </div>
          )}
          {u && !reading && (
            <div className={s.read}>
              <div className={s.lines}>
                {u.must_keep.headline && (
                  <span className={s.line} title="Shown word for word on the end card">
                    <b>Headline</b> {u.must_keep.headline}
                  </span>
                )}
                {u.must_keep.cta && (
                  <span className={s.line} title="Shown word for word on the end card">
                    <b>CTA</b> {u.must_keep.cta}
                  </span>
                )}
                {u.proof_points.map((p) => (
                  <span key={p} className={`${s.line} ${s.proof}`} title="Proof point: on-screen beats keep it exactly">
                    {p}
                  </span>
                ))}
              </div>
              <div className="field">
                <label htmlFor="u-msg">Message</label>
                <textarea id="u-msg" className="textarea" rows={2} value={u.message} onChange={(e) => edit("message", e.target.value)} />
              </div>
              <div className={s.grid2}>
                <div className="field">
                  <label htmlFor="u-prod">Product</label>
                  <input
                    id="u-prod"
                    className="input"
                    value={[u.product.name, u.product.category].filter(Boolean).join(" — ")}
                    onChange={(e) => {
                      const [name, ...rest] = e.target.value.split(" — ");
                      edit("product", { ...u.product, name: name ?? "", category: rest.join(" — ") });
                    }}
                  />
                </div>
                <div className="field">
                  <label htmlFor="u-aud">Audience</label>
                  <input id="u-aud" className="input" value={u.audience} onChange={(e) => edit("audience", e.target.value)} />
                </div>
              </div>
              <div className="field">
                <label htmlFor="u-look">Visual world</label>
                <textarea
                  id="u-look"
                  className="textarea"
                  rows={2}
                  value={[u.visual_world.style, ...u.visual_world.settings].filter(Boolean).join("; ")}
                  onChange={(e) => {
                    const [style, ...settings] = list(e.target.value);
                    edit("visual_world", { ...u.visual_world, style: style ?? "", settings });
                  }}
                />
                <span className="hint">The look first, then the places the B-roll can show, separated by “;”.</span>
              </div>
              <div className="field">
                <label htmlFor="u-dir">What the B-roll should show</label>
                <textarea id="u-dir" className="textarea" rows={2} value={u.broll_direction} onChange={(e) => edit("broll_direction", e.target.value)} />
              </div>
              <span className="hint">
                Read by <span className="mono">{read?.model.model}</span>
                {read?.mock ? " (mock backend: from the text only)" : read?.cache_hit ? " · cached, free" : ` · ${usd(read?.cost_usd)}`}.{" "}
                <button className="btn btn-ghost btn-sm" onClick={() => void runRead(true)} disabled={reading}>
                  Read again
                </button>
              </span>
            </div>
          )}

          <div className={s.section}>
            <div className={s.grid2}>
              <div className="field">
                <label htmlFor="b-market">Example</label>
                <select id="b-market" className="input" value={market} onChange={(e) => setMarket(e.target.value)}>
                  {markets.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <span className="label">Structure</span>
                <div className="seg" role="group" aria-label="Structure">
                  <button aria-pressed={mode === "new"} onClick={() => setMode("new")}>
                    From the master
                  </button>
                  <button aria-pressed={mode === "sample"} onClick={() => setMode("sample")}>
                    Follow a previous video
                  </button>
                </div>
              </div>
            </div>
            <p className="seg-hint" style={{ marginTop: 0 }}>
              {mode === "new"
                ? "A new cut written from the master ad: shots, on-screen lines and an end card with its headline and CTA."
                : "Keeps the video's shots, timing and text beats. None of its footage is reused: every shot is made from the master ad."}
            </p>
            {mode === "sample" && (
              <div role="radiogroup" aria-label="Sample video">
                {!samples && (
                  <div className={s.skel}>
                    <span className="spinner" /> Finding videos…
                  </div>
                )}
                {samples && !groups.length && <p className="hint">No videos yet: render a project or upload a video first.</p>}
                {groups.map((g) => (
                  <div key={g.title} style={{ marginTop: 8 }}>
                    <span className="label">{g.title}</span>
                    <div className={s.samples}>
                      {g.items.map((v) => (
                        <button
                          key={`${v.kind}:${v.id}`}
                          type="button"
                          role="radio"
                          aria-checked={pick?.kind === v.kind && pick.id === v.id}
                          className={s.tile}
                          onClick={() => setPick({ kind: v.kind, id: v.id })}
                          title={`${v.label} · ${v.source}`}
                        >
                          <span className={s.poster}>
                            {v.poster ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={v.poster} alt="" loading="lazy" />
                            ) : (
                              <video src={`${v.src}#t=1`} preload="metadata" muted playsInline />
                            )}
                            {v.duration_s !== undefined && <span className={s.dur}>{clock(v.duration_s)}</span>}
                          </span>
                          <span className={s.tname}>{v.label}</span>
                          <span className={s.tsrc}>{v.source}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          {error && (
            <div className="notice err" style={{ marginTop: 10 }}>
              <IconAlert /> <span className="grow">{error}</span>
            </div>
          )}
        </div>
        <div className="modal-foot">
          <span className={s.cost} title={estimate?.note}>
            {estimate ? (
              <>
                First Run ≈ <b>{usd(estimate.usd)}</b> of fal generation. Creating the project spends nothing.
              </>
            ) : (
              "Working out the price…"
            )}
          </span>
          <div className="row">
            <button className="btn btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={() => void create()} disabled={!canCreate}>
              {creating ? "Creating…" : "Create B-roll"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
