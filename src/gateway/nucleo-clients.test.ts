import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { HelloOkSchema } from "../../packages/gateway-protocol/src/schema/frames.js";
import { NUCLEO_CLIENTS } from "./nucleo-clients.js";

const server = (clients: unknown) => ({ version: "2026.12.12", connId: "conn-1", clients });

describe("NUCLEO_CLIENTS", () => {
  it("validates as hello-ok.server.clients", () => {
    expect(Value.Check(HelloOkSchema.properties.server, server(NUCLEO_CLIENTS))).toBe(true);
  });

  it("lists every app with a version, https links and both its ids", () => {
    expect(NUCLEO_CLIENTS.map((entry) => entry.id)).toEqual([
      "nucleo-desktop",
      "nucleo-mobile",
      "nucleo-android",
    ]);
    for (const entry of NUCLEO_CLIENTS) {
      expect(entry.minVersion).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u);
      expect(entry.previousIds).toEqual([entry.id.replace(/^nucleo-/u, "chela-")]);
      expect(new URL(entry.installUrl).protocol).toBe("https:");
      expect(new URL(entry.releasesUrl).protocol).toBe("https:");
      expect(entry.capabilities.length).toBeGreaterThan(0);
    }
  });

  it("refuses an entry without a previous id or with a link that is not https", () => {
    const [entry] = NUCLEO_CLIENTS;
    expect(
      Value.Check(HelloOkSchema.properties.server, server([{ ...entry, previousIds: [] }])),
    ).toBe(false);
    expect(
      Value.Check(
        HelloOkSchema.properties.server,
        server([{ ...entry, installUrl: "http://nucleo.example.test/clients" }]),
      ),
    ).toBe(false);
  });
});
