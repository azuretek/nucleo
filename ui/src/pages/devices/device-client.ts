// The app a paired device runs, named the way the app names itself when it registers native push
// (its client id, product name and version), so the Devices list can say "Núcleo app
// 0.0.1-dev.450 on iPhone". The Gateway keeps that name with the device's push registration and
// returns it on device.pair.list; a device whose app never named one shows nothing here.
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { clientLabel } from "../../lib/product-identity.ts";
import { t } from "../../lib/reactive/i18n.ts";

const MAX_TEXT = 64;

function text(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_TEXT ? trimmed : null;
}

/** `Núcleo app 0.0.1-dev.450`, or null for a device whose app never named itself. */
export function deviceClientLabel(client: unknown): string | null {
  if (!isRecord(client)) {
    return null;
  }
  const id = text(client.id);
  const product = text(client.product);
  const version = text(client.version);
  if (!id || !product || !version) {
    return null;
  }
  return clientLabel({ product, client: id, version, commit: null, dirty: false });
}

/**
 * A closed row's identity parts with the app named first: on the platform part when the row has
 * one (`Núcleo app 0.0.1-dev.450 on iPhone`), on its own otherwise, and unchanged without an app.
 */
export function withDeviceClient(parts: string[], client: unknown, hasPlatform: boolean): string[] {
  const label = deviceClientLabel(client);
  if (!label) {
    return parts;
  }
  const [platform, ...rest] = parts;
  if (hasPlatform && platform) {
    return [t("devices.inventory.clientOnPlatform", { client: label, platform }), ...rest];
  }
  return [label, ...parts];
}
