import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { HelloOkSchema } from "../packages/gateway-protocol/src/schema/frames.js";
import {
  NUCLEO_CLIENT_INSTALL_URL,
  NUCLEO_CLIENT_RELEASES_URL,
  NUCLEO_CLIENT_SUPPORT,
  resolveNucleoClientSupport,
} from "./nucleo-client-support.js";

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/u;

describe("Núcleo client support", () => {
  it("is what hello-ok.server.clients may carry", () => {
    expect(
      Value.Check(HelloOkSchema.properties.server.properties.clients, resolveNucleoClientSupport()),
    ).toBe(true);
  });

  it("lists every app under its current id and the id an installed older build still sends", () => {
    const ids = Object.fromEntries(NUCLEO_CLIENT_SUPPORT.map((c) => [c.id, c.previousIds]));
    expect(ids).toEqual({
      "nucleo-desktop": ["chela-desktop"],
      "nucleo-mobile": ["chela-mobile"],
      "nucleo-android": ["chela-android"],
    });
  });

  it("gives every app a version it can compare, https links and its capabilities", () => {
    expect(NUCLEO_CLIENT_INSTALL_URL).toBe("https://nucleo.azuretek.com/clients");
    expect(NUCLEO_CLIENT_RELEASES_URL).toBe("https://github.com/azuretek/nucleo-client/releases");
    for (const client of NUCLEO_CLIENT_SUPPORT) {
      expect(client.minVersion).toMatch(VERSION);
      expect(new URL(client.installUrl).protocol).toBe("https:");
      expect(new URL(client.releasesUrl).protocol).toBe("https:");
      expect(client.capabilities).toEqual(
        expect.arrayContaining(["client-identity", "gateway-identity"]),
      );
    }
  });

  it("hands each hello its own copy, so one connection cannot change another's", () => {
    const first = resolveNucleoClientSupport();
    first[0]?.capabilities.push("changed");
    expect(resolveNucleoClientSupport()[0]?.capabilities).not.toContain("changed");
  });
});
