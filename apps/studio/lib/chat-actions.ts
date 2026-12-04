/**
 * Chat proposals (browser-safe): the actions the assistant may propose, their validation against the project and
 * the option registry, cost estimates and human-readable descriptions. Nothing here executes anything; the server
 * applies a proposal only when the user presses Apply (lib/chat.ts).
 */
import { z } from "zod";
import { AspectRatio, Stage, type Manifest } from "@ripple/core/schema";
import { regenerateBlock } from "@ripple/core/policy";
import { BACKEND } from "./backend";
import { generationImpact, regenerateImpact } from "./impact";
import { groupsFor, mergeOptions, slugify, workflowDef, type CustomOptions } from "./registry";

export const COPY_FIELDS = ["headline", "subhead", "body", "cta_text", "cta_url", "offer", "disclosure"] as const;
export const BRIEF_FIELDS = ["product", "audience", "goal"] as const;

const str = (max: number) => z.string().trim().min(1).max(max);

export const ChatAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("set_copy"), field: z.enum(COPY_FIELDS), value: z.string().trim().max(400) }),
  z.object({ type: z.literal("set_brief"), field: z.enum(BRIEF_FIELDS), value: str(400) }),
  z.object({ type: z.literal("set_tone"), value: str(300) }),
  z.object({ type: z.literal("set_claim"), claim_id: z.string(), approved: z.boolean() }),
  z.object({ type: z.literal("set_localized_copy"), key: z.string().regex(/^[a-z][a-z0-9_]*$/), value: z.string().trim().max(200) }),
  z.object({ type: z.literal("set_line"), scene_id: z.string(), line: str(220) }),
  z.object({ type: z.literal("set_option"), group: z.string(), value: z.string() }),
  z.object({ type: z.literal("add_option"), group: z.string(), label: str(60), description: z.string().trim().max(600).default(""), profile: z.string().optional() }),
  z.object({ type: z.literal("regenerate_asset"), asset_id: z.string(), note: z.string().trim().max(300).optional() }),
  z.object({ type: z.literal("set_aspects"), aspects: z.array(AspectRatio).min(1) }),
  z.object({ type: z.literal("run"), stage: Stage.optional() }),
]);
export type ChatAction = z.infer<typeof ChatAction>;

export type ActionCost = { kind: "free" | "paid" | "llm" | "new_project"; usd: number; note: string };
export type ProposalItem = { action: ChatAction; label: string; cost: ActionCost };
export type ProposalEstimate = { items: ProposalItem[]; paid_usd: number; free: boolean; summary: string };

/** Validate raw LLM actions against this project + registry. Invalid ones are dropped with a reason. */
export function validateActions(raw: unknown, m: Manifest, custom: CustomOptions): { actions: ChatAction[]; errors: string[] } {
  const list = Array.isArray(raw) ? raw : [];
  const actions: ChatAction[] = [];
  const errors: string[] = [];
  const groups = groupsFor(m);
  const added = new Map<string, Set<string>>();
  const optionIds = (key: string) => {
    const g = groups.find((x) => x.key === key);
    return new Set([...(g ? mergeOptions(g, custom[m.workflow]?.[key]).map((o) => o.id) : []), ...(added.get(key) ?? [])]);
  };
  for (const r of list.slice(0, 12)) {
    const p = ChatAction.safeParse(r);
    if (!p.success) {
      errors.push(`ignored an invalid action (${(r as { type?: string })?.type ?? "unknown"}): ${p.error.issues[0]?.message ?? "bad shape"}`);
      continue;
    }
    const a = p.data;
    const reject = (why: string) => errors.push(`${a.type}: ${why}`);
    switch (a.type) {
      case "set_copy":
        if (a.field === "headline" || a.field === "cta_text") {
          if (!a.value) {
            reject(`${a.field} cannot be empty`);
            continue;
          }
        }
        if (m.brief.approved_copy[a.field] === a.value) continue;
        break;
      case "set_claim":
        if (!m.brief.claims.some((c) => c.id === a.claim_id)) {
          reject(`unknown claim ${a.claim_id}`);
          continue;
        }
        break;
      case "set_localized_copy":
        if (m.workflow !== "localized-broll") {
          reject("localized copy only exists in Localized B-roll");
          continue;
        }
        break;
      case "set_line":
        if (m.workflow !== "ugc" || !m.scenes.some((s) => s.id === a.scene_id)) {
          reject(`unknown scene ${a.scene_id}`);
          continue;
        }
        break;
      case "set_option": {
        if (!groups.some((g) => g.key === a.group)) {
          reject(workflowDef(m.workflow).groups.some((g) => g.key === a.group) ? `${a.group} doesn't apply to an editable design (use Animate for motion)` : `no option group "${a.group}" in this workflow`);
          continue;
        }
        if (!optionIds(a.group).has(a.value)) {
          reject(`unknown ${a.group} "${a.value}"`);
          continue;
        }
        if ((m.params as Record<string, unknown>)[a.group] === a.value) continue;
        break;
      }
      case "add_option": {
        const g = groups.find((x) => x.key === a.group);
        if (!g) {
          reject(`no option group "${a.group}"`);
          continue;
        }
        const id = slugify(a.label);
        if (!id || optionIds(a.group).has(id)) {
          reject(`${a.label} already exists`);
          continue;
        }
        if (g.profiles && !g.profiles.some((p) => p.id === a.profile)) {
          reject(`${a.label} needs a ${g.profileLabel ?? "profile"}: ${g.profiles.map((p) => p.id).join(" | ")}`);
          continue;
        }
        added.set(a.group, new Set([...(added.get(a.group) ?? []), id]));
        break;
      }
      case "regenerate_asset": {
        const asset = m.assets.find((x) => x.id === a.asset_id);
        const block = regenerateBlock(asset, m, BACKEND.id);
        if (block) {
          reject(block.code === "mock_asset" ? block.message : `${a.asset_id} cannot be regenerated`);
          continue;
        }
        break;
      }
    }
    actions.push(a);
  }
  return { actions, errors };
}

/** PATCH body for the in-place edits of a proposal (copy, brief, tone, claims, localized copy, lines, patch-mode options, aspects). */
export function patchBody(m: Manifest, actions: ChatAction[]): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const brief: Record<string, unknown> = {};
  const copy: Record<string, unknown> = { ...m.brief.approved_copy };
  let copyChanged = false;
  let claims = m.brief.claims;
  const params: Record<string, unknown> = {};
  const lc: Record<string, string> = { ...((m.params as Record<string, unknown>).localized_copy as Record<string, string> | undefined) };
  let lcChanged = false;
  const scenes: { id: string; params: Record<string, unknown> }[] = [];
  const groups = workflowDef(m.workflow).groups;
  for (const a of actions) {
    if (a.type === "set_copy") {
      copyChanged = true;
      if (a.value) copy[a.field] = a.value;
      else delete copy[a.field];
    } else if (a.type === "set_brief") brief[a.field] = a.value;
    else if (a.type === "set_tone") body.brand = { tone: a.value };
    else if (a.type === "set_claim") claims = claims.map((c) => (c.id === a.claim_id ? { ...c, approved: a.approved } : c));
    else if (a.type === "set_localized_copy") {
      lcChanged = true;
      if (a.value) lc[a.key] = a.value;
      else delete lc[a.key];
    } else if (a.type === "set_line") scenes.push({ id: a.scene_id, params: { line: a.line, caption: a.line } });
    else if (a.type === "set_option" && groups.find((g) => g.key === a.group)?.mode === "patch") params[a.group] = a.value;
    else if (a.type === "set_aspects") body.aspect_ratios = a.aspects;
  }
  if (copyChanged) brief.approved_copy = copy;
  if (claims !== m.brief.claims) brief.claims = claims;
  if (Object.keys(brief).length) body.brief = brief;
  if (lcChanged) params.localized_copy = lc;
  if (Object.keys(params).length) body.params = params;
  if (scenes.length) body.scenes = scenes;
  return body;
}

const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const usdFmt = (n: number) => (n === 0 ? "$0.00" : n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);

export function describeAction(a: ChatAction, m: Manifest, custom: CustomOptions): string {
  const groups = workflowDef(m.workflow).groups;
  const optLabel = (key: string, id: string) => {
    const g = groups.find((x) => x.key === key);
    return (g && mergeOptions(g, custom[m.workflow]?.[key]).find((o) => o.id === id)?.label) ?? id;
  };
  switch (a.type) {
    case "set_copy":
      return a.value ? `${a.field.replace("_", " ")}: “${short(a.value)}”` : `Remove the ${a.field.replace("_", " ")}`;
    case "set_brief":
      return `Brief ${a.field}: “${short(a.value)}”`;
    case "set_tone":
      return `Tone of voice: “${short(a.value)}”`;
    case "set_claim":
      return `${a.approved ? "Use" : "Stop using"} claim “${short(m.brief.claims.find((c) => c.id === a.claim_id)?.text ?? a.claim_id, 48)}”`;
    case "set_localized_copy":
      return `${a.key.replace(/_/g, " ")}: “${short(a.value)}”`;
    case "set_line": {
      const s = m.scenes.find((x) => x.id === a.scene_id);
      return `Line ${s ? s.index + 1 : a.scene_id}: “${short(a.line)}”`;
    }
    case "set_option":
      return `${groups.find((g) => g.key === a.group)?.label ?? a.group}: ${optLabel(a.group, a.value)}`;
    case "add_option":
      return `Add ${groups.find((g) => g.key === a.group)?.noun ?? a.group} “${a.label}”`;
    case "regenerate_asset": {
      const asset = m.assets.find((x) => x.id === a.asset_id);
      return `Regenerate ${asset?.role.replace(/_/g, " ") ?? a.asset_id}${asset?.scene_id ? ` (${asset.scene_id})` : ""}${a.note ? ` — ${short(a.note, 50)}` : ""}`;
    }
    case "set_aspects":
      return `Aspects: ${a.aspects.join(", ")}`;
    case "run":
      return a.stage === "compose" || a.stage === "render" ? "Re-render" : "Run the pipeline";
  }
}

/**
 * Per-action cost: in-place edits are free unless core's rules say they invalidate generated assets (then their
 * original price); regeneration costs the asset and its dependants; a new project-mode option is a new project
 * generated on Run; drafting a market preset is one LLM call.
 */
export function estimateProposal(m: Manifest, actions: ChatAction[], custom: CustomOptions): ProposalEstimate {
  const groups = workflowDef(m.workflow).groups;
  const items: ProposalItem[] = [];
  const editTypes = new Set(["set_copy", "set_brief", "set_tone", "set_claim", "set_localized_copy", "set_line", "set_aspects"]);
  for (const a of actions) {
    let cost: ActionCost = { kind: "free", usd: 0, note: "re-render only" };
    if (editTypes.has(a.type) || (a.type === "set_option" && groups.find((g) => g.key === a.group)?.mode === "patch")) {
      const imp = generationImpact(m, patchBody(m, [a]));
      if (imp) cost = { kind: "paid", usd: imp.usd, note: `regenerates ${imp.assets} asset${imp.assets === 1 ? "" : "s"}` };
      else if (a.type === "set_aspects") cost = { kind: "free", usd: 0, note: "re-compose + render" };
    } else if (a.type === "set_option") {
      cost = { kind: "new_project", usd: 0, note: "opens its project (new ones generate on Run)" };
    } else if (a.type === "add_option") {
      const g = groups.find((x) => x.key === a.group);
      cost = g?.preset ? { kind: "llm", usd: 0.01, note: "AI drafts its preset" } : { kind: "free", usd: 0, note: "saved to the option list" };
    } else if (a.type === "regenerate_asset") {
      const imp = regenerateImpact(m, a.asset_id);
      cost = { kind: "paid", usd: imp?.usd ?? 0, note: `new generation${imp && imp.assets > 1 ? ` + ${imp.assets - 1} dependant${imp.assets > 2 ? "s" : ""}` : ""}` };
    } else if (a.type === "run") {
      cost = { kind: "free", usd: 0, note: "cached assets are free" };
    }
    items.push({ action: a, label: describeAction(a, m, custom), cost });
  }
  // The combined patch can invalidate fewer assets than the sum of its parts (shared dependants): use the combined figure.
  const editsPaid = generationImpact(m, patchBody(m, actions))?.usd ?? 0;
  const otherPaid = items.filter((i) => !editTypes.has(i.action.type) && i.action.type !== "set_option").reduce((s, i) => s + i.cost.usd, 0);
  const paid = Math.round((editsPaid + otherPaid) * 100) / 100;
  const free = items.every((i) => i.cost.kind === "free");
  const summary = free ? "Free · re-render only" : paid > 0 ? `≈${usdFmt(paid)} in fal generation` : "No paid generation now";
  return { items, paid_usd: paid, free, summary };
}
