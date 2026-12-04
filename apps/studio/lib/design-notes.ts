/**
 * Design notes: NON-blocking things a person should confirm about a design (e.g. "assumed_offer": the recreate adapted
 * the reference's offer type because nothing we were given says what the number is). Stored on the manifest
 * (`params.design_notes`) with the text of the layers they are about; a note shows while those layers still say the
 * same thing, so editing the offer clears it. Shown in the QA issues pill and the master chip's tooltip; never blocks
 * the gate or Approve. Pure (client-safe).
 */
import type { Manifest } from "@ripple/core/schema";

export interface DesignNote {
  kind: "assumed_offer" | (string & {});
  /** What it is about, in plain words ("offer"). */
  element: string;
  note: string;
  /** Layer id → its text when the note was made. */
  layers: Record<string, string>;
  at?: string;
}

const norm = (t?: string) => (t ?? "").replace(/\s+/g, " ").trim();

export function readDesignNotes(m: Pick<Manifest, "params">): DesignNote[] {
  const v = (m.params as { design_notes?: unknown }).design_notes;
  return Array.isArray(v) ? (v.filter((x) => x && typeof x === "object" && typeof (x as DesignNote).note === "string") as DesignNote[]) : [];
}

/** Notes still true for the design as it is (their layers still carry the same text). */
export function activeDesignNotes(m: Pick<Manifest, "params" | "design">): DesignNote[] {
  if (!m.design) return [];
  return readDesignNotes(m).filter((n) =>
    Object.entries(n.layers ?? {}).every(([id, text]) => {
      const l = m.design!.layers.find((x) => x.id === id);
      return !!l && l.visible !== false && norm(l.text) === norm(text);
    }),
  );
}
