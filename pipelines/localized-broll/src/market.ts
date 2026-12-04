import { changedDependencyKeys, invalidateAssets } from "@ripple/core/invalidate";
import { Brand, type CreateProjectBody, type Manifest } from "@ripple/core/schema";
import { loadDefaultBrand } from "@ripple/core/node";
import { MARKETS } from "./config";

export const FALLBACK_BRAND: Brand = {
  name: "Rippling",
  colors: { primary: "#7a005d", secondary: "#f6e9f1", accent: "#ffb703", background: "#2a0020", text: "#ffffff" },
  fonts: { heading: "Inter", body: "Inter" },
  logo_asset: "logo/rippling-logo.png",
  logo_asset_inverse: "logo/rippling-logo-inverse.png",
  tone: "confident, calm, modern",
};

export async function demoBrand(): Promise<Brand> {
  try {
    return await loadDefaultBrand();
  } catch {
    return FALLBACK_BRAND;
  }
}

export function demoProjectBody(market: string, brand: Brand): CreateProjectBody {
  const preset = MARKETS[market];
  return {
    name: "Localized B-roll demo",
    workflow: "localized-broll",
    brand,
    aspect_ratios: ["1:1", "4:5", "9:16"],
    params: { market, localized_copy: preset?.localized_copy ?? {}, scene_count: 5 },
    brief: {
      product: "Rippling: one platform for global HR, payroll, IT and finance",
      audience: "HR, finance and IT leaders at fast-growing companies hiring across borders",
      goal: "Show one team managing a global workforce from a single place, localised per market",
      approved_copy: { headline: "Your world on command.", subhead: "Global HR & Payroll, IT, Finance", cta_text: "Book a demo", cta_url: "rippling.com", extra: {} },
      claims: [
        { id: "c1", text: "Onboard employees in any country from one platform", approved: true },
        { id: "c2", text: "Run global payroll, IT and finance in one system", approved: true },
      ],
      references: [],
    },
  };
}

export interface SwitchResult {
  manifest: Manifest;
  changedKeys: string[];
  invalidated: string[];
}

/** Apply a market change the way the studio's PATCH does: diff dependency keys, invalidate dependants (contracts section 3). */
export function switchMarket(m: Manifest, market: string): SwitchResult {
  const preset = MARKETS[market];
  const next: Manifest = { ...m, params: { ...m.params, market, localized_copy: preset?.localized_copy ?? {} } };
  const changedKeys = changedDependencyKeys(m, next);
  const inv = invalidateAssets(next, changedKeys);
  return { manifest: inv.manifest, changedKeys, invalidated: inv.invalidated };
}
