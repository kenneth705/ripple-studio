"use client";
/**
 * V2 ad lifecycle strip: Source → Master → Variants → Motion → B-roll → UGC for the open project's ad (every project
 * sharing its ad_id). Existing stages are thumbnail chips that open their project; a missing stage is a "Make it"
 * button with the price of its first Run (deriving itself never spends; the new project opens ready to Run).
 * Motion offers a treatment menu (assemble / parallax / kinetic / product); "+" next to existing motion makes another.
 * Variants: "+ Make variants" (or "+" once some exist) opens the Diverse variants grid on the ad's master.
 */
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type { Manifest } from "@ripple/core/schema";
import type { AdNode, AdTree, DeriveEstimate, DeriveTarget, LifecycleStage, MotionChoices } from "@/lib/lifecycle";
import { BrollDialog } from "./BrollDialog";
import { VariantsGrid } from "./VariantsGrid";
import s from "./LifecycleStrip.module.css";
import { requestFocus } from "./focus";
import { gated, gateTitle, jsonOrThrow, type MasterGate } from "./gate";
import { IconCheck } from "./icons";

type Payload = { tree: AdTree; from: string; estimates: Partial<Record<DeriveTarget, DeriveEstimate>>; motion?: MotionChoices; broll_master?: { id: string; name: string; thumbnail?: string }; gates?: Record<string, MasterGate> };
type MenuAt = { left: number; top: number };

const STAGES: { id: LifecycleStage; label: string; make?: DeriveTarget }[] = [
  { id: "master", label: "Master" },
  { id: "motion", label: "Motion", make: "animate" },
  { id: "broll", label: "B-roll", make: "broll" },
  { id: "ugc", label: "UGC", make: "ugc" },
];

const price = (e?: DeriveEstimate) => (!e ? "" : e.usd === 0 ? "free" : `≈$${e.usd < 10 ? e.usd.toFixed(2) : Math.round(e.usd)}`);
const priceTitle = (e?: DeriveEstimate) =>
  !e ? "" : `${e.note}. ${e.usd === 0 ? "No fal generation." : `About $${e.usd.toFixed(2)} of fal generation on its first Run`}${e.basis === "history" ? ` (median of ${e.samples} past project${e.samples === 1 ? "" : "s"})` : e.basis === "default" ? " (rough default)" : ""}. Creating it spends nothing.`;

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { cache: "no-store", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  return jsonOrThrow<T>(res);
}

const VARIANTS_HINT = "Different takes on the master for Meta's creative diversity";

export function LifecycleStrip({
  manifest,
  onOpen,
  onProjectsChanged,
  disabled,
}: {
  manifest: Manifest;
  onOpen: (m: Manifest) => void;
  /** The studio re-reads its project list (a derive creates a project). */
  onProjectsChanged?: () => void;
  /** A run is in progress. */
  disabled?: boolean;
}) {
  const [data, setData] = useState<Payload | null>(null);
  const [making, setMaking] = useState<DeriveTarget | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  /** B-roll asks first (what the ad is about, market, structure sample) in a dialog. */
  const [brollOpen, setBrollOpen] = useState(false);
  /** Diverse variants of the ad's master (the grid plans, then makes them). */
  const [variantsOf, setVariantsOf] = useState<Manifest | null>(null);
  const [loadingVariants, setLoadingVariants] = useState(false);
  const rendered = manifest.renders.filter((r) => r.status === "succeeded").length;
  // The master gate changes when a render / review finishes or a recreate moves on: re-read the strip then.
  const gateKey = `${manifest.stages.render.status}|${manifest.stages.review.status}|${(manifest.params as { reference?: { status?: string } }).reference?.status ?? ""}`;

  useEffect(() => {
    let cancelled = false;
    getJson<Payload>(`/api/projects/${manifest.id}/lifecycle`).then(
      (d) => !cancelled && setData(d),
      () => !cancelled && setData(null),
    );
    return () => {
      cancelled = true;
    };
  }, [manifest.id, rendered, manifest.approval?.at, gateKey]);

  // While a master is being checked, poll the gate (the check runs in the background and has no run of its own).
  const checking = !!data && Object.values(data.gates ?? {}).some((g) => g?.status === "checking");
  useEffect(() => {
    if (!checking) return;
    const t = setInterval(() => {
      getJson<Payload>(`/api/projects/${manifest.id}/lifecycle`).then(setData, () => {});
    }, 4000);
    return () => clearInterval(t);
  }, [checking, manifest.id]);

  const open = useCallback(
    async (id: string) => {
      if (id === manifest.id) return;
      try {
        onOpen(await getJson<Manifest>(`/api/projects/${id}`));
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [manifest.id, onOpen],
  );

  const make = useCallback(
    async (to: DeriveTarget, options?: { treatment?: string }) => {
      if (!data) return;
      setMaking(to);
      setMenu(null);
      setError(null);
      setNote(null);
      try {
        // Master gate: a master QA says needs work is refused (409); the user can make it anyway.
        const r = await gated((override) =>
          getJson<{ projectId: string; note?: string }>(`/api/projects/${data.from}/derive`, { method: "POST", body: JSON.stringify({ to, ...(options ? { options } : {}), ...(override ? { override } : {}) }) }),
        );
        if (!r) return;
        if (r.note) setNote(r.note);
        onProjectsChanged?.();
        if (to === "ugc") requestFocus(r.projectId, "creator"); // lands on the Creator card
        await open(r.projectId);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setMaking(null);
      }
    },
    [data, open, onProjectsChanged],
  );

  if (!data || data.tree.current_id !== manifest.id) return <div className={s.strip} aria-hidden />;
  const { tree, estimates, motion } = data;
  const openMenu = (e: React.MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu((m) => (m ? null : { left: Math.min(r.left, window.innerWidth - 300), top: r.bottom + 6 }));
  };
  const layeredMotion = !!motion?.layered;
  const root = tree.nodes.find((n) => n.id === tree.root_id);
  const canVary = !!root?.design;
  const openVariants = async () => {
    setError(null);
    if (root?.id === manifest.id) return setVariantsOf(manifest);
    setLoadingVariants(true);
    try {
      setVariantsOf(await getJson<Manifest>(`/api/projects/${tree.root_id}`));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingVariants(false);
    }
  };
  const variantsTitle = canVary ? `${VARIANTS_HINT}. Same message, new composition, proof visual and background.` : "The master needs editable layers first: run it, then make variants.";
  const by = (stage: LifecycleStage) => tree.nodes.filter((n) => n.stage === stage);

  return (
    <nav className={s.strip} aria-label="Ad lifecycle">
      <span className={s.title}>Ad lifecycle</span>
      <div className={s.flow}>
        <Stage label="Source">
          {tree.source ? (
            <span className={`${s.chip} ${s.static}`} title={tree.source.label}>
              <Thumb src={tree.source.thumbnail} />
              <span className={s.name}>{tree.source.label}</span>
            </span>
          ) : (
            <span className={s.none}>—</span>
          )}
        </Stage>
        {STAGES.filter((st) => !(tree.video_ad && st.id === "master")).map((st) => {
          // The open project first, so it is never hidden behind "+N"; old sample-cut B-rolls after the ad's own.
          const nodes = by(st.id).sort((a, b) => Number(b.id === manifest.id) - Number(a.id === manifest.id) || Number(!!a.legacy_broll) - Number(!!b.legacy_broll));
          return (
            <Fragment key={st.id}>
              <Arrow />
              <Stage label={st.label} count={st.id === "variants" && nodes.length ? nodes.length : undefined}>
                {nodes.length ? (
                  <div className={s.nodes}>
                    {(st.id === "variants" ? nodes.slice(0, 2) : nodes.slice(0, 3)).map((n) => (
                      <NodeChip key={n.id} n={n} gate={st.id === "master" ? data.gates?.[n.id] : undefined} current={n.id === manifest.id} compact={n.id !== manifest.id || nodes.length > 1} onOpen={() => void open(n.id)} />
                    ))}
                    {nodes.length > (st.id === "variants" ? 2 : 3) && <span className={s.more}>+{nodes.length - (st.id === "variants" ? 2 : 3)}</span>}
                    {st.make === "animate" && layeredMotion && (
                      <button className={s.add} onClick={openMenu} disabled={making !== null} aria-haspopup="menu" aria-expanded={!!menu} title="Make another motion treatment of this ad">
                        {making === "animate" ? <span className="spinner" /> : "+"}
                      </button>
                    )}
                    {st.id === "variants" && (
                      <button className={`${s.make} ${s.again}`} onClick={() => void openVariants()} disabled={!canVary || loadingVariants || disabled} title={`Make more variants. ${variantsTitle}`} aria-label="Make more variants">
                        {loadingVariants ? <span className="spinner" /> : <span className={s.plus}>+</span>}
                      </button>
                    )}
                    {st.make === "broll" && (
                      <button className={`${s.make} ${s.again}`} onClick={() => setBrollOpen(true)} title="Make another B-roll of this ad (another market, or another video as the sample)" aria-label="Make another B-roll">
                        <span className={s.plus}>+</span>
                      </button>
                    )}
                  </div>
                ) : st.make === "animate" && layeredMotion ? (
                  <span className={s.split}>
                    <button
                      className={`${s.make} ${s.splitMain}`}
                      onClick={() => void make("animate", motion?.recommended ? { treatment: motion.recommended } : undefined)}
                      disabled={making !== null}
                      title={`Make the motion version of this ad from its own layers${motion?.recommended ? ` (${motion.treatments.find((t) => t.id === motion.recommended)?.label})` : ""}. ${priceTitle(estimates.animate)}`}
                    >
                      {making === "animate" ? <span className="spinner" /> : <span className={s.plus}>+</span>}
                      Make it
                      {estimates.animate && <span className={s.price}>{price(estimates.animate)}</span>}
                    </button>
                    <button className={`${s.make} ${s.splitMore}`} onClick={openMenu} disabled={making !== null} aria-haspopup="menu" aria-expanded={!!menu} aria-label="Choose a motion treatment" title="Choose a motion treatment">
                      <Chevron />
                    </button>
                  </span>
                ) : st.make ? (
                  <button
                    className={s.make}
                    onClick={() => (st.make === "broll" && !tree.video_ad ? setBrollOpen(true) : void make(st.make!))}
                    disabled={making !== null}
                    title={`Make the ${st.label.toLowerCase()} version of this ad with the same message. ${priceTitle(estimates[st.make])}`}
                  >
                    {making === st.make ? <span className="spinner" /> : <span className={s.plus}>+</span>}
                    Make it
                    {estimates[st.make] && <span className={s.price}>{price(estimates[st.make])}</span>}
                  </button>
                ) : st.id === "variants" ? (
                  <button className={s.make} onClick={() => void openVariants()} disabled={!canVary || loadingVariants || disabled} title={variantsTitle}>
                    {loadingVariants ? <span className="spinner" /> : <span className={s.plus}>+</span>}
                    Make variants
                  </button>
                ) : (
                  <span className={s.none}>—</span>
                )}
              </Stage>
            </Fragment>
          );
        })}
      </div>
      {error && (
        <span className={s.error} role="alert" title={error}>
          {error}
        </span>
      )}
      {note && !error && (
        <span className={s.note} role="status" title={note}>
          {note}
        </span>
      )}
      {false && !error && !note && canVary && !by("variants").length && (
        <span className={s.hint} title={VARIANTS_HINT}>
          Variants: {VARIANTS_HINT.charAt(0).toLowerCase() + VARIANTS_HINT.slice(1)}.
        </span>
      )}
      {menu && motion &&<MotionMenu at={menu} choices={motion} onPick={(t) => void make("animate", { treatment: t })} onClose={() => setMenu(null)} />}
      {variantsOf && (
        <VariantsGrid
          manifest={variantsOf}
          onClose={() => setVariantsOf(null)}
          onOpen={(id) => {
            setVariantsOf(null);
            void open(id);
          }}
          onProjectsChanged={onProjectsChanged}
        />
      )}
      {brollOpen && (
        <BrollDialog
          projectId={data.from}
          master={data.broll_master}
          motionIds={by("motion").map((n) => n.id)}
          defaultMarket={manifest.workflow === "localized-broll" ? (manifest.params as { market?: string }).market : undefined}
          onClose={() => setBrollOpen(false)}
          onCreated={(id) => {
            setBrollOpen(false);
            onProjectsChanged?.();
            void open(id);
          }}
        />
      )}
    </nav>
  );
}

/** Treatment picker for Make motion (fixed position: the strip scrolls horizontally and would clip it). */
function MotionMenu({ at, choices, onPick, onClose }: { at: MenuAt; choices: MotionChoices; onPick: (t: string) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const t = setTimeout(() => document.addEventListener("mousedown", down), 0);
    document.addEventListener("keydown", key);
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [onClose]);
  return (
    <div ref={ref} className={s.menu} style={{ left: at.left, top: at.top }} role="menu" aria-label="Motion treatment">
      <span className={s.menuTitle}>Motion treatment</span>
      {choices.treatments.map((t) => (
        <button key={t.id} className={s.menuItem} role="menuitem" onClick={() => onPick(t.id)}>
          <span className={s.menuLabel}>
            {t.label}
            {choices.recommended === t.id && <span className={s.tag}>suits this ad</span>}
          </span>
          <span className={s.menuDesc}>{t.description}</span>
        </button>
      ))}
    </div>
  );
}

const Chevron = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
    <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function Stage({ label, count, children }: { label: string; count?: number; children: React.ReactNode }) {
  return (
    <div className={s.stage}>
      <span className={s.label}>
        {label}
        {count !== undefined && <span className={s.count}>{count}</span>}
      </span>
      {children}
    </div>
  );
}

const Arrow = () => (
  <svg className={s.arrow} width="10" height="10" viewBox="0 0 10 10" aria-hidden>
    <path d="M3 1.5 6.5 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function Thumb({ src }: { src?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return src ? <img className={s.thumb} src={src} alt="" loading="lazy" /> : <span className={`${s.thumb} ${s.blank}`} />;
}

const STATUS_LABEL: Record<AdNode["status"], string> = { rendered: "rendered", running: "running", failed: "failed", ready: "ready to run" };

/** Master chip status: Checking… / Ready / Needs work · N issues (absent: never checked, or not a master). */
function GateBadge({ g }: { g: MasterGate }) {
  // QA verdicts hidden (product decision, 2026-12-03); only the busy spinner shows.
  if (g.status !== "checking") return null;
  const tone = s.gateBusy;
  return (
    <span className={`${s.gate} ${tone}`} data-testid="master-gate" data-status={g.status}>
      {g.status === "checking" && <span className="spinner" aria-hidden />}
      {g.label}
    </span>
  );
}

function NodeChip({ n, gate, current, compact, onOpen }: { n: AdNode; gate?: MasterGate; current: boolean; compact: boolean; onOpen: () => void }) {
  return (
    <button
      className={`${s.chip} ${current ? s.current : ""} ${compact ? s.compact : ""}`}
      onClick={onOpen}
      aria-current={current ? "page" : undefined}
      title={`${n.name} · ${n.approved ? "approved" : STATUS_LABEL[n.status]}${current ? " (open)" : ""}`}
    >
      <Thumb src={n.thumbnail} />
      {!compact && <span className={s.name}>{n.name}</span>}
      {gate && <GateBadge g={gate} />}
      {n.approved ? (
        <span className={s.tick} aria-label="approved">
          <IconCheck size={9} />
        </span>
      ) : (
        <span className={`${s.dot} ${s[n.status]}`} />
      )}
    </button>
  );
}
