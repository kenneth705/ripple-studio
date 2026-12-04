type P = { size?: number };
const S = ({ size = 14, children }: P & { children: React.ReactNode }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);

export const IconPlay = (p: P) => (
  <S {...p}>
    <path d="M5 3.5v9l7-4.5-7-4.5z" fill="currentColor" stroke="none" />
  </S>
);
export const IconPause = (p: P) => (
  <S {...p}>
    <rect x="4" y="3.5" width="2.6" height="9" rx=".6" fill="currentColor" stroke="none" />
    <rect x="9.4" y="3.5" width="2.6" height="9" rx=".6" fill="currentColor" stroke="none" />
  </S>
);
export const IconRestart = (p: P) => (
  <S {...p}>
    <path d="M3 8a5 5 0 1 0 1.6-3.7" />
    <path d="M3 2.8v2.6h2.6" />
  </S>
);
export const IconRegen = (p: P) => (
  <S {...p}>
    <path d="M13 8a5 5 0 0 1-8.6 3.5M3 8a5 5 0 0 1 8.6-3.5" />
    <path d="M11.8 2v2.6H9.2M4.2 14v-2.6h2.6" />
  </S>
);
export const IconDownload = (p: P) => (
  <S {...p}>
    <path d="M8 2.5v8M4.8 7.6 8 10.8l3.2-3.2M3 13.5h10" />
  </S>
);
export const IconSun = (p: P) => (
  <S {...p}>
    <circle cx="8" cy="8" r="2.8" />
    <path d="M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" />
  </S>
);
export const IconMoon = (p: P) => (
  <S {...p}>
    <path d="M13.2 9.6A5.5 5.5 0 0 1 6.4 2.8a5.5 5.5 0 1 0 6.8 6.8z" />
  </S>
);
export const IconSpark = (p: P) => (
  <S {...p}>
    <path d="M8 1.8 9.3 6.7 14.2 8 9.3 9.3 8 14.2 6.7 9.3 1.8 8l4.9-1.3L8 1.8z" fill="currentColor" stroke="none" />
  </S>
);
export const IconCheck = (p: P) => (
  <S {...p}>
    <path d="m3.5 8.4 2.8 2.8 6.2-6.4" />
  </S>
);
export const IconX = (p: P) => (
  <S {...p}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </S>
);
export const IconSkip = (p: P) => (
  <S {...p}>
    <path d="M3 8h8M8.5 4.5 12 8l-3.5 3.5" />
  </S>
);
export const IconAlert = (p: P) => (
  <S {...p}>
    <path d="M8 5.5v3.2M8 11h.01" />
    <path d="M7.1 2.4 1.7 12a1 1 0 0 0 .9 1.5h10.8a1 1 0 0 0 .9-1.5L8.9 2.4a1 1 0 0 0-1.8 0z" />
  </S>
);
export const IconLink = (p: P) => (
  <S {...p}>
    <path d="M6.5 9.5 9.5 6.5M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1" />
  </S>
);
export const IconUpload = (p: P) => (
  <S {...p}>
    <path d="M8 10.5V3M5 5.8 8 3l3 2.8" />
    <path d="M3 10.5v1.6c0 .8.6 1.4 1.4 1.4h7.2c.8 0 1.4-.6 1.4-1.4v-1.6" />
  </S>
);
export const IconPlus = (p: P) => (
  <S {...p}>
    <path d="M8 3.5v9M3.5 8h9" />
  </S>
);
export const IconPencil = (p: P) => (
  <S {...p}>
    <path d="M10.6 3.2 12.8 5.4 6 12.2l-2.8.6.6-2.8 6.8-6.8z" />
  </S>
);
export const IconArchive = (p: P) => (
  <S {...p}>
    <rect x="2.5" y="3" width="11" height="3" rx=".8" />
    <path d="M3.5 6v6.2c0 .7.6 1.3 1.3 1.3h6.4c.7 0 1.3-.6 1.3-1.3V6M6.5 8.8h3" />
  </S>
);
export const IconMore = (p: P) => (
  <S {...p}>
    <circle cx="3.5" cy="8" r=".9" fill="currentColor" stroke="none" />
    <circle cx="8" cy="8" r=".9" fill="currentColor" stroke="none" />
    <circle cx="12.5" cy="8" r=".9" fill="currentColor" stroke="none" />
  </S>
);
export const IconHistory = (p: P) => (
  <S {...p}>
    <path d="M2.6 8a5.4 5.4 0 1 0 1.6-3.8" />
    <path d="M2.4 2.6v2.6H5" />
    <path d="M8 5v3.2l2.1 1.3" />
  </S>
);
export const IconPin = (p: P) => (
  <S {...p}>
    <path d="M8 1.8 9.6 5l3.4.5-2.5 2.4.6 3.4L8 9.7l-3.1 1.6.6-3.4L3 5.5 6.4 5 8 1.8z" fill="currentColor" stroke="none" />
  </S>
);
