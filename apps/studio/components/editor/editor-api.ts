"use client";
import type { Manifest } from "@ripple/core/schema";
import type { DesignOpInput } from "@ripple/design";
import type { EditProposal } from "@/lib/design-edit";
import type { EditSelection } from "@/lib/design-edit-plan";

export type { EditProposal };
export type DesignState = { manifest: Manifest; can_undo: boolean; can_redo: boolean; undo_label?: string; redo_label?: string };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json" }, cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message ?? `${res.status} ${res.statusText}`);
  return body as T;
}

const base = (id: string) => `/api/projects/${encodeURIComponent(id)}/design`;

export const designApi = {
  state: (id: string) => call<DesignState>(`${base(id)}/ops`),
  ops: (id: string, ops: DesignOpInput[], label: string) => call<DesignState>(`${base(id)}/ops`, { method: "PATCH", body: JSON.stringify({ ops, label }) }),
  undo: (id: string) => call<DesignState>(`${base(id)}/undo`, { method: "POST" }),
  redo: (id: string) => call<DesignState>(`${base(id)}/redo`, { method: "POST" }),
  propose: (id: string, prompt: string, selection: EditSelection) => call<EditProposal>(`${base(id)}/edit`, { method: "POST", body: JSON.stringify({ prompt, selection }) }),
  apply: (id: string, proposalId: string) => call<{ proposal: EditProposal; state?: DesignState }>(`${base(id)}/edit/apply`, { method: "POST", body: JSON.stringify({ proposal_id: proposalId }) }),
  dismiss: (id: string, proposalId: string) => call<{ proposal: EditProposal }>(`${base(id)}/edit/apply`, { method: "POST", body: JSON.stringify({ proposal_id: proposalId, action: "dismiss" }) }),
};

export const fileUrl = (projectId: string, localPath: string) => `/api/projects/${encodeURIComponent(projectId)}/files/${localPath.split("/").map(encodeURIComponent).join("/")}`;

/** HyperFrames runtime parent → frame control (see packages/design/src/design-compile.ts protocol notes). */
export const control = {
  play: () => ({ source: "hf-parent", type: "control", action: "play" }),
  pause: () => ({ source: "hf-parent", type: "control", action: "pause" }),
  seek: (timeSeconds: number) => ({ source: "hf-parent", type: "control", action: "seek", timeSeconds: Math.max(0, timeSeconds) }),
  muted: (muted: boolean) => ({ source: "hf-parent", type: "control", action: "set-muted", muted }),
};
