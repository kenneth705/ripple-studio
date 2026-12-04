/** Layer analysis of a static ad: zod schema, vision prompt, tolerant JSON parsing. */
import { z } from "zod";

/** Normalised box [x0, y0, x1, y1] in 0..1000 image coordinates (top-left origin). */
export const BBox = z
  .array(z.number())
  .length(4)
  .transform(([a, b, c, d]) => {
    const clamp = (n: number) => Math.max(0, Math.min(1000, n));
    return [clamp(Math.min(a!, c!)), clamp(Math.min(b!, d!)), clamp(Math.max(a!, c!)), clamp(Math.max(b!, d!))] as [number, number, number, number];
  })
  .refine(([a, b, c, d]) => c - a > 2 && d - b > 2, "bbox too small");
export type BBox = [number, number, number, number];

const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const TEXT_ROLES = ["headline", "subhead", "body", "signoff", "offer", "cta", "disclosure", "ui", "other"] as const;

/** Accept Gemini-style `box_2d` [ymin,xmin,ymax,xmax] and convert it to `bbox` [x0,y0,x1,y1]. */
function withBox<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((v) => {
    if (v && typeof v === "object" && Array.isArray((v as { box_2d?: unknown }).box_2d) && !(v as { bbox?: unknown }).bbox) {
      const [y0, x0, y1, x1] = (v as { box_2d: number[] }).box_2d;
      return { ...(v as object), bbox: [x0, y0, x1, y1] };
    }
    return v;
  }, schema);
}

export const TextBlock = z.object({
  text: z.string().min(1),
  role: z.enum(TEXT_ROLES).catch("other"),
  bbox: BBox,
  font_size_px: z.number().positive().optional().catch(undefined),
  font_weight: z.union([z.number(), z.string()]).optional().catch(undefined),
  color: Hex.optional().catch(undefined),
});
export const ProductLayer = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  /** Short generic singular noun for text-prompted segmentation (e.g. "earbud", "game console"). */
  segment_prompt: z.string().optional().catch(undefined),
  bbox: BBox,
});
export const LayerAnalysis = z.object({
  aspect: z.string().default(""),
  background: z.object({ description: z.string().default(""), colors: z.array(Hex).default([]) }).default({ description: "", colors: [] }),
  text_blocks: z.array(withBox(TextBlock)).min(1),
  /** Empty for ads without a product object (a lifestyle photo, a pure type ad): the scene stays in the plate. */
  products: z.array(withBox(ProductLayer)).default([]),
  logo: withBox(z.object({ text: z.string().default(""), bbox: BBox })).nullable().default(null),
  other_graphics: z.array(withBox(z.object({ description: z.string(), bbox: BBox.optional().catch(undefined) }))).default([]),
  palette: z.array(Hex).min(2).max(8),
  style: z.string().default(""),
});
export type LayerAnalysis = z.infer<typeof LayerAnalysis>;
export type TextBlock = z.infer<typeof TextBlock>;

export const ANALYSIS_SYSTEM = "You are a precise layout analyst for advertising creative. You return only valid JSON, no prose, no markdown.";

export const ANALYSIS_PROMPT = `Analyse this static advertisement and decompose it into editable layers.
Return ONE JSON object with exactly these keys:
{
  "aspect": "width:height of the image, e.g. 4:5 or 9:16",
  "background": { "description": "what the background is (gradient, texture, UI, photo) with colours and where they sit", "colors": ["#rrggbb", ...] },
  "text_blocks": [ { "text": "exact copy, character for character, including emoji and punctuation", "role": "headline|subhead|body|signoff|offer|cta|disclosure|ui|other", "box_2d": [ymin,xmin,ymax,xmax], "font_size_px": number (cap height scaled to a 1000px-tall image), "font_weight": 400|500|700|800, "color": "#rrggbb" } ],
  "products": [ { "name": "short product name, e.g. Earbuds", "description": "what the object looks like", "segment_prompt": "short generic singular noun a segmentation model would understand, e.g. earbud, game console, gift card", "box_2d": [ymin,xmin,ymax,xmax] } ],
  "logo": { "text": "logo wordmark text including any symbol", "box_2d": [ymin,xmin,ymax,xmax] } or null if there is no brand logo,
  "other_graphics": [ { "description": "badges, icons, UI chrome, decorations", "box_2d": [ymin,xmin,ymax,xmax] } ],
  "palette": ["#rrggbb", ... 3 to 6 dominant brand colours, most prominent accent first],
  "style": "one sentence on the visual style"
}
Rules:
- box_2d is [ymin, xmin, ymax, xmax] with integers normalised to 0..1000 of the image height (y) and width (x). Boxes must fully contain the element (every glyph, symbol and drop shadow) and be tight.
- One text block per paragraph. "subhead" = first offer paragraph, "body" = the next supporting paragraph, "signoff" = a sign-off line like "The team @Rippling", "disclosure" = small legal print, "ui" = phone/app interface text (status bar, keyboard keys, nav labels).
- products = the hero product / incentive graphic only (not text, not the logo, not UI). If several items form one group (e.g. gift cards on a badge, a product on a sticker or backdrop shape), return ONE entry whose box covers the whole group including that badge/backdrop, and whose segment_prompt names the outermost shape (e.g. "badge"); otherwise segment_prompt names the object (e.g. "earbud", "game console"). Include the whole object.
- Never invent text that is not visible.`;

/** Pull the first JSON object out of an LLM reply (handles ```json fences and leading prose). */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1]! : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in reply");
  return JSON.parse(body.slice(start, end + 1));
}

/** Text of an openrouter/router reply (output string), or a raw string. */
export function replyText(data: unknown): string {
  if (typeof data === "string") return data;
  const d = data as { output?: unknown; text?: unknown } | undefined;
  if (typeof d?.output === "string") return d.output;
  if (typeof d?.text === "string") return d.text;
  throw new Error("LLM reply has no text output");
}

export function parseAnalysis(data: unknown): LayerAnalysis {
  const raw = typeof data === "object" && data && "text_blocks" in (data as object) ? data : extractJson(replyText(data));
  const a = LayerAnalysis.parse(raw);
  return { ...a, palette: brandPalette(a) };
}

/** Saturation (0..1) of a #rrggbb colour. */
export function saturation(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  return mx === 0 ? 0 : (mx - mn) / mx;
}

/** Palette with chromatic colours first (palette, then background colours), neutrals last; lowercase, unique. */
export function brandPalette(a: Pick<LayerAnalysis, "palette" | "background">): string[] {
  const all = [...a.palette, ...a.background.colors].map((c) => c.toLowerCase());
  const uniq = [...new Set(all)];
  const chroma = uniq.filter((c) => saturation(c) >= 0.25);
  const neutral = uniq.filter((c) => saturation(c) < 0.25);
  return [...chroma, ...neutral].slice(0, 8);
}

/** Largest product by box area (the hero). */
export function heroProduct(a: LayerAnalysis): LayerAnalysis["products"][number] | undefined {
  return [...a.products].sort((p, q) => area(q.bbox) - area(p.bbox))[0];
}
export const area = (b: BBox) => (b[2] - b[0]) * (b[3] - b[1]);

/** Normalised similarity of two strings (0..1) on lowercase alphanumerics; used to check copy fidelity. */
export function similarity(a: string, b: string): number {
  const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
  const x = norm(a);
  const y = norm(b);
  if (!x.length && !y.length) return 1;
  const dp = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return 1 - dp[y.length]! / Math.max(x.length, y.length);
}
