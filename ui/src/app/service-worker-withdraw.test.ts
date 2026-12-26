import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const serviceWorkerPath = path.join(here, "../../public/sw.js");
const SESSION = "agent:research:taxes";
const AT = 1_800_000_000_000;

type Shown = {
  tag: string;
  data: { thread?: string; at?: number } | null;
  close: ReturnType<typeof vi.fn>;
};
type ExtendableEvent = { waitUntil(promise: Promise<unknown>): void };
type PushEvent = ExtendableEvent & { data: { json(): unknown; text(): string } };
type MessageEvent = ExtendableEvent & {
  data: unknown;
  source: { type: string; id: string; url: string };
};

function worker(shown: Shown[]) {
  const listeners = new Map<string, (event: never) => void>();
  const showNotification = vi.fn(async () => undefined);
  const scope = "https://gateway.example.test/control/";
  const page = { postMessage: vi.fn() };
  const self = {
    addEventListener(type: string, listener: (event: never) => void) {
      listeners.set(type, listener);
    },
    clients: { matchAll: vi.fn(async () => [page]), openWindow: vi.fn() },
    location: { href: `${scope}sw.js?v=withdraw`, origin: new URL(scope).origin },
    registration: { scope, showNotification, getNotifications: async () => shown },
    skipWaiting: vi.fn(),
  };
  new vm.Script(fs.readFileSync(serviceWorkerPath, "utf8"), {
    filename: "ui/public/sw.js",
  }).runInContext(vm.createContext({ URL, caches: {}, fetch: vi.fn(), self }));
  const dispatch = async (type: string, event: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = [];
    (listeners.get(type) as ((event: ExtendableEvent) => void) | undefined)?.({
      ...event,
      waitUntil(promise) {
        pending.push(promise);
      },
    });
    await Promise.all(pending);
  };
  return {
    page,
    showNotification,
    push: (payload: unknown) =>
      dispatch("push", { data: { json: () => payload, text: () => "" } } as Omit<
        PushEvent,
        "waitUntil"
      >),
    message: (data: unknown) =>
      dispatch("message", {
        data,
        source: { type: "window", id: "page-1", url: `${scope}chat` },
      } as Omit<MessageEvent, "waitUntil">),
  };
}

const notice = (tag: string, thread?: string, at?: number): Shown => ({
  tag,
  data: thread ? { thread, ...(at === undefined ? {} : { at }) } : null,
  close: vi.fn(),
});
const closed = (shown: Shown[]) => shown.map(({ close }) => close.mock.calls.length);

describe("service worker withdraw", () => {
  it("closes what a page's catch-up names, by thread or tag, when the page opens or comes back", async () => {
    const shown = [
      notice("openclaw-agent-finished-run-7", SESSION, AT - 1),
      notice("openclaw-question-q-1"),
      notice("openclaw-agent-finished-run-8", "agent:research:other"),
    ];
    const sw = worker(shown);
    await sw.message({
      type: "openclaw-attention-withdrawals",
      withdrawals: [{ thread: SESSION, tags: ["openclaw-question-q-1"], at: AT }],
    });
    expect(closed(shown)).toEqual([1, 1, 0]);
    expect(sw.showNotification).not.toHaveBeenCalled();
  });

  it("keeps an alert that arrived in the thread after it was withdrawn", async () => {
    const shown = [notice("openclaw-agent-finished-run-9", SESSION, AT + 1)];
    const sw = worker(shown);
    await sw.message({
      type: "openclaw-attention-withdrawals",
      withdrawals: [{ thread: SESSION, tags: [], at: AT }],
    });
    expect(closed(shown)).toEqual([0]);
  });

  it("applies withdrawals carried by the next notification, then asks open pages to catch up", async () => {
    const shown = [
      notice("openclaw-agent-finished-run-7", SESSION, AT),
      notice("other", "elsewhere"),
    ];
    const sw = worker(shown);
    await sw.push({
      title: "Agent finished",
      body: "Reply ready",
      tag: "openclaw-agent-finished-run-9",
      thread: "agent:research:next",
      at: AT + 5,
      withdraw: [{ thread: SESSION, tags: ["openclaw-agent-finished-run-7"], at: AT }],
    });
    expect(closed(shown)).toEqual([1, 0]);
    expect(sw.showNotification).toHaveBeenCalledOnce();
    expect(sw.showNotification).toHaveBeenCalledWith(
      "Agent finished",
      expect.objectContaining({
        data: expect.objectContaining({ thread: "agent:research:next", at: AT + 5 }),
      }),
    );
    expect(sw.page.postMessage).toHaveBeenCalledWith({ type: "openclaw-attention-sync" }, []);
  });

  it("shows every push it receives, so no push ever shows nothing", async () => {
    const sw = worker([]);
    await sw.push({ title: "Agent finished", body: "Reply ready", tag: "t", withdraw: [] });
    expect(sw.showNotification).toHaveBeenCalledOnce();
  });
});
