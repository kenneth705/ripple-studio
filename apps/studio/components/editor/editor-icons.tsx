/** Small stroke icons for the design editor (16px grid, currentColor), matching components/icons.tsx. */
type P = { size?: number };
const I = ({ size = 14, children }: P & { children: React.ReactNode }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);

export const IcCursor = (p: P) => (
  <I {...p}>
    <path d="M3.5 2.5l9 4.2-3.9 1.2-1.3 3.9z" />
  </I>
);
export const IcMarquee = (p: P) => (
  <I {...p}>
    <path d="M2.5 5V2.5H5M11 2.5h2.5V5M13.5 11v2.5H11M5 13.5H2.5V11M7 2.5h2M7 13.5h2M2.5 7v2M13.5 7v2" />
  </I>
);
export const IcUndo = (p: P) => (
  <I {...p}>
    <path d="M5.5 3.5L2.5 6.5l3 3" />
    <path d="M2.5 6.5H10a3.5 3.5 0 010 7H7" />
  </I>
);
export const IcRedo = (p: P) => (
  <I {...p}>
    <path d="M10.5 3.5l3 3-3 3" />
    <path d="M13.5 6.5H6a3.5 3.5 0 000 7h3" />
  </I>
);
export const IcEye = (p: P) => (
  <I {...p}>
    <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" />
    <circle cx="8" cy="8" r="1.8" />
  </I>
);
export const IcEyeOff = (p: P) => (
  <I {...p}>
    <path d="M2.5 2.5l11 11M6.6 4a6.4 6.4 0 011.4-.5c4.1 0 6.5 4.5 6.5 4.5a11 11 0 01-1.8 2.3M10.5 11.9a6 6 0 01-2.5.6C3.9 12.5 1.5 8 1.5 8a11.5 11.5 0 012.6-3" />
  </I>
);
export const IcText = (p: P) => (
  <I {...p}>
    <path d="M3 4V3h10v1M8 3v10M6 13h4" />
  </I>
);
export const IcImage = (p: P) => (
  <I {...p}>
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <circle cx="6" cy="6.5" r="1.2" />
    <path d="M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3" />
  </I>
);
export const IcFilm = (p: P) => (
  <I {...p}>
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <path d="M5 3v10M11 3v10M2 6h3M2 10h3M11 6h3M11 10h3" />
  </I>
);
export const IcShape = (p: P) => (
  <I {...p}>
    <rect x="3" y="3" width="10" height="10" rx="2" />
  </I>
);
export const IcTrash = (p: P) => (
  <I {...p}>
    <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />
  </I>
);
export const IcUp = (p: P) => (
  <I {...p}>
    <path d="M8 13V4M4.5 7.5L8 4l3.5 3.5M3.5 2.5h9" />
  </I>
);
export const IcDown = (p: P) => (
  <I {...p}>
    <path d="M8 3v9M4.5 8.5L8 12l3.5-3.5M3.5 13.5h9" />
  </I>
);
export const IcAlignL = (p: P) => (
  <I {...p}>
    <path d="M2.5 4h11M2.5 8h7M2.5 12h9" />
  </I>
);
export const IcAlignC = (p: P) => (
  <I {...p}>
    <path d="M2.5 4h11M4.5 8h7M3.5 12h9" />
  </I>
);
export const IcAlignR = (p: P) => (
  <I {...p}>
    <path d="M2.5 4h11M6.5 8h7M4.5 12h9" />
  </I>
);
export const IcCase = (p: P) => (
  <I {...p}>
    <path d="M1.5 12l3-8 3 8M2.6 9.5h3.8M9.5 12V4h2.6a2 2 0 010 4H9.5h3a2 2 0 010 4z" />
  </I>
);
export const IcSpark = (p: P) => (
  <I {...p}>
    <path d="M8 1.5l1.4 4.1 4.1 1.4-4.1 1.4L8 12.5 6.6 8.4 2.5 7l4.1-1.4z" />
    <path d="M13 11.5l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5z" />
  </I>
);
export const IcPlay = (p: P) => (
  <svg width={p.size ?? 14} height={p.size ?? 14} viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M4.5 3v10l8.5-5z" />
  </svg>
);
export const IcPause = (p: P) => (
  <svg width={p.size ?? 14} height={p.size ?? 14} viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <rect x="4" y="3" width="3" height="10" rx="0.8" />
    <rect x="9" y="3" width="3" height="10" rx="0.8" />
  </svg>
);
export const IcClose = (p: P) => (
  <I {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </I>
);
