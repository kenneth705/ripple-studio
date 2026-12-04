"use client";
import type { AspectRatio, Brand, Manifest, MarketPreset, PatchProjectBody, RequiredCopyField, RunProjectBody, Workflow } from "@ripple/core/schema";
import type { PaletteProposal } from "@ripple/core/brand";

/** A brand preset as GET /api/brands lists it. */
export type BrandPresetInfo = { id: string; name: string; builtin: boolean; brand: Brand; updated_at?: string };
import type { CustomOptions, OptionDef } from "../registry";
import type { ChatThread } from "../chat";
import type { ApprovalState, NextStep, QaBlock } from "../approval";

export type { ApprovalState, NextStep, QaBlock };

export type { ChatThread };
import { SEED_PROJECTS } from "../seeds";
import type { ProjectSummary } from "../variants";
import type { AdSummary, HistoryNode } from "../history";

export type { AdSummary, HistoryNode, ProjectSummary };

/** API error with the server's error `type` and any extra fields (e.g. `fields` of a missing_copy refusal). */
export class ApiClientError extends Error {
  constructor(message: string, public type?: string, public fields?: RequiredCopyField[]) {
    super(message);
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiClientError(body?.error?.message ?? `${res.status} ${res.statusText}`, body?.error?.type, body?.error?.fields);
  return body as T;
}

export const api = {
  list: () => call<{ projects: ProjectSummary[] }>("/api/projects"),
  /** History: every ad (projects sharing an ad_id), newest activity first. */
  ads: () => call<{ ads: AdSummary[] }>("/api/ads"),
  get: (id: string) => call<Manifest>(`/api/projects/${id}`),
  create: (workflow: Workflow) => call<Manifest>("/api/projects", { method: "POST", body: JSON.stringify(SEED_PROJECTS[workflow]) }),
  patch: (id: string, body: PatchProjectBody | Record<string, unknown>) => call<Manifest>(`/api/projects/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  copyRequirements: (id: string) => call<{ required: RequiredCopyField[] }>(`/api/projects/${id}/copy-requirements`),
  run: (id: string, body: RunProjectBody = {}) => call<{ run_id: string }>(`/api/projects/${id}/run`, { method: "POST", body: JSON.stringify(body) }),
  regenerate: (id: string, assetId: string, note?: string) =>
    call<{ run_id: string }>(`/api/projects/${id}/assets/${assetId}/regenerate`, { method: "POST", body: JSON.stringify(note ? { note } : {}) }),
  /** New project from an existing one with some params changed (another treatment / format). Nothing is generated. */
  createFrom: (m: Manifest, params: Record<string, unknown>, name: string) =>
    call<Manifest>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name, workflow: m.workflow, brief: m.brief, brand: m.brand, params: { ...m.params, ...params }, aspect_ratios: m.aspect_ratios }),
    }),
  /** New project from the workflow's declared inputs (POST /api/projects without a brief). */
  createNew: (body: { workflow: Workflow; name: string; params: Record<string, string>; inputs: Record<string, { upload: string } | { fixture: string }>; aspect_ratios?: AspectRatio[]; brand_id?: string }) =>
    call<Manifest>("/api/projects", { method: "POST", body: JSON.stringify(body) }),
  rename: (id: string, name: string) => call<Manifest>(`/api/projects/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  /** Sample-cut B-roll project with the user's video attached: make (or open) the project that follows that video. */
  rebuild: (id: string) => call<{ manifest: Manifest; created: boolean }>(`/api/projects/${id}/rebuild`, { method: "POST" }),
  /** Static → Motion project without a design doc → editable layers (in place, or a linked design master). */
  makeEditable: (id: string) => call<{ id: string; created: boolean; status: "ready" | "analyzing"; warnings: string[]; manifest: Manifest }>(`/api/projects/${id}/design/editable`, { method: "POST" }),
  /** Step review: approval state + the ad's next stage (GET changes nothing). */
  approval: (id: string) => call<ApprovalState>(`/api/projects/${id}/approve`),
  /** override: approve although QA left blocking issues (otherwise 409 qa_blocking). */
  approve: (id: string, o: { render_ids?: string[]; override?: boolean } = {}) =>
    call<ApprovalState & { manifest: Manifest }>(`/api/projects/${id}/approve`, { method: "POST", body: JSON.stringify(o) }),
  unapprove: (id: string) => call<ApprovalState & { manifest: Manifest }>(`/api/projects/${id}/approve`, { method: "DELETE" }),
  /** Make the next lifecycle stage from a project (nothing is generated until its Run). */
  /** `override`: make it although the master gate says the master needs work (409 master_needs_work otherwise). */
  derive: (id: string, to: "animate" | "broll" | "ugc", override?: boolean) =>
    call<{ projectId: string; created: boolean; note?: string }>(`/api/projects/${id}/derive`, { method: "POST", body: JSON.stringify({ to, ...(override ? { override } : {}) }) }),
  masterGate: (id: string) => call<{ gate: import("../master-gate").MasterGate }>(`/api/projects/${id}/master-gate`),
  reportOverflow: (id: string, size: string, layer_ids: string[]) =>
    call<{ gate: import("../master-gate").MasterGate }>(`/api/projects/${id}/master-gate`, { method: "POST", body: JSON.stringify({ overflow: { size, layer_ids } }) }),
  archive: (id: string) => call<{ archived_to: string }>(`/api/projects/${id}/archive`, { method: "POST" }),
  setInput: (id: string, key: string, src: { upload: string } | { fixture: string }) => call<Manifest>(`/api/projects/${id}/inputs/${key}`, { method: "PUT", body: JSON.stringify(src) }),
  clearInput: (id: string, key: string) => call<Manifest>(`/api/projects/${id}/inputs/${key}`, { method: "DELETE" }),
  chat: (id: string) => call<ChatThread>(`/api/projects/${id}/chat`),
  sendChat: (id: string, text: string) => call<ChatThread>(`/api/projects/${id}/chat`, { method: "POST", body: JSON.stringify({ text }) }),
  chatAction: (id: string, msgId: string, action: "apply" | "dismiss") =>
    call<ChatThread>(`/api/projects/${id}/chat/${msgId}`, { method: "POST", body: JSON.stringify({ action }) }),
  brands: () => call<{ brands: BrandPresetInfo[] }>("/api/brands"),
  createBrand: (name: string, from: Brand) => call<{ brand: BrandPresetInfo }>("/api/brands", { method: "POST", body: JSON.stringify({ name, from }) }),
  updateBrand: (id: string, brand: Brand) => call<{ brand: BrandPresetInfo }>(`/api/brands/${id}`, { method: "PUT", body: JSON.stringify(brand) }),
  /** Raw file body (logo PNG/WebP/SVG, inverse logo, or WOFF2/TTF/OTF font). */
  uploadBrandFile: async (id: string, kind: "logo" | "logo_inverse" | "font", file: File, name?: string) => {
    const q = new URLSearchParams({ kind, ...(name ? { name } : {}) });
    const res = await fetch(`/api/brands/${id}/files?${q}`, { method: "POST", body: file, cache: "no-store" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiClientError(body?.error?.message ?? `${res.status} ${res.statusText}`, body?.error?.type);
    return body as { brand: BrandPresetInfo };
  },
  palette: (src: { project_id: string } | { logo: string }) => call<PaletteProposal & { source: string }>("/api/brands/palette", { method: "POST", body: JSON.stringify(src) }),
  options: () => call<{ custom: CustomOptions }>("/api/options"),
  addOption: (body: Record<string, unknown>) => call<{ option: OptionDef; custom: CustomOptions }>("/api/options", { method: "POST", body: JSON.stringify(body) }),
  draftMarket: (name: string, projectId?: string) =>
    call<{ label: string; description: string; preset: MarketPreset; drafted_by: string; cost_usd?: number }>("/api/options/draft", { method: "POST", body: JSON.stringify({ name, project_id: projectId }) }),
};
