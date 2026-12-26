import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client/browser";
import type {
  UsersPrefsGetResult,
  UsersPrefsSetResult,
} from "../../../../packages/gateway-protocol/src/schema/users.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { formatUiError } from "../../lib/format-error.ts";

const NOTIFICATION_DELIVERY_KEY = "notifications.delivery.v1";

export type NotificationDeliverySettings = {
  sendTo: "every-device" | "device-in-use";
  clearWhenViewed: "phones" | "every-device";
};

type DeliveryActionError = { kind: "rejected"; message: string } | { kind: "unconfirmed" };

function readSettings(value: unknown): NotificationDeliverySettings {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    sendTo: source.sendTo === "device-in-use" ? "device-in-use" : "every-device",
    clearWhenViewed: source.clearWhenViewed === "every-device" ? "every-device" : "phones",
  };
}

export class NotificationDeliveryState {
  settings: NotificationDeliverySettings = readSettings(undefined);
  available = false;
  loading = false;
  busy = false;
  readError: string | null = null;
  private client: GatewayBrowserClient | null = null;
  private profileId: string | null = null;
  private connectionId: string | null = null;
  private hasPersonalPreferences = true;
  private generation = 0;
  constructor(
    readonly publish: () => void,
    readonly onActionError: (error: DeliveryActionError) => void,
  ) {}

  get visible() {
    return this.available && this.hasPersonalPreferences;
  }

  get disabled() {
    return this.busy || this.loading || this.readError !== null;
  }

  sync(snapshot: ApplicationGatewaySnapshot) {
    const profileId = snapshot.selfUser?.id ?? null;
    const connectionId = snapshot.hello?.server?.connId ?? null;
    const available =
      snapshot.phase === "connected" &&
      Boolean(profileId) &&
      hasOperatorReadAccess(snapshot.hello?.auth ?? null);
    if (
      this.client === snapshot.client &&
      this.profileId === profileId &&
      this.connectionId === connectionId &&
      this.available === available
    ) {
      return;
    }
    this.generation++;
    this.client = snapshot.client;
    this.profileId = profileId;
    this.connectionId = connectionId;
    this.available = available;
    this.settings = readSettings(undefined);
    this.readError = null;
    this.hasPersonalPreferences = true;
    this.loading = false;
    this.busy = false;
    if (available) {
      void this.load();
    }
    this.publish();
  }

  dispose() {
    this.generation++;
    this.client = null;
    this.available = false;
  }

  private async load(): Promise<boolean> {
    const client = this.client;
    const generation = this.generation;
    if (!client || !this.available) {
      return false;
    }
    this.loading = true;
    this.publish();
    try {
      const prefs = await client.request<UsersPrefsGetResult>("users.prefs.get", {
        keys: [NOTIFICATION_DELIVERY_KEY],
      });
      if (generation !== this.generation) {
        return false;
      }
      this.hasPersonalPreferences = prefs.status === "ok";
      if (prefs.status !== "ok") {
        return false;
      }
      this.settings = readSettings(prefs.entries[NOTIFICATION_DELIVERY_KEY]);
      this.readError = null;
      return true;
    } catch (error) {
      if (generation === this.generation) {
        this.readError = formatUiError(error, "Request failed");
      }
      return false;
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        this.publish();
      }
    }
  }

  async update(patch: Partial<NotificationDeliverySettings>) {
    const client = this.client;
    const generation = this.generation;
    if (!client || !this.visible || this.disabled) {
      return;
    }
    const next = { ...this.settings, ...patch };
    this.busy = true;
    this.publish();
    try {
      const result = await client.request<UsersPrefsSetResult>(
        "users.prefs.set",
        { entries: { [NOTIFICATION_DELIVERY_KEY]: next } },
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
      );
      if (generation !== this.generation) {
        return;
      }
      if (result.status !== "ok") {
        this.hasPersonalPreferences = result.status !== "no_durable_identity";
        this.onActionError({ kind: "rejected", message: "" });
        return;
      }
      this.settings = next;
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      const rejected = isGatewayProtocolResponseError(error);
      this.busy = false;
      const readBack = !rejected && (await this.load());
      const confirmed =
        readBack &&
        this.settings.sendTo === next.sendTo &&
        this.settings.clearWhenViewed === next.clearWhenViewed;
      if (generation === this.generation && !confirmed) {
        this.onActionError(
          rejected ? { kind: "rejected", message: formatUiError(error) } : { kind: "unconfirmed" },
        );
      }
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.publish();
      }
    }
  }
}
