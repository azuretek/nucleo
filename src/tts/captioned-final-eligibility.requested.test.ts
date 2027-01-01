import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";

vi.mock("../channels/plugins/tts-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/tts-capabilities.js")>()),
  resolveChannelTtsVoiceDelivery: () => ({
    synthesisTarget: "voice-note",
    captionedFinalText: true,
  }),
}));

const { shouldDeferFinalTtsText } = await import("./captioned-final-eligibility.js");

const cfg: OpenClawConfig = { tts: { auto: "requested", provider: "mock" } };
const preparedTtsPreferences = { machinePrefsPath: "/nonexistent/tts-requested-prefs.json" };

describe("shouldDeferFinalTtsText in requested mode", () => {
  it("defers the final text only when the message asks for voice", async () => {
    const defer = (voiceRequestText?: string) =>
      shouldDeferFinalTtsText({
        cfg,
        preparedTtsPreferences,
        channelId: "captioned-chat",
        inboundAudio: false,
        ...(voiceRequestText !== undefined ? { voiceRequestText } : {}),
      });

    await expect(defer("send me a voice reply")).resolves.toBe(true);
    await expect(defer("what time is it")).resolves.toBe(false);
    await expect(defer()).resolves.toBe(false);
  });
});
