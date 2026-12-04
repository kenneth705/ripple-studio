/** @ripple/static-to-motion: default export is the `Pipeline` of contracts §7. */
import { asPipeline } from "@ripple/core";
import { createStaticToMotion } from "./pipeline";

export * from "./pipeline";
export * from "./analysis";
export * from "./compose";
export * from "./badge";
export * from "./fixtures";
export * from "./to-design";
export { loadModelsConfig, endpointFor, coreModelOverrides } from "./config";

export const definition = createStaticToMotion();
export default asPipeline(definition);
export * from "./motion-to-design";
export * from "./plate-fidelity";
export * from "./design-still-qa";
export { legibilityPass, findOutline, pickBacking, type LegibilityResult, type LegibilityOptions, type BrandInks } from "./design-grounds";
