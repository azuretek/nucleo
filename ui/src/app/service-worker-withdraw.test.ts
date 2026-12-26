import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const serviceWorkerPath = path.join(here, "../../public/sw.js");
const SESSION = "agent:research:taxes";

type Shown = { tag: string; data: { thread?: string } | null; close: ReturnType<typeof vi.fn> };
type PushEvent = {
  data: { json(): unknown; text(): string };
  waitUntil(promise: Promise<unknown>): void;
};

function worker(shown: Shown[]) {
  const listeners = new Map<string, (event: PushEvent) => void>();
  const showNotification = vi.fn(async () => undefined);
  const scope = "https://gateway.example.test/control/";
  const self = {
    addEventListener(type: string, listener: (event: PushEvent) => void) {
      listeners.set(type, listener);
    },
    clients: { matchAll: vi.fn(async () => []), openWindow: vi.fn() },
    location: { href: `${scope}sw.js?v=withdraw`, origin: new URL(scope).origin },
    registration: { scope, showNotification, getNotifications: async () => shown },
    skipWaiting: vi.fn(),
  };
  new vm.Script(fs.readFileSync(serviceWorkerPath, "utf8"), {
    filename: "ui/public/sw.js",
  }).runInContext(vm.createContext({ URL, caches: {}, fetch: vi.fn(), self }));
  return {
    showNotification,
    async push(payload: unknown) {
      let completion: Promise<unknown> | undefined;
      listeners.get("push")?.({
        data: { json: () => payload, text: () => "" },
        waitUntil(promise) {
          completion = promise;
        },
      });
      await completion;
    },
  };
}

const notice = (tag: string, thread?: string): Shown => ({
  tag,
  data: thread ? { thread } : null,
  close: vi.fn(),
});
const closed = (shown: Shown[]) => shown.map(({ close }) => close.mock.calls.length);

describe("service worker withdraw", () => {
  it("closes the withdrawn thread's notifications, by thread or tag, and shows nothing", async () => {
    const shown = [
      notice("openclaw-agent-finished-run-7", SESSION),
      notice("openclaw-question-q-1"),
      notice("openclaw-agent-finished-run-8", "agent:research:other"),
    ];
    const sw = worker(shown);
    await sw.push({ type: "withdraw", thread: SESSION, tags: ["openclaw-question-q-1"] });
    expect(closed(shown)).toEqual([1, 1, 0]);
    expect(sw.showNotification).not.toHaveBeenCalled();
  });

  it("applies withdrawals carried by the next notification before showing it", async () => {
    const shown = [notice("openclaw-agent-finished-run-7", SESSION), notice("other", "elsewhere")];
    const sw = worker(shown);
    await sw.push({
      title: "Agent finished",
      body: "Reply ready",
      tag: "openclaw-agent-finished-run-9",
      thread: "agent:research:next",
      withdraw: [{ thread: SESSION, tags: ["openclaw-agent-finished-run-7"] }],
    });
    expect(closed(shown)).toEqual([1, 0]);
    expect(sw.showNotification).toHaveBeenCalledOnce();
  });
});
