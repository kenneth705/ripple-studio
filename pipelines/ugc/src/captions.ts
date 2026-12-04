/** Word-level timing from the speech-to-text asset, normalised for the template's caption script. */
export interface CaptionWord {
  /** word text */
  w: string;
  /** start, seconds from the beat clip start */
  s: number;
  /** end, seconds from the beat clip start */
  e: number;
}

/** Accepts fal Scribe v2 style `{words:[{text,start,end,type}]}` and whisper style `{chunks|words:[{word|text,...}]}`. */
export function wordsFromTranscript(output: unknown, fallbackText?: string, durationS?: number): CaptionWord[] {
  const o = (output ?? {}) as { words?: unknown[]; text?: string };
  const out: CaptionWord[] = [];
  for (const raw of o.words ?? []) {
    const x = raw as { text?: string; word?: string; start?: number; end?: number; type?: string };
    if (x.type && x.type !== "word") continue;
    const w = (x.text ?? x.word ?? "").trim();
    if (!w || typeof x.start !== "number" || typeof x.end !== "number") continue;
    out.push({ w, s: round(x.start), e: round(x.end) });
  }
  if (out.length) return out;
  // Fallback: spread the known text evenly over the audio duration (only when STT gave no words).
  const toks = (fallbackText ?? o.text ?? "").split(/\s+/).filter(Boolean);
  if (!toks.length || !durationS) return [];
  const step = durationS / toks.length;
  return toks.map((w, i) => ({ w, s: round(i * step), e: round((i + 1) * step) }));
}

const round = (n: number) => Math.round(n * 1000) / 1000;
