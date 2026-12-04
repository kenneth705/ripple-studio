"use client";
/**
 * Diverse variants (V2 track D): one click turns a winning static (design project) into ~8 genuinely different ads
 * that carry the same message. Self-contained: a header button + its own modal, so Studio.tsx only mounts it.
 *   1. Plan → POST /api/projects/[id]/variants {n}: the angles, the cost estimate and the brand copy warnings.
 *   2. Make them → POST .../variants/apply {plan_id}: child projects + stills in the background; this polls.
 *   3. Grid of stills with the batch's diversity score; click a card to open that project.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Manifest } from "@ripple/core/schema";
import type { VariantBatch, VariantPlanResult } from "@ripple/core/node";
import { FAMILY_LABEL, type CompositionFamily } from "@ripple/core/diversity";
import { usd } from "@/lib/client/format";
import { gated } from "./gate";
import s from "./VariantsGrid.module.css";

type Phase = { kind: "idle" } | { kind: "planning" } | { kind: "plan"; plan: VariantPlanResult } | { kind: "batch"; batch: VariantBatch };

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j?.error?.message ?? `HTTP ${res.status}`), { type: j?.error?.type as string | undefined });
  return j as T;
}

const familyLabel = (f: string) => FAMILY_LABEL[f as CompositionFamily] ?? f;

export function VariantsButton({ manifest, onOpen, disabled, onProjectsChanged }: { manifest: Manifest; onOpen: (id: string) => void; disabled?: boolean; onProjectsChanged?: () => void }) {
  const [open, setOpen] = useState(false);
  if (!manifest.design) return null;
  return (
    <>
      <button className="btn btn-sm" onClick={() => setOpen(true)} disabled={disabled} title="Turn this static into genuinely different ads with the same message (Meta Creative Diversity)">
        Diverse variants
      </button>
      {open && <VariantsGrid manifest={manifest} onClose={() => setOpen(false)} onOpen={(id) => { setOpen(false); onOpen(id); }} onProjectsChanged={onProjectsChanged} />}
    </>
  );
}

export function VariantsGrid({ manifest, onClose, onOpen, onProjectsChanged }: { manifest: Manifest; onClose: () => void; onOpen: (id: string) => void; /** The studio re-reads its project list (apply creates child projects). */ onProjectsChanged?: () => void }) {
  const base = `/api/projects/${encodeURIComponent(manifest.id)}/variants`;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [n, setN] = useState(8);
  const [error, setError] = useState<string | null>(null);
  const [aspect, setAspect] = useState<"1:1" | "9:16">("1:1");
  /** The plan got past the master gate (passed, or the user said make them anyway): Apply doesn't ask again. */
  const overrideRef = useRef(false);

  // Show the latest batch when there is one.
  useEffect(() => {
    let live = true;
    call<{ batch: VariantBatch | null }>(base).then((r) => live && r.batch && setPhase({ kind: "batch", batch: r.batch })).catch(() => {});
    return () => { live = false; };
  }, [base]);

  // Poll a running batch.
  const running = phase.kind === "batch" && phase.batch.status === "running" ? phase.batch.id : null;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      call<{ batch: VariantBatch | null }>(`${base}?batch=${running}`).then((r) => r.batch && setPhase({ kind: "batch", batch: r.batch })).catch(() => {});
    }, 2000);
    return () => clearInterval(t);
  }, [base, running]);

  // When a batch finishes, its children have their stills (renders count): refresh the studio's list once more.
  const refreshRef = useRef(onProjectsChanged);
  refreshRef.current = onProjectsChanged;
  const wasRunning = useRef<string | null>(null);
  useEffect(() => {
    if (wasRunning.current && !running) refreshRef.current?.();
    wasRunning.current = running;
  }, [running]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  const plan = useCallback(async () => {
    setError(null);
    setPhase({ kind: "planning" });
    try {
      // Master gate: planning variants of a master QA says needs work asks first (409 → make them anyway?).
      let over = false;
      const r = await gated((override) => ((over = override), call<{ plan: VariantPlanResult }>(base, { n, ...(override ? { override } : {}) })));
      if (!r) return setPhase({ kind: "idle" });
      overrideRef.current = over;
      setPhase({ kind: "plan", plan: r.plan });
    } catch (e) {
      setError((e as Error).message);
      setPhase({ kind: "idle" });
    }
  }, [base, n]);

  const apply = useCallback(async (planId: string) => {
    setError(null);
    try {
      const r = await gated((override) => call<{ batch: VariantBatch }>(`${base}/apply`, { plan_id: planId, ...(override || overrideRef.current ? { override: true } : {}) }));
      if (!r) return;
      setPhase({ kind: "batch", batch: r.batch });
      onProjectsChanged?.();
    } catch (e) {
      setError((e as Error).message);
    }
  }, [base, onProjectsChanged]);

  const warnings = phase.kind === "plan" ? phase.plan.warnings : phase.kind === "batch" ? phase.batch.warnings : [];

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${s.modal}`} role="dialog" aria-modal="true" aria-labelledby="variants-title">
        <div className="modal-head">
          <h3 id="variants-title">Diverse variants</h3>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">Esc</button>
        </div>
        <div className="modal-body">
          <p className={s.lede}>Same message, genuinely different ads: each card changes the composition, the proof visual and the background, so Meta counts them as distinct creatives.</p>
          {error && <div className="notice err">{error}</div>}
          {warnings.length > 0 && (
            <ul className={s.warnings} aria-label="Brand copy rules">
              {warnings.map((w, i) => (
                <li key={i}><b>Copy rule</b> {w.message}{w.fix ? <span className="muted"> Fix: “{w.fix}”</span> : null}</li>
              ))}
            </ul>
          )}

          {phase.kind === "idle" && (
            <div className={s.start}>
              <label className={s.n}>
                Variants
                <select className="input" value={n} onChange={(e) => setN(Number(e.target.value))}>
                  {[4, 6, 8, 10, 12].map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </label>
              <span className="muted">Planning reads the copy and picks the angles (about $0.02). Nothing is generated until you confirm.</span>
            </div>
          )}

          {phase.kind === "planning" && <p className="row"><span className="spinner" /> Reading the message and casting proof visuals…</p>}

          {phase.kind === "plan" && (
            <ol className={s.plan}>
              {phase.plan.specs.map((sp) => (
                <li key={sp.id}>
                  <span className={s.tag}>{familyLabel(sp.family)}</span>
                  <span className={s.tagAlt}>{sp.visual.kind === "scene" ? "new scene" : sp.visual.kind.replace(/-/g, " ")}</span>
                  <span>{sp.angle}</span>
                </li>
              ))}
            </ol>
          )}

          {phase.kind === "batch" && <BatchView batch={phase.batch} aspect={aspect} setAspect={setAspect} onOpen={onOpen} />}
        </div>
        <div className="modal-foot">
          <span className="muted" style={{ fontSize: 12 }}>
            {phase.kind === "plan"
              ? `${phase.plan.specs.length} ads · ${phase.plan.cost.image_gens} new scene image${phase.plan.cost.image_gens === 1 ? "" : "s"} · about ${usd(phase.plan.cost.usd)}`
              : phase.kind === "batch" && phase.batch.status !== "running"
                ? `Spent ${usd(phase.batch.cost_usd)} · each card is its own project (same ad id)`
                : "Each variant becomes its own project, linked to this one."}
          </span>
          <div className="row">
            {phase.kind === "plan" && <button className="btn btn-ghost" onClick={() => void plan()}>Re-plan</button>}
            {phase.kind === "plan" && <button className="btn btn-primary" onClick={() => void apply(phase.plan.id)}>Make {phase.plan.specs.length} variants</button>}
            {phase.kind === "idle" && <button className="btn btn-primary" onClick={() => void plan()}>Plan variants</button>}
            {phase.kind === "batch" && phase.batch.status !== "running" && <button className="btn" onClick={() => setPhase({ kind: "idle" })}>New batch</button>}
          </div>
        </div>
      </div>
    </div>
  );
}

function BatchView({ batch, aspect, setAspect, onOpen }: { batch: VariantBatch; aspect: "1:1" | "9:16"; setAspect: (a: "1:1" | "9:16") => void; onOpen: (id: string) => void }) {
  const d = batch.diversity;
  const v = encodeURIComponent(batch.updated_at);
  return (
    <div>
      <div className={s.bar}>
        {batch.status === "running" && <span className="row"><span className="spinner" /> {batch.progress ?? "working"}…</span>}
        {batch.status === "failed" && <span className="notice err">Batch failed: {batch.error}</span>}
        {batch.status === "succeeded" && d && (
          <span className={s.score} title={d.summary}>
            Diversity <b>{d.score}</b>/100
            {d.first_pass_score !== undefined && d.first_pass_score !== d.score ? <span className="muted"> (first pass {d.first_pass_score})</span> : null}
          </span>
        )}
        {batch.status === "succeeded" && !d && <span className="muted">No diversity score (judge unavailable)</span>}
        <span className={s.spacer} />
        <div className={s.seg} role="group" aria-label="Aspect">
          {(["1:1", "9:16"] as const).map((a) => (
            <button key={a} className={s.segBtn} aria-pressed={aspect === a} onClick={() => setAspect(a)}>{a}</button>
          ))}
        </div>
      </div>
      {d?.summary && <p className={s.summary}>{d.summary}</p>}
      <div className={aspect === "1:1" ? s.grid : s.gridTall}>
        {batch.children.map((c) => {
          const still = c.stills[aspect];
          const issues = [...(c.judge?.issues ?? []), ...c.legibility.notes];
          const dup = d?.near_duplicates.includes(c.spec_id);
          return (
            <button key={c.project_id} className={s.card} onClick={() => onOpen(c.project_id)} title={`${c.angle}\nOpen ${c.project_id}`}>
              <div className={aspect === "1:1" ? s.thumb : s.thumbTall}>
                {still ? <img src={`/api/projects/${encodeURIComponent(c.project_id)}/files/${still}?v=${v}`} alt={`${familyLabel(c.family)} variant`} loading="lazy" /> : <span className="spinner" />}
              </div>
              <div className={s.meta}>
                <span className={s.tag}>{familyLabel(c.family)}</span>
                <span className={s.tagAlt}>{c.visual.startsWith("scene") ? "new scene" : c.visual.replace(/-/g, " ")}</span>
                {c.regenerated && <span className={s.tagAlt}>regenerated</span>}
                {c.legibility.fixed && <span className={s.tagAlt} title="Text over the image got solid backing panels">panels</span>}
                {dup && <span className={s.warn}>near-duplicate</span>}
                {c.judge && !c.judge.legible && <span className={s.warn}>legibility</span>}
              </div>
              <p className={s.angle}>{c.angle}</p>
              {issues.length > 0 && <p className={s.issues}>{issues.slice(0, 2).join(" · ")}</p>}
            </button>
          );
        })}
      </div>
      {batch.repairs.length > 0 && (
        <details className={s.repairs}>
          <summary>{batch.repairs.length} plan repair{batch.repairs.length === 1 ? "" : "s"} (batch rules)</summary>
          <ul>{batch.repairs.map((r, i) => <li key={i}>{r}</li>)}</ul>
        </details>
      )}
    </div>
  );
}
