export declare const TEMPLATE_NAME: "broll-structure";
export declare const FPS: number;
export declare const TEXT_POSITIONS: string[];
export declare const ASPECT_ROOTS: { aspect: "9:16" | "4:5" | "1:1"; slug: string; file: string; h: number }[];
export interface StructurePlanShot {
  duration_s: number;
  mode: "footage" | "card";
  fit?: "cover" | "contain";
  transition_in?: "cut" | "fade";
}
export interface StructurePlan {
  shots: StructurePlanShot[];
}
export declare function shotTimings(durations: number[]): { shots: { start_s: number; duration_s: number }[]; total_s: number };
export declare function deriveAspectRoot(root: string, slug: string, h: number): string;
export declare function structuredTemplateFiles(plan: StructurePlan): {
  files: Record<string, string>;
  spec: { name: string; duration_s: number; scenes: { id: string; start_s: number; duration_s: number; media_variable?: string }[]; variables: { id: string; type: string }[] };
  total_s: number;
  timings: { start_s: number; duration_s: number }[];
};
export declare const SKELETON_PLAN: StructurePlan;
