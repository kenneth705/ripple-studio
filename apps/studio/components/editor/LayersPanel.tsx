"use client";
/** Editor sidebar (ported from Ad Maker): the layer stack, top first; select hidden / overlapped layers here. */
import { renderOrder, type CampaignDesign, type DesignLayer, type DesignOpInput } from "@ripple/design";
import { IcEye, IcEyeOff, IcFilm, IcImage, IcShape, IcText } from "./editor-icons";

const KIND_ICON = { text: IcText, image: IcImage, video: IcFilm, shape: IcShape } as const;

function excerpt(layer: DesignLayer): string | null {
  if (layer.kind !== "text" || !layer.text) return null;
  const t = layer.text.replace(/\s+/g, " ").trim();
  return t.length > 30 ? `${t.slice(0, 29)}…` : t;
}

export function LayersPanel({
  design,
  names,
  selectedId,
  caught,
  overflow,
  onSelect,
  onCommit,
}: {
  design: CampaignDesign;
  names: Readonly<Record<string, string>>;
  selectedId: string | null;
  caught: readonly string[];
  overflow: ReadonlySet<string>;
  onSelect: (id: string) => void;
  onCommit: (ops: DesignOpInput[], label: string) => void;
}) {
  const top = renderOrder(design.layers).reverse();
  return (
    <div className="ed-layers" data-testid="layers-panel">
      <div className="ed-layers-head">
        <span className="label">Layers</span>
        <span className="muted num">{design.layers.length}</span>
      </div>
      <ul role="listbox" aria-label="Layers">
        {top.map((l) => {
          const Icon = KIND_ICON[l.kind];
          const sel = l.id === selectedId;
          const sub = excerpt(l);
          return (
            <li key={l.id}>
              <div
                role="option"
                aria-selected={sel}
                tabIndex={0}
                className={`ed-layer${sel ? " sel" : ""}${caught.includes(l.id) ? " caught" : ""}${l.visible ? "" : " off"}`}
                onClick={() => onSelect(l.id)}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onSelect(l.id)}
                data-layer-row={l.id}
              >
                <span className="ed-layer-ic">
                  <Icon size={13} />
                </span>
                <span className="ed-layer-name">
                  <span>{names[l.id] ?? l.id}</span>
                  {sub && <small>{sub}</small>}
                </span>
                {overflow.has(l.id) && (
                  <span className="chip warn" title="The text is bigger than its box">
                    overflows
                  </span>
                )}
                <button
                  type="button"
                  className={`ed-eye${l.visible ? "" : " on"}`}
                  aria-label={l.visible ? `Hide ${names[l.id]}` : `Show ${names[l.id]}`}
                  title={l.visible ? "Hide" : "Show"}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCommit([{ op: "setVisible", layerId: l.id, visible: !l.visible }], `${names[l.id] ?? l.id} ${l.visible ? "hidden" : "shown"}`);
                  }}
                >
                  {l.visible ? <IcEye size={13} /> : <IcEyeOff size={13} />}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {design.audio.length > 0 && (
        <>
          <div className="ed-layers-head">
            <span className="label">Sound</span>
          </div>
          <ul className="ed-audio">
            {design.audio.map((a) => (
              <li key={a.id} className="muted">
                {a.role === "vo" ? "Voice-over" : a.role === "music" ? "Music" : "Sound effect"} · {Math.round(a.volume * 100)}%
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
