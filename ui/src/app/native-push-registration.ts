// Native push for a shell whose web view has no Web Push, such as a phone app. The shell exposes
// `window.openclawShell.pushRegistration()`, which resolves with its push token, its platform and a
// 32-byte key it made (base64url), or null when push cannot work there; this page hands them to the
// Gateway for its own paired device once connected. The Gateway seals each alert with that key, and
// the shell shows it. Tapping one hands its Control UI path back to the page: the shell queues it for
// `takeAttentionPath()` and dispatches `openclaw:attention-path`, and the page opens it.
import { listen } from "../lib/reactive/listener.ts";
import { attentionNotificationUrl } from "./local-attention-notifications.ts";

export const ATTENTION_PATH_EVENT = "openclaw:attention-path";

export type NativePushRegistration = {
  token: string;
  platform: "ios" | "android";
  key: string;
  client?: { id: string; product: string; version: string };
};

function isClientField(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

/** The optional hooks a native shell exposes on `window.openclawShell`. */
export type NativePushShell = {
  pushRegistration?: () => unknown;
  takeAttentionPath?: () => unknown;
};

type NativePushClient = {
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
};

function shell(): NativePushShell | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }
  const value = (window as Window & { openclawShell?: unknown }).openclawShell;
  return typeof value === "object" && value !== null ? (value as NativePushShell) : undefined;
}

/** True where a native shell delivers this device's alerts itself through native push. */
export function hasNativePushShell(): boolean {
  return typeof shell()?.pushRegistration === "function";
}

export function readNativePushRegistration(value: unknown): NativePushRegistration | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const { token, platform, key, client } = record;
  if (
    typeof token !== "string" ||
    !/^[\w:.-]{1,4096}$/u.test(token) ||
    (platform !== "ios" && platform !== "android") ||
    typeof key !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/u.test(key)
  ) {
    return null;
  }
  return typeof client === "object" &&
    client !== null &&
    "id" in client &&
    "product" in client &&
    "version" in client &&
    isClientField(client.id) &&
    isClientField(client.product) &&
    isClientField(client.version)
    ? {
        token,
        platform,
        key,
        client: { id: client.id, product: client.product, version: client.version },
      }
    : { token, platform, key };
}

/**
 * Registers this device's native push with the Gateway when its shell supports it. Resolves true
 * once registered; false where there is no shell, no registration or the Gateway refused it.
 */
export async function registerNativePush(client: NativePushClient): Promise<boolean> {
  const bridge = shell();
  if (typeof bridge?.pushRegistration !== "function") {
    return false;
  }
  let registration: NativePushRegistration | null;
  try {
    registration = readNativePushRegistration(await bridge.pushRegistration());
  } catch {
    return false;
  }
  if (!registration) {
    return false;
  }
  try {
    await client.request("push.native.register", registration);
    return true;
  } catch {
    return false;
  }
}

/** The shell may answer at once or with a promise, as a WebKit reply handler does. */
async function takeAttentionPath(): Promise<string | null> {
  try {
    const value: unknown = await shell()?.takeAttentionPath?.();
    return typeof value === "string" && value.length > 0 ? value.replace(/^\/+/u, "") : null;
  } catch {
    return null;
  }
}

let uninstall: (() => void) | undefined;

/**
 * Opens the path of a native notification the person tapped: one queued before this page
 * started, and each one tapped while it runs. Installs once per document.
 */
export function installAttentionPathHandler(
  navigate: (url: string) => void = (url) => window.location.assign(url),
): void {
  if (uninstall || typeof window === "undefined" || !shell()?.takeAttentionPath) {
    return;
  }
  const open = () => {
    void takeAttentionPath().then((path) => {
      if (path) {
        navigate(attentionNotificationUrl(path));
      }
    });
  };
  uninstall = listen(window, ATTENTION_PATH_EVENT, open);
  open();
}

/** Test seam: remove the per-document install. */
export function resetAttentionPathHandlerForTest(): void {
  uninstall?.();
  uninstall = undefined;
}
