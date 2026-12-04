/** `@ripple/pipeline-ugc`: default export is the `Pipeline` of contracts section 7 (workflow "ugc"). */
import { createUgcPipeline } from "./pipeline";

export {
  createUgcDefinition, createUgcPipeline, buildAnalyzePrompt, estimateCost, presenterPrompts, presenterGender, voiceFor, speakerOf, BEAT_COUNT,
  VOICE_CATALOG, PORTRAIT_ENDPOINT, PORTRAIT_USD, CREATOR_REFRAME_PROMPT,
} from "./pipeline";
export type { PresenterGender, VoiceOption } from "./pipeline";
export type { UgcOptions } from "./pipeline";
export { loadBrollSource } from "./broll";
export type { BrollSource, BrollShot } from "./broll";
export { Storyboard, Beat, validateStoryboard, parseStoryboard, parseJsonLoose } from "./storyboard";
export { wordsFromTranscript } from "./captions";
export type { CaptionWord } from "./captions";

export default createUgcPipeline();
