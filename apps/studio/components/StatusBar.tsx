"use client";
import { useEffect, useRef, useState } from "react";
import { api, type ApprovalState, type NextStep } from "@/lib/client/api";
import { VariantsGrid } from "./VariantsGrid";
import { gated } from "./gate";
import { STAGES, type Manifest, type QaIssue, type Stage } from "@ripple/core/schema";
import { isQaBlocking } from "@ripple/core/qa";
import { activeDesignNotes } from "@/lib/design-notes";
import type { RunState } from "@/lib/client/useProject";
import { cleanLogLine, friendlyError, secs, usd } from "@/lib/client/format";
import { projectCost } from "@ripple/core/policy";
import { cachedShare, generationWallMs } from "@/lib/rules";
import { STAGE_LABELS } from "@/lib/seeds";

// QA verdicts are hidden from the UI (product decision, 2026-12-03). QA still runs and is recorded.
const SHOW_QA = process.env.NEXT_PUBLIC_RIPPLE_SHOW_QA === "1";
import { IconCheck, IconSkip, IconSpark, IconX } from "./icons";

/** Run-bar labels: one word each so the strip fits a 1280 px window. */
const SHORT_STAGE: Record<Stage, string> = { analyze: "Analyze", generate: "Generate", compose: "Compose", render: "Render", review: "QA" };

/** One QA finding on the newest render of an aspect (what Approve approves), or a design note to confirm. */
interface QaRow extends Omit<QaIssue, "kind" | "source"> {
  kind: QaIssue["kind"] | string;
  source: QaIssue["source"] | "design";
  aspect: string;
  render_id: string;
  sheet?: string;
  blocking: boolean;
}

/** QA issues (not low) of the newest succeeded render per aspect, blocking renders first, then by aspect / time. */
export function qaRows(m: Pick<Manifest, "renders" | "params" | "design">): QaRow[] {
  const latest = new Map<string, Manifest["renders"][number]>();
  for (const r of m.renders) if (r.status === "succeeded") latest.set(r.variant?.aspect ?? r.aspect, r);
  const rows: QaRow[] = [];
  for (const [aspect, r] of latest) {
    if (!r.qa || r.qa.status !== "issues") continue;
    const blocking = isQaBlocking(r.qa);
    for (const i of r.qa.issues) if (i.severity !== "low") rows.push({ ...i, aspect, render_id: r.id, sheet: r.qa.sheets[0], blocking: blocking && i.severity === "high" });
  }
  // Design notes (e.g. an assumed offer): never blocking, listed with the QA findings so they are seen before Approve.
  if (latest.size) for (const n of activeDesignNotes(m)) rows.push({ t: 0, element: n.element, kind: n.kind, severity: "medium", note: n.note, source: "design", aspect: "all sizes", render_id: "", blocking: false });
  return rows.sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.aspect.localeCompare(b.aspect) || a.t - b.t);
}

type View = { status: "idle" | "waiting" | "running" | "succeeded" | "skipped" | "failed" | "stale"; ms?: number; cached?: boolean; progress: number; meta: string };

/** A stage is stale only if re-running it would do something: generate needs invalidated (current) assets. */
export function isStale(m: Manifest, stage: Stage): boolean {
  if (m.stages[stage].status !== "stale") return false;
  if (stage === "generate") return m.assets.some((a) => a.invalidated && a.status !== "superseded");
  return true;
}

/** Customer-facing render-stage copy: CLI progress lines become "Rendering with Hyperframes · 40%", no file paths. */
function renderMeta(raw: string): string {
  const pct = /render (\d+)% \(/.exec(raw);
  if (pct) return `Rendering with Hyperframes · ${pct[1]}%`;
  const done = /rendered (\S+) →/.exec(raw);
  if (done) return `Rendered ${done[1]}`;
  if (!raw || /^(\S+: )?Rendering with Hyperframes$/.test(raw)) return "Rendering with Hyperframes";
  return cleanLogLine(raw) ?? "Rendering with Hyperframes";
}

function stageView(stage: Stage, m: Manifest, run: RunState | null, now: number): View {
  const evs = run?.events.filter((e) => e.stage === stage) ?? [];
  // Served entirely from cache / reuse: no fal call and no real render in this stage.
  const work = evs.filter((e) => e.status === "progress" && (e.asset_id || e.render_id));
  const cached =
    (work.length > 0 && work.every((e) => e.cache_hit === true)) ||
    evs.some((e) => /reused|already valid|up to date|cache hit/i.test(e.message ?? "")) && !work.some((e) => e.cache_hit === false);
  const started = evs.find((e) => e.status === "started");
  const end = [...evs].reverse().find((e) => e.status === "completed" || e.status === "skipped" || e.status === "failed");
  const lastMsg = [...evs].reverse().find((e) => e.message || e.error);
  const meta = lastMsg?.error ?? lastMsg?.message ?? "";
  if (started && end && run?.status !== "running" && isStale(m, stage)) {
    return { status: "stale", progress: 0, meta: "Out of date — will re-run" };
  }
  if (started && end) {
    const ms = Date.parse(end.ts) - Date.parse(started.ts);
    if (end.status === "failed") return { status: "failed", ms, progress: 1, meta: friendlyError(end.error) ?? "failed" };
    if (end.status === "skipped") return { status: "skipped", ms, cached: true, progress: 1, meta: "cached" };
    if (cached || ms < 150) return { status: "succeeded", ms, cached: true, progress: 1, meta: "cached" };
    return { status: "succeeded", ms, progress: 1, meta };
  }
  if (started && run?.status === "running") {
    const prog = [...evs].reverse().find((e) => typeof e.progress === "number")?.progress ?? 0.04;
    return { status: "running", ms: now - Date.parse(started.ts), progress: Math.max(0.04, prog), meta: stage === "render" ? renderMeta(meta) : meta || "Working…" };
  }
  if (run?.status === "running") {
    // A later stage already has events ⇒ this stage is not part of the run (e.g. regenerate).
    const later = STAGES.slice(STAGES.indexOf(stage) + 1);
    const notInRun = run.events.some((e) => later.includes(e.stage));
    if (!notInRun) return { status: "waiting", progress: 0, meta: "Queued" };
  }
  const s = m.stages[stage];
  const status = s.status === "stale" && !isStale(m, stage) ? "succeeded" : s.status;
  const ms = s.started_at && s.finished_at ? Date.parse(s.finished_at) - Date.parse(s.started_at) : undefined;
  const label: Record<string, string> = { idle: "Not run yet", succeeded: "Done", failed: s.error ?? "Failed", stale: "Out of date — will re-run", running: "Interrupted" };
  const quick = status === "succeeded" && ms !== undefined && ms < 150;
  return { status: status === "running" ? "failed" : status, ms, cached: quick, progress: status === "succeeded" ? 1 : 0, meta: quick ? "cached" : label[status] };
}

export interface StatusBarProps {
  manifest: Manifest;
  run: RunState | null;
  /** fresh = Rerun: regenerate everything (no cache, new seeds). */
  onGenerate: (fresh?: boolean) => void;
  busy: boolean;
  blocked?: string;
  /** Step review: open another project of the ad (the next stage). */
  onOpenProject?: (id: string) => void;
  /** Approve / un-approve changed the manifest. */
  onManifest?: (m: Manifest) => void;
  /** A next stage was made (derive / variants apply): the studio re-reads its project list. */
  onProjectsChanged?: () => void;
  onError?: (message: string) => void;
}

export function StatusBar({ manifest, run, onGenerate, busy, blocked, onOpenProject, onManifest, onProjectsChanged, onError }: StatusBarProps) {
  const running = run?.status === "running";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, [running]);

  // ---- Step review: Approve, Re-render confirm, Next stage ----
  const rendered = manifest.renders.filter((r) => r.status === "succeeded").length;
  const approval = manifest.approval;
  const approved = !!approval;
  const [state, setState] = useState<ApprovalState | null>(null);
  const [working, setWorking] = useState(false);
  const [confirmAt, setConfirmAt] = useState<{ top: number; right: number } | null>(null);
  // QA: the issues pill's list, and the "Approve anyway?" confirm when QA left blocking issues.
  const [qaAt, setQaAt] = useState<{ top: number; right: number; confirm: boolean } | null>(null);
  const qaBtn = useRef<HTMLButtonElement>(null);
  const issues = qaRows(manifest);
  const blockingN = issues.filter((i) => i.blocking).length;
  const [variantsFrom, setVariantsFrom] = useState<Manifest | null>(null);
  const renderBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    if (!rendered || running) return;
    api.approval(manifest.id).then((s) => live && setState(s), () => live && setState(null));
    return () => {
      live = false;
    };
  }, [manifest.id, rendered, running, approval?.at]);
  const current = state?.project_id === manifest.id ? state : null;
  const next = current?.next ?? null;
  const step = current?.review_mode === "step";
  const showApprove = rendered > 0 && !running;
  const fail = (e: unknown) => onError?.((e as Error).message);

  useEffect(() => {
    if (!qaAt) return;
    const close = (e: KeyboardEvent) => e.key === "Escape" && setQaAt(null);
    const away = (e: MouseEvent) => !(e.target as HTMLElement).closest?.(".qa-pop, .qa-pill, .approve-btn") && setQaAt(null);
    window.addEventListener("keydown", close);
    window.addEventListener("mousedown", away);
    return () => {
      window.removeEventListener("keydown", close);
      window.removeEventListener("mousedown", away);
    };
  }, [qaAt]);
  const openQa = (confirm: boolean) => {
    const r = qaBtn.current?.getBoundingClientRect();
    setQaAt({ top: (r?.bottom ?? 0) + 6, right: Math.max(8, window.innerWidth - (r?.right ?? window.innerWidth - 8)), confirm });
  };

  useEffect(() => {
    if (!confirmAt) return;
    const close = (e: KeyboardEvent) => e.key === "Escape" && setConfirmAt(null);
    const away = (e: MouseEvent) => !(e.target as HTMLElement).closest?.(".rerender-pop, .run-btn") && setConfirmAt(null);
    window.addEventListener("keydown", close);
    window.addEventListener("mousedown", away);
    return () => {
      window.removeEventListener("keydown", close);
      window.removeEventListener("mousedown", away);
    };
  }, [confirmAt]);

  const clickRender = () => {
    if (!rendered) return onGenerate();
    const r = renderBtn.current?.getBoundingClientRect();
    setConfirmAt((c) => (c ? null : { top: (r?.bottom ?? 0) + 6, right: Math.max(8, window.innerWidth - (r?.right ?? 0)) }));
  };

  /** Make (or open) the next stage. Spends at most what the button showed: one derive + its first Run. */
  const goNext = async (n: NextStep) => {
    if (n.existing_project_id) return onOpenProject?.(n.existing_project_id);
    setWorking(true);
    try {
      if (!n.derive) {
        // Variants: the grid plans first and shows its cost; nothing is made until Apply there.
        setVariantsFrom(n.from === manifest.id ? manifest : await api.get(n.from));
        return;
      }
      // Master gate: a master QA says needs work asks first (409 → make it anyway?).
      const made = await gated((override) => api.derive(n.from, n.derive!, override));
      if (!made) return;
      onProjectsChanged?.();
      try {
        await api.run(made.projectId);
      } catch (e) {
        fail(e);
      }
      onOpenProject?.(made.projectId);
    } catch (e) {
      fail(e);
    } finally {
      setWorking(false);
    }
  };

  const approve = async (override = false) => {
    // QA left blocking issues: ask first ("Approve anyway?"); the server refuses without the override too.
    if (SHOW_QA && !override && blockingN > 0) return openQa(true);
    setQaAt(null);
    setWorking(true);
    let r: (ApprovalState & { manifest: Manifest }) | null = null;
    try {
      r = await api.approve(manifest.id, override ? { override: true } : {});
      setState(r);
      onManifest?.(r.manifest);
      onProjectsChanged?.();
    } catch (e) {
      if ((e as { type?: string }).type === "qa_blocking") openQa(true);
      else fail(e);
    } finally {
      setWorking(false);
    }
    // A full run-through moves straight on: the Approve button already said where and what it costs.
    if (r?.review_mode === "step" && r.next) await goNext(r.next);
  };

  const unapprove = async () => {
    setWorking(true);
    try {
      const r = await api.unapprove(manifest.id);
      setState(r);
      onManifest?.(r.manifest);
      onProjectsChanged?.();
    } catch (e) {
      fail(e);
    } finally {
      setWorking(false);
    }
  };

  // This run: only fal calls actually made (cache hits carry the original price but cost nothing now).
  const runCost = (run?.events ?? []).reduce((s, e) => s + (e.cache_hit ? 0 : e.cost_usd ?? 0), 0);
  const cost = projectCost(manifest);
  const total = cost.total_generated_usd + cost.renders_usd;
  const genMs = generationWallMs(manifest);
  const share = cachedShare(manifest);
  const neverRun = manifest.stages.analyze.status === "idle" && manifest.renders.length === 0;
  // A design-doc project only validates and renders its layers (no analyze / generate / QA, no fal calls).
  const design = manifest.composition.template === "design" && !!manifest.design;
  const shown: readonly Stage[] = design ? ["compose", "render", "review"] : STAGES;
  const servedFromCache = !running && run?.status === "succeeded" && runCost === 0;
  const costSub = running
    ? `this run so far · ${usd(total)} project total`
    : neverRun
      ? "nothing generated yet"
      : [
          genMs !== null ? `generated in ${secs(genMs)}` : share.total && share.cached === share.total ? `all ${share.total} assets served from cache` : null,
          genMs === null ? null : servedFromCache ? "now served from cache" : share.cached ? `${share.cached} of ${share.total} assets from cache` : null,
        ]
          .filter(Boolean)
          .join(" · ");

  return (
    <div className="card runbar">
      <div className="stages" aria-label="Pipeline stages">
        {shown.map((st, i) => {
          const v = stageView(st, manifest, run, now);
          return (
            <div key={st} className="stage" data-status={v.status}>
              <div className="stage-top">
                <span className="stage-idx">
                  {v.status === "succeeded" ? <IconCheck size={11} /> : v.status === "failed" ? <IconX size={11} /> : v.status === "skipped" ? <IconSkip size={11} /> : v.status === "running" ? <span className="spinner" style={{ width: 9, height: 9, borderWidth: 1.5 }} /> : i + 1}
                </span>
                <span className="stage-name" title={STAGE_LABELS[st]}>{SHORT_STAGE[st]}</span>
              </div>
              <div className="stage-meta" title={v.meta}>
                {v.ms !== undefined && v.status !== "waiting" && !v.cached && <span className="num stage-time">{secs(v.ms)}</span>}
                {v.meta}
              </div>
              <div className="stage-bar">
                <i style={{ width: `${Math.round(v.progress * 100)}%` }} />
              </div>
            </div>
          );
        })}
      </div>
      <div
        className="cost"
        title="Generation cost of the assets this project uses, each counted once at the fal price it was generated for. Superseded versions are not counted; re-runs served from the cache are free. Generation time is the wall-clock time of the original fal calls."
      >
        <b>{usd(running ? runCost : total)}</b>
        <span>{costSub || (running ? "this run" : "project total")}</span>
      </div>
      <div className="run-actions">
        {SHOW_QA && showApprove && issues.length > 0 && (
          <button
            ref={qaBtn}
            type="button"
            className={`chip ${blockingN ? "err" : "warn"} qa-pill`}
            onClick={() => (qaAt ? setQaAt(null) : openQa(false))}
            aria-expanded={qaAt !== null}
            title={blockingN ? "QA found problems that must be fixed before approval (or approved anyway). Click for the list." : "QA notes on these renders. Click for the list."}
          >
            {blockingN ? <IconX size={11} /> : null}
            {issues.length} issue{issues.length === 1 ? "" : "s"}
            {blockingN ? " · needs work" : ""}
          </button>
        )}
        <button
          ref={renderBtn}
          className={`btn btn-lg run-btn ${showApprove ? "" : "btn-primary"}`}
          onClick={clickRender}
          disabled={running || busy || working || !!blocked}
          title={blocked ?? (design ? "Render the design as it is (free: no generation)" : undefined)}
          aria-haspopup={rendered ? "dialog" : undefined}
          aria-expanded={rendered ? confirmAt !== null : undefined}
        >
          {running ? <span className="spinner" /> : <IconSpark />}
          {running ? "Running" : design ? "Render" : neverRun ? "Generate" : rendered ? "Rerun" : "Run"}
        </button>
        {showApprove &&
          (approved ? (
            <>
              <button className="chip ok approved-chip" onClick={() => void unapprove()} disabled={working} title={`Approved ${new Date(approval!.at).toLocaleString()}. Click to take the approval back.`}>
                <IconCheck size={11} /> Approved
              </button>
              {next && (
                <button className="btn btn-primary btn-lg run-btn" onClick={() => void goNext(next)} disabled={working || busy} title={nextTitle(next)}>
                  {working ? <span className="spinner" /> : null}
                  {nextLabel(next)} →
                </button>
              )}
            </>
          ) : (
            <button
              className="btn btn-primary btn-lg run-btn approve-btn"
              onClick={() => void approve()}
              disabled={working || busy || !current?.can_approve}
              title={step && next ? `Approve these renders and go on to ${next.label}${next.existing_project_id ? "" : next.derive ? `: makes it and starts its run (${priceText(next)})` : ""}` : "Approve these renders; the ad can then move on to its next stage"}
            >
              {working ? <span className="spinner" /> : <IconCheck size={13} />}
              {step && next ? `Approve · next ${next.label}${next.existing_project_id || !next.price ? "" : ` ${priceText(next)}`}` : "Approve"}
            </button>
          ))}
      </div>
      {confirmAt && (
        <div className="rerender-pop" role="dialog" aria-label="Render again?" style={{ top: confirmAt.top, right: confirmAt.right }}>
          <div className="rerender-text">
            {design
              ? <>Render again? This replaces the current renders{approved ? " and takes back the approval" : ""}.</>
              : <>Rerun makes a new generation (new takes from every model, about the cost of the first run) and replaces the current renders{approved ? " and the approval" : ""}. Re-render only re-renders what you have, free.</>}
          </div>
          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
            <button className="btn btn-sm" onClick={() => setConfirmAt(null)} autoFocus>
              Cancel
            </button>
            <button
              className={design ? "btn btn-sm btn-primary" : "btn btn-sm"}
              onClick={() => {
                setConfirmAt(null);
                onGenerate();
              }}
            >
              Re-render{design ? "" : " only"}
            </button>
            {!design && (
              <button
                className="btn btn-sm btn-primary"
                onClick={() => {
                  setConfirmAt(null);
                  onGenerate(true);
                }}
              >
                Rerun
              </button>
            )}
          </div>
        </div>
      )}
      {qaAt && (
        <div className="rerender-pop qa-pop" role="dialog" aria-label={qaAt.confirm ? "Approve anyway?" : "QA issues"} style={{ top: qaAt.top, right: qaAt.right }}>
          <div className="rerender-text">
            {qaAt.confirm ? (
              <>
                <b>Approve anyway?</b> QA found {blockingN} problem{blockingN === 1 ? "" : "s"} that need work on these renders.
              </>
            ) : (
              <b>QA on the newest renders</b>
            )}
          </div>
          <ul className="qa-pop-list">
            {issues.map((i, n) => (
              <li key={n} data-sev={i.severity}>
                <span className={`chip ${i.severity === "high" ? "err" : "warn"}`}>{i.aspect}</span>
                <span className="num muted">
                  {i.t.toFixed(1)}
                  {i.t_end !== undefined && i.t_end > i.t ? `–${i.t_end.toFixed(1)}` : ""}s
                </span>
                <span className="qa-pop-what">
                  <b>{i.element}</b> {i.kind}
                  {i.note ? <span className="muted"> — {i.note}</span> : null}
                  <span className="muted"> ({i.source === "layout" ? "measured layout" : i.source === "contrast" ? "measured contrast" : i.source === "design" ? "please confirm" : "vision"})</span>
                  {i.sheet ? (
                    <>
                      {" "}
                      <a href={`/api/projects/${encodeURIComponent(manifest.id)}/files/${i.sheet}`} target="_blank" rel="noreferrer">
                        sheet
                      </a>
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
            <button className="btn btn-sm" onClick={() => setQaAt(null)} autoFocus>
              {qaAt.confirm ? "Cancel" : "Close"}
            </button>
            {qaAt.confirm && (
              <button className="btn btn-sm btn-primary" onClick={() => void approve(true)} disabled={working}>
                Approve anyway
              </button>
            )}
          </div>
        </div>
      )}
      {variantsFrom && (
        <VariantsGrid
          manifest={variantsFrom}
          onClose={() => setVariantsFrom(null)}
          onOpen={(id) => {
            setVariantsFrom(null);
            onOpenProject?.(id);
          }}
          onProjectsChanged={onProjectsChanged}
        />
      )}
    </div>
  );
}

const priceText = (n: NextStep) => (!n.price ? "" : n.price.usd > 0 ? `~${usd(n.price.usd)}` : "free");
const nextLabel = (n: NextStep) => (n.existing_project_id ? `Open ${n.label}` : `Next: ${n.label}${n.price ? ` ${priceText(n)}` : ""}`);
const nextTitle = (n: NextStep) =>
  n.existing_project_id
    ? `This ad already has ${n.label}: open it`
    : n.derive
      ? `Make ${n.label} from this ad and start its run. ${n.price?.note ?? ""}`.trim()
      : `Plan ${n.label.toLowerCase()} of this ad (nothing is made until you apply)`;
