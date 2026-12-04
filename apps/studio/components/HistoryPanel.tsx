"use client";
/**
 * History: every ad, newest activity first (GET /api/ads). A row = the master's still, its name and date, and one chip
 * per lifecycle stage it has (Master · Variants · Motion · B-roll · UGC). A chip opens that project; a stage with
 * several projects expands to pick one. From there the strip continues the ad (make B-roll, UGC…). Approved stages
 * carry a tick (`node.approved`, from manifest.approval). Rename / Archive live in the row's menu.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AdSummary, type HistoryNode } from "@/lib/client/api";
import { timeAgo } from "@/lib/client/format";
import type { LifecycleStage } from "@/lib/lifecycle";
import { IconArchive, IconCheck, IconMore, IconPencil } from "./icons";
import s from "./HistoryPanel.module.css";

const STAGES: { id: LifecycleStage; label: string }[] = [
  { id: "master", label: "Master" },
  { id: "motion", label: "Motion" },
  { id: "broll", label: "B-roll" },
  { id: "ugc", label: "UGC" },
];

type Props = {
  currentId: string;
  /** Changes whenever the studio's project list changes (re-fetches the ads). */
  refreshKey: string;
  disabled?: boolean;
  onOpen: (projectId: string) => void;
  onRename: (projectId: string, name: string) => Promise<boolean>;
  /** Archive every project of one ad (soft delete to data/archive). */
  onArchive: (projectIds: string[], name: string) => Promise<boolean>;
};

export function HistoryPanel({ currentId, refreshKey, disabled, onOpen, onRename, onArchive }: Props) {
  const [ads, setAds] = useState<AdSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api.ads();
      setAds(r.ads);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const q = query.trim().toLowerCase();
  const shown = (ads ?? []).filter((a) => !q || a.name.toLowerCase().includes(q) || a.nodes.some((n) => n.name.toLowerCase().includes(q)));

  return (
    <div className={s.wrap}>
      <div className="pane-head">
        <span className="label">Your ads</span>
        {ads && <span className="muted num" style={{ fontSize: 11.5 }}>{ads.length}</span>}
      </div>
      {ads && ads.length > 6 && (
        <input className={`input ${s.search}`} placeholder="Find an ad" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Find an ad" />
      )}
      {error && <div className="notice err">{error}</div>}
      {!ads && !error && (
        <span className="row muted">
          <span className="spinner" /> Loading…
        </span>
      )}
      {ads && !ads.length && <p className="muted">No ads yet. Press New to start one.</p>}
      {ads && ads.length > 0 && !shown.length && <p className="muted">No ad matches “{query}”.</p>}
      <ul className={s.list}>
        {shown.map((ad) => (
          <AdRow key={ad.ad_id} ad={ad} currentId={currentId} disabled={disabled} onOpen={onOpen} onRename={onRename} onArchive={onArchive} onChanged={load} />
        ))}
      </ul>
    </div>
  );
}

function AdRow({ ad, currentId, disabled, onOpen, onRename, onArchive, onChanged }: Omit<Props, "refreshKey"> & { ad: AdSummary; onChanged: () => void }) {
  const [expanded, setExpanded] = useState<LifecycleStage | null>(null);
  const [menu, setMenu] = useState(false);
  const [mode, setMode] = useState<"rename" | "archive" | null>(null);
  const [name, setName] = useState(ad.name);
  const [working, setWorking] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const isCurrent = ad.nodes.some((n) => n.id === currentId);
  const pinned = ad.nodes.some((n) => n.pinned);
  const open = (id: string) => id !== currentId && onOpen(id);

  useEffect(() => {
    if (!menu) return;
    const down = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setMenu(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [menu]);

  const saveName = async () => {
    const n = name.trim();
    if (!n || n === ad.name) return setMode(null);
    setWorking(true);
    const ok = await onRename(ad.root_id, n);
    setWorking(false);
    if (ok) {
      setMode(null);
      onChanged();
    }
  };
  const archive = async () => {
    setWorking(true);
    const ok = await onArchive(ad.nodes.map((n) => n.id), ad.name);
    setWorking(false);
    if (ok) setMode(null);
  };

  const stages = STAGES.map((st) => ({ ...st, nodes: ad.nodes.filter((n) => n.stage === st.id) })).filter((st) => st.nodes.length);
  const expandedNodes = stages.find((st) => st.id === expanded)?.nodes ?? [];

  return (
    <li className={s.row} data-current={isCurrent || undefined}>
      <button className={s.thumb} onClick={() => open(ad.root_id)} disabled={disabled} title={`Open the master: ${ad.name}`} aria-label={`Open ${ad.name}`}>
        {ad.thumbnail ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={ad.thumbnail} alt="" loading="lazy" />
        ) : (
          <span className={s.blank} />
        )}
      </button>
      <div className={s.body}>
        <div className={s.top}>
          <span className={s.name} title={ad.name}>
            {ad.name}
          </span>
          <div className={s.menuWrap} ref={menuRef}>
            <button className={`btn btn-ghost btn-sm icon-btn ${s.menuBtn}`} aria-label={`More for ${ad.name}`} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)} disabled={disabled}>
              <IconMore size={14} />
            </button>
            {menu && (
              <div className={s.menu} role="menu">
                <button
                  role="menuitem"
                  onClick={() => {
                    setMenu(false);
                    setName(ad.name);
                    setMode("rename");
                  }}
                >
                  <IconPencil size={12} /> Rename
                </button>
                <button
                  role="menuitem"
                  disabled={pinned}
                  title={pinned ? "Has a pinned demo project; can't be archived here" : "Move this ad's projects to data/archive"}
                  onClick={() => {
                    setMenu(false);
                    setMode("archive");
                  }}
                >
                  <IconArchive size={12} /> Archive
                </button>
              </div>
            )}
          </div>
        </div>
        <span className={s.meta}>
          {timeAgo(ad.updated_at)} · {ad.nodes.length} project{ad.nodes.length === 1 ? "" : "s"}
        </span>

        {mode === "rename" ? (
          <div className="row" style={{ gap: 6, marginTop: 6 }}>
            <input
              className="input"
              autoFocus
              value={name}
              maxLength={120}
              aria-label="Ad name"
              style={{ height: 28 }}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveName();
                if (e.key === "Escape") setMode(null);
              }}
            />
            <button className="btn btn-primary btn-sm" onClick={() => void saveName()} disabled={working || !name.trim()}>
              Save
            </button>
          </div>
        ) : mode === "archive" ? (
          <div className={s.confirm}>
            <span>
              Archive <b>{ad.name}</b>
              {ad.nodes.length > 1 ? ` and its ${ad.nodes.length} projects` : ""}? They move to <span className="mono">data/archive</span>; nothing is deleted.
            </span>
            <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
              <button className="btn btn-ghost btn-sm" onClick={() => setMode(null)} disabled={working}>
                Cancel
              </button>
              <button className="btn btn-sm btn-danger" onClick={() => void archive()} disabled={working}>
                {working ? "Archiving…" : "Archive"}
              </button>
            </div>
          </div>
        ) : (
          <div className={s.chips}>
            {stages.map((st) => {
              const here = st.nodes.some((n) => n.id === currentId);
              const approved = st.nodes.some((n) => n.approved);
              const many = st.nodes.length > 1;
              return (
                <button
                  key={st.id}
                  className={s.chip}
                  data-current={here || undefined}
                  data-approved={approved || undefined}
                  aria-expanded={many ? expanded === st.id : undefined}
                  disabled={disabled}
                  title={many ? `${st.nodes.length} ${st.label.toLowerCase()} projects: pick one` : `Open ${st.nodes[0]!.name}`}
                  onClick={() => (many ? setExpanded((e) => (e === st.id ? null : st.id)) : open(st.nodes[0]!.id))}
                >
                  {approved ? (
                    <span className={s.tick} aria-label="approved">
                      <IconCheck size={10} />
                    </span>
                  ) : (
                    <StatusDot n={best(st.nodes)} />
                  )}
                  {st.label}
                  {many && <span className={s.count}>{st.nodes.length}</span>}
                </button>
              );
            })}
          </div>
        )}

        {expanded && !mode && expandedNodes.length > 0 && (
          <div className={s.nodes}>
            {expandedNodes.map((n) => (
              <button key={n.id} className={s.node} data-current={n.id === currentId || undefined} onClick={() => open(n.id)} disabled={disabled} title={n.name}>
                {n.thumbnail ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={n.thumbnail} alt="" loading="lazy" />
                ) : (
                  <span className={s.blank} />
                )}
                {n.approved && (
                  <span className={`${s.tick} ${s.nodeTick}`} aria-label="approved">
                    <IconCheck size={10} />
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

/** The node a stage chip's dot describes: approved, else rendered, else running, else the newest. */
const best = (ns: HistoryNode[]) => ns.find((n) => n.status === "rendered") ?? ns.find((n) => n.status === "running") ?? ns[ns.length - 1]!;

const DOT_LABEL: Record<HistoryNode["status"], string> = { rendered: "rendered", running: "running", failed: "failed", ready: "not run yet" };
function StatusDot({ n }: { n: HistoryNode }) {
  return <span className={`${s.dot} ${s[n.status]}`} title={DOT_LABEL[n.status]} />;
}
