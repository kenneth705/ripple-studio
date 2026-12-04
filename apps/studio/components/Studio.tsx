"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Asset, Manifest, RenderRecord, RequiredCopyField, Workflow } from "@ripple/core/schema";
import { ApiClientError, api, type ChatThread } from "@/lib/client/api";
import { generationImpact } from "@/lib/impact";
import { friendlyError, usd } from "@/lib/client/format";
import { DEMO_DEFAULTS, sameGroup, siblingFor, type ProjectSummary } from "@/lib/variants";
import type { InputPick } from "@/lib/client/upload";
import { NewProjectDialog, type NewProjectSeed } from "./NewProjectDialog";
import { useProject } from "@/lib/client/useProject";
import { humanRole } from "@/lib/client/format";
import { brollCut, marketSwitchText } from "@/lib/broll-mode";
import { optionLabel, setClientOptions, workflowDef, type CustomOptions, type OptionDef, type OptionGroup } from "@/lib/registry";
import { AssetInspector, assetCounts } from "./AssetInspector";
import { AddOptionDialog } from "./AddOptionDialog";
import { ChatPanel } from "./ChatPanel";
import { Disclosure } from "./Disclosure";
import { fromManifest, isDirty, missingCopy, toPatch, type Draft } from "./draft";
import { IconAlert, IconMoon, IconSpark, IconSun } from "./icons";
import { LeftPanel } from "./LeftPanel";
import { LifecycleStrip } from "./LifecycleStrip";
import { Preview } from "./Preview";
import { recreateLock } from "./editor/DesignEditor";
import { RenderHistory, RunLog } from "./RightPanel";
import { StatusBar, isStale } from "./StatusBar";

type Toast = { id: number; text: string; tone?: "err" };

function store(key: string, value?: string): string | null {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch {}
  return null;
}

/** The project this viewer had open last (any workflow). Older builds remembered one per workflow tab. */
const LAST_KEY = "ripple-project-last";
function lastOpened(): string | null {
  const tab = store("ripple-tab");
  return store(LAST_KEY) ?? (tab ? store(`ripple-project-${tab}`) : null);
}

export function Studio({ backend }: { backend: { id: string; label: string } }) {
  const [current, setCurrent] = useState<{ id: string; manifest: Manifest } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [regenerating, setRegenerating] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [siblings, setSiblings] = useState<Manifest[]>([]);
  const [custom, setCustom] = useState<CustomOptions>({});
  const [adding, setAdding] = useState<OptionGroup | null>(null);
  const [newSeed, setNewSeed] = useState<NewProjectSeed | null>(null);
  /** Required copy of the project's template (Copy tab marks), and the run attempt that found some of it empty. */
  const [requiredCopy, setRequiredCopy] = useState<RequiredCopyField[]>([]);
  const [copyIssue, setCopyIssue] = useState<{ seq: number; fields: RequiredCopyField[] } | null>(null);

  // User-added options (data/config/options.json); the registry's label helpers read the client cache.
  const loadOptions = useCallback(async () => {
    try {
      const { custom: c } = await api.options();
      setClientOptions(c);
      setCustom(c);
    } catch {}
  }, []);
  useEffect(() => {
    void loadOptions();
  }, [loadOptions]);

  const { manifest, setManifest, run, beginRun, connected, chat } = useProject(current?.id ?? null, current?.manifest ?? null);
  const running = run?.status === "running";

  const projectId = manifest?.id;
  // Remember the open project (per viewer): a reload reopens it instead of the pinned sample.
  useEffect(() => {
    if (!current) return;
    store(LAST_KEY, current.id);
    store(`ripple-project-${current.manifest.workflow}`, current.id);
  }, [current]);
  const templateName = manifest?.composition.template;
  useEffect(() => {
    let cancelled = false;
    setCopyIssue(null);
    if (!projectId) return;
    api.copyRequirements(projectId).then(
      (r) => !cancelled && setRequiredCopy(r.required),
      () => !cancelled && setRequiredCopy([]),
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, templateName]);

  const toast = useCallback((text: string, tone?: "err") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "err" ? 6000 : 3800);
  }, []);

  // Theme (per-viewer convenience).
  useEffect(() => {
    setTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark");
  }, []);
  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    store("ripple-theme", next);
  };

  // First load: the project this viewer last had open (so a reload never drops them back onto the sample), else the
  // pinned demo project (demo.config.json), else the newest project, else a fresh seed. The workflow comes from it.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { projects: list } = await api.list();
      if (!cancelled) setProjects(list);
      const last = lastOpened();
      const pin = DEMO_DEFAULTS["static-to-motion"] ?? Object.values(DEMO_DEFAULTS)[0];
      const newest = [...list].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
      const id =
        (last && list.find((p) => p.id === last)?.id) ??
        (pin && list.find((p) => p.id === pin)?.id) ??
        newest?.id ??
        (await api.create("static-to-motion")).id;
      const m = await api.get(id);
      if (!cancelled) setCurrent({ id, manifest: m });
    })().catch((e) => !cancelled && setLoadError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep the draft in sync with the manifest unless the user has unsaved edits.
  // "Unsaved" means edited relative to the manifest the draft was built from, so a server-side change (chat Apply,
  // a run) refreshes an untouched draft instead of showing it as unsaved edits.
  const dirty = isDirty(draft, manifest);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftBase = useRef<{ id: string; m: Manifest } | null>(null);
  useEffect(() => {
    if (!manifest) return;
    const base = draftBase.current;
    const untouched = !base || base.id !== manifest.id || !isDirty(draftRef.current, base.m);
    if (untouched) setDraft(fromManifest(manifest));
    if (untouched || base?.id !== manifest.id || !isDirty(draftRef.current, manifest)) draftBase.current = { id: manifest.id, m: manifest };
  }, [manifest]);

  // A competitor recreate runs in the background: poll the project meanwhile (live events can be missed over a long
  // recreate), and when it finishes, Copy / Brand / Brief show what it wrote (never the stale pre-recreate draft).
  const recreatingNow = !!manifest && !!recreateLock(manifest);
  useEffect(() => {
    if (!recreatingNow || !projectId) return;
    const t = setInterval(() => {
      api.get(projectId).then(
        (next) => setManifest((cur) => (cur && cur.id === next.id && cur.updated_at > next.updated_at ? cur : next)),
        () => {},
      );
    }, 3000);
    return () => clearInterval(t);
  }, [recreatingNow, projectId, setManifest]);
  const wasRecreating = useRef<{ id: string; on: boolean } | null>(null);
  useEffect(() => {
    if (!manifest) return;
    const was = wasRecreating.current;
    if (was && was.id === manifest.id && was.on && !recreatingNow) {
      setDraft(fromManifest(manifest));
      draftBase.current = { id: manifest.id, m: manifest };
    }
    wasRecreating.current = { id: manifest.id, on: recreatingNow };
  }, [manifest, recreatingNow]);

  // Sibling projects (same ad, other treatments / formats) feed the compare view. Read-only: nothing is patched.
  const siblingIds = useMemo(
    () => (manifest ? projects.filter((p) => p.id !== manifest.id && sameGroup(p, manifest) && (p.renders ?? 0) > 0).map((p) => p.id) : []),
    [projects, manifest],
  );
  const siblingKey = `${siblingIds.join(",")}|${run?.status ?? ""}`;
  useEffect(() => {
    let cancelled = false;
    Promise.all(siblingIds.map((id) => api.get(id).catch(() => null)))
      .then((ms) => !cancelled && setSiblings(ms.filter(Boolean) as Manifest[]))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siblingKey]);

  /** Open another project (History, strip, variant picker, treatment / format buttons). Never patches the current one. */
  const openProject = useCallback(
    async (id: string) => {
      if (id === current?.id) return;
      if (dirty && !confirm("Discard unsaved brief changes?")) return;
      try {
        const m = await api.get(id);
        setPinned(null);
        setCurrent({ id, manifest: m });
      } catch (e) {
        toast((e as Error).message, "err");
      }
    },
    [current?.id, dirty, toast],
  );

  const applyPatch = useCallback(
    async (body: Record<string, unknown>) => {
      if (!manifest) return null;
      const impact = generationImpact(manifest, body);
      // A market switch on a project that follows the user's video: say what is re-imagined, what stays and the cost.
      const toMarket = (body.params as { market?: string } | undefined)?.market;
      const cut = brollCut(manifest);
      if (toMarket && toMarket !== (manifest.params as { market?: string }).market && cut?.mode === "reference") {
        const label = (id: string | undefined) => optionLabel(manifest.workflow, "market", id) ?? id ?? "";
        if (!confirm(marketSwitchText(manifest, label((manifest.params as { market?: string }).market), label(toMarket), impact ? usd(impact.usd) : null))) return null;
      } else if (
        impact &&
        !confirm(
          `This change regenerates ${impact.assets} asset${impact.assets === 1 ? "" : "s"} on the next run (≈${usd(impact.usd)} at original prices; anything already in the cache is free). Save it?`,
        )
      )
        return null;
      const before = new Set(manifest.assets.filter((a) => a.invalidated).map((a) => a.id));
      try {
        const next = await api.patch(manifest.id, body);
        setManifest(next);
        const newly = next.assets.filter((a) => a.invalidated && a.status !== "superseded" && !before.has(a.id));
        if (newly.length) {
          const roles = [...new Set(newly.map((a) => humanRole(a.role)))].slice(0, 3).join(", ");
          toast(`${newly.length} asset${newly.length > 1 ? "s" : ""} invalidated (${roles}) — the next run regenerates only these.`);
        } else if (body.brief || body.brand || body.aspect_ratios) {
          toast("No generation needed — the next run re-composes and re-renders.");
        }
        return next;
      } catch (e) {
        toast((e as Error).message, "err");
        return null;
      }
    },
    [manifest, setManifest, toast],
  );

  const saveDraft = useCallback(async () => {
    if (!draft || !manifest) return true;
    const body = toPatch(draft, manifest);
    if (!Object.keys(body).length) return true;
    setSaving(true);
    const next = await applyPatch(body);
    setSaving(false);
    if (next) setDraft(fromManifest(next));
    return !!next;
  }, [draft, manifest, applyPatch]);

  const generate = useCallback(async (fresh = false) => {
    if (!manifest) return;
    // Preflight: required copy is caught here, with the fields marked on the Copy tab, before anything is saved or run.
    const missing = draft ? missingCopy(draft.approved_copy, requiredCopy) : [];
    if (missing.length) {
      setCopyIssue({ seq: Date.now(), fields: missing });
      return;
    }
    setCopyIssue(null);
    const cut = brollCut(manifest);
    if (cut?.mode === "sample" && cut.blocked) {
      toast(cut.blocked.message, "err");
      return;
    }
    setBusy(true);
    try {
      if (dirty && !(await saveDraft())) return;
      const { run_id } = await api.run(manifest.id, fresh ? { fresh: true } : {});
      beginRun(run_id);
      setPinned(null);
    } catch (e) {
      if (e instanceof ApiClientError && e.type === "missing_copy" && e.fields?.length) setCopyIssue({ seq: Date.now(), fields: e.fields });
      else toast((e as Error).message, "err");
    } finally {
      setBusy(false);
    }
  }, [manifest, draft, requiredCopy, dirty, saveDraft, beginRun, toast]);

  const regenerate = useCallback(
    async (a: Asset) => {
      if (!manifest) return;
      setRegenerating(a.id);
      try {
        const { run_id } = await api.regenerate(manifest.id, a.id);
        beginRun(run_id);
        setPinned(null);
        toast(`Regenerating ${humanRole(a.role)} with a new seed — dependants follow, then compose and render.`);
      } catch (e) {
        toast((e as Error).message, "err");
      } finally {
        setRegenerating(null);
      }
    },
    [manifest, beginRun, toast],
  );

  const refreshProjects = useCallback(async () => {
    const { projects: list } = await api.list();
    setProjects(list);
    return list;
  }, []);
  /** Fire-and-forget list refresh for children that create projects (import, derive, variants apply). */
  const projectsChanged = useCallback(() => void refreshProjects().catch(() => {}), [refreshProjects]);

  /**
   * Pick an option from a registry dropdown. Patch-mode groups (markets) switch this project in place; project-mode
   * groups (treatments, formats) open the sibling project, or create it (generated on the next Run).
   * Returns the id of the project that now holds the option.
   */
  const selectOption = useCallback(
    async (g: OptionGroup, o: OptionDef): Promise<string | null> => {
      if (!manifest) return null;
      if (g.mode === "patch") {
        const next = await applyPatch({ params: { [g.key]: o.id } });
        return next ? next.id : null;
      }
      const list = await refreshProjects().catch(() => projects);
      const sib = siblingFor(list, manifest, g.key, o.id);
      if (sib) {
        await openProject(sib.id);
        return sib.id;
      }
      if (dirty && !confirm("Discard unsaved brief changes?")) return null;
      try {
        const base = manifest.name.split(" · ")[0];
        const created = await api.createFrom(manifest, { [g.key]: o.id }, `${base} · ${o.label}`);
        await refreshProjects().catch(() => {});
        setPinned(null);
        setCurrent({ id: created.id, manifest: created });
        toast(`New ${g.noun} project “${o.label}”. Press Generate to build it; shared layers come from the cache.`);
        return created.id;
      } catch (e) {
        toast((e as Error).message, "err");
        return null;
      }
    },
    [manifest, applyPatch, refreshProjects, projects, openProject, dirty, toast],
  );

  /**
   * Open the New dialog ("Start an ad"). Without a workflow it opens on Full run-through; a caller that names one
   * (e.g. "Start from my video" on a B-roll) opens on that section. Options default to the open project's.
   */
  const startNew = useCallback(
    (s: Partial<NewProjectSeed>) => {
      if (dirty && !confirm("Discard unsaved brief changes?")) return;
      const w: Workflow = s.workflow ?? "static-to-motion";
      const params =
        s.params ??
        (manifest && manifest.workflow === w
          ? Object.fromEntries(workflowDef(w).groups.map((g) => [g.key, String((manifest.params as Record<string, unknown>)[g.key] ?? "")]).filter(([, v]) => v))
          : undefined);
      setNewSeed({ mode: s.workflow ?? "run", brandId: manifest?.brand.preset_id, ...s, workflow: w, params });
    },
    [dirty, manifest],
  );

  /** Show a project (any workflow) right after it was created or picked. */
  const showProject = useCallback((m: Manifest) => {
    setPinned(null);
    setCurrent({ id: m.id, manifest: m });
  }, []);

  /** Sample-cut B-roll project with the user's video attached: open (or make) the project that follows that video. */
  const rebuildFromVideo = useCallback(async () => {
    if (!manifest) return;
    if (dirty && !confirm("Discard unsaved brief changes?")) return;
    setBusy(true);
    try {
      const { manifest: m, created } = await api.rebuild(manifest.id);
      await refreshProjects().catch(() => {});
      showProject(m);
      toast(created ? `Created “${m.name}” from your video, with your copy and market. Press Generate to build it.` : `Opened “${m.name}”, the project that follows your video.`);
    } catch (e) {
      toast((e as Error).message, "err");
    } finally {
      setBusy(false);
    }
  }, [manifest, dirty, refreshProjects, showProject, toast]);

  /** Rename any project (History's row menu renames an ad's master). */
  const renameProject = useCallback(
    async (id: string, name: string) => {
      try {
        const next = await api.rename(id, name);
        if (id === manifest?.id) setManifest(next);
        await refreshProjects().catch(() => {});
        return true;
      } catch (e) {
        toast((e as Error).message, "err");
        return false;
      }
    },
    [manifest?.id, setManifest, refreshProjects, toast],
  );

  /** Archive the projects of one ad (History). If the open project goes, open the demo pin or the newest project. */
  const archiveProjects = useCallback(
    async (ids: string[], name: string) => {
      const done: string[] = [];
      let ok = true;
      try {
        for (const id of ids) {
          await api.archive(id);
          done.push(id);
        }
        toast(`Archived “${name}” (${done.length} project${done.length === 1 ? "" : "s"}) to data/archive.`);
      } catch (e) {
        ok = false;
        toast(done.length ? `Archived ${done.length} of ${ids.length}: ${(e as Error).message}` : (e as Error).message, "err");
      }
      const list = await refreshProjects().catch(() => projects.filter((p) => !done.includes(p.id)));
      if (manifest && done.includes(manifest.id)) {
        const pin = DEMO_DEFAULTS[manifest.workflow];
        const next = list.find((p) => p.id === pin) ?? [...list].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
        if (next) setCurrent({ id: next.id, manifest: await api.get(next.id) });
        else startNew({});
      }
      return ok;
    },
    [manifest, projects, refreshProjects, toast, startNew],
  );

  /** Comparison inputs (B-roll / UGC reference ad) change in place: nothing regenerates. */
  const setInput = useCallback(
    async (key: string, p: InputPick | null) => {
      if (!manifest) return;
      try {
        const next = p ? await api.setInput(manifest.id, key, p.kind === "upload" ? { upload: p.meta.id } : { fixture: p.fixture.id }) : await api.clearInput(manifest.id, key);
        setManifest(next);
        await refreshProjects().catch(() => {});
        toast(p ? "Reference updated. It's for comparison only — nothing regenerates." : "Reference removed.");
      } catch (e) {
        toast((e as Error).message, "err");
      }
    },
    [manifest, setManifest, refreshProjects, toast],
  );

  /** History re-reads the ads whenever the project list (or a run's state) changes. */
  const historyKey = useMemo(() => `${projects.map((p) => `${p.id}@${p.updated_at}`).join(",")}|${run?.status ?? ""}`, [projects, run?.status]);
  const freshIds = useMemo(() => new Set((run?.events ?? []).map((e) => e.asset_id).filter(Boolean) as string[]), [run]);
  const pinnedRender: RenderRecord | null = (pinned && manifest?.renders.find((r) => r.id === pinned)) || null;
  const staleNotice = manifest && !running && manifest.renders.length > 0 && (["generate", "compose", "render"] as const).some((s) => isStale(manifest, s));
  const failed = manifest && !running && (["analyze", "generate", "compose", "render", "review"] as const).find((s) => manifest.stages[s].status === "failed");
  const counts = manifest ? assetCounts(manifest) : { current: 0, invalidated: 0 };
  const sample = manifest ? brollCut(manifest) : null;
  const sampleCut = sample?.mode === "sample" ? sample : null;
  const renderCount = manifest ? manifest.renders.filter((r) => r.status === "succeeded").length : 0;

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <span className="brand-mark">
            <IconSpark size={14} />
          </span>
          Creative Studio
        </div>
        <div className="header-title">
          {manifest && (
            <>
              <span className="header-name" title={manifest.name}>
                {manifest.name}
              </span>
              <span className="chip ghost">{workflowDef(manifest.workflow).label}</span>
            </>
          )}
        </div>
        <div className="header-right">
          {backend.id === "mock" && (
            <span className="chip warn" title="Placeholder media cut from the reference ads. Swap lib/backend.ts for real fal generation.">
              {backend.label}
            </span>
          )}
          <button className="btn btn-ghost icon-btn" onClick={toggleTheme} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`} title="Toggle theme">
            {theme === "dark" ? <IconSun size={15} /> : <IconMoon size={15} />}
          </button>
        </div>
      </header>

      {!manifest || !draft || manifest.id !== current?.id ? (
        <div className="loading-screen">
          {loadError ? (
            <div className="notice err">
              <IconAlert /> {loadError}
            </div>
          ) : (
            <span className="row">
              <span className="spinner" /> Loading project…
            </span>
          )}
        </div>
      ) : (
        <main className="main">
          <aside className="col col-left">
            <LeftPanel
              manifest={manifest}
              draft={draft}
              setDraft={setDraft}
              dirty={dirty}
              disabled={running}
              saving={saving}
              onPatch={(b) => void applyPatch(b)}
              onSave={() => void saveDraft()}
              onRevert={() => setDraft(fromManifest(manifest))}
              projects={projects}
              onOpenVariant={(id) => void openProject(id)}
              onProjectsChanged={projectsChanged}
              custom={custom}
              onSelectOption={(g, o) => void selectOption(g, o)}
              onAddOption={(g) => setAdding(g)}
              onStartNew={startNew}
              onSetInput={(k, p) => void setInput(k, p)}
              requiredCopy={requiredCopy}
              copyIssue={copyIssue}
              onApplyBrand={(brand) => applyPatch({ brand })}
              onManifest={setManifest}
              historyKey={historyKey}
              onRenameProject={renameProject}
              onArchiveProjects={archiveProjects}
            />
          </aside>

          <section className="col col-center">
            <LifecycleStrip manifest={manifest} onOpen={showProject} onProjectsChanged={projectsChanged} disabled={running} />
            <StatusBar
              manifest={manifest}
              run={run}
              onGenerate={generate}
              busy={busy}
              blocked={sampleCut?.blocked?.message}
              onOpenProject={(id) => void api.get(id).then(showProject, (e) => toast((e as Error).message, "err"))}
              onManifest={setManifest}
              onProjectsChanged={projectsChanged}
              onError={(msg) => toast(msg, "err")}
            />
            {sampleCut?.blocked && (
              <div className="notice warn sample-notice" role="alert">
                <IconAlert />
                <span className="grow">
                  <b>This is the built-in sample ad, not your video.</b>{" "}
                  {sampleCut.upload
                    ? `“${sampleCut.upload.media?.original_name ?? sampleCut.upload.description ?? "Your video"}” is only attached here for comparison, so edits to Copy, Brand, Brief or Market re-skin the sample footage. Make a project that follows your video: its shots are re-imagined for each market, your copy and market come along.`
                    : "Copy, Brand, Brief and Market edits here only re-skin the sample footage. Start a project from your own video to have its shots re-imagined for each market."}
                </span>
                {sampleCut.upload ? (
                  <button className="btn btn-primary btn-sm" onClick={() => void rebuildFromVideo()} disabled={busy || running}>
                    Make it from my video
                  </button>
                ) : (
                  <button className="btn btn-primary btn-sm" onClick={() => startNew({ workflow: manifest.workflow })} disabled={busy || running}>
                    Start from my video
                  </button>
                )}
              </div>
            )}
            {failed && (
              <div className="notice err">
                <IconAlert /> <span className="grow">{friendlyError(manifest.stages[failed].error) ?? `${failed} failed`}</span>
                <button className="btn btn-sm" onClick={() => void generate()}>
                  Retry
                </button>
              </div>
            )}
            {!failed && staleNotice && (
              <div className="notice warn">
                <IconAlert /> <span className="grow">Settings changed since the last render. Run to bring the renders up to date.</span>
              </div>
            )}
            <Preview
              manifest={manifest}
              siblings={siblings.filter((s) => s.id !== manifest.id)}
              pinned={pinnedRender}
              onUnpin={() => setPinned(null)}
              onManifest={setManifest}
              onOpenProject={(id) => {
                projectsChanged();
                void openProject(id);
              }}
            />
            <div className="disclosures">
              <Disclosure
                id="assets"
                title="Assets"
                count={counts.current}
                meta={counts.invalidated > 0 ? <span className="chip warn">{counts.invalidated} regenerate on next run</span> : null}
              >
                <AssetInspector manifest={manifest} running={running} onRegenerate={regenerate} freshIds={freshIds} regenerating={regenerating} />
              </Disclosure>
              <Disclosure
                id="renders"
                title="Render history"
                count={renderCount}
                meta={pinnedRender ? <span className="chip accent">viewing an older render</span> : null}
              >
                <RenderHistory manifest={manifest} pinnedId={pinned} onPin={(r) => setPinned(r.id)} />
                <RunLog run={run} />
              </Disclosure>
            </div>
          </section>

          <aside className="col col-right" aria-label="Chat">
            <ChatPanel projectId={manifest.id} workflow={manifest.workflow} live={chat as ChatThread | null} running={running} onOpenProject={(id) => void openProject(id)} />
          </aside>
        </main>
      )}

      <footer className="footer">
        <span className="row" style={{ gap: 6 }}>
          <span className={`dot ${connected ? "ok" : "err"}`} /> {connected ? "Live" : "Reconnecting…"}
          {manifest && <span style={{ marginLeft: 8 }}>{manifest.name}</span>}
        </span>
        <span className="credit">
          Powered by <b>fal</b> · rendered with <b>Hyperframes</b>
        </span>
      </footer>

      {adding && manifest && (
        <AddOptionDialog
          workflow={manifest.workflow}
          group={adding}
          projectId={manifest.id}
          onClose={() => setAdding(null)}
          onSaved={async (o) => {
            const g = adding;
            setAdding(null);
            await loadOptions();
            toast(`Added ${g.noun} “${o.label}”.`);
            await selectOption(g, o);
          }}
        />
      )}

      {newSeed && (
        <NewProjectDialog
          seed={newSeed}
          custom={custom}
          onClose={() => setNewSeed(null)}
          onCreated={async (m) => {
            setNewSeed(null);
            await refreshProjects().catch(() => {});
            showProject(m);
            toast(m.design ? `Created “${m.name}”. Double-click any text or image to edit.` : `Created “${m.name}”. Press Generate to build it.`);
          }}
        />
      )}

      <div className="toast-wrap" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone ?? ""}`}>
            {t.tone === "err" && <IconAlert />}
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
