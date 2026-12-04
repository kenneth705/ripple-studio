"use client";
/**
 * Prompt on a selection: type what should change about the selected layer(s) or marqueed region, Propose, read the
 * routed proposal (design ops / image edit / masked plate edit / regenerate) with its cost, then Apply or Dismiss.
 * Paid edits apply in the background; progress arrives as SSE `design` events.
 */
import { useEffect, useRef, useState } from "react";
import type { EditSelection, EditRoute } from "@/lib/design-edit-plan";
import { designApi, type DesignState, type EditProposal } from "./editor-api";
import { IcClose, IcSpark } from "./editor-icons";

const ROUTE_LABEL: Record<EditRoute, string> = {
  design_ops: "Layout",
  image_edit: "Image edit",
  logo_swap: "Brand logo",
  logo_upscale: "Logo upscale",
  plate_edit: "Background edit",
  video_regenerate: "Video",
  audio_regenerate: "Audio",
};

const usd = (n: number) => (n === 0 ? "Free" : `$${n.toFixed(2)}`);

export function PromptBar({
  projectId,
  selection,
  target,
  placeholder,
  onApplied,
  onClear,
}: {
  projectId: string;
  selection: EditSelection;
  /** Short name of what is selected ("Logo", "Region · 2 layers"). */
  target: string;
  placeholder: string;
  onApplied: (state?: DesignState) => void;
  onClear: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"proposing" | "applying" | null>(null);
  const [proposal, setProposal] = useState<EditProposal | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const selKey = JSON.stringify(selection);

  // A new selection starts a fresh prompt (an applying edit keeps reporting).
  useEffect(() => {
    if (busy === "applying") return;
    setProposal(null);
    setError(null);
    setDone(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey]);

  // Paid edit progress over SSE.
  useEffect(() => {
    if (busy !== "applying" || !proposal) return;
    const es = new EventSource(`/api/projects/${encodeURIComponent(projectId)}/events`);
    let finished = false;
    const onProposal = (p: EditProposal) => {
      if (finished || p.id !== proposal.id || p.state === "applying" || p.state === "pending") return;
      finished = true;
      setProposal(p.state === "applied" ? null : p);
      if (p.state === "applied") {
        setBusy(null);
        setProgress(null);
        setDone(`${p.result ?? "Applied."} fal spend $${(p.spent_usd ?? 0).toFixed(2)}. One undo reverts it.`);
        setText("");
        onApplied();
      } else {
        setBusy(null);
        setProgress(null);
        setError(p.error ?? "The edit failed.");
      }
    };
    // The job can finish before the stream connects: poll as a fallback.
    const check = () =>
      fetch(`/api/projects/${encodeURIComponent(projectId)}/design/edit`, { cache: "no-store" })
        .then((r) => r.json())
        .then((b: { proposals?: EditProposal[] }) => {
          const p = b.proposals?.find((x) => x.id === proposal.id);
          if (p) onProposal(p);
        })
        .catch(() => {});
    es.onopen = () => void check();
    const poll = setInterval(check, 2500);
    es.addEventListener("design", (msg) => {
      const d = JSON.parse((msg as MessageEvent).data) as { proposal_id?: string; message?: string; proposal?: EditProposal };
      if (d.message && d.proposal_id === proposal.id) setProgress(d.message);
      if (d.proposal) onProposal(d.proposal);
    });
    return () => {
      es.close();
      clearInterval(poll);
    };
  }, [busy, proposal?.id, projectId, onApplied]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(null), 7000);
    return () => clearTimeout(t);
  }, [done]);

  const propose = async () => {
    const prompt = text.trim();
    if (!prompt || busy) return;
    setBusy("proposing");
    setError(null);
    setDone(null);
    setProposal(null);
    try {
      setProposal(await designApi.propose(projectId, prompt, selection));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const apply = async () => {
    if (!proposal) return;
    setError(null);
    setBusy("applying");
    try {
      const r = await designApi.apply(projectId, proposal.id);
      setProposal(r.proposal);
      if (r.proposal.state === "applied") {
        setBusy(null);
        setProposal(null);
        setDone(`Applied: ${r.proposal.plan.summary}. One undo reverts it.`);
        setText("");
        onApplied(r.state);
      } else setProgress("Starting…");
    } catch (e) {
      setBusy(null);
      setError((e as Error).message);
    }
  };

  const dismiss = async () => {
    if (!proposal) return;
    const id = proposal.id;
    setProposal(null);
    await designApi.dismiss(projectId, id).catch(() => {});
    input.current?.focus();
  };

  const plan = proposal?.plan;
  const actionable = proposal?.state === "pending" && plan && (plan.ops.length > 0 || plan.jobs.length > 0);

  return (
    <div className="ed-prompt" data-testid="prompt-bar" onPointerDown={(e) => e.stopPropagation()}>
      {proposal && plan && (
        <div className="ed-proposal" data-testid="edit-proposal" data-route={plan.route}>
          <div className="ed-proposal-head">
            <span className="chip accent">{plan.route === "none" ? "No change" : ROUTE_LABEL[plan.route]}</span>
            <span className="ed-proposal-reply">{plan.reply || plan.summary}</span>
            <span className={`chip ${plan.cost.usd > 0 ? "warn" : "ok"} num`}>{plan.cost.usd > 0 ? `≈${usd(plan.cost.usd)}` : "Free"}</span>
          </div>
          {plan.items.length > 0 && (
            <ul className="ed-proposal-items">
              {plan.items.map((it, i) => (
                <li key={i}>
                  <span className="ed-route">{ROUTE_LABEL[it.route]}</span>
                  <span className="grow">{it.label}</span>
                  <span className="muted num">
                    {usd(it.cost.usd)}
                    {it.cost.usd > 0 ? ` · ${it.cost.note}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {plan.rejected.length > 0 && <div className="ed-proposal-note muted">Skipped: {plan.rejected.join("; ")}</div>}
          <div className="ed-proposal-foot">
            <span className="muted mono">{proposal.model}</span>
            {busy === "applying" ? (
              <span className="ed-progress">
                <span className="spinner" /> {progress ?? "Applying…"}
              </span>
            ) : actionable ? (
              <>
                <button className="btn btn-sm btn-ghost" onClick={() => void dismiss()}>
                  Dismiss
                </button>
                <button className="btn btn-sm btn-primary" onClick={() => void apply()} data-testid="apply-edit">
                  Apply{plan.cost.usd > 0 ? ` · ${usd(plan.cost.usd)}` : ""}
                </button>
              </>
            ) : (
              <button className="btn btn-sm btn-ghost" onClick={() => setProposal(null)}>
                OK
              </button>
            )}
          </div>
        </div>
      )}
      {error && <div className="notice err ed-prompt-msg">{error}</div>}
      {done && !proposal && <div className="notice info ed-prompt-msg" data-testid="edit-done">{done}</div>}
      <form
        className="ed-prompt-row"
        onSubmit={(e) => {
          e.preventDefault();
          void propose();
        }}
      >
        <span className="ed-target chip">
          {target}
          <button type="button" aria-label="Clear selection" onClick={onClear}>
            <IcClose size={10} />
          </button>
        </span>
        <input
          ref={input}
          className="input ed-prompt-input"
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
          disabled={busy !== null}
          aria-label="What should change"
          data-testid="prompt-input"
        />
        <button className="btn btn-primary btn-sm" type="submit" disabled={!text.trim() || busy !== null} data-testid="propose-edit">
          {busy === "proposing" ? <span className="spinner" /> : <IcSpark size={13} />} Propose
        </button>
      </form>
    </div>
  );
}
