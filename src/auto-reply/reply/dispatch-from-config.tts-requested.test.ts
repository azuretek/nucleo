import { beforeAll, beforeEach, expect, it } from "vitest";
import { createDispatcher, ttsMocks } from "./dispatch-from-config.shared.test-harness.js";
import {
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(globalBeforeAll0);
beforeEach(describe0BeforeEach0);

it("hands the inbound message text to TTS so requested mode can see the ask", async () => {
  setNoAbort();
  const body = "Could you read this to me? What is on the list today?";

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Body: body, RawBody: body, CommandBody: body }),
    cfg: { tts: { auto: "requested" } },
    dispatcher: createDispatcher(),
    replyResolver: async () => ({ text: "Groceries and a dentist visit." }),
  });

  const finalCall = ttsMocks.maybeApplyTtsToPayload.mock.calls
    .map(([call]) => call as { kind?: string; voiceRequestText?: string })
    .find((call) => call.kind === "final");
  expect(finalCall?.voiceRequestText).toBe(body);
});
