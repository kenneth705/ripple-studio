"use client";
import { useEffect, useRef, useState } from "react";
import { listLabels, ugcDisclosureText, type AspectRatio, type Brand, type Manifest, type RequiredCopyField, type UgcCreator } from "@ripple/core/schema";
import { BrandPanel } from "./BrandPanel";
import { groupsFor, shownOptions, workflowDef, type CustomOptions, type OptionDef, type OptionGroup } from "@/lib/registry";
import { siblingFor, type ProjectSummary } from "@/lib/variants";
import { readPref, writePref } from "./Disclosure";
import { HistoryPanel } from "./HistoryPanel";
import { IconHistory, IconPlus } from "./icons";
import { missingCopy, type Draft } from "./draft";
import { OptionSelect, type OptionState } from "./OptionSelect";
import { InputCards } from "./InputCards";
import { CreatorCard } from "./CreatorCard";
import { onFocusRequest, peekFocus } from "./focus";
import { cutLine } from "@/lib/broll-mode";
import type { NewProjectSeed } from "./NewProjectDialog";
import type { InputPick } from "@/lib/client/upload";

const ILLUSTRATIVE = /illustrative/i;

type Props = {
  manifest: Manifest;
  draft: Draft;
  setDraft: (d: Draft) => void;
  dirty: boolean;
  disabled: boolean;
  saving: boolean;
  onPatch: (body: Record<string, unknown>) => void;
  onSave: () => void;
  onRevert: () => void;
  /** Sibling projects of this workflow (for variant switches that open another project instead of patching this one). */
  projects: ProjectSummary[];
  onOpenVariant: (projectId: string) => void;
  /** The studio re-reads its project list (an import creates a project). */
  onProjectsChanged?: () => void;
  /** User-added options (registry built-ins are merged in). */
  custom: CustomOptions;
  onSelectOption: (g: OptionGroup, o: OptionDef) => void;
  onAddOption: (g: OptionGroup) => void;
  /** Open the New project dialog (a new driving input always starts a new project). */
  onStartNew: (s: Partial<NewProjectSeed>) => void;
  /** Set / clear a comparison input in place. */
  onSetInput: (key: string, p: InputPick | null) => void;
  /** Copy fields the template needs (marked with *). */
  requiredCopy: RequiredCopyField[];
  /** Set when a Run was refused for missing required copy; opens the Copy tab and shows what to fill in. */
  copyIssue: { seq: number; fields: RequiredCopyField[] } | null;
  /** Replace the project's brand (PATCH; compose + render only). */
  onApplyBrand: (brand: Brand) => Promise<Manifest | null>;
  /** A route other than PATCH saved the manifest (UGC creator). */
  onManifest?: (m: Manifest) => void;
  /** Changes when the studio's project list changes (History re-reads the ads). */
  historyKey: string;
  onRenameProject: (projectId: string, name: string) => Promise<boolean>;
  /** Archive the projects of one ad (History row menu). */
  onArchiveProjects: (projectIds: string[], name: string) => Promise<boolean>;
};

const ASPECT_OPTS: { id: AspectRatio; w: number; h: number; label: string }[] = [
  { id: "9:16", w: 12, h: 21, label: "Stories · Reels" },
  { id: "4:5", w: 17, h: 21, label: "Feed" },
  { id: "1:1", w: 19, h: 19, label: "Square" },
];

type SectionId = "script" | "copy" | "brand" | "brief";
type View = "setup" | "history";

/** Small status tag on a closed Copy / Brand / Brief section: what the studio filled in (or will, on Generate). */
function sectionTag(m: Manifest, id: SectionId): string | null {
  const filled = m.autofill?.filled ?? [];
  const p = m.params as { copy_from_source?: unknown; brief_from_source?: string[] };
  const pending = p.brief_from_source ?? [];
  if (id === "copy") {
    if (p.copy_from_source || pending.some((f) => f.startsWith("approved_copy."))) return "Fills on Generate";
    return filled.some((f) => f.startsWith("brief.approved_copy")) ? "Autofilled" : null;
  }
  if (id === "brief") {
    if (m.autofill?.status === "pending") return "Reading your ad…";
    if (pending.some((f) => !f.startsWith("approved_copy."))) return "Fills on Generate";
    return filled.some((f) => /^brief\.(product|audience|goal|claims)/.test(f)) ? "Autofilled" : null;
  }
  if (id === "brand") return filled.some((f) => f.startsWith("brand.")) ? "Autofilled" : null;
  return null;
}

/** One-line summary shown on a closed section. */
function sectionSummary(m: Manifest, draft: Draft, id: SectionId): string {
  if (id === "copy") return draft.approved_copy.headline || "No headline yet";
  if (id === "brand") return m.brand.name;
  if (id === "brief") return [draft.product, draft.audience].filter(Boolean).join(" · ") || "No brief yet";
  return (m.params as { creator?: UgcCreator | null }).creator?.name ?? `${m.scenes.length} line${m.scenes.length === 1 ? "" : "s"}`;
}

/**
 * Left panel: [Setup] [+ New] [History]. Setup = the ad's inputs, options and aspects first, then Copy / Brand / Brief
 * (and Script for UGC) as collapsible sections further down: they're filled in from the ad, so they start closed.
 */
export function LeftPanel(props: Props) {
  const { manifest: m, draft, dirty, saving, disabled, onSave, onRevert } = props;
  const [view, setView] = useState<View>("setup");
  const [open, setOpen] = useState<Record<SectionId, boolean>>({ script: false, copy: false, brand: false, brief: false });
  const refs = useRef<Partial<Record<SectionId, HTMLElement | null>>>({});
  useEffect(() => {
    if (readPref("ripple-left-view") === "history") setView("history");
    setOpen((o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, readPref(`ripple-left-open-${k}`) === "1" ? true : v])) as Record<SectionId, boolean>);
  }, []);
  const pickView = (v: View) => {
    setView(v);
    writePref("ripple-left-view", v);
  };
  const toggle = (id: SectionId, next?: boolean) =>
    setOpen((o) => {
      const v = next ?? !o[id];
      writePref(`ripple-left-open-${id}`, v ? "1" : "0");
      return { ...o, [id]: v };
    });
  /** Open a section and bring it into view (a refused Run, "Edit brand"). */
  const reveal = (id: SectionId) => {
    setView("setup");
    toggle(id, true);
    requestAnimationFrame(() => refs.current[id]?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  // A refused Run (missing required copy) opens the Copy section where the message and the fields are.
  const issueSeq = props.copyIssue?.seq;
  useEffect(() => {
    if (issueSeq) reveal("copy");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueSeq]);
  // A UGC project opened from the lifecycle strip lands on its Creator card (top of Setup).
  useEffect(() => {
    if (peekFocus(m.id) === "creator") setView("setup");
    return onFocusRequest((d) => d.projectId === m.id && setView("setup"));
  }, [m.id]);

  const sections: { id: SectionId; title: string; body: React.ReactNode }[] = [
    ...(m.workflow === "ugc" ? [{ id: "script" as const, title: "Script", body: <ScriptTab {...props} /> }] : []),
    { id: "copy", title: "Copy", body: <CopyTab {...props} /> },
    { id: "brand", title: "Brand", body: <BrandPanel manifest={m} disabled={disabled} onApply={props.onApplyBrand} /> },
    { id: "brief", title: "Brief", body: <BriefTab {...props} onEditBrand={() => reveal("brand")} /> },
  ];

  return (
    <div className="left">
      <div className="lnav" role="toolbar" aria-label="Project">
        <button className="lnav-tab" aria-pressed={view === "setup"} onClick={() => pickView("setup")}>
          Setup
        </button>
        <button className="btn btn-primary btn-sm lnav-new" onClick={() => props.onStartNew({})} title="Start a new ad: drop it in, then pick what to make">
          <IconPlus size={12} /> New
        </button>
        <button className="lnav-tab" aria-pressed={view === "history"} onClick={() => pickView("history")} title="Go back to an earlier ad">
          <IconHistory size={13} /> History
        </button>
      </div>
      <div className="lpane">
        {view === "history" ? (
          <HistoryPanel
            currentId={m.id}
            refreshKey={props.historyKey}
            disabled={false /* open other ads while one runs (product decision, 2026-12-03); runs keep going server-side */}
            onOpen={props.onOpenVariant}
            onRename={props.onRenameProject}
            onArchive={props.onArchiveProjects}
          />
        ) : (
          <>
            <SetupTab {...props} />
            <div className="lsections">
              {sections.map((sec) => {
                const tag = sectionTag(m, sec.id);
                const invalid = sec.id === "copy" && !!props.copyIssue && missingCopy(draft.approved_copy, props.copyIssue.fields).length > 0;
                return (
                  <section key={sec.id} className="lsection" data-open={open[sec.id]} data-invalid={invalid || undefined} ref={(el) => void (refs.current[sec.id] = el)}>
                    <button className="lsection-head" aria-expanded={open[sec.id]} aria-controls={`ls-${sec.id}`} onClick={() => toggle(sec.id)}>
                      <svg className="caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
                        <path d="M3 1.5 6.5 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                      <span className="lsection-title">{sec.title}</span>
                      {tag && <span className="autofill-tag">{tag}</span>}
                      {!open[sec.id] && <span className="lsection-sum">{sectionSummary(m, draft, sec.id)}</span>}
                    </button>
                    {open[sec.id] && (
                      <div className="lsection-body" id={`ls-${sec.id}`}>
                        {sec.body}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          </>
        )}
      </div>
      {dirty && view === "setup" && (
        <div className="savebar">
          <span className="muted">Unsaved changes</span>
          <div className="row">
            <button className="btn btn-ghost btn-sm" onClick={onRevert} disabled={saving}>
              Revert
            </button>
            <button className="btn btn-primary btn-sm" onClick={onSave} disabled={saving || disabled}>
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function SetupTab({ manifest: m, draft, setDraft, disabled, onPatch, projects, onOpenVariant, custom, onSelectOption, onAddOption, onStartNew, onSetInput, onManifest }: Props) {
  const p = m.params as Record<string, unknown>;
  /** Project-mode options: is there already a project (with renders) for it next to this one? */
  const optionState = (g: OptionGroup, o: OptionDef): OptionState => {
    if (g.mode !== "project" || o.id === p[g.key]) return { ready: true };
    const sib = siblingFor(projects, m, g.key, o.id);
    if (!sib) return { ready: false, note: "new" };
    return (sib.renders ?? 0) > 0 ? { ready: true } : { ready: false, note: "not run" };
  };
  const toggleAspect = (a: AspectRatio) => {
    const has = m.aspect_ratios.includes(a);
    if (has && m.aspect_ratios.length === 1) return;
    const next = ASPECT_OPTS.map((o) => o.id).filter((x) => (x === a ? !has : m.aspect_ratios.includes(x)));
    onPatch({ aspect_ratios: next });
  };
  return (
    <>
      {m.workflow === "ugc" && <CreatorCard manifest={m} disabled={disabled} onPatch={onPatch} onManifest={(next) => onManifest?.(next)} />}

      <InputCards manifest={m} projects={projects} disabled={disabled} onOpenProject={onOpenVariant} onStartNew={onStartNew} onSetInput={onSetInput} />

      {groupsFor(m).map((g) => (
        <div className="field" key={g.key}>
          <span className="label">{g.label}</span>
          <OptionSelect
            group={g}
            options={shownOptions(m.workflow, g.key, custom)}
            value={p[g.key] as string | undefined}
            disabled={disabled}
            stateOf={(o) => optionState(g, o)}
            onSelect={(o) => onSelectOption(g, o)}
            onAdd={() => onAddOption(g)}
          />
          <span className="hint">
            {g.mode === "project"
              ? `Each ${g.noun} is its own project; switching opens it.`
              : m.workflow === "localized-broll" && g.key === "market"
                ? `${cutLine(m, shownOptions(m.workflow, g.key, custom).find((o) => o.id === p[g.key])?.label ?? String(p[g.key] ?? "this market"))} Switching market shows the cost before anything is saved.`
                : `Switching regenerates only ${g.noun}-dependent shots and copy.`}
          </span>
        </div>
      ))}

      {m.workflow === "localized-broll" && (
        <div className="field">
          <label htmlFor="lh">Localized headline</label>
          <input id="lh" className="input" placeholder={m.brief.approved_copy.headline} value={draft.localized_headline} disabled={disabled} onChange={(e) => setDraft({ ...draft, localized_headline: e.target.value })} />
          <span className="hint">Blank uses the global headline.</span>
        </div>
      )}

      {m.workflow === "localized-broll" && typeof p.reference_id === "string" && (
        <div className="field">
          <label className="check-row" htmlFor="own-footage" style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              id="own-footage"
              type="checkbox"
              checked={p.use_reference_footage !== false}
              disabled={disabled}
              onChange={(e) => onPatch({ params: { use_reference_footage: e.target.checked } })}
            />
            <span className="label" style={{ margin: 0 }}>Use my footage in product shots</span>
          </label>
          <span className="hint">
            {p.use_reference_footage !== false
              ? "Product and UI shots are cut from your reference video; scenes with a place or people are re-shot for the market."
              : "Every shot is re-shot for the market, product and UI shots included (paid on the next run)."}
          </span>
        </div>
      )}

      <div className="field">
        <span className="label">Aspect ratios</span>
        <div className="aspects">
          {ASPECT_OPTS.map((o) => (
            <button key={o.id} className="aspect-opt" aria-pressed={m.aspect_ratios.includes(o.id)} disabled={disabled} onClick={() => toggleAspect(o.id)} title={o.label}>
              <div className="aspect-box" style={{ width: o.w, height: o.h }} />
              <span>{o.id}</span>
            </button>
          ))}
        </div>
        <span className="hint">Changing aspects re-composes and renders; nothing is regenerated.</span>
      </div>
    </>
  );
}

function ScriptTab({ manifest: m, draft, setDraft, disabled, onPatch }: Props) {
  const creator = (m.params as { creator?: UgcCreator | null }).creator;
  return (
    <>
      {creator ? (
        <div className="field">
          <span className="label">Presenter</span>
          <span className="hint">
            {creator.kind === "upload" ? `${creator.name ?? "Your uploaded creator"} (a real person, with permission).` : `${creator.name ?? creator.description} (built, AI-generated).`} Change it on the Setup tab.
          </span>
        </div>
      ) : (
        <div className="field">
          <label htmlFor="pres">Presenter (fictional)</label>
          <textarea id="pres" className="textarea" rows={2} value={draft.presenter} disabled={disabled} onChange={(e) => setDraft({ ...draft, presenter: e.target.value })} />
          <span className="hint">Or upload or build a creator on the Setup tab.</span>
        </div>
      )}
      <div className="field">
        <label htmlFor="script">Script override</label>
        <textarea id="script" className="textarea" rows={3} placeholder="Leave blank to write the script from approved copy and claims. One line per scene." value={draft.script} disabled={disabled} onChange={(e) => setDraft({ ...draft, script: e.target.value })} />
        <span className="hint">On-screen disclosure is always on: “{ugcDisclosureText(m.params, m.brief.approved_copy.disclosure)}”.</span>
      </div>
      {m.scenes.length > 0 && (
        <div className="field">
          <span className="label">Spoken lines</span>
          {[...m.scenes]
            .sort((a, b) => a.index - b.index)
            .map((s) => {
              const sp = s.params as { line?: string; side?: string; cutaway?: string };
              const commit = (v: string) => {
                const line = v.trim();
                if (line && line !== sp.line) onPatch({ scenes: [{ id: s.id, params: { line, caption: line } }] });
              };
              return (
                <input
                  key={`${s.id}:${sp.line}`}
                  className="input"
                  style={{ marginBottom: 6 }}
                  aria-label={`Line ${s.index + 1}`}
                  title={`Beat ${s.index + 1}${sp.side && sp.side !== "none" ? ` · ${sp.side}` : ""}${sp.cutaway ? ` · voice over B-roll (${sp.cutaway})` : ""}`}
                  defaultValue={sp.line ?? ""}
                  disabled={disabled}
                  onBlur={(e) => commit(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && commit((e.target as HTMLInputElement).value)}
                />
              );
            })}
          <span className="hint">Editing one line regenerates only that beat’s voice, captions and clip.</span>
        </div>
      )}
    </>
  );
}

function CopyLabel({ htmlFor, required, children, auto }: { htmlFor: string; required: boolean; children: string; auto?: string | null }) {
  return (
    <label htmlFor={htmlFor}>
      {children}
      {required && (
        <span className="req" aria-hidden title="Required">
          {" "}*
        </span>
      )}
      {auto && <AutoTag text={auto} />}
    </label>
  );
}

/** "from Figma" next to a field the studio filled in from the imported frame (gone once the user edits it). */
function AutoTag({ text }: { text: string }) {
  return (
    <span className="autofill-tag" title="Filled in automatically from the imported frame. Edit it to make it yours.">
      {text}
    </span>
  );
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? "") === JSON.stringify(b ?? "");

/** Tag text for an auto-filled field whose current (draft) value is still what the studio wrote, else null. */
function autoTag(m: Manifest, path: string, current: unknown): string | null {
  const a = m.autofill;
  if (!a || !a.filled.includes(path) || !sameValue(current, a.values[path])) return null;
  return a.source === "figma" ? "from Figma" : "from your static";
}

function CopyTab({ manifest: m, draft, setDraft, disabled, requiredCopy, copyIssue }: Props) {
  const locked = disabled;
  const copy = draft.approved_copy;
  const setCopy = (k: Exclude<keyof typeof copy, "extra">, v: string) => setDraft({ ...draft, approved_copy: { ...copy, [k]: v } });
  const setExtra = (k: string, v: string) => setDraft({ ...draft, approved_copy: { ...copy, extra: { ...copy.extra, [k]: v } } });
  const illustrative = draft.claims.some((c) => c.source && ILLUSTRATIVE.test(c.source));
  const stm = m.workflow === "static-to-motion";
  const fromSource = (m.params as Record<string, unknown>).copy_from_source;
  // Required fields carry a *; after a refused Run the ones still empty are flagged until filled in.
  const required = new Set(requiredCopy.map((f) => f.field));
  const stillMissing = copyIssue ? missingCopy(copy, copyIssue.fields) : [];
  const invalid = new Set(stillMissing.map((f) => f.field));
  const a11y = (field: string) => ({ "aria-required": required.has(field) || undefined, "aria-invalid": invalid.has(field) || undefined });
  return (
    <>
      <div className="pane-head">
        <span className="label">Approved copy</span>
        {required.size > 0 && <span className="muted" style={{ fontSize: 11.5 }}>* required</span>}
      </div>
      {stillMissing.length > 0 && (
        <div className="notice err" role="alert" style={{ marginBottom: 12 }}>
          <span className="grow">
            Add {stillMissing.length > 1 ? "the" : "a"} {listLabels(stillMissing.map((f) => f.label))} to run: the video can’t be built without{" "}
            {stillMissing.length > 1 ? "them" : "it"}.
          </span>
        </div>
      )}
      {fromSource === true && (
        <div className="notice info" style={{ marginBottom: 12 }}>
          <span className="grow">Generate reads the approved copy off your static (headline, offer, fine print). Review and edit it here afterwards.</span>
        </div>
      )}
      {fromSource === "empty" && (
        <div className="notice info" style={{ marginBottom: 12 }}>
          <span className="grow">Your copy is kept. Generate fills the fields you left empty (offer, fine print…) from the copy on your static.</span>
        </div>
      )}
      <div className="field">
        <CopyLabel htmlFor="headline" required={required.has("headline")} auto={autoTag(m, "brief.approved_copy.headline", copy.headline)}>Headline</CopyLabel>
        <input id="headline" className="input" value={copy.headline} readOnly={locked} disabled={disabled} onChange={(e) => setCopy("headline", e.target.value)} {...a11y("headline")} />
      </div>
      {(copy.subhead !== undefined || m.workflow !== "ugc") && (
        <div className="field">
          <CopyLabel htmlFor="subhead" required={required.has("subhead")} auto={autoTag(m, "brief.approved_copy.subhead", copy.subhead ?? "")}>Subhead</CopyLabel>
          <textarea id="subhead" className="textarea" rows={2} value={copy.subhead ?? ""} readOnly={locked} disabled={disabled} onChange={(e) => setCopy("subhead", e.target.value)} {...a11y("subhead")} />
        </div>
      )}
      {copy.body !== undefined && (
        <div className="field">
          <CopyLabel htmlFor="body" required={required.has("body")}>Body</CopyLabel>
          <textarea id="body" className="textarea" rows={2} value={copy.body ?? ""} readOnly={locked} disabled={disabled} onChange={(e) => setCopy("body", e.target.value)} {...a11y("body")} />
        </div>
      )}
      <div className="grid2">
        <div className="field">
          <CopyLabel htmlFor="cta" required={required.has("cta_text")} auto={autoTag(m, "brief.approved_copy.cta_text", copy.cta_text)}>CTA</CopyLabel>
          <input id="cta" className="input" value={copy.cta_text} readOnly={locked} disabled={disabled} onChange={(e) => setCopy("cta_text", e.target.value)} {...a11y("cta_text")} />
        </div>
        <div className="field">
          <CopyLabel htmlFor="ctaurl" required={required.has("cta_url")} auto={autoTag(m, "brief.approved_copy.cta_url", copy.cta_url ?? "")}>CTA URL</CopyLabel>
          <input id="ctaurl" className="input" value={copy.cta_url ?? ""} readOnly={locked} disabled={disabled} onChange={(e) => setCopy("cta_url", e.target.value)} {...a11y("cta_url")} />
        </div>
      </div>
      {(copy.offer !== undefined || stm) && (
        <div className="field">
          <CopyLabel htmlFor="offer" required={required.has("offer")} auto={autoTag(m, "brief.approved_copy.offer", copy.offer ?? "")}>Offer</CopyLabel>
          <input id="offer" className="input" value={copy.offer ?? ""} readOnly={locked} disabled={disabled} onChange={(e) => setCopy("offer", e.target.value)} {...a11y("offer")} />
          {stm && <span className="hint">Shown as a badge. Empty = no badge.</span>}
        </div>
      )}
      {(m.workflow !== "localized-broll" || copy.disclosure) && (
        <div className="field">
          <CopyLabel htmlFor="disc" required={required.has("disclosure")} auto={autoTag(m, "brief.approved_copy.disclosure", copy.disclosure ?? "")}>Disclosure</CopyLabel>
          <input id="disc" className="input" value={copy.disclosure ?? ""} readOnly={locked} disabled={disabled} onChange={(e) => setCopy("disclosure", e.target.value)} {...a11y("disclosure")} />
          {stm && <span className="hint">Fine print. Empty = none.</span>}
        </div>
      )}
      {stm && (
        <div className="field">
          <CopyLabel htmlFor="endline" required={required.has("extra.end_line")}>End card line</CopyLabel>
          <input id="endline" className="input" value={copy.extra.end_line ?? ""} readOnly={locked} disabled={disabled} onChange={(e) => setExtra("end_line", e.target.value)} {...a11y("extra.end_line")} />
          <span className="hint">Empty = the end card shows the logo and CTA only.</span>
        </div>
      )}

      <div className="pane-head" style={{ marginTop: 16 }}>
        <span className="label">
          Claims{autoTag(m, "brief.claims", draft.claims) && <AutoTag text={autoTag(m, "brief.claims", draft.claims)!} />}
        </span>
        <span className="muted" style={{ fontSize: 11.5 }}>only approved claims are used</span>
      </div>
      {draft.claims.map((c, i) => (
        <div key={c.id} className={`claim ${c.approved ? "" : "off"}`}>
          <p>
            {c.text}
            {c.source && !ILLUSTRATIVE.test(c.source) && <span className="muted"> · {c.source}</span>}
          </p>
          <button
            className="toggle"
            role="switch"
            aria-checked={c.approved}
            aria-label={`Approve claim: ${c.text}`}
            disabled={disabled}
            onClick={() => setDraft({ ...draft, claims: draft.claims.map((x, j) => (j === i ? { ...x, approved: !x.approved } : x)) })}
          />
        </div>
      ))}
      {illustrative && <p className="brief-note">Demo brief: copy and claims are illustrative.</p>}
    </>
  );
}

function BriefTab({ manifest: m, draft, setDraft, disabled, onEditBrand }: Props & { onEditBrand: () => void }) {
  const tag = (path: string, v: unknown) => {
    const t = autoTag(m, path, v);
    return t ? <AutoTag text={t} /> : null;
  };
  return (
    <>
      {m.autofill?.status === "pending" && (
        <div className="notice info" style={{ marginBottom: 12 }} data-testid="autofill-pending">
          <span className="grow">Reading your {m.autofill.source === "figma" ? "Figma frame" : "static"} to fill in the product, audience, goal and claims… Fields you type are kept.</span>
        </div>
      )}
      <div className="field">
        <label htmlFor="product">Product{tag("brief.product", draft.product)}</label>
        <input id="product" className="input" value={draft.product} disabled={disabled} onChange={(e) => setDraft({ ...draft, product: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="aud">Audience{tag("brief.audience", draft.audience)}</label>
        <input id="aud" className="input" value={draft.audience} disabled={disabled} onChange={(e) => setDraft({ ...draft, audience: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="goal">Goal{tag("brief.goal", draft.goal)}</label>
        <input id="goal" className="input" value={draft.goal} disabled={disabled} onChange={(e) => setDraft({ ...draft, goal: e.target.value })} />
      </div>

      <div className="pane-head" style={{ marginTop: 16 }}>
        <span className="label">
          Brand · {m.brand.name}
          {tag("brand.colors", m.brand.colors)}
        </span>
        <button className="btn btn-ghost btn-sm" onClick={onEditBrand}>
          Edit brand
        </button>
      </div>
      <div className="swatches">
        {Object.entries(m.brand.colors).map(([k, v]) => (
          <div key={k} className="swatch" style={{ background: v }} title={`${k} ${v}`} />
        ))}
      </div>
      <div className="hint" style={{ margin: "6px 0 12px" }}>
        {m.brand.logo_asset ? "Logo" : "No logo"} · {m.brand.fonts.heading}
        {m.brand.tagline ? ` · ${m.brand.tagline}` : ""}
      </div>
      <div className="field">
        <label htmlFor="tone">Tone of voice</label>
        <textarea id="tone" className="textarea" rows={2} value={draft.tone} disabled={disabled} onChange={(e) => setDraft({ ...draft, tone: e.target.value })} />
      </div>
    </>
  );
}
