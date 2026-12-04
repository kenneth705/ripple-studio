/**
 * Deterministic layout check of a render's composed HTML (free, no fal calls): the render's bundle is opened in the
 * headless Chrome Hyperframes renders with (`hyperframes inspect`, same pinned version), with the render's exact
 * variables and Ripple's extra audit (layout-qa.ts RIPPLE_LAYOUT_AUDIT), seeked to the given times.
 *
 * Source of the HTML: the render's own bundle zip (bundles/<slug>-<hash12>.zip), else the build folder
 * build/<slug>/ (the newest bundle). Work dir: <project>/qa/<render>/layout/ (removed afterwards).
 */
import fs from "node:fs/promises";
import path from "node:path";
import yauzl from "yauzl";
import { layoutQaIssues, RIPPLE_LAYOUT_AUDIT, type HfLayoutIssue } from "../layout-qa";
import type { QaIssue } from "../qa";
import { ASPECTS, type RenderRecord } from "../schema";
import { HYPERFRAMES_VERSION } from "./render";
import { runTool } from "./media";

export interface LayoutCheckResult {
  issues: QaIssue[];
  /** Why the check could not run (no bundle, inspect failed); the review goes on without it. */
  error?: string;
  samples: number[];
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

async function unzipTo(zipPath: string, dest: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, z) => {
      if (err || !z) return reject(err ?? new Error("cannot open zip"));
      z.on("error", reject);
      z.on("end", () => resolve());
      z.on("entry", (e: yauzl.Entry) => {
        const out = path.resolve(dest, e.fileName);
        if (!out.startsWith(path.resolve(dest) + path.sep)) return reject(new Error(`zip entry escapes: ${e.fileName}`));
        if (/\/$/.test(e.fileName)) {
          fs.mkdir(out, { recursive: true }).then(() => z.readEntry(), reject);
          return;
        }
        z.openReadStream(e, (err2, rs) => {
          if (err2 || !rs) return reject(err2);
          fs.mkdir(path.dirname(out), { recursive: true })
            .then(async () => {
              const { createWriteStream } = await import("node:fs");
              const ws = createWriteStream(out);
              rs.pipe(ws);
              ws.on("finish", () => z.readEntry());
              ws.on("error", reject);
            })
            .catch(reject);
        });
      });
      z.readEntry();
    });
  });
}

/** Root HTML with the render's variables and Ripple's audit injected at the top of <head>. */
export function injectLayoutAudit(html: string, variables: Record<string, unknown>): string {
  const json = JSON.stringify(variables).replace(/</g, "\\u003c").replace(new RegExp("[\\u2028\\u2029]", "g"), " ");
  const tag = `<script>window.__hfVariables = ${json};</script><script>${RIPPLE_LAYOUT_AUDIT}</script>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (h) => h + tag);
  return tag + html;
}

/**
 * Run the audit on a composed project folder (root html = `composition`). `dir` is modified (index.html written):
 * pass a scratch copy. Exposed for tests (fixture HTML).
 */
export async function inspectLayout(dir: string, o: { composition?: string; variables?: Record<string, unknown>; times: number[]; run?: typeof runTool }): Promise<{ raw: HfLayoutIssue[]; error?: string }> {
  const root = path.join(dir, o.composition ?? "index.html");
  const html = await fs.readFile(root, "utf8");
  const index = path.join(dir, "index.html");
  await fs.rm(index, { force: true }); // may be a symlink into the build folder: never write through it
  await fs.writeFile(index, injectLayoutAudit(html, o.variables ?? {}));
  const times = [...new Set(o.times.map((t) => Math.max(0, Math.round(t * 100) / 100)))].sort((a, b) => a - b);
  const args = ["--yes", `hyperframes@${HYPERFRAMES_VERSION}`, "inspect", dir, "--json", "--no-collapse-static", "--max-issues", "2000", "--tolerance", "4", "--at", times.join(",")];
  const r = await (o.run ?? runTool)("npx", args);
  const out = r.stdout;
  const start = out.indexOf("{");
  if (start < 0) return { raw: [], error: `hyperframes inspect gave no JSON (exit ${r.code}): ${(r.stderr || out).slice(-300)}` };
  try {
    const j = JSON.parse(out.slice(start)) as { issues?: HfLayoutIssue[] };
    return { raw: j.issues ?? [] };
  } catch (e) {
    return { raw: [], error: `hyperframes inspect JSON unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Layout issues of one render (its exact bundle + variables) at `times`; the last time counts as settled. */
export async function layoutCheck(pdir: string, rec: RenderRecord, times: number[], run?: typeof runTool): Promise<LayoutCheckResult> {
  const { slug } = ASPECTS[rec.aspect];
  const work = path.join(pdir, "qa", rec.id, "layout");
  const zip = path.join(pdir, "bundles", `${slug}-${rec.bundle_hash.slice(0, 12)}.zip`);
  const build = path.join(pdir, "build", slug);
  try {
    await fs.rm(work, { recursive: true, force: true });
    await fs.mkdir(work, { recursive: true });
    if (await exists(zip)) await unzipTo(zip, work);
    else if (await exists(build)) {
      // Symlink the build folder's entries (assets can be large); index.html is rewritten as a real file.
      for (const e of await fs.readdir(build)) await fs.symlink(path.join(build, e), path.join(work, e));
    } else return { issues: [], samples: [], error: "no bundle or build folder for this render" };
    const { raw, error } = await inspectLayout(work, { composition: rec.input.composition, variables: rec.input.variables as Record<string, unknown>, times, run });
    const last = Math.max(...times);
    return { issues: layoutQaIssues(raw, { lastSample: last }), samples: times, ...(error ? { error } : {}) };
  } catch (e) {
    return { issues: [], samples: [], error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
