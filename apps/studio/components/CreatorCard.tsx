"use client";
/**
 * UGC Setup: who speaks (upload a person who agreed, or build one from a description), their voice, and the B-roll
 * of the same ad the video cuts to. Server: /api/projects/[id]/creator (+ /candidates), lib/creators.ts.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Manifest, UgcCreator } from "@ripple/core/schema";
import { acceptAttr, IMAGE_TYPES, VIDEO_TYPES } from "@/lib/media-types";
import { onFocusRequest, takeFocus } from "./focus";
import s from "./CreatorCard.module.css";

interface VoiceOption { id: string; gender: string; label: string }
interface LibraryCreator { id: string; name?: string; description: string; upload_id: string; voice?: string; thumb: string }
interface BrollOption { project_id: string; name: string; thumbnail?: string; render?: string }
interface View {
  creator: UgcCreator | null;
  image?: string;
  auto_voice: string;
  voices: VoiceOption[];
  library: LibraryCreator[];
  build: { count: number; usd: number; endpoint_id: string };
  broll: { current: string | null; options: BrollOption[] };
  disclosure: string;
}
interface Candidate { upload_id: string; thumb: string; src: string; cost_usd: number; cache_hit: boolean }
interface UploadMeta { id: string; kind: "image" | "video"; thumb: string; poster?: string; original_name: string }

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { cache: "no-store", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message ?? `${res.status} ${res.statusText}`);
  return body as T;
}

type Mode = "upload" | "build" | "library";
const usd = (n: number) => `$${n < 10 ? n.toFixed(2) : Math.round(n)}`;

export function CreatorCard({ manifest: m, disabled, onManifest, onPatch }: { manifest: Manifest; disabled: boolean; onManifest: (m: Manifest) => void; onPatch: (body: Record<string, unknown>) => void }) {
  const [view, setView] = useState<View | null>(null);
  const [mode, setMode] = useState<Mode>("build");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const creator = (m.params as { creator?: UgcCreator | null }).creator ?? null;

  const load = useCallback(async () => {
    try {
      setView(await call<View>(`/api/projects/${m.id}/creator`));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [m.id]);
  // Reload when the creator / B-roll params change (another tab, chat, undo).
  const key = JSON.stringify([(m.params as Record<string, unknown>).creator ?? null, (m.params as Record<string, unknown>).broll_source ?? null]);
  useEffect(() => {
    void load();
  }, [load, key]);
  useEffect(() => setEditing(false), [m.id]);

  // "Make it" (UGC) from the lifecycle strip lands here.
  useEffect(() => {
    const go = () => {
      setEditing(true);
      requestAnimationFrame(() => ref.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
    };
    if (takeFocus(m.id) === "creator") go();
    return onFocusRequest((d) => d.projectId === m.id && d.section === "creator" && (takeFocus(m.id), go()));
  }, [m.id]);

  const use = async (body: Record<string, unknown>, label: string) => {
    setBusy(label);
    setError(null);
    try {
      const r = await call<{ manifest: Manifest; view: View }>(`/api/projects/${m.id}/creator`, { method: "POST", body: JSON.stringify(body) });
      onManifest(r.manifest);
      setView(r.view);
      if (body.kind !== "voice") setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const open = editing || !creator;
  return (
    <div className="field" ref={ref} id="creator">
      <div className="input-head">
        <span className="label">Creator</span>
      </div>

      {creator && view && (
        <div className={s.current}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {view.image ? <img className={s.face} src={view.image} alt="" /> : <div className={s.face} />}
          <div className={s.who}>
            <b>{creator.name ?? (creator.kind === "built" ? creator.description.split(",")[0] : "Uploaded creator")}</b>
            <span className="muted">{creator.kind === "upload" ? "Real person · with permission" : "Built · AI-generated"}</span>
            <div className={s.row}>
              <button className="btn btn-ghost btn-sm" disabled={disabled || !!busy} onClick={() => setEditing((v) => !v)}>
                {editing ? "Keep" : "Change"}
              </button>
              <button className="btn btn-ghost btn-sm" disabled={disabled || !!busy} onClick={() => void use({ kind: "none" }, "none")} title="Go back to a generated presenter described in text">
                Remove
              </button>
            </div>
          </div>
        </div>
      )}
      {!creator && <span className="hint">No creator yet: the video uses a generated presenter. Upload a person or build one.</span>}

      {open && (
        <div className={s.panel}>
          <div className="seg" role="tablist" aria-label="Creator source">
            <button role="tab" aria-pressed={mode === "upload"} onClick={() => setMode("upload")}>Upload</button>
            <button role="tab" aria-pressed={mode === "build"} onClick={() => setMode("build")}>Build</button>
            {!!view?.library.length && <button role="tab" aria-pressed={mode === "library"} onClick={() => setMode("library")}>Saved ({view.library.length})</button>}
          </div>
          {mode === "upload" && <UploadPane disabled={disabled || !!busy} busy={busy === "upload"} onUse={(b) => void use({ kind: "upload", ...b }, "upload")} setError={setError} />}
          {mode === "build" && view && <BuildPane projectId={m.id} price={view.build} disabled={disabled || !!busy} busy={busy === "built"} onUse={(b) => void use({ kind: "built", ...b }, "built")} setError={setError} />}
          {mode === "library" && view && (
            <div className={s.grid}>
              {view.library.map((c) => (
                <button key={c.id} className={s.tile} disabled={disabled || !!busy} onClick={() => void use({ kind: "library", creator_id: c.id }, "library")} title={c.description}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={c.thumb} alt="" />
                  <span>{c.name ?? c.description.split(",")[0]}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {creator && view && (
        <div className={s.sub}>
          <label htmlFor="creator-voice" className="label">Voice</label>
          <select id="creator-voice" className="input" value={creator.voice ?? ""} disabled={disabled || !!busy} onChange={(e) => void use({ kind: "voice", voice: e.target.value || null }, "voice")}>
            <option value="">Auto ({view.auto_voice})</option>
            {view.voices.map((v) => (
              <option key={v.id} value={v.id}>{v.label}</option>
            ))}
          </select>
        </div>
      )}

      {view && <BrollPicker m={m} view={view} disabled={disabled} onPatch={onPatch} />}

      {error && <span className="hint" style={{ color: "var(--err)" }}>{error}</span>}
      {view && <span className="hint">On screen: “{view.disclosure}”.</span>}
    </div>
  );
}

function UploadPane({ disabled, busy, onUse, setError }: { disabled: boolean; busy: boolean; onUse: (b: { upload_id: string; consent: true; name?: string }) => void; setError: (e: string | null) => void }) {
  const [file, setFile] = useState<UploadMeta | null>(null);
  const [uploading, setUploading] = useState(false);
  const [consent, setConsent] = useState(false);
  const [name, setName] = useState("");
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setUploading(true);
    setError(null);
    try {
      const r = await call<{ upload: UploadMeta }>(`/api/uploads?kind=creator`, { method: "POST", body: f, headers: { "content-type": f.type || "application/octet-stream", "x-file-name": encodeURIComponent(f.name) } });
      setFile(r.upload);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setUploading(false);
    }
  };
  return (
    <div className={s.pane}>
      <label className={s.drop}>
        <input type="file" accept={acceptAttr([...IMAGE_TYPES, ...VIDEO_TYPES])} disabled={disabled || uploading} onChange={(e) => void pick(e.target.files?.[0])} hidden />
        {file ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`/api/uploads/${file.poster ?? file.thumb}`} alt="" />
            <span>{file.original_name}{file.kind === "video" ? " · a frame is used" : ""}</span>
          </>
        ) : (
          <span>{uploading ? "Uploading…" : "Choose a photo or a short video of the person"}</span>
        )}
      </label>
      <input className="input" placeholder="Name (optional)" value={name} maxLength={80} disabled={disabled} onChange={(e) => setName(e.target.value)} />
      <label className={s.consent}>
        <input type="checkbox" checked={consent} disabled={disabled} onChange={(e) => setConsent(e.target.checked)} />
        <span>I have this person’s permission to make AI video of them.</span>
      </label>
      <span className="hint">Only people who agreed. Never a public figure or anyone you are not authorised to show.</span>
      <button className="btn btn-primary btn-sm" disabled={disabled || !file || !consent} onClick={() => file && onUse({ upload_id: file.id, consent: true, ...(name.trim() ? { name: name.trim() } : {}) })}>
        {busy ? "Saving…" : "Use this person"}
      </button>
    </div>
  );
}

function BuildPane({ projectId, price, disabled, busy, onUse, setError }: { projectId: string; price: View["build"]; disabled: boolean; busy: boolean; onUse: (b: { upload_id: string; description: string; name?: string }) => void; setError: (e: string | null) => void }) {
  const [description, setDescription] = useState("");
  const [name, setName] = useState("");
  const [cands, setCands] = useState<Candidate[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [making, setMaking] = useState(false);
  const make = async (r: number) => {
    setMaking(true);
    setError(null);
    try {
      const res = await call<{ candidates: Candidate[] }>(`/api/projects/${projectId}/creator/candidates`, { method: "POST", body: JSON.stringify({ description: description.trim(), round: r }) });
      setCands(res.candidates);
      setPicked(null);
      setRound(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setMaking(false);
    }
  };
  const ok = description.trim().length >= 3;
  return (
    <div className={s.pane}>
      <textarea className="textarea" rows={2} placeholder="Age, look, setting, vibe — e.g. woman in her 30s, curly hair, bright home studio, upbeat" value={description} maxLength={400} disabled={disabled || making} onChange={(e) => setDescription(e.target.value)} />
      <button className="btn btn-sm" disabled={disabled || making || !ok} onClick={() => void make(cands.length ? round + 1 : round)} title={`${price.count} portraits from ${price.endpoint_id}`}>
        {making ? "Making…" : `${cands.length ? "More options" : `Make ${price.count} options`} · ≈${usd(price.usd)}`}
      </button>
      {cands.length > 0 && (
        <>
          <div className={s.grid}>
            {cands.map((c) => (
              <button key={c.upload_id} className={s.tile} aria-pressed={picked === c.upload_id} disabled={disabled} onClick={() => setPicked(c.upload_id)}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={c.thumb} alt="" />
              </button>
            ))}
          </div>
          <input className="input" placeholder="Name (optional)" value={name} maxLength={80} disabled={disabled} onChange={(e) => setName(e.target.value)} />
          <button className="btn btn-primary btn-sm" disabled={disabled || !picked} onClick={() => picked && onUse({ upload_id: picked, description: description.trim(), ...(name.trim() ? { name: name.trim() } : {}) })}>
            {busy ? "Saving…" : "Use this one"}
          </button>
          <span className="hint">Saved to your creators, so you can reuse them in other projects.</span>
        </>
      )}
    </div>
  );
}

function BrollPicker({ m, view, disabled, onPatch }: { m: Manifest; view: View; disabled: boolean; onPatch: (body: Record<string, unknown>) => void }) {
  const p = m.params as { format?: string; format_profile?: string };
  const cuts = (p.format_profile ?? p.format) === "creator-with-broll";
  const cur = view.broll.options.find((o) => o.project_id === view.broll.current);
  if (!view.broll.options.length && !view.broll.current) return <span className="hint">B-roll: none yet for this ad. Make one from the lifecycle strip to cut it in.</span>;
  return (
    <div className={s.sub}>
      <label htmlFor="creator-broll" className="label">B-roll it cuts to</label>
      <div className={s.brollRow}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {cur?.thumbnail ? <img className={s.brollThumb} src={cur.thumbnail} alt="" /> : <div className={s.brollThumb} />}
        <select
          id="creator-broll"
          className="input"
          value={view.broll.current ?? ""}
          disabled={disabled}
          onChange={(e) => {
            const o = view.broll.options.find((x) => x.project_id === e.target.value);
            onPatch({ params: { broll_source: o ? { project_id: o.project_id, label: o.name } : null } });
          }}
        >
          <option value="">None</option>
          {view.broll.options.map((o) => (
            <option key={o.project_id} value={o.project_id}>{o.name}</option>
          ))}
          {view.broll.current && !cur && <option value={view.broll.current}>{view.broll.current} (not rendered)</option>}
        </select>
      </div>
      <span className="hint">
        {!cuts ? "Switch the script format to Creator + B-roll to cut this footage in." : view.broll.current ? "The creator’s voice keeps going over these shots." : "No B-roll: the creator carries the whole video."}
      </span>
    </div>
  );
}
