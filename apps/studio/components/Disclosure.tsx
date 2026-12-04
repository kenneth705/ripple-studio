"use client";
import { useEffect, useState } from "react";

/** Per-viewer UI memory (open panels, last tab). Storage can be missing or throw (private mode); never required. */
export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
export function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

/** Boolean preference remembered in localStorage; starts at `initial` on the server and first paint. */
export function usePref(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(initial);
  useEffect(() => {
    const s = readPref(key);
    if (s === "1" || s === "0") setV(s === "1");
  }, [key]);
  return [
    v,
    (next: boolean) => {
      setV(next);
      writePref(key, next ? "1" : "0");
    },
  ];
}

/** Collapsible section under the stage. Closed by default; open state is remembered per viewer. */
export function Disclosure({
  id,
  title,
  count,
  meta,
  actions,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  /** Small status chips beside the title (visible while closed). */
  meta?: React.ReactNode;
  /** Controls shown on the right while open. */
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = usePref(`ripple-open-${id}`, false);
  return (
    <section className="disclosure" data-open={open}>
      <div className="disclosure-head">
        <button className="disclosure-toggle" aria-expanded={open} aria-controls={`dc-${id}`} onClick={() => setOpen(!open)}>
          <svg className="caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
            <path d="M3 1.5 6.5 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="disclosure-title">{title}</span>
          {count !== undefined && <span className="disclosure-count num">{count}</span>}
        </button>
        <div className="disclosure-meta">{meta}</div>
        {open && actions && <div className="disclosure-actions">{actions}</div>}
      </div>
      {open && (
        <div className="disclosure-body" id={`dc-${id}`}>
          {children}
        </div>
      )}
    </section>
  );
}
