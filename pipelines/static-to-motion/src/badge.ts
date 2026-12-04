/**
 * Badge copy for the Static → Motion template's round incentive sticker. A badge only takes a short line: an offer
 * sentence read off a static ("We'll send you a FREE pair of Earbuds after your first demo — …") is shortened
 * deterministically ("FREE Earbuds", "$150 gift card") or dropped from the badge. Pure; no model calls.
 */

/** Longest text a badge shows as-is. */
export const BADGE_MAX_WORDS = 6;
export const BADGE_MAX_CHARS = 32;
/** Longest small line under the badge text. */
export const BADGE_DETAIL_MAX_WORDS = 5;

const clean = (s: string | undefined) => (s ?? "").replace(/\*/g, "").replace(/\s+/g, " ").trim();
const words = (s: string) => (s ? s.split(" ").length : 0);
const fits = (s: string, maxWords = BADGE_MAX_WORDS) => words(s) <= maxWords && s.length <= BADGE_MAX_CHARS;

/** Fillers between "free" and the thing given away ("a FREE pair of Earbuds", "free month of Pro"). */
const FILLER = /^(?:(?:a|an|the|your|one|1)\s+)?(?:(?:pair|set|box|bundle|bottle|bag|case)\s+of\s+)?(?:(?:a|an|the|your)\s+)?/i;
/** A capitalised product name of up to three words ("Earbuds", "Game Console", "Smart Watch SE"). */
const PRODUCT = /^([A-Z0-9][\w'’&+.-]*(?:\s+[A-Z0-9][\w'’&+.-]*){0,2})/;
/** Money / percentage offers ("$150 gift card", "50% off", "£20 credit"). */
const MONEY = /(?:[$€£]\s?\d[\d,.]*[kK]?|\d+(?:\.\d+)?\s?%)(?:\s+(?:off|gift\s+cards?|credit|cash\s*back|back|discount))?/;

/** "FREE Earbuds" from "…send you a FREE pair of Earbuds after…"; undefined when nothing short can be derived. */
export function shortOffer(offer: string): string | undefined {
  const s = clean(offer);
  const free = /\bfree\b/i.exec(s);
  if (free) {
    const rest = s.slice(free.index + free[0].length).trim().replace(FILLER, "");
    const prod = PRODUCT.exec(rest)?.[1]?.replace(/[.,;:!?]+$/, "");
    if (prod) return `${free[0]} ${prod}`;
  }
  const money = MONEY.exec(s)?.[0]?.trim();
  if (money) return money;
  return undefined;
}

export interface BadgeCopy {
  /** Text the badge shows ("" = no badge). */
  offer: string;
  /** Small line under it ("" = hidden). */
  detail: string;
  /** The full offer didn't fit the badge: it belongs in the body or on the end card instead. */
  overflow: string;
}

/** Badge text + small line from the approved offer; a long offer is shortened or dropped (never crammed in). */
export function badgeCopy(offer: string | undefined, detail?: string): BadgeCopy {
  const o = clean(offer);
  const d = clean(detail);
  if (!o) return { offer: "", detail: "", overflow: "" };
  if (fits(o)) return { offer: o, detail: fits(d, BADGE_DETAIL_MAX_WORDS) ? d : "", overflow: fits(d, BADGE_DETAIL_MAX_WORDS) ? "" : d };
  const short = shortOffer(o);
  return { offer: short && fits(short) ? short : "", detail: "", overflow: o };
}
