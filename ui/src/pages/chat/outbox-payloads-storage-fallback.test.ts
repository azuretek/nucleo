/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { openControlUiDatabase } from "../../lib/chat/control-ui-database.runtime.ts";
import * as payloadStore from "../../lib/chat/outbox-payload-store.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { CLIENT_IDENTITY_GLOBAL } from "../../lib/product-identity.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { isOutboxPayloadUnavailableError, outboxPayloadError } from "./outbox-payloads.ts";

useChatSendBrowserFixture();

const owner = {
  gatewayOwner: "ws://lost-connection.test",
  recoveryScope: "synthetic-principal",
  tabId: "this-tab",
  queueId: "queued-input",
};
const blob = () => new Blob(["screenshot bytes"], { type: "image/png" });

function sendHost(message: string) {
  return makeChatHost({
    chatMessage: message,
    chatAttachments: [createStagedAttachment("storage-fallback")],
    requestHandlers: { "chat.send": () => ({ status: "ok" }) },
  });
}

function sentAttachments(host: ReturnType<typeof makeChatHost>) {
  return requestCalls(host.request, "chat.send").map(
    ([, params]) => (params as { attachments?: unknown[] } | undefined)?.attachments?.length ?? 0,
  );
}

it("reopens a connection the browser lost and stores the attachment on the fresh one", async () => {
  // A connection closed under the page (its storage process restarted while the app was in
  // the background) without a close event leaves a dead cached handle behind.
  (await openControlUiDatabase()).close();
  const result = await payloadStore.writeOutboxPayload(owner, [
    { blob: blob(), mimeType: "image/png" },
  ]);
  expect(result.status).toBe("ready");
});

it("sends from memory, once, when attachment storage stays lost", async () => {
  const database = await openControlUiDatabase();
  const transaction = vi
    .spyOn(Object.getPrototypeOf(database) as IDBDatabase, "transaction")
    .mockImplementation(() => {
      throw new DOMException("Connection to Indexed Database server lost", "UnknownError");
    });
  const host = sendHost("Screenshot after the app slept");
  await handleSendChat(host);
  expect(transaction).toHaveBeenCalled();
  expect(sentAttachments(host)).toEqual([1]);
  expect(host.chatError).toBeFalsy();
  expect(host.chatMessage).toBe("");
  // Nothing durable claims the input, so a reload or a reconnect cannot send it again.
  expect(listStoredChatOutboxes(host).flatMap((outbox) => outbox.queue)).toEqual([]);
  await handleSendChat(host);
  expect(sentAttachments(host)).toEqual([1]);
});

it("sends from memory, once, when attachment storage stops answering", async () => {
  const factory = indexedDB;
  vi.spyOn(factory, "open").mockImplementation(() => new EventTarget() as IDBOpenDBRequest);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const host = sendHost("Screenshot while storage is suspended");
  const sending = handleSendChat(host);
  await vi.advanceTimersByTimeAsync(60_000);
  vi.useRealTimers();
  await sending;
  expect(sentAttachments(host)).toEqual([1]);
  expect(host.chatError).toBeFalsy();
  expect(host.chatMessage).toBe("");
  expect(listStoredChatOutboxes(host).flatMap((outbox) => outbox.queue)).toEqual([]);
});

it("still refuses, and keeps the draft, when storage is unavailable for an unknown reason", async () => {
  vi.spyOn(payloadStore, "writeOutboxPayload").mockResolvedValue({
    status: "failed",
    reason: "unavailable",
  });
  const host = sendHost("Draft kept for a refused storage");
  await handleSendChat(host);
  expect(sentAttachments(host)).toEqual([]);
  expect(host.chatError).toBe(outboxPayloadError("unavailable"));
  expect(isOutboxPayloadUnavailableError(host.chatError)).toBe(true);
  expect(host.chatMessage).toBe("Draft kept for a refused storage");
  expect(host.chatAttachments).toHaveLength(1);
});

it("names neither browser settings nor tabs inside a native client", () => {
  const browserText = outboxPayloadError("unavailable");
  expect(browserText).toMatch(/tabs/);
  Object.defineProperty(window, CLIENT_IDENTITY_GLOBAL, {
    configurable: true,
    value: Object.freeze({ client: "ios", product: "Example", version: "1.0.0" }),
  });
  onTestFinished(() => {
    Reflect.deleteProperty(window, CLIENT_IDENTITY_GLOBAL);
  });
  const appText = outboxPayloadError("unavailable");
  expect(appText).not.toMatch(/tab|browser/i);
  expect(appText).toMatch(/Retry/);
  expect(isOutboxPayloadUnavailableError(appText)).toBe(true);
});
