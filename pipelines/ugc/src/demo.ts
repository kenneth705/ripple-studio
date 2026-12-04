/** Demo fixtures for the CLI and tests: an illustrative Rippling brief with approved claims. */
import type { Brand, CreateProjectBody } from "@ripple/core/schema";

export const DEMO_BRIEF: CreateProjectBody["brief"] = {
  product: "Rippling",
  audience: "HR, IT and finance leaders at growing companies",
  goal: "Onboarding a new hire means chasing separate HR, IT and payroll tools, which is slow and easy to get wrong",
  approved_copy: {
    headline: "One platform for HR, IT and finance",
    subhead: "One platform for HR, IT and finance",
    cta_text: "Book a demo",
    disclosure: "Synthetic video with fictional presenters",
    extra: {},
  },
  claims: [
    { id: "c1", text: "Rippling brings HR, IT and finance together in one platform.", approved: true, source: "demo brief (illustrative)" },
    { id: "c2", text: "New hire setup, including payroll, benefits, devices and app access, can run from one workflow.", approved: true, source: "demo brief (illustrative)" },
    { id: "c3", text: "Employee data lives in one system, so a change only has to be made once.", approved: true, source: "demo brief (illustrative)" },
    { id: "c4", text: "Saves 10 hours a week", approved: false, source: "unverified, must not be used" },
  ],
  references: [],
};

export const FALLBACK_BRAND: Brand = {
  name: "Rippling",
  colors: { primary: "#502d3c", secondary: "#7a005d", accent: "#ffc400", background: "#ffffff", text: "#ffffff" },
  fonts: { heading: "Inter", body: "Inter" },
  logo_asset: "logo/rippling-logo.png",
  logo_asset_inverse: "logo/rippling-logo-inverse.png",
  tone: "confident, warm, dry humor",
};

export const PRESENTER = "a fictional man in his early 30s with short brown hair and light stubble, relaxed and approachable";
