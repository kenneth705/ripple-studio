/**
 * Layout QA: the pure mapping of audit issues to QaIssues, and the real check (`hyperframes inspect` + Ripple's
 * in-page audit in headless Chrome) on fixture HTML: an overflowing badge, text off the frame, text over the product.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { layoutElementName, layoutQaIssues, type HfLayoutIssue } from "../src/layout-qa";
import { injectLayoutAudit, inspectLayout } from "../src/node/layout-check";
import { tmpDir } from "./helpers";

describe("layoutQaIssues (pure)", () => {
  const raw = (code: string, time: number, extra: Partial<HfLayoutIssue> = {}): HfLayoutIssue => ({ code, time, selector: "#ad-offer", containerSelector: "#ad-badge-move", text: "A very long offer", ...extra });

  it("groups per code + element across samples; settled (≥ 2 samples or the last one) = high", () => {
    const out = layoutQaIssues([raw("text_box_overflow", 3), raw("text_box_overflow", 3.5), raw("canvas_overflow", 1.25, { overflow: { bottom: 120 } })], { lastSample: 9.95 });
    expect(out).toEqual([
      expect.objectContaining({ t: 1.25, element: "offer", kind: "clipped", severity: "medium", source: "layout" }),
      expect.objectContaining({ t: 3, t_end: 3.5, element: "offer", kind: "fit", severity: "high", source: "layout" }),
    ]);
    expect(out[0]!.note).toContain("runs off the frame (bottom 120px)");
    expect(out[1]!.note).toContain("does not fit its badge");
    expect(layoutQaIssues([raw("ripple_text_over_product", 9.95, { containerSelector: "#ad-product-img" })], { lastSample: 9.95 })[0]).toMatchObject({ kind: "overlap", severity: "high" });
  });

  it("ignores background / info codes and shapes barely past the edge", () => {
    expect(layoutQaIssues([raw("container_overflow", 1), raw("container_overflow", 2), raw("panel_out_of_canvas", 1, { overflow: { bottom: 6 } }), raw("panel_out_of_canvas", 2, { overflow: { bottom: 6 } })])).toEqual([]);
  });

  it("names elements in plain words", () => {
    expect(layoutElementName("#ad-badge-move")).toBe("badge");
    expect(layoutElementName("#ec-cta")).toBe("cta");
    expect(layoutElementName("div > #ad-logo-inv")).toBe("logo");
    expect(layoutElementName(undefined)).toBe("element");
  });

  it("injects the variables (script-safe) and the audit at the top of <head>", () => {
    const html = injectLayoutAudit("<html><head><title>x</title></head><body></body></html>", { offer: "</script><b>" });
    expect(html.indexOf("__hfVariables")).toBeLessThan(html.indexOf("<title>"));
    expect(html).not.toContain("</script><b>");
    expect(html).toContain("__hyperframesLayoutAudit");
  });
});

const hasNpx = spawnSync("npx", ["--version"]).status === 0 && !process.env.RIPPLE_SKIP_BROWSER_TESTS;

/** A one-scene 400×400 composition with the given body. */
async function fixture(body: string, css = ""): Promise<string> {
  const dir = await tmpDir();
  // Opaque product image (no transparent margin), so its opaque-pixel box = the image box.
  await fs.writeFile(path.join(dir, "product.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#e0e0e0"/></svg>`);
  await fs.writeFile(
    path.join(dir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0;background:#222;font-family:sans-serif;color:#fff}
      #root{position:relative;width:400px;height:400px;overflow:hidden}
      ${css}
    </style></head><body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="400" data-height="400">${body}</div>
    </body></html>`,
  );
  return dir;
}

describe.skipIf(!hasNpx)("layout check in headless Chrome (hyperframes inspect)", () => {
  const run = async (dir: string) => layoutQaIssues((await inspectLayout(dir, { times: [0.5, 1.5] })).raw, { lastSample: 1.5 });

  it("flags a long offer crammed into a small round badge", async () => {
    const dir = await fixture(
      `<div id="ad-badge" style="position:absolute;left:250px;top:40px;width:110px;height:110px;border-radius:50%;background:#7a005d;overflow:visible">
         <div id="ad-offer" style="padding:14px;font-size:22px;line-height:1.1">We'll send you a FREE pair of Earbuds after your first demo, a thank-you for your time</div>
       </div>`,
    );
    const issues = await run(dir);
    expect(issues).toContainEqual(expect.objectContaining({ element: "offer", kind: "fit", severity: "high", source: "layout" }));
  }, 60_000);

  it("flags text running off the frame", async () => {
    const dir = await fixture(`<div id="ad-headline" style="position:absolute;left:20px;top:340px;width:360px;font-size:40px;line-height:1.1">Big news line one and line two</div>`);
    const issues = await run(dir);
    expect(issues).toContainEqual(expect.objectContaining({ element: "headline", kind: "clipped", severity: "high" }));
  }, 60_000);

  it("flags text sitting on the product; a clean layout passes", async () => {
    const over = await fixture(
      `<img id="ad-product-img" src="product.svg" style="position:absolute;left:120px;top:120px;width:200px;height:200px">
       <div id="ad-subhead" style="position:absolute;left:140px;top:200px;width:160px;font-size:20px">Text over the product</div>`,
    );
    expect(await run(over)).toContainEqual(expect.objectContaining({ element: "subhead", kind: "overlap", severity: "high" }));
    const clean = await fixture(
      `<img id="ad-product-img" src="product.svg" style="position:absolute;left:200px;top:200px;width:160px;height:160px">
       <div id="ad-subhead" style="position:absolute;left:30px;top:40px;width:200px;font-size:20px">Text beside it</div>`,
    );
    expect(await run(clean)).toEqual([]);
  }, 60_000);
});
