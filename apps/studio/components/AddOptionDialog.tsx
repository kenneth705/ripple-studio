"use client";
import { useEffect, useRef, useState } from "react";
import type { MarketPreset, Workflow } from "@ripple/core/schema";
import { api } from "@/lib/client/api";
import { usd } from "@/lib/client/format";
import type { OptionDef, OptionGroup } from "@/lib/registry";
import { IconAlert, IconSpark } from "./icons";

const COPY_FIELDS: { key: string; label: string; hint?: string }[] = [
  { key: "subhead", label: "Subhead", hint: "Read by the shot plan and shown in the film" },
  { key: "lower_third_title", label: "Lower third" },
  { key: "lower_third_subtitle", label: "Lower third subtitle" },
  { key: "prompt_text", label: "AI prompt bar" },
  { key: "checklist_title", label: "Checklist title" },
  { key: "checklist_subtitle", label: "Checklist subtitle" },
];

/**
 * Add a treatment / market / format. Custom treatments and formats pick the built-in profile they render with and
 * describe the direction (it flows into the prompts). Markets get an LLM-drafted preset (via fal) to review first.
 */
export function AddOptionDialog({
  workflow,
  group,
  projectId,
  onClose,
  onSaved,
}: {
  workflow: Workflow;
  group: OptionGroup;
  projectId?: string;
  onClose: () => void;
  onSaved: (o: OptionDef) => void;
}) {
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [profile, setProfile] = useState(group.profiles?.[0]?.id);
  const [preset, setPreset] = useState<MarketPreset | null>(null);
  const [draftedBy, setDraftedBy] = useState<string | undefined>();
  const [draftCost, setDraftCost] = useState<number | undefined>();
  const [drafting, setDrafting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => {
    first.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const draft = async () => {
    if (!label.trim()) return setError(`Name the ${group.noun} first.`);
    setDrafting(true);
    setError(null);
    try {
      const d = await api.draftMarket(label.trim(), projectId);
      setPreset(d.preset);
      if (!description.trim()) setDescription(d.description);
      setDraftedBy(d.drafted_by);
      setDraftCost(d.cost_usd);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDrafting(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const { option } = await api.addOption({ workflow, group: group.key, label: label.trim(), description: description.trim(), profile, preset: preset ?? undefined, drafted_by: draftedBy });
      onSaved(option);
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  };

  const setP = (k: keyof MarketPreset, v: string) => preset && setPreset({ ...preset, [k]: v });
  const setCopy = (k: string, v: string) => preset && setPreset({ ...preset, localized_copy: { ...preset.localized_copy, [k]: v } });
  const needsPreset = group.preset === "market";
  const canSave = !!label.trim() && (!needsPreset || !!preset?.city) && !saving && !drafting;

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="add-opt-title">
        <div className="modal-head">
          <h3 id="add-opt-title">Add {group.noun}</h3>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">
            Esc
          </button>
        </div>
        <div className="modal-body">
          <div className={needsPreset ? "grid-name" : ""}>
            <div className="field">
              <label htmlFor="opt-name">Name</label>
              <input
                id="opt-name"
                ref={first}
                className="input"
                placeholder={group.examples.name}
                value={label}
                maxLength={60}
                onChange={(e) => setLabel(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && needsPreset && !preset && void draft()}
              />
            </div>
            {needsPreset && (
              <button className="btn btn-primary" onClick={() => void draft()} disabled={drafting || !label.trim()} style={{ alignSelf: "end", marginBottom: 11 }}>
                {drafting ? <span className="spinner" /> : <IconSpark size={13} />}
                {preset ? "Redraft" : "Draft with AI"}
              </button>
            )}
          </div>
          <div className="field">
            <label htmlFor="opt-desc">Description</label>
            <textarea id="opt-desc" className="textarea" rows={2} placeholder={group.examples.description} value={description} maxLength={600} onChange={(e) => setDescription(e.target.value)} />
            {group.profiles && <span className="hint">Becomes creative direction in this {group.noun}’s generation prompts.</span>}
          </div>
          {group.profiles && (
            <div className="field">
              <span className="label">{group.profileLabel ?? "Profile"}</span>
              <div className="profile-list" role="radiogroup" aria-label={group.profileLabel}>
                {group.profiles.map((p) => (
                  <button key={p.id} type="button" role="radio" aria-checked={profile === p.id} className="profile-opt" onClick={() => setProfile(p.id)}>
                    <b>{p.label}</b>
                    <span>{p.hint}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {needsPreset && !preset && !drafting && (
            <p className="hint" style={{ margin: "4px 0 0" }}>
              The draft proposes the city, language, currency, localized copy and setting hints for the shot list. You review and edit it before
              saving; nothing is generated until you run the project.
            </p>
          )}
          {needsPreset && drafting && (
            <div className="draft-skel" aria-live="polite">
              <span className="spinner" /> Drafting a {label.trim() || group.noun} preset on fal…
            </div>
          )}
          {needsPreset && preset && (
            <div className="preset">
              <div className="grid3">
                <div className="field">
                  <label htmlFor="p-city">City</label>
                  <input id="p-city" className="input" value={preset.city} onChange={(e) => setP("city", e.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="p-lang">Language</label>
                  <input id="p-lang" className="input" value={preset.language ?? ""} onChange={(e) => setP("language", e.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="p-cur">Currency</label>
                  <input id="p-cur" className="input" value={preset.currency ?? ""} onChange={(e) => setP("currency", e.target.value)} />
                </div>
              </div>
              <div className="field">
                <label htmlFor="p-hints">Setting hints for the shot list</label>
                <textarea id="p-hints" className="textarea" rows={2} value={preset.setting_hints ?? ""} onChange={(e) => setP("setting_hints", e.target.value)} />
              </div>
              <div className="grid2">
                {COPY_FIELDS.map((f) => (
                  <div className="field" key={f.key} style={f.key === "subhead" ? { gridColumn: "1 / -1" } : undefined}>
                    <label htmlFor={`p-${f.key}`}>{f.label}</label>
                    <input id={`p-${f.key}`} className="input" value={preset.localized_copy[f.key] ?? ""} onChange={(e) => setCopy(f.key, e.target.value)} />
                  </div>
                ))}
              </div>
              <p className="hint" style={{ margin: 0 }}>
                Drafted by <span className="mono">{draftedBy}</span>
                {draftCost !== undefined ? ` · ${usd(draftCost)}` : ""}. Treat it as copy for review: it becomes this market’s approved localized copy.
              </p>
            </div>
          )}
          {error && (
            <div className="notice err" style={{ marginTop: 10 }}>
              <IconAlert /> <span className="grow">{error}</span>
            </div>
          )}
        </div>
        <div className="modal-foot">
          <span className="muted" style={{ fontSize: 12 }}>
            {group.mode === "project" ? `Saved for every project. Picking it creates a new ${group.noun} project; Run generates it.` : `Saved for every project. Switching regenerates only ${group.noun}-dependent shots.`}
          </span>
          <div className="row">
            <button className="btn btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={() => void save()} disabled={!canSave}>
              {saving ? "Saving…" : `Save ${group.noun}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
