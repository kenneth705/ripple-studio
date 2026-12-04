import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let hasFfmpeg = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  hasFfmpeg = false;
}

const FIXTURES = path.resolve(__dirname, "../../../packages/design/test/fixtures");
const stream = (b: Uint8Array | string) => new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(typeof b === "string" ? new TextEncoder().encode(b) : b), c.close()) });

describe("sniffSvg", async () => {
  const { sniffSvg } = await import("@/lib/design-import");
  it("accepts Figma / Illustrator style heads and rejects others", () => {
    expect(sniffSvg('<svg width="1" height="1">')).toBe(true);
    expect(sniffSvg('﻿<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generator: x -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg>')).toBe(true);
    expect(sniffSvg("<html><svg>")).toBe(false);
    expect(sniffSvg("\x89PNG")).toBe(false);
  });
});

describe.skipIf(!hasFfmpeg)("Figma SVG import → design project", () => {
  let dir: string;
  type D = typeof import("@/lib/design-import");
  let D: D;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-import-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    D = await import("@/lib/design-import");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("rejects non-SVG and entity-laden uploads", async () => {
    await expect(D.ingestSvg(stream("<html><body>" + "x".repeat(100) + "</body></html>"), {})).rejects.toMatchObject({ status: 415 });
    await expect(D.ingestSvg(stream('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "b">]><svg width="10" height="10">&a;</svg>'), {})).rejects.toMatchObject({ status: 415 });
  });

  it("stores the SVG privately, then imports it as a design project with assets on disk", async () => {
    const bytes = await fs.readFile(path.join(FIXTURES, "fal-launch-square.svg"));
    const up = await D.ingestSvg(stream(new Uint8Array(bytes)), { name: "fal launch.svg" });
    expect(up.width).toBe(1080);
    expect(up.file).toBe(`${up.id}.svg`);
    await fs.access(path.join(dir, "uploads", "svg", up.file));
    await fs.access(path.join(dir, "uploads", up.thumb));
    const res = await D.importSvgProject({ upload_sha: up.id });
    const m = res.manifest;
    expect(m.composition.template).toBe("design");
    expect(m.lineage).toMatchObject({ derived_via: "import", source: up.id });
    expect(m.ad_id).toBe(m.id);
    // Every size from the start (the frame's own 1:1 is the master; 9:16 and 4:5 are auto-laid-out).
    expect(m.aspect_ratios).toEqual(["9:16", "4:5", "1:1"]);
    expect(m.brief.approved_copy.headline).toBe("Video at the speed of thought.");
    expect(m.brief.approved_copy.cta_text).toBe("Try it on fal");
    // Every media / font id the design uses is a succeeded asset with a file.
    const ids = [...m.design!.layers.flatMap((l) => (l.src?.revisionId ? [l.src.revisionId] : [])), ...m.design!.fonts.flatMap((f) => ("revisionId" in f ? [f.revisionId] : []))];
    for (const id of ids) {
      const a = m.assets.find((x) => x.id === id);
      expect(a?.status, id).toBe("succeeded");
      await fs.access(path.join(dir, "projects", m.id, a!.local_path!));
    }
    // Raster boxes were measured: the logo sits at (64, 64) in a 1080 frame, about 140 × 40 px.
    const logo = m.design!.layers.find((l) => l.id === "logo")!;
    expect(logo.box.x).toBeCloseTo((64 / 1080) * 100, 0);
    expect(logo.box.w).toBeCloseTo((140 / 1080) * 100, 0);
    expect(m.brief.references[0]!.url).toMatch(/^inputs\/[a-f0-9]{64}\.png$/);
  });
});
