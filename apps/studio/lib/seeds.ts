/**
 * Browser-safe defaults: seed briefs per workflow, market / treatment / format labels and the
 * fallback Rippling brand kit (used until packages/compositions/brand/brand.json exists).
 */
import type { Brand, CreateProjectBody, Workflow } from "@ripple/core/schema";

// Workflows, treatments, markets and formats live in lib/registry.ts (+ user-added options in data/config/options.json).

export const STAGE_LABELS = {
  analyze: "Analyze",
  generate: "Generate assets",
  compose: "Compose",
  render: "Render",
  review: "Review (QA)",
} as const;

export const DEFAULT_BRAND: Brand = {
  name: "Rippling",
  colors: { primary: "#7a005d", secondary: "#feb81c", accent: "#f26b3a", background: "#ffffff", text: "#1d1a20" },
  fonts: { heading: "Inter", body: "Inter" },
  logo_asset: "logo/rippling-logo.png",
  logo_asset_inverse: "logo/rippling-logo-inverse.png",
  tone: "Confident, warm, a little playful. Plain English, no jargon. Short sentences.",
};

/** Brief fields for a project whose brand is not Rippling: nothing about Rippling's audience or goal. */
export const NEUTRAL_BRIEF = { audience: "General audience", goal: "Get viewers to act on the call to action" } as const;

export const STATIC_REFERENCES = [
  { id: "product-offer", url: "fixtures/reference-ads/product-offer.jpg", role: "source_static", description: "Earbuds offer, 4:5" },
  { id: "hr-gift-card", url: "fixtures/reference-ads/hr-gift-card.jpg", role: "source_static", description: "HR gift card (Notes-style), 9:16" },
  { id: "device-offer", url: "fixtures/reference-ads/device-offer.jpg", role: "source_static", description: "Game Console offer (IT), 9:16" },
];

export const SEED_PROJECTS: Record<Workflow, CreateProjectBody> = {
  "static-to-motion": {
    name: "Earbuds offer — motion refresh",
    workflow: "static-to-motion",
    brief: {
      product: "Rippling workforce platform",
      audience: "HR and finance leaders at 50–1,000 person companies",
      goal: "Book a first demo",
      approved_copy: {
        headline: "Hey there!",
        subhead: "We'll send you a FREE pair of Earbuds after your first Rippling demo — a thank-you for your time.",
        body: "See how Rippling replaces disconnected tools with one system. Eliminate busywork and save hours every week.",
        cta_text: "Book a demo",
        cta_url: "rippling.com",
        offer: "Free Earbuds after your first demo",
        disclosure: "Additional terms at app.rippling.com/legal/promoterms.",
        extra: {},
      },
      claims: [
        { id: "one-system", text: "Replaces disconnected tools with one system", approved: true },
        { id: "save-hours", text: "Eliminate busywork and save hours every week", approved: true },
        { id: "fastest", text: "The fastest HR platform on the market", approved: false, source: "Pending legal review" },
      ],
      references: STATIC_REFERENCES,
    },
    params: { source_reference_id: "product-offer", treatment: "subtle" },
    aspect_ratios: ["9:16", "4:5", "1:1"],
  },
  "localized-broll": {
    name: "Your world on command — markets",
    workflow: "localized-broll",
    brief: {
      product: "Rippling global payroll and HR",
      audience: "Founders and people leaders hiring across borders",
      goal: "Drive demo requests for global hiring",
      approved_copy: {
        headline: "Your world, on command",
        subhead: "Hire, onboard and pay your team anywhere.",
        cta_text: "See Rippling Global",
        cta_url: "rippling.com/global",
        extra: {},
      },
      claims: [
        { id: "one-place", text: "Run payroll, HR and IT for global teams in one place", approved: true },
        { id: "onboard-fast", text: "Onboard new hires in minutes", approved: true },
      ],
      references: [
        { id: "your-world-on-command", url: "fixtures/reference-ads/your-world-on-command.mp4", role: "structure_reference", description: "30s 1:1 aerial city + onboarding UI" },
      ],
    },
    params: { market: "singapore", localized_copy: {}, scene_count: 4 },
    aspect_ratios: ["9:16", "4:5", "1:1"],
  },
  ugc: {
    name: "2015 vs 2026 — UGC skit",
    workflow: "ugc",
    brief: {
      product: "Rippling",
      audience: "Operations and office managers at growing companies",
      goal: "Relatable awareness with a demo CTA",
      approved_copy: {
        headline: "Working in 2015 vs. working in 2026",
        cta_text: "Try Rippling",
        cta_url: "rippling.com",
        disclosure: "AI-generated presenter. Fictional scenario.",
        extra: {},
      },
      claims: [
        { id: "all-in-one", text: "Payroll, HR and IT in one system", approved: true },
        { id: "clicks", text: "Onboard a new hire in a few clicks", approved: true },
      ],
      references: [
        { id: "working-2015-vs-2026", url: "fixtures/reference-ads/working-2015-vs-2026.mp4", role: "format_reference", description: "~29s 9:16 creator-style office skit" },
      ],
    },
    params: {
      format: "2015-vs-2026",
      presenter: "Fictional office manager in her 30s, deadpan humour, casual blazer, modern open-plan office",
      synthetic_disclosure: true,
    },
    aspect_ratios: ["9:16", "4:5", "1:1"],
  },
};

/**
 * Map a brief reference url to something the browser can load: fixtures/... (repo), inputs/... (the project's own
 * uploaded copy; needs the project id) or an http URL.
 */
export function referenceSrc(url: string, projectId?: string): string {
  if (url.startsWith("fixtures/")) return `/api/fixtures/${url.slice("fixtures/".length)}`;
  if (url.startsWith("inputs/") && projectId) return projectFileUrl(projectId, url);
  return url;
}

/** Thumbnail for a reference (uploads have a 320 px JPEG; fixtures and URLs use the file itself). */
export function referenceThumb(ref: { url: string; media?: { thumb?: string } }, projectId?: string): string {
  return referenceSrc(ref.media?.thumb ?? ref.url, projectId);
}

/**
 * Local renders record file:// URLs (core's local backend); the browser loads them through the files route.
 * https URLs (fal endpoint renders) pass through unchanged.
 */
export function browserUrl(projectId: string, url: string | undefined): string | undefined {
  if (!url || !url.startsWith("file:")) return url;
  const marker = `/projects/${projectId}/`;
  const p = decodeURIComponent(new URL(url).pathname);
  const i = p.lastIndexOf(marker);
  return i >= 0 ? projectFileUrl(projectId, p.slice(i + marker.length)) : undefined;
}

export function projectFileUrl(projectId: string, rel: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/files/${rel.split("/").map(encodeURIComponent).join("/")}`;
}
