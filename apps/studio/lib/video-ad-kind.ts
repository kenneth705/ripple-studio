/** The marker on an uploaded motion ad's root project (lib/video-ad.ts). Dependency-free: lifecycle / UI import it. */
export const VIDEO_AD_KIND = "video";

/** True for an uploaded motion ad (its own motion; the ad has no master static). */
export const isVideoAd = (m: { params?: unknown }) => (m.params as { source_kind?: string } | undefined)?.source_kind === VIDEO_AD_KIND;
