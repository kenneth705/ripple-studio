/**
 * Project create / patch (contracts §3, §8). PATCH applies invalidation via @ripple/core.
 */
import { isVideoAd } from "./video-ad-kind";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { changedDependencyKeys, invalidateAssets } from "@ripple/core";
import { clearApproval, CreateProjectBody, Manifest, PatchProjectBody, SCHEMA_VERSION, WORKFLOW_PARAMS, type ReferenceInput, type Workflow } from "@ripple/core/schema";
import { defaultBrand } from "./backend";
import { copyForBrand, nextBrand } from "./brand-change";
import { brandBindingOps, copyBindingOps } from "./design-binding";
import { applyDesignOps, familyFor, type DesignOpInput } from "@ripple/design";
import { ApiError } from "./http";
import { isSafeId } from "./media-types";
import { projectDir } from "./paths";
import { drivingInput } from "./registry";
import { INPUT_URL, materializeUpload } from "./uploads";
import { activeRun } from "./runs";
import { loadCustomOptions, marketCopy, marketPresetKeys, resolveOptionParams } from "./options";
import type { CustomOptions } from "./registry";
import { loadManifest, saveManifest } from "./store";

const now = () => new Date().toISOString();

/** Brief fields a new B-roll project from an uploaded reference reads off the video on its first analyze. */
export const BRIEF_FROM_SOURCE_FIELDS = ["product", "audience", "goal", "approved_copy.headline", "approved_copy.subhead", "approved_copy.cta_text"] as const;

/** Option values must exist in the registry (built-in or user-added); custom options bring their profile / preset. */
function validateParams(workflow: Workflow, params: Record<string, unknown>, custom: CustomOptions): Record<string, unknown> {
  return WORKFLOW_PARAMS[workflow].parse(resolveOptionParams(workflow, params, custom)) as Record<string, unknown>;
}

/**
 * Reference urls a manifest may carry: fixtures/... (no traversal), inputs/<sha256>.<ext> (a project upload) or
 * https. Anything else (absolute paths, ../, file:, data:) is refused so an API body can't point a pipeline at an
 * arbitrary file on the machine.
 */
export function assertSafeReferences(refs: { id: string; url: string }[]): void {
  for (const r of refs) {
    if (!isSafeId(r.id)) throw new ApiError(400, "invalid_reference", `reference id "${r.id}" is not allowed`);
    const u = r.url;
    const ok =
      INPUT_URL.test(u) ||
      (/^fixtures\/[A-Za-z0-9._/-]+$/.test(u) && !u.split("/").some((s) => s === ".." || s === "." || s === "")) ||
      /^https:\/\/\S+$/.test(u);
    if (!ok) throw new ApiError(400, "invalid_reference", `reference url "${u}" is not allowed (fixtures/…, an upload or https only)`);
  }
}

/**
 * Every inputs/<sha256> reference must exist in the project folder: clone it from the upload library when missing
 * (a sibling project made from another project's brief, e.g. a treatment switch, gets its own copy).
 */
export async function materializeReferences(projectId: string, refs: ReferenceInput[]): Promise<ReferenceInput[]> {
  const out: ReferenceInput[] = [];
  for (const r of refs) {
    const hit = INPUT_URL.exec(r.url);
    if (!hit || (await fs.access(path.join(projectDir(projectId), r.url)).then(() => true, () => false))) {
      out.push(r);
      continue;
    }
    const made = await materializeUpload(projectId, hit[1]!, r.role);
    out.push({ ...made, id: r.id, description: r.description ?? made.description });
  }
  return out;
}

export async function createProject(raw: unknown, opts: { id?: string } = {}): Promise<Manifest> {
  const body = CreateProjectBody.parse(raw);
  assertSafeReferences(body.brief.references);
  const ts = now();
  const id = opts.id ?? `${body.workflow}-${randomBytes(4).toString("hex")}`;
  if (!isSafeId(id)) throw new ApiError(400, "invalid_id", "bad project id");
  if (await loadManifest(id)) throw new ApiError(409, "exists", `project ${id} already exists`);
  const references = await materializeReferences(id, body.brief.references);
  const m = Manifest.parse({
    schema_version: SCHEMA_VERSION,
    id,
    name: body.name,
    workflow: body.workflow,
    created_at: ts,
    updated_at: ts,
    brief: { ...body.brief, references },
    brand: body.brand ?? (await defaultBrand()),
    params: validateParams(body.workflow, body.params, await loadCustomOptions()),
    aspect_ratios: body.aspect_ratios ?? ["9:16", "4:5", "1:1"],
    composition: { template: body.workflow },
  });
  return saveManifest(m);
}

export async function getProjectOr404(id: string): Promise<Manifest> {
  if (!isSafeId(id)) throw new ApiError(400, "invalid_id", "bad project id");
  const m = await loadManifest(id);
  if (!m) throw new ApiError(404, "not_found", `project ${id} not found`);
  return m;
}

export async function patchProject(id: string, raw: unknown): Promise<Manifest> {
  const parsed = PatchProjectBody.parse(raw);
  // zod may fill defaults (e.g. claims: []) for keys the client never sent; keep only sent keys.
  const sent = (raw ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const only = <T extends object>(obj: T | undefined, keysFrom: object | undefined): T | undefined =>
    obj && keysFrom ? (Object.fromEntries(Object.entries(obj).filter(([k]) => k in keysFrom)) as T) : undefined;
  const body = {
    ...parsed,
    brief: only(parsed.brief, sent.brief),
    brand: only(parsed.brand, sent.brand),
    params: only(parsed.params, sent.params),
  };
  const prev = await getProjectOr404(id);
  if (activeRun(id)) throw new ApiError(409, "run_active", "A run is in progress; wait for it to finish before editing.");
  if (body.brief?.references) {
    assertSafeReferences(body.brief.references);
    // The input a pipeline is built from never changes under existing paid assets: a new one is a new project.
    const drive = drivingInput(prev.workflow);
    const refId = drive?.param ? (prev.params as Record<string, unknown>)[drive.param] : undefined;
    const before = prev.brief.references.find((r) => r.id === refId);
    const after = body.brief.references.find((r) => r.id === refId);
    if (drive && before && (!after || after.url !== before.url))
      throw new ApiError(409, "starts_new_project", `A new ${drive.label.toLowerCase()} starts a new project; create one instead.`);
    body.brief = { ...body.brief, references: await materializeReferences(id, body.brief.references) };
  }
  // Copy typed by the user before the first run wins over copy read off the static; the static still fills the fields
  // left empty (offer, fine print…) when analyze reads it.
  if (body.brief?.approved_copy && (prev.params as Record<string, unknown>).copy_from_source) body.params = { ...body.params, copy_from_source: "empty" };
  // B-roll from an upload: a Brief field the user changes is no longer read off the reference (typed values win).
  const pending = (prev.params as { brief_from_source?: string[] }).brief_from_source;
  if (pending?.length && body.brief) {
    const changed = (f: string) => {
      const get = (b: Record<string, unknown> | undefined) => f.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), b);
      const v = get(body.brief as Record<string, unknown>);
      return v !== undefined && v !== get(prev.brief as unknown as Record<string, unknown>);
    };
    body.params = { ...body.params, brief_from_source: pending.filter((f) => !changed(f)) };
  }
  if (drivingInput(prev.workflow)?.param && body.params && drivingInput(prev.workflow)!.param! in body.params) {
    const k = drivingInput(prev.workflow)!.param!;
    if (body.params[k] !== (prev.params as Record<string, unknown>)[k]) throw new ApiError(409, "starts_new_project", "Switching the reference starts a new project; open or create that project instead.");
  }

  // Localized B-roll: a market switch without explicit copy brings that market's approved localized copy
  // (lower third, prompt bar, checklist header...). User-entered keys that no preset defines are kept.
  const custom = await loadCustomOptions();
  const nextMarket = body.params?.market as string | undefined;
  if (prev.workflow === "localized-broll" && nextMarket && nextMarket !== prev.params.market && !body.params?.localized_copy) {
    const presetKeys = marketPresetKeys(custom);
    const own = Object.fromEntries(Object.entries((prev.params.localized_copy ?? {}) as Record<string, string>).filter(([k]) => !presetKeys.has(k)));
    body.params = { ...body.params, localized_copy: { ...marketCopy(nextMarket, custom), ...own } };
  }

  // A complete brand replaces the project's brand (preset pick / brand edits); a partial one merges (tone).
  const brand = nextBrand(prev.brand, sent.brand, body.brand);
  const brief = body.brief ? { ...prev.brief, ...body.brief } : prev.brief;
  let next: Manifest = Manifest.parse({
    ...prev,
    name: body.name ?? prev.name,
    brief: { ...brief, approved_copy: copyForBrand(brief.approved_copy, prev.brand, brand) },
    brand,
    params: body.params ? validateParams(prev.workflow, { ...prev.params, ...body.params }, custom) : prev.params,
    aspect_ratios: body.aspect_ratios ?? prev.aspect_ratios,
    composition: body.composition
      ? {
          ...prev.composition,
          variables: body.composition.variables ?? prev.composition.variables,
          aspect_overrides: body.composition.aspect_overrides ?? prev.composition.aspect_overrides,
        }
      : prev.composition,
    updated_at: now(),
  });

  // Asset invalidation from brief/brand/params changes (composition-only edits produce no keys).
  // Scene param edits (one UGC line, one shot): merge, then invalidate only `scene:<id>` for scenes that changed.
  const sceneKeys: string[] = [];
  for (const edit of parsed.scenes ?? []) {
    const sc = next.scenes.find((s) => s.id === edit.id);
    if (!sc) throw new ApiError(400, "invalid_input", `unknown scene ${edit.id}`);
    const params = { ...sc.params, ...edit.params };
    if (JSON.stringify(params) === JSON.stringify(sc.params)) continue;
    next = { ...next, scenes: next.scenes.map((s) => (s.id === sc.id ? { ...s, params } : s)) };
    sceneKeys.push(`scene:${sc.id}`);
  }

  // Copy cleared by a brand switch (old tagline / website) is end-card only: never let it invalidate generated assets.
  const keyView: Manifest = { ...next, brief: { ...next.brief, approved_copy: brief.approved_copy } };
  const depKeys = [...changedDependencyKeys(prev, keyView), ...sceneKeys];
  next = invalidateAssets(next, depKeys).manifest;

  // Composition-level changes (aspects, variables) re-run compose + render only.
  // An uploaded motion ad renders the video only: its copy / brand feed B-roll and UGC, not its own renders.
  const compChanged =
    JSON.stringify(prev.aspect_ratios) !== JSON.stringify(next.aspect_ratios) ||
    JSON.stringify(prev.composition) !== JSON.stringify(next.composition) ||
    (!isVideoAd(next) &&
      (JSON.stringify(prev.brief.approved_copy) !== JSON.stringify(next.brief.approved_copy) || JSON.stringify(prev.brand) !== JSON.stringify(next.brand)));
  if (compChanged) {
    for (const s of ["compose", "render", "review"] as const) {
      if (next.stages[s].status === "succeeded") next = { ...next, stages: { ...next.stages, [s]: { ...next.stages[s], status: "stale" } } };
    }
  }
  next = await bindDesign(prev, next);
  // An edit that changes what renders (copy, brand, brief, aspects, scenes) makes an approval stale.
  if (compChanged || depKeys.length) next = clearApproval(next, "edited after approval");
  return saveManifest(next);
}

/**
 * Design-doc projects: Copy fields drive their text layers and the brand drives colour tokens + the logo
 * (lib/design-binding.ts guards user edits). One design_history entry per PATCH that changed the design.
 */
async function bindDesign(prev: Manifest, next: Manifest): Promise<Manifest> {
  if (!prev.design || next.composition.template !== "design" || !next.design || isVideoAd(next)) return next;
  const copy = copyBindingOps(next.design, prev.brief.approved_copy, next.brief.approved_copy);
  const brandChanged = JSON.stringify(prev.brand) !== JSON.stringify(next.brand);
  const brand: { ops: DesignOpInput[]; background?: string; logo: boolean } = brandChanged ? brandBindingOps(next.design, prev.brand, next.brand) : { ops: [], logo: false };
  const ops = [...copy.ops, ...brand.ops];
  if (!ops.length && !brand.background && !brand.logo) return next;
  let design = ops.length ? applyDesignOps(next.design, ops) : next.design;
  if (brand.background) design = { ...design, background: { color: brand.background } };
  let out: Manifest = { ...next, design };
  const labels = [...copy.fields.map((f) => `copy ${f}`), ...(brand.ops.length || brand.background ? ["brand colours"] : [])];
  if (brand.logo) {
    try {
      // Free and local: the brand kit's logo file (brand vs inverse picked from the backing) replaces the logo layer.
      const { runJob } = await import("./design-edit");
      const logo = design.layers.find((l) => l.role === "logo" && l.kind === "image" && l.visible && l.src?.revisionId)!;
      const res = await runJob({ ...out, design }, { type: "logo_swap", layerId: logo.id, assetId: logo.src!.revisionId!, family: familyFor(design.base.width, design.base.height) }, { onProgress: () => {} });
      out = { ...out, design: applyDesignOps(design, [res.op]), assets: [...out.assets, ...res.assets] };
      labels.push("brand logo");
    } catch (e) {
      console.warn(`[bind ${next.id}] logo swap skipped: ${(e as Error).message}`);
    }
  }
  return { ...out, design_history: [...out.design_history, { at: now(), ops: [...ops, ...(brand.logo ? [{ op: "logo_swap" }] : [])] as unknown[], label: `Bound to ${labels.join(", ")}` }].slice(-50) };
}
