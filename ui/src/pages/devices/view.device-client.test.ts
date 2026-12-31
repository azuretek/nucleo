/* @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest";
import {
  getDevicesSection,
  getDeviceSettingsRow,
  renderDevicesContainer,
} from "../../test-helpers/devices-view.tsx";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
});

function metaParts(row: Element): string[] {
  return Array.from(row.querySelectorAll(".device-entry__part"), (part) => part.textContent ?? "");
}

function fact(row: Element, label: string): string | null {
  const term = Array.from(row.querySelectorAll("dt")).find((dt) => dt.textContent === label);
  return term?.nextElementSibling?.textContent?.trim() ?? null;
}

const app = { id: "nucleo-mobile", product: "Núcleo", version: "0.0.1-dev.450" };

function render(paired: Array<Record<string, unknown>>) {
  const container = renderDevicesContainer({
    devicesList: { pending: [], paired: paired as never },
  });
  return getDevicesSection(container, "Paired devices");
}

describe("the Devices list names each device's app", () => {
  it("shows the app and its version on the device's platform, and in the device's details", () => {
    const section = render([
      { deviceId: "phone", displayName: "Wren's phone", platform: "iPhone", client: app },
    ]);
    const row = getDeviceSettingsRow(section, "Wren's phone");
    expect(metaParts(row)[0]).toBe("Núcleo app 0.0.1-dev.450 on iPhone");
    expect(fact(row, "App")).toBe("Núcleo app 0.0.1-dev.450");
  });

  it("names the app on its own for a device with no platform, by its own product name", () => {
    const section = render([
      {
        deviceId: "kiosk",
        displayName: "Kiosk",
        client: { id: "kiosk-shell", product: "Kiosk Shell", version: "2.1.0" },
      },
    ]);
    const row = getDeviceSettingsRow(section, "Kiosk");
    expect(metaParts(row)[0]).toBe("Kiosk Shell 2.1.0");
  });

  it("shows nothing for a device whose app never reported, or reported in another shape", () => {
    const section = render([
      { deviceId: "laptop", displayName: "Laptop", platform: "MacIntel" },
      {
        deviceId: "odd",
        displayName: "Odd phone",
        platform: "iPhone",
        client: { id: "x", product: "Núcleo" },
      },
    ]);
    for (const name of ["Laptop", "Odd phone"]) {
      const row = getDeviceSettingsRow(section, name);
      expect(metaParts(row).join(" ")).not.toContain(" app ");
      expect(metaParts(row).join(" ")).not.toContain(" on ");
      expect(fact(row, "App")).toBeNull();
    }
  });
});
