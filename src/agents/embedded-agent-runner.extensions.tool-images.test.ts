import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { describe, expect, it } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { buildEmbeddedExtensionFactories } from "./embedded-agent-runner/extensions.js";

async function createToolResultHandler() {
  const [factory] = buildEmbeddedExtensionFactories({ sessionManager: SessionManager.inMemory() });
  const handlers = new Map<string, Function>();
  await factory?.({
    on(event: string, handler: Function) {
      handlers.set(event, handler);
    },
  } as never);
  return (event: unknown) => handlers.get("tool_result")?.(event, { cwd: "/tmp" });
}

describe("images in tool results", () => {
  it("replace bytes that are not a decodable image with a text note before they enter the history", async () => {
    const handle = await createToolResultHandler();
    // A binary property list saved under a .png name, as a Code Mode exec result carries it.
    const plist = Buffer.concat([Buffer.from("bplist00"), Buffer.alloc(64, 0xd4)]);
    const result = await handle({
      toolName: "exec",
      toolCallId: "call-plist",
      input: {},
      isError: false,
      content: [
        { type: "text", text: "1" },
        { type: "image", mimeType: "image/png", data: plist.toString("base64") },
      ],
    });

    expect(result?.content).toEqual([
      { type: "text", text: "1" },
      { type: "text", text: expect.stringContaining("[tool:exec] omitted image payload") },
    ]);
  });

  it("downscale an image over the configured dimension limit", async () => {
    const handle = await createToolResultHandler();
    const wide = createSolidPngBuffer(3000, 8, { r: 0, g: 0, b: 255 }).toString("base64");
    const result = await handle({
      toolName: "file_fetch",
      toolCallId: "call-wide",
      input: {},
      isError: false,
      content: [{ type: "image", mimeType: "image/png", data: wide }],
    });

    expect(result?.content).toEqual([
      { type: "image", mimeType: "image/jpeg", data: expect.any(String) },
    ]);
  });

  it("leave a decodable image within limits untouched", async () => {
    const handle = await createToolResultHandler();
    const pixel = createSolidPngBuffer(2, 2, { r: 255, g: 0, b: 0 }).toString("base64");
    const result = await handle({
      toolName: "file_fetch",
      toolCallId: "call-pixel",
      input: {},
      isError: false,
      content: [{ type: "image", mimeType: "image/png", data: pixel }],
    });

    expect(result).toBeUndefined();
  });
});
