export const usd = (n: number | undefined) => {
  const v = n ?? 0;
  if (v === 0) return "$0.00";
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
};

export const secs = (ms: number | undefined) => {
  const v = (ms ?? 0) / 1000;
  if (v < 60) return `${v.toFixed(1)}s`;
  return `${Math.floor(v / 60)}m ${String(Math.round(v % 60)).padStart(2, "0")}s`;
};

export const clock = (s: number) => {
  if (!Number.isFinite(s)) return "0:00";
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, "0")}`;
};

export const timeAgo = (iso: string, now = Date.now()) => {
  const d = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (d < 45) return "just now";
  if (d < 3600) return `${Math.round(d / 60)}m ago`;
  if (d < 86400) return `${Math.round(d / 3600)}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

export const hhmmss = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

export const humanRole = (role: string) => role.replace(/_/g, " ");

export const shortId = (id: string) => {
  const m = id.match(/-([0-9a-f]{6})$/);
  return m ? m[1] : id.slice(-6);
};

/**
 * Run-log line for people: no ANSI codes, CLI glyphs, npm notices or absolute paths (a path becomes its file name).
 * Returns null for pure noise (queue polling, npm notices).
 */
export function cleanLogLine(raw: string | undefined): string | null {
  if (!raw) return null;
  let l = raw.replace(/\x1b\[[0-9;]*m/g, "");
  if (/(^|: )render \d+% \(/.test(l) || /\b(hardware|software) gpu\b/.test(l) || /^\s*npm (notice|warn)/i.test(l) || /\bqueue: (IN_QUEUE|IN_PROGRESS|COMPLETED)\b/.test(l)) return null;
  l = l.replace(/(?:file:\/\/)?(?:\/(?:Users|private|tmp|var|home|opt|Volumes)\/)[^\s"')]+/g, (p) => {
    const base = p.split("/").filter(Boolean).pop() ?? "";
    return base.length > 40 ? base.slice(0, 40) + "…" : base;
  });
  l = l.replace(/[◇◆│└┌┐┘├─✓✔✗✘●○◐◑◒◓⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏▸▹►»]/g, "").replace(/\s{2,}/g, " ").trim();
  l = l.replace(/^([^:]{1,12}):\s*$/, "").trim();
  return l || null;
}

export const AGENT_LIMIT_COPY = "fal Agent daily limit reached — try again later.";

/** Operator-facing copy for render errors: the fal Agent's 429 always reads as the daily-limit message. */
export function friendlyError(raw: string | undefined, type?: string): string | null {
  if (type === "agent_rate_limited" || (raw && /fal Agent daily limit|daily fal Agent usage limit|agent_rate_limited/i.test(raw))) return AGENT_LIMIT_COPY;
  return cleanLogLine(raw);
}
