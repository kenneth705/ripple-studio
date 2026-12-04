"use client";
import { useEffect, useRef, useState } from "react";
import type { Workflow } from "@ripple/core/schema";
import { api, type ChatThread } from "@/lib/client/api";
import { usd } from "@/lib/client/format";
import { workflowDef } from "@/lib/registry";
import type { ChatMessage, Proposal } from "@/lib/chat";
import { IconAlert, IconCheck, IconSpark } from "./icons";

const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * Per-project chat: feedback in, a short answer and a proposed change set out. Each proposal lists its changes with
 * their cost (paid regeneration vs free re-render) and only runs on Apply; progress streams back into the thread.
 */
export function ChatPanel({
  projectId,
  workflow,
  live,
  running,
  onOpenProject,
}: {
  projectId: string;
  workflow: Workflow;
  /** Thread pushed over SSE while a proposal applies. */
  live: ChatThread | null;
  running: boolean;
  onOpenProject: (id: string) => void;
}) {
  const [thread, setThread] = useState<ChatThread | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const opened = useRef(new Set<string>());

  useEffect(() => {
    let cancelled = false;
    setThread(null);
    api
      .chat(projectId)
      .then((t) => {
        if (cancelled) return;
        // Proposals applied before this thread was opened already did their switch: never jump on load (that bounced
        // History back to a treatment clone every time its source project was opened).
        for (const msg of t?.messages ?? []) if (msg.proposal?.state === "applied") opened.current.add(msg.id);
        setThread(t);
      })
      .catch((e) => !cancelled && setError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  useEffect(() => {
    if (live && live.project_id === projectId) setThread(live);
  }, [live, projectId]);

  // Follow the conversation.
  const count = thread?.messages.length ?? 0;
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: count > 1 ? "smooth" : "auto" });
  }, [count, sending]);

  // A proposal that switched treatment / format ends in another project: open it once.
  useEffect(() => {
    for (const msg of thread?.messages ?? []) {
      const p = msg.proposal;
      if (p?.state === "applied" && p.project_id && p.project_id !== projectId && !opened.current.has(msg.id)) {
        opened.current.add(msg.id);
        onOpenProject(p.project_id);
      }
    }
  }, [thread, projectId, onOpenProject]);

  const send = async (t = text) => {
    const msg = t.trim();
    if (!msg || sending) return;
    setSending(true);
    setError(null);
    setText("");
    // Optimistic user bubble while the assistant thinks.
    setThread((th) => (th ? { ...th, messages: [...th.messages, { id: "pending", role: "user", text: msg, ts: new Date().toISOString() }] } : th));
    try {
      setThread(await api.sendChat(projectId, msg));
    } catch (e) {
      setError((e as Error).message);
      setText(msg);
      setThread((th) => (th ? { ...th, messages: th.messages.filter((m) => m.id !== "pending") } : th));
    } finally {
      setSending(false);
      input.current?.focus();
    }
  };

  const act = async (msgId: string, action: "apply" | "dismiss") => {
    setError(null);
    try {
      setThread(await api.chatAction(projectId, msgId, action));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const suggestions = workflowDef(workflow).suggestions;
  const applying = thread?.messages.some((m) => m.proposal?.state === "applying") ?? false;
  const empty = thread && thread.messages.length === 0;

  return (
    <div className="chat">
      <div className="chat-head">
        <div>
          <h2>Chat</h2>
          <span className="muted">Ask for changes. Nothing runs until you apply.</span>
        </div>
      </div>

      <div className="chat-list" ref={list} aria-live="polite">
        {!thread && !error && (
          <div className="chat-empty">
            <span className="spinner" />
          </div>
        )}
        {empty && (
          <div className="chat-empty">
            <span className="chat-empty-mark">
              <IconSpark size={16} />
            </span>
            <p>Tell me what to change, like you would to an editor. I’ll propose the edits and what they cost before anything runs.</p>
            <div className="chat-suggest">
              {suggestions.map((s) => (
                <button key={s} className="chip-btn" onClick={() => void send(s)} disabled={sending}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {thread?.messages.map((m) => <Message key={m.id} m={m} running={running || applying} onAct={act} />)}
        {sending && (
          <div className="msg assistant">
            <div className="typing" aria-label="Assistant is thinking">
              <i />
              <i />
              <i />
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="notice err chat-error">
          <IconAlert /> <span className="grow">{error}</span>
        </div>
      )}

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={input}
          className="composer-input"
          rows={1}
          placeholder="Ask for a change…"
          value={text}
          maxLength={2000}
          onChange={(e) => {
            setText(e.target.value);
            const el = e.target;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          aria-label="Message"
        />
        <button className="btn btn-primary composer-send" type="submit" disabled={!text.trim() || sending} aria-label="Send">
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
            <path d="M2.5 8h10M8.5 3.5 13 8l-4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </form>
    </div>
  );
}

function Message({ m, running, onAct }: { m: ChatMessage; running: boolean; onAct: (id: string, a: "apply" | "dismiss") => void }) {
  if (m.role === "event")
    return (
      <div className={`msg event ${m.tone ?? "info"}`}>
        <span className="dot" />
        <span>{m.text}</span>
      </div>
    );
  if (m.role === "user")
    return (
      <div className="msg user">
        <div className="bubble">{m.text}</div>
      </div>
    );
  return (
    <div className="msg assistant">
      <div className="assistant-text">{m.text}</div>
      {m.proposal && <ProposalCard id={m.id} p={m.proposal} running={running} onAct={onAct} />}
      <div className="msg-meta" title={m.model}>
        {time(m.ts)}
        {m.cost_usd ? ` · ${usd(m.cost_usd)}` : ""}
      </div>
    </div>
  );
}

function ProposalCard({ id, p, running, onAct }: { id: string; p: Proposal; running: boolean; onAct: (id: string, a: "apply" | "dismiss") => void }) {
  const paid = p.estimate.paid_usd > 0;
  return (
    <div className={`proposal ${p.state}`}>
      <div className="proposal-head">
        <span>Proposed changes</span>
        <span className={`chip ${p.estimate.free ? "ok" : paid ? "warn" : "info"}`}>{p.estimate.summary}</span>
      </div>
      <ul className="proposal-items">
        {p.estimate.items.map((it, i) => (
          <li key={i}>
            <span className="pi-label">{it.label}</span>
            <span className={`pi-cost ${it.cost.kind}`} title={it.cost.note}>
              {it.cost.kind === "paid" ? usd(it.cost.usd) : it.cost.kind === "llm" ? "AI draft" : it.cost.kind === "new_project" ? "project" : "free"}
            </span>
          </li>
        ))}
      </ul>
      {p.rejected?.length ? <div className="proposal-rejected">Skipped: {p.rejected.join("; ")}</div> : null}
      <div className="proposal-foot">
        {p.state === "pending" && (
          <>
            <span className="muted">{paid ? "Paid generation on fal" : "No paid generation"}</span>
            <span className="row">
              <button className="btn btn-ghost btn-sm" onClick={() => onAct(id, "dismiss")}>
                Dismiss
              </button>
              <button className="btn btn-primary btn-sm" onClick={() => onAct(id, "apply")} disabled={running} title={running ? "Wait for the current run to finish" : undefined}>
                Apply
              </button>
            </span>
          </>
        )}
        {p.state === "applying" && (
          <span className="row" style={{ gap: 8 }}>
            <span className="spinner" /> Applying…
          </span>
        )}
        {p.state === "applied" && (
          <span className="row ok-text" style={{ gap: 6 }}>
            <IconCheck size={13} /> Applied{p.result ? ` · ${p.result}` : ""}
          </span>
        )}
        {p.state === "dismissed" && <span className="muted">Dismissed</span>}
        {p.state === "failed" && (
          <span className="row err-text" style={{ gap: 6 }}>
            <IconAlert size={13} /> {p.error ?? "Failed"}
          </span>
        )}
      </div>
    </div>
  );
}
