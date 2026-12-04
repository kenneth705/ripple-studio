import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MEDIA_TYPES, checkProbe, checkSize, checkType, isSafeId, isUploadId, nameFromFile, sniffMediaType, type InputLimits } from "@/lib/media-types";
import { WORKFLOW_DEFS, drivingInput, inputDef, workflowDef } from "@/lib/registry";

const bytes = (...parts: (number[] | string)[]) => new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));
const pad = (b: Uint8Array, n = 32) => {
  const out = new Uint8Array(Math.max(n, b.length));
  out.set(b);
  return out;
};

describe("sniffMediaType (magic bytes, never the extension)", () => {
  it("recognises the supported containers", () => {
    expect(sniffMediaType(pad(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))))?.toMatchObject({ id: "png" });
    expect(sniffMediaType(pad(bytes([0xff, 0xd8, 0xff, 0xe0]))))?.toMatchObject({ id: "jpeg" });
    expect(sniffMediaType(pad(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 "))))?.toMatchObject({ id: "webp" });
    expect(sniffMediaType(pad(bytes([0, 0, 0, 0x20], "ftypisom"))))?.toMatchObject({ id: "mp4" });
    expect(sniffMediaType(pad(bytes([0, 0, 0, 0x14], "ftypqt  "))))?.toMatchObject({ id: "mov" });
    expect(sniffMediaType(pad(bytes([0x1a, 0x45, 0xdf, 0xa3]))))?.toMatchObject({ id: "webm" });
  });

  it("rejects text, HTML, SVG, PDF and RIFF that is not WebP", () => {
    for (const s of ["hello world, not an image", "<!doctype html><html>", "<svg xmlns='http://www.w3.org/2000/svg'>", "%PDF-1.7\n", "RIFF\0\0\0\0WAVEfmt "]) expect(sniffMediaType(pad(bytes(s)))).toBeNull();
  });
});

const limits: InputLimits = { accept: ["png", "jpeg", "webp"], maxBytes: 20 * 1024 * 1024, minSide: 300, maxSide: 8192, maxDurationS: 60 };

describe("upload validation", () => {
  it("size: empty and oversized files are refused", () => {
    expect(checkSize(0, limits)?.type).toBe("empty_file");
    expect(checkSize(limits.maxBytes + 1, limits)).toMatchObject({ status: 413, type: "too_large" });
    expect(checkSize(limits.maxBytes, limits)).toBeNull();
  });

  it("type: unknown or not-accepted types are refused with the accepted list", () => {
    expect(checkType(null, limits)).toMatchObject({ status: 415, message: expect.stringContaining("PNG, JPG, WebP") });
    expect(checkType(MEDIA_TYPES.mp4, limits)).toMatchObject({ status: 415, message: expect.stringContaining("MP4 isn't accepted") });
    expect(checkType(MEDIA_TYPES.webp, limits)).toBeNull();
  });

  it("probe: unreadable, too small, too big, too long", () => {
    expect(checkProbe({ type: MEDIA_TYPES.png, bytes: 10 }, limits)?.type).toBe("unreadable");
    expect(checkProbe({ type: MEDIA_TYPES.png, bytes: 10, width: 160, height: 200 }, limits)?.type).toBe("too_small");
    expect(checkProbe({ type: MEDIA_TYPES.png, bytes: 10, width: 9000, height: 400 }, limits)?.type).toBe("too_big_pixels");
    expect(checkProbe({ type: MEDIA_TYPES.png, bytes: 10, width: 928, height: 1152 }, limits)).toBeNull();
    const v: InputLimits = { ...limits, accept: ["mp4"] };
    expect(checkProbe({ type: MEDIA_TYPES.mp4, bytes: 10, width: 1080, height: 1920 }, v)?.type).toBe("unreadable");
    expect(checkProbe({ type: MEDIA_TYPES.mp4, bytes: 10, width: 1080, height: 1920, duration_s: 61 }, v)?.type).toBe("too_long");
    expect(checkProbe({ type: MEDIA_TYPES.mp4, bytes: 10, width: 1080, height: 1920, duration_s: 30 }, v)).toBeNull();
  });
});

describe("id safety", () => {
  it("project / reference ids: no traversal, separators or leading punctuation", () => {
    for (const ok of ["stm-coffee-card-offer-b62524", "upload-987fb4b0cb55b4b4", "ugc-skit", "a.b_c-1"]) expect(isSafeId(ok)).toBe(true);
    for (const bad of ["..", "../data", "a/b", "a\\b", ".hidden", "-x", "", "a..b", "x".repeat(129), "a b", "a\0b"]) expect(isSafeId(bad)).toBe(false);
  });

  it("upload ids are exactly a sha256", () => {
    expect(isUploadId("a".repeat(64))).toBe(true);
    for (const bad of ["A".repeat(64), "a".repeat(63), `${"a".repeat(63)}/`, "../x", 42]) expect(isUploadId(bad)).toBe(false);
  });

  it("names from files are display-only", () => {
    expect(nameFromFile("Coffee card offer.png")).toBe("Coffee card offer");
    expect(nameFromFile("my_final_ad.JPEG")).toBe("my final ad");
    expect(nameFromFile(".png")).toBe("Untitled");
  });
});

describe("registry inputs", () => {
  it("every workflow declares its inputs with known types and limits", () => {
    for (const w of WORKFLOW_DEFS) {
      expect(Array.isArray(w.inputs)).toBe(true);
      for (const i of w.inputs) {
        expect(i.accept.length).toBeGreaterThan(0);
        for (const t of i.accept) expect(MEDIA_TYPES[t]).toBeDefined();
        expect(i.maxBytes).toBeGreaterThan(0);
        expect(i.referenceRole).toMatch(/^[a-z_]+$/);
        if (i.role === "drives") expect(i.param).toBeTruthy();
      }
    }
  });

  it("Static → Motion: one required image input that drives the pipeline", () => {
    const d = drivingInput("static-to-motion")!;
    expect(d).toMatchObject({ key: "source", required: true, role: "drives", param: "source_reference_id", referenceRole: "source_static" });
    expect(d.accept).toEqual(["png", "jpeg", "webp"]);
    expect(d.maxBytes).toBe(20 * 1024 * 1024);
    expect(d.fixtures?.map((f) => f.id)).toContain("product-offer");
  });

  it("UGC: optional comparison reference (video or still), never driving", () => {
    expect(drivingInput("ugc")).toBeUndefined();
    const c = inputDef("ugc", "comparison")!;
    expect(c).toMatchObject({ role: "comparison", required: false, referenceRole: "comparison_reference" });
    expect(c.accept).toEqual(expect.arrayContaining(["mp4", "mov", "webm", "png"]));
    expect(c.hint).toMatch(/for now/i);
    expect(workflowDef("ugc").inputs).toHaveLength(1);
  });

  it("B-roll: the reference video drives the cut (video only, optional; replacing it = a new project)", () => {
    const d = drivingInput("localized-broll")!;
    expect(d).toMatchObject({ key: "reference", role: "drives", required: false, referenceRole: "reference_video", param: "reference_id" });
    expect(d.accept).toEqual(expect.arrayContaining(["mp4", "mov", "webm"]));
    expect(d.accept).not.toContain("png");
    expect(workflowDef("localized-broll").inputs).toHaveLength(1);
  });
});

// ---- server: streaming ingest, content addressing, project inputs, archive (temp data dir, real ffmpeg) ----
const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasFfmpeg)("upload store + project inputs", () => {
  let dir: string;
  let png: Buffer;
  let png2: Buffer;
  type U = typeof import("@/lib/uploads");
  type P = typeof import("@/lib/project-inputs");
  type PR = typeof import("@/lib/projects");
  let U: U, P: P, PR: PR;
  const stream = (b: Uint8Array, chunk = 64 * 1024) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < b.length; i += chunk) c.enqueue(b.subarray(i, i + chunk));
        c.close();
      },
    });

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-uploads-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    const mk = (color: string, out: string) => execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=400x500`, "-frames:v", "1", out]);
    mk("red", path.join(dir, "a.png"));
    mk("blue", path.join(dir, "b.png"));
    png = await fs.readFile(path.join(dir, "a.png"));
    png2 = await fs.readFile(path.join(dir, "b.png"));
    vi.resetModules();
    U = await import("@/lib/uploads");
    P = await import("@/lib/project-inputs");
    PR = await import("@/lib/projects");
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const stm = inputDef("static-to-motion", "source")!;

  it("ingests a PNG: content-addressed, read-only, thumb made, temp cleaned", async () => {
    const m = await U.ingestUpload(stream(png), { limits: stm, name: "../../evil/Red ad.png" });
    expect(m.id).toMatch(/^[a-f0-9]{64}$/);
    expect(m).toMatchObject({ type: "png", width: 400, height: 500, original_name: "Red ad.png", file: `${m.id}.png` });
    const st = await fs.stat(path.join(dir, "uploads", m.file));
    expect(st.mode & 0o222).toBe(0);
    await fs.access(path.join(dir, "uploads", m.thumb));
    expect(await fs.readdir(path.join(dir, "uploads", ".tmp"))).toEqual(expect.not.arrayContaining([expect.stringMatching(/\.part$/)]));
  });

  it("same bytes = same entry; different bytes = different id", async () => {
    const a = await U.ingestUpload(stream(png, 7), { limits: stm, name: "again.png" });
    const b = await U.ingestUpload(stream(png2), { limits: stm, name: "blue.png" });
    expect(a.original_name).toBe("Red ad.png");
    expect(b.id).not.toBe(a.id);
    expect((await U.listUploads(["png"])).map((x) => x.id)).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it("refuses a text file renamed .png, an oversized stream, and leaves nothing behind", async () => {
    await expect(U.ingestUpload(stream(new TextEncoder().encode("hello world, this is not an image at all")), { limits: stm, name: "x.png" })).rejects.toMatchObject({ r: { status: 415 } });
    const big = new Uint8Array(stm.maxBytes + 10);
    big.set(png.subarray(0, 64));
    await expect(U.ingestUpload(stream(big, 1024 * 1024), { limits: stm })).rejects.toMatchObject({ r: { status: 413 } });
    await expect(U.ingestUpload(stream(png), { limits: stm, declaredBytes: stm.maxBytes + 1 })).rejects.toMatchObject({ r: { type: "too_large" } });
    const truncated = png.subarray(0, 120);
    await expect(U.ingestUpload(stream(truncated), { limits: stm })).rejects.toMatchObject({ r: { status: 422 } });
    expect((await fs.readdir(path.join(dir, "uploads", ".tmp"))).filter((f) => f.endsWith(".part"))).toEqual([]);
  });

  it("library file names are the only servable paths", () => {
    expect(U.UPLOAD_FILE.test(`${"a".repeat(64)}.png`)).toBe(true);
    expect(U.UPLOAD_FILE.test(`${"a".repeat(64)}.thumb.jpg`)).toBe(true);
    for (const bad of [`${"a".repeat(64)}.json`, "../x.png", `.tmp/${"a".repeat(64)}.png`, `${"a".repeat(64)}.png/..`]) expect(U.UPLOAD_FILE.test(bad)).toBe(false);
  });

  it("new project clones the upload into inputs/, keys everything by its hash, and copy is read on first run", async () => {
    const up = (await U.listUploads(["png"])).find((x) => x.original_name === "Red ad.png")!;
    const m = await P.newProject({ workflow: "static-to-motion", params: { treatment: "product" }, inputs: { source: { upload: up.id } }, aspect_ratios: ["9:16"] });
    expect(m.id).toMatch(/^stm-red-ad-[0-9a-f]{6}$/);
    expect(m.name).toBe("Red ad");
    const ref = m.brief.references[0]!;
    expect(ref).toMatchObject({ id: `upload-${up.id.slice(0, 16)}`, url: `inputs/${up.id}.png`, role: "source_static", media: { sha256: up.id, width: 400, height: 500 } });
    expect(m.params).toMatchObject({ source_reference_id: ref.id, treatment: "product", copy_from_source: true });
    await fs.access(path.join(dir, "projects", m.id, ref.url));

    // A second upload is a different reference id + url: nothing from the first project can match its cache keys.
    const b = (await U.listUploads(["png"])).find((x) => x.original_name === "blue.png")!;
    const m2 = await P.newProject({ workflow: "static-to-motion", name: "Blue", params: { treatment: "product" }, inputs: { source: { upload: b.id } } });
    expect(m2.brief.references[0]!.id).not.toBe(ref.id);
    expect(m2.brief.references[0]!.url).not.toBe(ref.url);

    // The driving input never changes in place.
    await expect(PR.patchProject(m.id, { params: { source_reference_id: m2.brief.references[0]!.id } })).rejects.toMatchObject({ status: 409 });
    await expect(PR.patchProject(m.id, { brief: { references: m2.brief.references } })).rejects.toMatchObject({ status: 409 });
    // Typed copy before the first run wins over copy read off the static.
    const edited = await PR.patchProject(m.id, { brief: { approved_copy: { ...m.brief.approved_copy, headline: "Mine" } } });
    expect(edited.params.copy_from_source).toBe("empty"); // typed wins; analyze still fills empty fields
  });

  it("a sibling made from another project's brief gets its own copy of the input", async () => {
    const src = (await import("@/lib/store")).listManifests;
    const m = (await src()).find((x) => x.name === "Blue")!;
    const sib = await PR.createProject({ name: "Blue · Subtle", workflow: m.workflow, brief: m.brief, brand: m.brand, params: { ...m.params, treatment: "subtle" } });
    await fs.access(path.join(dir, "projects", sib.id, sib.brief.references[0]!.url));
  });

  it("refuses unsafe reference urls and unknown inputs", async () => {
    for (const url of ["../../etc/passwd", "/etc/passwd", "fixtures/../data/config/options.json", "file:///etc/passwd", "inputs/../manifest.json", "http://example.com/x.png"])
      expect(() => PR.assertSafeReferences([{ id: "x", url }])).toThrow();
    expect(() => PR.assertSafeReferences([{ id: "x", url: "fixtures/reference-ads/product-offer.jpg" }, { id: "y", url: `inputs/${"a".repeat(64)}.png` }])).not.toThrow();
    await expect(P.newProject({ workflow: "static-to-motion", inputs: {} })).rejects.toMatchObject({ status: 400 });
    await expect(P.newProject({ workflow: "static-to-motion", inputs: { source: { upload: "../../x" } } })).rejects.toMatchObject({ status: 400 });
    await expect(P.newProject({ workflow: "static-to-motion", inputs: { nope: { fixture: "product-offer" } } })).rejects.toMatchObject({ status: 400 });
  });

  it("comparison input: set and cleared in place; a still in an image-only slot can't become a video", async () => {
    const m = await P.newProject({ workflow: "ugc", name: "Ugc test", params: { format: "direct-to-camera" }, inputs: {} });
    const up = (await U.listUploads(["png"]))[0]!;
    const set = await P.setProjectInput(m.id, "comparison", { upload: up.id });
    expect(set.brief.references.find((r) => r.role === "comparison_reference")?.media?.sha256).toBe(up.id);
    expect(set.assets.filter((a) => a.invalidated)).toEqual([]);
    const cleared = await P.setProjectInput(m.id, "comparison", { clear: true });
    expect(cleared.brief.references.some((r) => r.role === "comparison_reference")).toBe(false);
    const stmP = (await (await import("@/lib/store")).listManifests()).find((x) => x.workflow === "static-to-motion")!;
    await expect(P.setProjectInput(stmP.id, "source", { upload: up.id })).rejects.toMatchObject({ status: 409 });
  });

  it.skipIf(!hasFfmpeg)("B-roll from an uploaded video: drives, Brief read from the video until the user edits a field", async () => {
    const vid = path.join(dir, "ref.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=640x360:d=2:r=24", "-pix_fmt", "yuv420p", vid]);
    const up = await U.ingestUpload(stream(await fs.readFile(vid)), { limits: inputDef("localized-broll", "reference")!, name: "demo.mp4" });
    const m = await P.newProject({ workflow: "localized-broll", params: { market: "london" }, inputs: { reference: { upload: up.id } } });
    const ref = m.brief.references.find((r) => r.role === "reference_video")!;
    expect(ref.url).toBe(`inputs/${up.id}.mp4`);
    expect(m.params).toMatchObject({ reference_id: ref.id, use_reference_footage: true, brief_from_source: ["product", "audience", "goal", "approved_copy.headline", "approved_copy.subhead", "approved_copy.cta_text"] });
    expect(m.brief.claims).toEqual([]); // the sample ad's claims don't carry over
    const edited = await PR.patchProject(m.id, { brief: { approved_copy: { ...m.brief.approved_copy, headline: "Anypainter studio", cta_text: "Try it now" } } });
    expect((edited.params as { brief_from_source: string[] }).brief_from_source).toEqual(["product", "audience", "goal", "approved_copy.subhead"]);
    await expect(PR.patchProject(m.id, { params: { reference_id: "other" } })).rejects.toMatchObject({ status: 409 });
    await expect(P.setProjectInput(m.id, "reference", { upload: up.id })).rejects.toMatchObject({ status: 409 });
  });

  it("archive moves the folder to data/archive (nothing deleted); unsafe ids refused", async () => {
    const m = (await (await import("@/lib/store")).listManifests()).find((x) => x.name === "Ugc test")!;
    const { archived_to } = await P.archiveProject(m.id);
    expect(archived_to).toMatch(new RegExp(`^archive/${m.id}--`));
    await fs.access(path.join(dir, archived_to, "manifest.json"));
    await fs.access(path.join(dir, archived_to, "archived.json"));
    await expect(fs.access(path.join(dir, "projects", m.id))).rejects.toThrow();
    await expect(P.archiveProject("../projects")).rejects.toMatchObject({ status: 400 });
  });
});
