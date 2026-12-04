/**
 * Per-project chat (data/projects/<id>/chat.json). A user message goes to an LLM via fal with a compact project
 * summary and the allowed-actions schema; the reply is a short answer plus a proposed change set, validated and
 * priced (lib/chat-actions.ts). Nothing executes until the user presses Apply; then the server applies it through the
 * studio's own operations (PATCH, regenerate, run) and streams notes into the thread (SSE `chat` events).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { renderVariant, type Manifest } from "@ripple/core/schema";
import { canRegenerate } from "@ripple/core/policy";
import { z } from "zod";
import { BACKEND } from "./backend";
import { COPY_FIELDS, ChatAction, estimateProposal, patchBody, validateActions, type ProposalEstimate } from "./chat-actions";
import { ApiError } from "./http";
import { callLlm, chatModel, extractJson } from "./llm";
import { addOption, draftMarket, loadCustomOptions } from "./options";
import { projectDir } from "./paths";
import { createProject, getProjectOr404, patchProject } from "./projects";
import { groupsFor, mergeOptions, workflowDef, type CustomOptions } from "./registry";
import { activeRun, lastRun, publish, startRun, subscribe } from "./runs";
import { orphanAssetIds } from "./rules";
import { listManifests, writeFileAtomic } from "./store";
import { sameGroup } from "./variants";

export type ProposalState = "pending" | "applying" | "applied" | "dismissed" | "failed";
export interface Proposal {
  actions: ChatAction[];
  estimate: ProposalEstimate;
  /** Actions the model proposed that failed validation (shown, never applied). */
  rejected?: string[];
  state: ProposalState;
  result?: string;
  error?: string;
  /** Project the proposal ended up in (a treatment / format switch opens another project). */
  project_id?: string;
  render_ids?: string[];
}
export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "event";
  text: string;
  ts: string;
  tone?: "ok" | "err" | "info";
  proposal?: Proposal;
  /** Assistant messages: fal endpoint + model that wrote it, and its cost. */
  model?: string;
  cost_usd?: number;
}
export interface ChatThread {
  project_id: string;
  messages: ChatMessage[];
}

const file = (id: string) => path.join(projectDir(id), "chat.json");
const now = () => new Date().toISOString();
const newId = () => `msg-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

export async function loadThread(projectId: string): Promise<ChatThread> {
  try {
    const raw = JSON.parse(await fs.readFile(file(projectId), "utf8")) as ChatThread;
    return { project_id: projectId, messages: Array.isArray(raw.messages) ? raw.messages : [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { project_id: projectId, messages: [] };
    throw e;
  }
}

// One writer per project: read-modify-write chained so concurrent notes never clobber each other.
const g = globalThis as unknown as { __rippleChatLocks?: Map<string, Promise<unknown>> };
const locks = (g.__rippleChatLocks ??= new Map());
async function mutate(projectId: string, fn: (t: ChatThread) => void): Promise<ChatThread> {
  const prev = locks.get(projectId) ?? Promise.resolve();
  const next = prev.then(async () => {
    const t = await loadThread(projectId);
    fn(t);
    await writeFileAtomic(file(projectId), JSON.stringify(t, null, 2));
    publish(projectId, { event: "chat", data: t });
    return t;
  });
  locks.set(projectId, next.catch(() => {}));
  return next;
}

const note = (projectId: string, text: string, tone: ChatMessage["tone"] = "info") =>
  mutate(projectId, (t) => void t.messages.push({ id: newId(), role: "event", text, tone, ts: now() }));

const setProposal = (projectId: string, msgId: string, patch: Partial<Proposal>) =>
  mutate(projectId, (t) => {
    const msg = t.messages.find((x) => x.id === msgId);
    if (msg?.proposal) msg.proposal = { ...msg.proposal, ...patch };
  });

// ---------------------------------------------------------------------------------------------------------------
// Project summary + prompt
// ---------------------------------------------------------------------------------------------------------------

const clip = (s: unknown, n: number) => (typeof s === "string" ? (s.length > n ? `${s.slice(0, n - 1)}…` : s) : undefined);

/** Compact, model-facing summary: brief, copy, options, scenes, current assets (ids + roles) and latest renders. */
export function projectSummary(m: Manifest, custom: CustomOptions): Record<string, unknown> {
  const p = m.params as Record<string, unknown>;
  const orphans = orphanAssetIds(m);
  const assets = m.assets.filter((a) => a.status !== "superseded" && !orphans.has(a.id));
  const latest = new Map<string, Manifest["renders"][number]>();
  for (const r of [...m.renders].filter((r) => r.status === "succeeded").sort((a, b) => a.created_at.localeCompare(b.created_at))) latest.set(r.aspect, r);
  return {
    workflow: m.workflow,
    name: m.name,
    brief: {
      product: m.brief.product,
      audience: m.brief.audience,
      goal: m.brief.goal,
      approved_copy: Object.fromEntries(Object.entries(m.brief.approved_copy).filter(([k, v]) => k !== "extra" && v)),
      claims: m.brief.claims.map((c) => ({ id: c.id, text: c.text, approved: c.approved })),
    },
    tone: m.brand.tone,
    aspect_ratios: m.aspect_ratios,
    options: groupsFor(m).map((gr) => ({
      group: gr.key,
      mode: gr.mode,
      current: p[gr.key],
      choices: mergeOptions(gr, custom[m.workflow]?.[gr.key]).map((o) => ({ id: o.id, label: o.label, custom: !o.builtin || undefined })),
      profiles: gr.profiles?.map((x) => x.id),
    })),
    ...(m.workflow === "localized-broll" ? { localized_copy: p.localized_copy ?? {} } : {}),
    ...(m.workflow === "ugc" ? { presenter: p.presenter } : {}),
    scenes: [...m.scenes]
      .sort((a, b) => a.index - b.index)
      .map((s) => ({ id: s.id, index: s.index, description: clip(s.description, 80), line: clip((s.params as Record<string, unknown>).line, 120) })),
    assets: assets.slice(0, 40).map((a) => ({
      id: a.id,
      role: a.role,
      kind: a.kind,
      scene_id: a.scene_id,
      can_regenerate: canRegenerate(a, m, BACKEND.id),
      prompt: clip(a.input.prompt, 90),
    })),
    latest_renders: [...latest.values()].map((r) => ({ aspect: r.aspect, created_at: r.created_at, variant: r.variant })),
  };
}

const ACTIONS_DOC = `Allowed actions (JSON objects, "type" first):
- {"type":"set_copy","field":"${COPY_FIELDS.join('"|"')}","value":"..."}  approved on-screen copy; free re-render unless it feeds generation
- {"type":"set_brief","field":"product"|"audience"|"goal","value":"..."}
- {"type":"set_tone","value":"..."}
- {"type":"set_claim","claim_id":"...","approved":true|false}  only existing claims
- {"type":"set_localized_copy","key":"lower_third_title"|"lower_third_subtitle"|"prompt_text"|"checklist_title"|"checklist_subtitle"|"subhead","value":"..."}  Localized B-roll only
- {"type":"set_line","scene_id":"...","line":"..."}  UGC only: one spoken line (re-voices that beat: paid)
- {"type":"set_option","group":"<group>","value":"<existing option id>"}
- {"type":"add_option","group":"<group>","label":"...","description":"...","profile":"<profile id, required when the group lists profiles>"}  then set_option to "<slug of label>"
- {"type":"regenerate_asset","asset_id":"<id with can_regenerate true>","note":"what to change in its prompt"}  paid; it re-renders by itself
- {"type":"set_aspects","aspects":["9:16","4:5","1:1"]}
- {"type":"run"}  re-run the pipeline so the change shows in a new render (cached assets are free)`;

function systemPrompt(): string {
  return [
    "You are the creative assistant inside Creative Studio, a tool that turns approved ad briefs into videos (fal generation, Hyperframes rendering).",
    "The user gives feedback on the current project. Answer in at most two short sentences, then propose the smallest set of actions that does what they asked.",
    "Rules: change only what was asked. Prefer free edits (copy, options, aspects) over paid regeneration. Keep copy on-brand and approved-claims-only: never invent statistics, prices, awards or customer names. Headlines stay short. If the request is unclear or impossible with the actions, ask one question and propose no actions.",
    "End any change set with {\"type\":\"run\"} unless it only regenerates assets (they re-render by themselves) or only adds options.",
    ACTIONS_DOC,
    'Return ONLY one JSON object: {"reply":"...","actions":[...]}',
  ].join("\n\n");
}

const LlmReply = z.object({ reply: z.string().default(""), actions: z.array(z.unknown()).default([]) });

// ---------------------------------------------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------------------------------------------

export async function postUserMessage(projectId: string, text: string): Promise<ChatThread> {
  const m = await getProjectOr404(projectId);
  const custom = await loadCustomOptions();
  const prior = await loadThread(projectId);
  const userMsg: ChatMessage = { id: newId(), role: "user", text, ts: now() };
  await mutate(projectId, (t) => void t.messages.push(userMsg));

  try {
    const history = prior.messages
      .filter((x) => x.role !== "event")
      .slice(-8)
      .map((x) => `${x.role === "user" ? "User" : "Assistant"}: ${x.text}${x.proposal ? ` [proposal ${x.proposal.state}: ${x.proposal.estimate.items.map((i) => i.label).join("; ")}]` : ""}`)
      .join("\n");
    const prompt = `PROJECT:\n${JSON.stringify(projectSummary(m, custom))}\n\n${history ? `CONVERSATION SO FAR:\n${history}\n\n` : ""}User: ${text}`;
    const r = BACKEND.id === "mock" ? mockReply(m, text) : await callLlm({ system: systemPrompt(), prompt, model: chatModel(), maxTokens: 4000, temperature: 0.2 });
    if (process.env.RIPPLE_CHAT_DEBUG === "1") console.log("[chat raw]", JSON.stringify(r.text).slice(0, 1500));
    let parsed: z.infer<typeof LlmReply>;
    try {
      parsed = LlmReply.parse(extractJson(r.text));
    } catch {
      parsed = { reply: r.text.trim().slice(0, 600), actions: [] };
    }
    const { actions, errors } = validateActions(parsed.actions, m, custom);
    const reply: ChatMessage = {
      id: newId(),
      role: "assistant",
      text: parsed.reply || (actions.length ? "Here is what I would change." : "I could not turn that into a change; can you say it another way?"),
      ts: now(),
      model: `${r.endpoint_id} · ${r.model}`,
      cost_usd: r.cost_usd,
      ...(actions.length ? { proposal: { actions, estimate: estimateProposal(m, actions, custom), rejected: errors.length ? errors : undefined, state: "pending" as const } } : {}),
    };
    return mutate(projectId, (t) => void t.messages.push(reply));
  } catch (e) {
    return mutate(projectId, (t) => void t.messages.push({ id: newId(), role: "event", tone: "err", text: `Assistant unavailable: ${(e as Error).message}`, ts: now() }));
  }
}

export async function dismissProposal(projectId: string, msgId: string): Promise<ChatThread> {
  return setProposal(projectId, msgId, { state: "dismissed" });
}

/** Apply a pending proposal in the background; progress lands in the thread. */
export async function applyProposal(projectId: string, msgId: string): Promise<void> {
  const thread = await loadThread(projectId);
  const msg = thread.messages.find((x) => x.id === msgId);
  if (!msg?.proposal) throw new ApiError(404, "not_found", "no such proposal");
  if (msg.proposal.state !== "pending") throw new ApiError(409, "not_pending", `proposal is ${msg.proposal.state}`);
  if (activeRun(projectId)) throw new ApiError(409, "run_active", "A run is in progress; apply when it finishes.");
  await setProposal(projectId, msgId, { state: "applying" });
  void execute(projectId, msgId, msg.proposal.actions).catch(async (e) => {
    await setProposal(projectId, msgId, { state: "failed", error: (e as Error).message });
    await note(projectId, `Could not apply: ${(e as Error).message}`, "err");
  });
}

async function execute(projectId: string, msgId: string, actions: ChatAction[]) {
  const started = now();
  let m = await getProjectOr404(projectId);
  let target = projectId;
  // A design project has no project-mode groups (groupsFor), so it is never cloned into a legacy template project.
  const groups = groupsFor(m);

  // 1. New options.
  for (const a of actions) {
    if (a.type !== "add_option") continue;
    const gr = groups.find((x) => x.key === a.group)!;
    if (gr.preset === "market") {
      await note(projectId, `Drafting a preset for ${a.label}…`);
      const d = await draftMarket(a.label, m.brief);
      await addOption({ workflow: m.workflow, group: gr.key, label: a.label, description: a.description || d.description, preset: d.preset, drafted_by: d.drafted_by });
      await note(projectId, `Added ${gr.noun} “${a.label}” (${d.preset.city}). Review it any time from the ${gr.label} menu.`, "ok");
    } else {
      await addOption({ workflow: m.workflow, group: gr.key, label: a.label, description: a.description, profile: a.profile });
      await note(projectId, `Added ${gr.noun} “${a.label}”.`, "ok");
    }
  }

  // 2. Project-mode option switches open (or create) the sibling project; edits then apply there.
  for (const a of actions) {
    if (a.type !== "set_option") continue;
    const gr = groups.find((x) => x.key === a.group);
    if (gr?.mode !== "project") continue;
    const all = await listManifests();
    const sib = all
      .filter((x) => x.id !== m.id && sameGroup(x, m) && (renderVariant(x) as Record<string, unknown>)[a.group] === a.value)
      .sort((x, y) => y.renders.length - x.renders.length)[0];
    if (sib) {
      target = sib.id;
      await note(projectId, `Switched to the ${gr.noun} project “${sib.name}”.`, "ok");
    } else {
      const base = m.name.split(" · ")[0];
      const label = mergeOptions(gr, (await loadCustomOptions())[m.workflow]?.[gr.key]).find((o) => o.id === a.value)?.label ?? a.value;
      const created = await createProject({ name: `${base} · ${label}`, workflow: m.workflow, brief: m.brief, brand: m.brand, params: { ...m.params, [a.group]: a.value }, aspect_ratios: m.aspect_ratios });
      target = created.id;
      await note(projectId, `Created the ${gr.noun} project “${created.name}”. It generates on Run.`, "ok");
    }
    m = await getProjectOr404(target);
  }

  // 3. In-place edits: one PATCH (core invalidation decides what, if anything, regenerates).
  const body = patchBody(m, actions);
  let patched = false;
  if (Object.keys(body).length) {
    m = await patchProject(target, body);
    patched = true;
    const inv = m.assets.filter((a) => a.invalidated && a.status !== "superseded").length;
    await note(projectId, inv ? `Saved. ${inv} asset${inv === 1 ? "" : "s"} will regenerate.` : "Saved. No generation needed: re-composing and rendering.", "ok");
  }

  // 4. Regenerations (each one re-renders), then 5. a run when edits need one.
  const regens = actions.filter((a) => a.type === "regenerate_asset");
  for (const a of regens) {
    if (target !== projectId) {
      await note(projectId, `Skipped regenerating ${a.asset_id}: it belongs to the original project.`, "err");
      continue;
    }
    await note(projectId, `Regenerating ${a.asset_id.replace(/-[0-9a-f]{6,}$/, "")}${a.note ? ` (${a.note})` : ""}…`);
    await runAndWait(target, { type: "regenerate", assetId: a.asset_id, note: a.note });
  }
  const wantsRun = actions.some((a) => a.type === "run") || (patched && regens.length === 0);
  if (wantsRun) {
    await note(projectId, "Running the pipeline…");
    await runAndWait(target, { type: "run" });
  }

  const final = await getProjectOr404(target);
  const fresh = final.renders.filter((r) => r.status === "succeeded" && r.created_at >= started);
  const result = fresh.length
    ? `New render${fresh.length > 1 ? "s" : ""}: ${fresh.map((r) => r.aspect).join(", ")}.`
    : wantsRun || regens.length
      ? "Done. Renders were already up to date."
      : "Done.";
  const genCost = final.assets.filter((a) => !a.cache_hit && a.created_at >= started).reduce((s, a) => s + (a.cost_usd ?? 0), 0);
  await setProposal(projectId, msgId, { state: "applied", result, project_id: target !== projectId ? target : undefined, render_ids: fresh.map((r) => r.id) });
  await note(projectId, `${result} fal generation this change: $${genCost.toFixed(2)}.`, "ok");
}

/** Start a run and resolve when it finishes; rejects if it fails. */
async function runAndWait(projectId: string, req: Parameters<typeof startRun>[1]): Promise<void> {
  let runId: string | null = null;
  let resolveDone!: (v: { status: string; error?: string }) => void;
  const done = new Promise<{ status: string; error?: string }>((r) => (resolveDone = r));
  const early: { run_id: string; status: string; error?: string }[] = [];
  const unsub = subscribe(projectId, (msg) => {
    if (msg.event !== "done") return;
    if (runId === null) early.push(msg.data);
    else if (msg.data.run_id === runId) resolveDone(msg.data);
  });
  try {
    runId = await startRun(projectId, req);
    const hit = early.find((e) => e.run_id === runId);
    if (hit) resolveDone(hit);
    else {
      const last = lastRun(projectId);
      if (last?.run_id === runId && last.status !== "running") resolveDone({ status: last.status, error: last.error });
    }
    const r = await done;
    if (r.status !== "succeeded") throw new Error(r.error ?? `run ${r.status}`);
  } finally {
    unsub();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Mock (RIPPLE_BACKEND=mock): a deterministic stand-in so the flow works without fal.
// ---------------------------------------------------------------------------------------------------------------

function mockReply(m: Manifest, text: string) {
  const t = text.toLowerCase();
  const actions: unknown[] = [];
  let reply = "In mock mode I can shorten the headline or CTA; try “make the headline shorter”.";
  if (/headline/.test(t) && /short|tight|punch/.test(t)) {
    const words = m.brief.approved_copy.headline.replace(/[.!]$/, "").split(/\s+/);
    actions.push({ type: "set_copy", field: "headline", value: words.slice(0, Math.max(2, Math.ceil(words.length / 2))).join(" ") + "." }, { type: "run" });
    reply = "Trimmed the headline to its first beat; this is a free re-render.";
  }
  return { text: JSON.stringify({ reply, actions }), endpoint_id: "mock", model: "mock", cost_usd: 0, latency_ms: 0 };
}
