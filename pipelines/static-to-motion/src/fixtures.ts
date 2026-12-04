/**
 * Demo fixtures: the three Rippling statics with their approved copy, transcribed exactly from the ads
 * (fixtures/reference-ads). The ads carry no CTA button text; `cta_text` is the standard platform CTA.
 */
import { Manifest, type AspectRatio, type Brand, type Brief } from "@ripple/core";

export type AdId = "product-offer" | "device-offer" | "hr-gift-card";
export const AD_IDS: AdId[] = ["product-offer", "device-offer", "hr-gift-card"];

const TAGLINE = "Global HR & Payroll · IT · Finance";
const DISCLOSURE = "Additional terms at app.rippling.com/legal/promoterms. Rippling is a workforce software provider. 430 California St., SF, CA 94104.";

export const ADS: Record<AdId, { file: string; name: string; native: AspectRatio; brief: Omit<Brief, "references" | "claims"> }> = {
  "product-offer": {
    file: "fixtures/reference-ads/product-offer.jpg",
    name: "Earbuds offer",
    native: "4:5",
    brief: {
      product: "Rippling (Earbuds demo incentive)",
      audience: "Business owners and HR/IT leaders",
      goal: "Book a first Rippling demo",
      approved_copy: {
        headline: "Hey there! 👋",
        subhead: "We’ll send you a *FREE* pair of Earbuds after your first Rippling demo — a thank-you for your time.",
        body: "See how Rippling replaces disconnected tools with one system. Eliminate busywork and save hours every week.",
        cta_text: "Book a demo",
        offer: "FREE Earbuds",
        disclosure: DISCLOSURE,
        extra: { signoff: "The team @Rippling", offer_detail: "after your first demo", end_line: "Save hours every week.", tagline: TAGLINE },
      },
    },
  },
  "device-offer": {
    file: "fixtures/reference-ads/device-offer.jpg",
    name: "Game Console offer (IT)",
    native: "9:16",
    brief: {
      product: "Rippling IT (Game Console demo incentive)",
      audience: "IT leaders",
      goal: "Book a first Rippling IT demo",
      approved_copy: {
        headline: "Hey IT Leaders! 👋",
        subhead: "We’d like to send you a Game Console after your first Rippling IT demo, because putting out IT fires all day should come with some perks 🔥",
        body: "See how Rippling IT seamlessly manages devices, apps, and access, all in one place ✅",
        cta_text: "Book a demo",
        offer: "Game Console on us",
        disclosure: DISCLOSURE,
        extra: { signoff: "- The team @ Rippling", offer_detail: "after your first IT demo", end_line: "Devices, apps, and access, all in one place.", tagline: TAGLINE },
      },
    },
  },
  "hr-gift-card": {
    file: "fixtures/reference-ads/hr-gift-card.jpg",
    name: "HR gift card (Notes-style)",
    native: "9:16",
    brief: {
      product: "Rippling (gift card demo incentive)",
      audience: "HR leaders",
      goal: "Book a first Rippling demo",
      approved_copy: {
        headline: "Hey HR! 👋🏼",
        subhead: "We’ll send you a FREE *$150 Lululemon or Nike gift card* after your first Rippling demo—because you deserve a treat for keeping your company running 🏃",
        body: "See first hand how Rippling connects schedules, hours, and payroll—so you spend less time on admin and more time running the floor",
        cta_text: "Book a demo",
        offer: "$150 gift card",
        disclosure: DISCLOSURE,
        extra: { offer_detail: "after your first demo", end_line: "Less time on admin.", tagline: TAGLINE },
      },
    },
  },
};

/** Rippling brand used when packages/compositions/brand/brand.json (B3) is not available. */
export const FALLBACK_BRAND: Brand = {
  name: "Rippling",
  colors: { primary: "#7a005d", secondary: "#e7afef", accent: "#f0a030", background: "#ffffff", text: "#1b1b1f" },
  fonts: { heading: "Inter", body: "Inter" },
  logo_asset: "logo/rippling-wordmark.png",
  tone: "friendly, direct, confident",
};

export function makeManifest(o: { ad: AdId; treatment: "subtle" | "product" | "reinterpretation"; aspects: AspectRatio[]; id?: string; brand?: Brand; template?: string }): Manifest {
  const ad = ADS[o.ad];
  const now = new Date().toISOString();
  return Manifest.parse({
    schema_version: 1,
    id: o.id ?? `stm-${o.ad}-${o.treatment}`,
    name: `${ad.name} · ${o.treatment}`,
    workflow: "static-to-motion",
    created_at: now,
    updated_at: now,
    brief: { ...ad.brief, claims: [], references: [{ id: o.ad, url: ad.file, role: "source_static", description: ad.name }] },
    brand: o.brand ?? FALLBACK_BRAND,
    params: { source_reference_id: o.ad, treatment: o.treatment },
    aspect_ratios: o.aspects,
    composition: { template: o.template ?? "static-to-motion" },
  });
}
