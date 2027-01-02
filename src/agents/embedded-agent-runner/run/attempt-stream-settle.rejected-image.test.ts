import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { resolveProviderContext } from "@openclaw/ai/provider-types";
import { describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { StreamFn } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../sessions/index.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

// Register the shared module mocks before importing any runtime dependency.
const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);

// A binary property list saved under a .png name: the provider cannot decode it as an image.
const plistBytes = Buffer.concat([Buffer.from("bplist00"), Buffer.alloc(64, 0xd4)]);
const realImage = createSolidPngBuffer(2, 2, { r: 0, g: 128, b: 0 }).toString("base64");

type ProviderMessage = { role: string; content: unknown[] };

// The request body an Anthropic-style transport sends, built from the provider context.
function toPayload(messages: readonly { role: string; content: unknown }[]) {
  return {
    messages: messages.map((message): ProviderMessage => ({
      role: message.role === "toolResult" ? "user" : message.role,
      content: (typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : (message.content as Record<string, unknown>[])
      ).map((block) =>
        block.type === "image"
          ? {
              type: "image",
              source: { type: "base64", media_type: block.mimeType, data: block.data },
            }
          : block,
      ),
    })),
  };
}

function findUndecodableImage(payload: ReturnType<typeof toPayload>): string | undefined {
  for (const [messageIndex, message] of payload.messages.entries()) {
    for (const [contentIndex, block] of message.content.entries()) {
      const data = (block as { source?: { data?: string } }).source?.data;
      if (data && Buffer.from(data, "base64").subarray(0, 8).toString() === "bplist00") {
        return `messages.${messageIndex}.content.${contentIndex}.image.source.base64`;
      }
    }
  }
  return undefined;
}

describe("an image the provider could not process", () => {
  it("is replaced with a placeholder, retried once, and never sent again", async () => {
    await withOpenClawTestState({ label: "provider-rejected-image" }, async (testState) => {
      const sent: ReturnType<typeof toPayload>[] = [];
      let model = testModel;
      const providerStream: StreamFn = async (_model, context, options) => {
        const provider = await resolveProviderContext(context, options);
        const payload = toPayload(provider.messages as never);
        await options?.onPayload?.(payload, _model);
        sent.push(payload);
        const rejectedPath = findUndecodableImage(payload);
        if (rejectedPath) {
          return createAssistantResultStream({
            ...createAssistant(model, [], "error"),
            errorMessage: `400 ${JSON.stringify({
              type: "error",
              error: {
                type: "invalid_request_error",
                message: `${rejectedPath}: Could not process image`,
              },
            })}`,
          });
        }
        return createAssistantResultStream(createAssistant(model, "ok"));
      };
      const runtimeHandle: ProviderRuntimePluginHandle = {
        provider: testModel.provider,
        plugin: {
          id: testModel.provider,
          label: "Test",
          auth: [],
          createStreamFn: () => providerStream,
        },
      };
      model = attachModelProviderRuntimePluginHandle(
        { ...testModel, input: ["text" as const, "image" as const] },
        runtimeHandle,
      );
      const fixture = await createFixture({ exerciseTerminalMerges: false });
      Object.assign(fixture.input.attempt, {
        config: {},
        model,
        modelId: model.id,
        provider: model.provider,
        resolvedApiKey: "test-key",
        workspaceDir: testState.workspaceDir,
        runtimePlan: { auth: {}, transport: { resolveExtraParams: () => ({}) } },
      });
      const session = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
      Object.assign(session, { sessionManager: SessionManager.inMemory() });
      const baseStreamFn = session.agent.streamFn!;
      bindStreamLlmRuntime(baseStreamFn, defaultLlmRuntime);
      const prepare = async () =>
        await prepareEmbeddedAttemptTransport({
          attempt: fixture.input.attempt,
          session,
          settingsManager: createAutoCompactionSettings(),
          providerThinkingLevel: undefined,
          sessionAgentId: "main",
          workspaceDir: testState.workspaceDir,
          workspaceOnly: true,
          agentDir: testState.agentDir(),
          abortSignal: fixture.input.runAbortController.signal,
          getProviderRuntimeHandle: () => runtimeHandle,
          sandboxSessionKey: "agent:main:main",
          codeModeControlsEnabled: false,
          preparedRequesterPolicy: undefined,
          providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
        });
      await prepare();
      const history = [
        { role: "user" as const, content: "fetch the snapshot", timestamp: 1 },
        {
          ...createAssistant(model, [
            { type: "toolCall", id: "call-1", name: "file_fetch", arguments: { path: "snap.png" } },
          ]),
          stopReason: "toolUse" as const,
        },
        {
          role: "toolResult" as const,
          toolCallId: "call-1",
          toolName: "file_fetch",
          isError: false,
          timestamp: 2,
          content: [
            { type: "text" as const, text: "Fetched snap.png (image/png)" },
            {
              type: "image" as const,
              mimeType: "image/png",
              data: plistBytes.toString("base64"),
              path: "/tmp/snap.png",
            },
            { type: "image" as const, mimeType: "image/png", data: realImage },
          ],
        },
      ];

      const first = await (
        await session.agent.streamFn!(model, { messages: history }, {})
      ).result();

      expect(first.stopReason).toBe("stop");
      expect(sent).toHaveLength(2);
      expect(findUndecodableImage(sent[1]!)).toBeUndefined();
      expect(JSON.stringify(sent[1])).toContain(
        "[image could not be processed by the model provider and was removed: /tmp/snap.png]",
      );
      // Only the refused part is replaced; the image the provider accepted is still sent.
      expect(JSON.stringify(sent[1])).toContain(realImage);
      const recorded = session.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === "rejected-image");
      expect(recorded).toHaveLength(1);

      // A later attempt of the same session reads the record and never sends the image again.
      session.agent.streamFn = baseStreamFn;
      await prepare();
      sent.length = 0;
      const later = await (
        await session.agent.streamFn!(model, { messages: history }, {})
      ).result();
      expect(later.stopReason).toBe("stop");
      expect(sent).toHaveLength(1);
      expect(findUndecodableImage(sent[0]!)).toBeUndefined();
    });
  });
});
