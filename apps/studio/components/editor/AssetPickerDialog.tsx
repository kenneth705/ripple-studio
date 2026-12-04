"use client";
/** Pick a project asset of the matching kind to place in a media layer (ported from Ad Maker's AssetPickerDialog). */
import { useEffect, useMemo } from "react";
import type { Asset } from "@ripple/core/schema";
import { fileUrl } from "./editor-api";
import { IcClose } from "./editor-icons";

export function AssetPickerDialog({
  projectId,
  assets,
  kind,
  current,
  title,
  onPick,
  onClose,
}: {
  projectId: string;
  assets: readonly Asset[];
  kind: "image" | "video";
  current?: string;
  title: string;
  onPick: (asset: Asset) => void;
  onClose: () => void;
}) {
  const items = useMemo(
    () =>
      assets
        .filter((a) => a.kind === kind && a.status === "succeeded" && !a.invalidated && a.local_path && a.role !== "design_edit")
        .sort((a, b) => b.created_at.localeCompare(a.created_at)),
    [assets, kind],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), onClose());
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="ed-modal-scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ed-modal card" role="dialog" aria-modal="true" aria-label={title} data-testid="asset-picker">
        <div className="card-head">
          <h3>
            {title}
            <span className="sub">{items.length} {kind === "image" ? "images" : "videos"} in this project</span>
          </h3>
          <button className="btn btn-ghost btn-sm" aria-label="Close" onClick={onClose}>
            <IcClose />
          </button>
        </div>
        {items.length === 0 ? (
          <div className="empty">
            <h4>No {kind === "image" ? "images" : "videos"} yet</h4>
            <p>Generated and uploaded {kind}s of this project show up here.</p>
          </div>
        ) : (
          <div className="ed-picker-grid">
            {items.map((a) => (
              <button key={a.id} type="button" className={`ed-pick${a.id === current ? " cur" : ""}`} onClick={() => onPick(a)} data-asset-id={a.id}>
                <span className="ed-pick-media">
                  {a.kind === "video" ? <video src={fileUrl(projectId, a.local_path!)} muted loop autoPlay playsInline /> : <img src={fileUrl(projectId, a.local_path!)} alt="" draggable={false} />}
                </span>
                <span className="ed-pick-name">{a.role.replace(/_/g, " ")}</span>
                <span className="muted ed-pick-sub">{a.id === current ? "current" : a.endpoint_id.startsWith("local:design-edit") ? "edited" : a.endpoint_id}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
