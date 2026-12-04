import { createLocalizedBrollPipeline } from "./pipeline";

export * from "./pipeline";
export * from "./market";
export * from "./shots";
export * from "./config";
export * from "./prompts";
export * from "./broll-plan";
export { groundedMode, GROUNDED_PLAN_DEPS } from "./structured";

/** The `Pipeline` of contracts section 7 (live fal, local render). */
export default createLocalizedBrollPipeline();
