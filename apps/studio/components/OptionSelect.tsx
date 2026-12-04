"use client";
import { useEffect, useId, useRef, useState } from "react";
import type { OptionDef, OptionGroup } from "@/lib/registry";
import { IconCheck } from "./icons";

export type OptionState = { ready: boolean; note?: string };

/**
 * Registry-driven dropdown: built-in and user-added options with their descriptions, a status note per option
 * (e.g. "new project" when nothing is generated for it yet) and "+ Add …" at the bottom.
 */
export function OptionSelect({
  group,
  options,
  value,
  disabled,
  stateOf,
  onSelect,
  onAdd,
}: {
  group: OptionGroup;
  options: OptionDef[];
  value: string | undefined;
  disabled?: boolean;
  stateOf?: (o: OptionDef) => OptionState;
  onSelect: (o: OptionDef) => void;
  /** Omit to hide "+ Add …" (e.g. inside another dialog). */
  onAdd?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const listId = useId();
  const current = options.find((o) => o.id === value);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    // Focus the selected item so arrow keys / Enter work right away.
    wrap.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(wrap.current?.querySelectorAll<HTMLButtonElement>(".opt-item") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  return (
    <div className="optsel" ref={wrap}>
      <button
        type="button"
        className="optsel-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="optsel-main">
          <span className="optsel-label">
            {current?.code && <span className="opt-code">{current.code}</span>}
            {current?.label ?? value ?? `Choose ${group.noun}`}
            {current && !current.builtin && <span className="chip ghost opt-custom">custom</span>}
          </span>
          {current?.description && <span className="optsel-desc">{current.description}</span>}
        </span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className="optsel-caret">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="optsel-pop" role="listbox" id={listId} aria-label={group.label} onKeyDown={onListKey}>
          {options.map((o) => {
            const st = stateOf?.(o) ?? { ready: true };
            const sel = o.id === value;
            return (
              <button
                key={o.id}
                type="button"
                role="option"
                aria-selected={sel}
                className="opt-item"
                onClick={() => {
                  setOpen(false);
                  if (!sel) onSelect(o);
                }}
              >
                <span className="opt-check">{sel && <IconCheck size={12} />}</span>
                <span className="opt-text">
                  <span className="opt-name">
                    {o.code && <span className="opt-code">{o.code}</span>}
                    {o.label}
                    {!o.builtin && <span className="chip ghost opt-custom">custom</span>}
                    {st.note && <span className={`opt-note ${st.ready ? "" : "new"}`}>{st.note}</span>}
                  </span>
                  {o.description && <span className="opt-desc">{o.description}</span>}
                </span>
              </button>
            );
          })}
          {onAdd && (
            <>
              <div className="opt-sep" />
              <button
                type="button"
                className="opt-item opt-add"
                onClick={() => {
                  setOpen(false);
                  onAdd();
                }}
              >
                <span className="opt-check">+</span>
                <span className="opt-text">
                  <span className="opt-name">Add {group.noun}…</span>
                </span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
