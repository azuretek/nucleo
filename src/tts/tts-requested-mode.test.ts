import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TtsConfigSchema } from "../config/zod-schema.core.js";
import {
  buildTtsSystemPromptHint,
  createTtsConfig,
  maybeApplyTtsToPayload,
  resetTtsRuntime,
  synthesizeMock,
  type TtsConfig,
} from "./tts-runtime.test-support.js";

const mediaDirs: string[] = [];

afterEach(() => {
  for (const mediaUrl of mediaDirs.splice(0)) {
    rmSync(path.dirname(mediaUrl), { recursive: true, force: true });
  }
  resetTtsRuntime();
});

async function applyRequested(
  text: string,
  options: { voiceRequestText?: string; tts?: TtsConfig } = {},
) {
  const result = await maybeApplyTtsToPayload({
    payload: { text },
    cfg: createTtsConfig("tts-requested-mode", { auto: "requested", ...options.tts }),
    kind: "final",
    ...(options.voiceRequestText !== undefined
      ? { voiceRequestText: options.voiceRequestText }
      : {}),
  });
  if (result.mediaUrl) {
    mediaDirs.push(result.mediaUrl);
  }
  return result;
}

const forecast =
  "Here is the forecast. [[tts:text]]Sunny with a light breeze all afternoon.[[/tts:text]]";

describe("tts.auto requested", () => {
  it("delivers tagged speech as text when the message did not ask for voice", async () => {
    const result = await applyRequested(forecast, {
      voiceRequestText: "What is the weather tomorrow?",
    });

    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(result.mediaUrl).toBeUndefined();
    expect(result.text).toBe("Here is the forecast.\n\nSunny with a light breeze all afternoon.");
  });

  it("delivers speech-only tagged replies as their spoken text", async () => {
    const result = await applyRequested("[[tts:text]]Sunny with a light breeze.[[/tts:text]]", {
      voiceRequestText: "weather?",
    });

    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(result.mediaUrl).toBeUndefined();
    expect(result.text).toBe("Sunny with a light breeze.");
  });

  it("keeps text when the caller does not know the inbound message", async () => {
    const result = await applyRequested(forecast);

    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(result.mediaUrl).toBeUndefined();
    expect(result.text).toBe("Here is the forecast.\n\nSunny with a light breeze all afternoon.");
  });

  it("sends only the audio clip when the message asks for voice", async () => {
    const result = await applyRequested("Sunny with a light breeze all afternoon.", {
      voiceRequestText: "Tell me the weather OUT LOUD please",
    });

    expect(synthesizeMock).toHaveBeenCalledTimes(1);
    expect(result.mediaUrl).toMatch(/voice---[a-f0-9-]+\.ogg$/);
    expect(result.text).toBeUndefined();
    expect(result.ttsSupplement).toBeUndefined();
    expect(result.spokenText).toBe("Sunny with a light breeze all afternoon.");
  });

  it("speaks the tagged text alone when the message asks for voice", async () => {
    const result = await applyRequested(forecast, {
      voiceRequestText: "can you send a voice note with the forecast",
    });

    expect(synthesizeMock).toHaveBeenCalledTimes(1);
    expect(result.mediaUrl).toMatch(/voice---[a-f0-9-]+\.ogg$/);
    expect(result.text).toBeUndefined();
    expect(result.spokenText).toBe("Sunny with a light breeze all afternoon.");
  });

  it("falls back to text when synthesis fails", async () => {
    synthesizeMock.mockRejectedValueOnce(new Error("provider unavailable"));

    const result = await applyRequested(forecast, { voiceRequestText: "read it to me" });

    expect(synthesizeMock).toHaveBeenCalledTimes(1);
    expect(result.mediaUrl).toBeUndefined();
    expect(result.text).toBe("Here is the forecast.\n\nSunny with a light breeze all afternoon.");
  });

  it("replaces the default phrases with configured request phrases", async () => {
    const tts: TtsConfig = { requestPhrases: ["\\bspeak up\\b"] };

    const custom = await applyRequested(forecast, { voiceRequestText: "Please Speak Up", tts });
    expect(custom.mediaUrl).toMatch(/voice---[a-f0-9-]+\.ogg$/);
    expect(custom.text).toBeUndefined();

    const fallback = await applyRequested(forecast, { voiceRequestText: "say it out loud", tts });
    expect(fallback.mediaUrl).toBeUndefined();
    expect(synthesizeMock).toHaveBeenCalledTimes(1);
  });

  it("leaves other auto modes unaffected by the inbound phrase", async () => {
    const always = await maybeApplyTtsToPayload({
      payload: { text: "Sunny with a light breeze all afternoon." },
      cfg: createTtsConfig("tts-requested-always", { auto: "always" }),
      kind: "final",
      voiceRequestText: "no voice needed",
    });
    if (always.mediaUrl) {
      mediaDirs.push(always.mediaUrl);
    }
    expect(always.mediaUrl).toMatch(/voice---[a-f0-9-]+\.ogg$/);
    expect(always.text).toBe("Sunny with a light breeze all afternoon.");

    const payload = { text: "Sunny with a light breeze all afternoon." };
    const tagged = await maybeApplyTtsToPayload({
      payload,
      cfg: createTtsConfig("tts-requested-tagged", { auto: "tagged" }),
      kind: "final",
      voiceRequestText: "say it out loud",
    });
    expect(tagged).toBe(payload);
    expect(synthesizeMock).toHaveBeenCalledTimes(1);
  });

  it("tells the model that voice replies follow an explicit request", () => {
    const hint = buildTtsSystemPromptHint(
      createTtsConfig("tts-requested-hint", { auto: "requested" }),
    );
    expect(hint?.split("\n")).toContain(
      "Replies are spoken only when the user asks for a voice reply; otherwise they are sent as text.",
    );
  });

  it("accepts requested mode and request phrases in config", () => {
    expect(
      TtsConfigSchema.safeParse({ auto: "requested", requestPhrases: ["\\bspeak up\\b"] }).success,
    ).toBe(true);
    expect(TtsConfigSchema.safeParse({ requestPhrases: "speak up" }).success).toBe(false);
  });
});
