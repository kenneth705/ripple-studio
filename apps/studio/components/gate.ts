"use client";
/**
 * Master gate on the client: a derive (Variants / Motion / B-roll / UGC) from a master QA says needs work (or that is
 * still being checked) is refused with 409 master_needs_work / master_checking. `gated` asks once, in the server's
 * words ("Fix the master first: 3 issues…"), and retries with {override: true} only on an explicit yes.
 */
import type { MasterGate } from "@/lib/master-gate";

export type { MasterGate };

export const GATE_REFUSALS = new Set(["master_needs_work", "master_checking"]);

export const isGateRefusal = (e: unknown): e is Error & { type: string } => !!e && typeof e === "object" && GATE_REFUSALS.has((e as { type?: string }).type ?? "");

/** Run `attempt(false)`; on a gate refusal confirm with the user and run `attempt(true)`. Null = the user declined. */
export async function gated<T>(attempt: (override: boolean) => Promise<T>): Promise<T | null> {
  try {
    return await attempt(false);
  } catch (e) {
    if (!isGateRefusal(e)) throw e;
    if (!window.confirm(`${e.message}\n\nMake it anyway from the master as it is?`)) return null;
    return attempt(true);
  }
}

/** Error with the server's error type (so `gated` can tell a gate refusal apart). */
export async function jsonOrThrow<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body?.error?.message ?? `${res.status} ${res.statusText}`), { type: body?.error?.type as string | undefined });
  return body as T;
}

export const gateTone = (g?: Pick<MasterGate, "status">) => (!g ? "muted" : g.status === "ready" ? "pass" : g.status === "needs_work" ? "fail" : g.status === "checking" ? "busy" : "muted");

/** Tooltip: the label plus the first issues in plain words. */
export function gateTitle(g: MasterGate): string {
  if (g.status === "checking") return `Master: checking (render every size + QA)${g.step ? ` · ${g.step}` : ""}`;
  if (g.status === "unchecked") return "Master: not checked yet (render it to run QA)";
  const notes = (g.notes ?? []).map((i) => `• To confirm: ${i.note}`);
  if (g.status === "ready") return ["Master: ready (QA passed)", ...notes].join("\n");
  const lines = g.issues.slice(0, 6).map((i) => `• ${i.aspect ? `${i.aspect} ` : ""}${i.element}: ${i.note || i.kind}`);
  return [`Master: ${g.label}. Variants / Motion / B-roll wait until it is fixed and re-rendered (or you make them anyway).`, ...lines, g.issues.length > 6 ? `… +${g.issues.length - 6} more` : "", ...notes].filter(Boolean).join("\n");
}
