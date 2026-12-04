"use client";
/**
 * "Open this project on that step": the lifecycle strip's UGC "Make it" lands on the Creator card. A pending request
 * survives the project switch (the panel mounts after the new manifest arrives) and is consumed once.
 */
export type FocusSection = "creator";
const EVENT = "ripple:focus";
let pending: { projectId: string; section: FocusSection } | null = null;

export function requestFocus(projectId: string, section: FocusSection) {
  pending = { projectId, section };
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(EVENT, { detail: pending }));
}

/** The pending focus for this project, if any (consumed by `take`). */
export function peekFocus(projectId: string): FocusSection | null {
  return pending?.projectId === projectId ? pending.section : null;
}
export function takeFocus(projectId: string): FocusSection | null {
  const s = peekFocus(projectId);
  if (s) pending = null;
  return s;
}

export function onFocusRequest(fn: (d: { projectId: string; section: FocusSection }) => void): () => void {
  const h = (e: Event) => fn((e as CustomEvent).detail);
  window.addEventListener(EVENT, h);
  return () => window.removeEventListener(EVENT, h);
}
