"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Manifest, ProgressEvent } from "@ripple/core/schema";

export type RunState = {
  run_id: string;
  status: "running" | "succeeded" | "failed" | "aborted";
  error?: string;
  events: ProgressEvent[];
};

/** Server events carry a per-run `seq`; older logs fall back to a content key. */
const evKey = (e: ProgressEvent & { seq?: number }) =>
  typeof e.seq === "number" ? `${e.run_id}#${e.seq}` : `${e.run_id}|${e.ts}|${e.stage}|${e.status}|${e.asset_id ?? ""}|${e.render_id ?? ""}|${e.message ?? ""}`;

/**
 * Live project state: manifest + the current/last run's progress events via SSE
 * (contracts §8). Reconnects automatically; replays are de-duplicated.
 */
export function useProject(projectId: string | null, initial: Manifest | null) {
  const [manifest, setManifest] = useState<Manifest | null>(initial);
  const [run, setRun] = useState<RunState | null>(null);
  const [connected, setConnected] = useState(false);
  /** Live chat thread pushed by the server while a proposal applies (null until the first `chat` event). */
  const [chat, setChat] = useState<unknown>(null);
  const seen = useRef(new Set<string>());

  useEffect(() => {
    setManifest(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    setRun(null);
    seen.current = new Set();
    const es = new EventSource(`/api/projects/${projectId}/events`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener("progress", (msg) => {
      const e = JSON.parse((msg as MessageEvent).data) as ProgressEvent;
      const k = evKey(e);
      if (seen.current.has(k)) return;
      seen.current.add(k);
      setRun((r) => {
        if (!r || r.run_id !== e.run_id) return { run_id: e.run_id, status: "running", events: [e] };
        return { ...r, events: [...r.events, e] };
      });
    });
    es.addEventListener("manifest", (msg) => setManifest(JSON.parse((msg as MessageEvent).data)));
    es.addEventListener("chat", (msg) => setChat(JSON.parse((msg as MessageEvent).data)));
    es.addEventListener("done", (msg) => {
      const d = JSON.parse((msg as MessageEvent).data) as { run_id: string; status: RunState["status"]; error?: string };
      setRun((r) => (r && r.run_id === d.run_id ? { ...r, status: d.status, error: d.error } : r ?? { run_id: d.run_id, status: d.status, error: d.error, events: [] }));
      fetch(`/api/projects/${projectId}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((m) => m && setManifest(m))
        .catch(() => {});
    });
    return () => es.close();
  }, [projectId]);

  /** Called right after POST run/regenerate so the UI flips to "running" before the first event. */
  const beginRun = useCallback((run_id: string) => {
    setRun((r) => (r?.run_id === run_id ? r : { run_id, status: "running", events: r?.run_id === run_id ? r.events : [] }));
  }, []);

  return { manifest, setManifest, run, beginRun, connected, chat };
}
