import { logVerbose } from "../globals.js";
import { compileConfigRegexes } from "../security/config-regex.js";
import type { ResolvedTtsConfig } from "./tts-types.js";

export const DEFAULT_TTS_REQUEST_PHRASES = [
  "\\bout loud\\b",
  "\\bin your voice\\b",
  "\\bvoice (?:message|note|reply|memo)\\b",
  "\\bread (?:it|this|that) (?:to|for) me\\b",
  "\\bas (?:an )?audio\\b",
];

export function isTtsVoiceRequested(
  config: Pick<ResolvedTtsConfig, "rawConfig">,
  text: string | undefined,
): boolean {
  if (!text?.trim()) {
    return false;
  }
  const { regexes, rejected } = compileConfigRegexes(
    config.rawConfig?.requestPhrases ?? DEFAULT_TTS_REQUEST_PHRASES,
    "i",
  );
  if (rejected.length > 0) {
    logVerbose(`TTS: ignored ${rejected.length} unsafe tts.requestPhrases pattern(s)`);
  }
  return regexes.some((regex) => regex.test(text));
}
