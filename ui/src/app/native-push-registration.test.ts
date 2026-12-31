import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_PATH_EVENT,
  hasNativePushShell,
  installAttentionPathHandler,
  readNativePushRegistration,
  registerNativePush,
  resetAttentionPathHandlerForTest,
} from "./native-push-registration.ts";

const KEY = "A".repeat(43);
type ShellWindow = Window & { openclawShell?: unknown };

function setShell(value: unknown) {
  (window as ShellWindow).openclawShell = value;
}

afterEach(() => {
  delete (window as ShellWindow).openclawShell;
  resetAttentionPathHandlerForTest();
});

describe("native push registration", () => {
  it("hands the shell's registration to the Gateway for this device", async () => {
    setShell({ pushRegistration: async () => ({ token: "fcm:abc", platform: "ios", key: KEY }) });
    const request = vi.fn(async () => ({ registered: true }));
    await expect(registerNativePush({ request })).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith("push.native.register", {
      token: "fcm:abc",
      platform: "ios",
      key: KEY,
    });
  });

  it("hands the Gateway the app's own name and version with the registration", async () => {
    const client = { id: "nucleo-mobile", product: "Núcleo", version: "0.0.1-dev.450" };
    setShell({
      pushRegistration: async () => ({ token: "fcm:abc", platform: "ios", key: KEY, client }),
    });
    const request = vi.fn(async () => ({ registered: true }));
    await expect(registerNativePush({ request })).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith("push.native.register", {
      token: "fcm:abc",
      platform: "ios",
      key: KEY,
      client,
    });
  });

  it("registers without an app named in another shape, rather than not at all", () => {
    for (const client of [
      "nucleo-mobile",
      { id: "nucleo-mobile", product: "Núcleo" },
      { id: "nucleo-mobile", product: "Núcleo", version: "x".repeat(65) },
    ]) {
      expect(readNativePushRegistration({ token: "t", platform: "ios", key: KEY, client })).toEqual(
        {
          token: "t",
          platform: "ios",
          key: KEY,
        },
      );
    }
  });

  it("does nothing in a browser, or when the shell has no registration", async () => {
    const request = vi.fn();
    expect(hasNativePushShell()).toBe(false);
    await expect(registerNativePush({ request })).resolves.toBe(false);
    setShell({ pushRegistration: async () => null });
    expect(hasNativePushShell()).toBe(true);
    await expect(registerNativePush({ request })).resolves.toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a malformed registration", () => {
    expect(readNativePushRegistration({ token: "t", platform: "ios", key: "short" })).toBeNull();
    expect(readNativePushRegistration({ token: "t", platform: "web", key: KEY })).toBeNull();
    expect(readNativePushRegistration({ token: "a b", platform: "ios", key: KEY })).toBeNull();
  });
});

describe("tapped native notifications", () => {
  it("opens the path queued before the page started, then each one tapped later", async () => {
    const queue = ["approve/appr-1"];
    // A WebKit reply handler answers with a promise.
    setShell({ takeAttentionPath: async () => queue.shift() ?? null });
    const navigate = vi.fn();
    installAttentionPathHandler(navigate);
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith(`${window.location.origin}/approve/appr-1`),
    );

    queue.push("/chat/research/taxes?run=run-7");
    window.dispatchEvent(new Event(ATTENTION_PATH_EVENT));
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenLastCalledWith(
        `${window.location.origin}/chat/research/taxes?run=run-7`,
      ),
    );
    window.dispatchEvent(new Event(ATTENTION_PATH_EVENT));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("installs nothing without a shell", async () => {
    const navigate = vi.fn();
    installAttentionPathHandler(navigate);
    window.dispatchEvent(new Event(ATTENTION_PATH_EVENT));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(navigate).not.toHaveBeenCalled();
  });
});
