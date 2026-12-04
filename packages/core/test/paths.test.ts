import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { brandDir, templateDirFor } from "../src/node/bundle";
import { repoRoot } from "../src/node/paths";
import { loadDefaultBrand } from "../src/node/store";

describe("repo paths", () => {
  it("repoRoot finds the workspace root (packages/compositions next to packages/core)", () => {
    expect(fs.existsSync(path.join(repoRoot(), "packages/compositions"))).toBe(true);
    expect(fs.existsSync(path.join(templateDirFor("ugc"), "template.json"))).toBe(true);
    expect(fs.existsSync(path.join(brandDir(), "brand.json"))).toBe(true);
  });

  it("loadDefaultBrand reads packages/compositions/brand/brand.json", async () => {
    const raw = JSON.parse(fs.readFileSync(path.join(brandDir(), "brand.json"), "utf8"));
    const b = await loadDefaultBrand();
    expect(b.name).toBe(raw.name);
    expect(b.colors.primary).toBe(raw.colors.primary);
  });
});
