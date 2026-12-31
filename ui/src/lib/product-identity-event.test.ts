import { describe, expect, it } from "vitest";
import {
  GATEWAY_IDENTITY_EVENT,
  GATEWAY_IDENTITY_GLOBAL,
  gatewayIdentity,
  publishGatewayIdentity,
  webAppIdentity,
} from "./product-identity.ts";

const BUILD = {
  version: "2026.12.12",
  nucleoVersion: "0.0.1-dev.142",
  commit: "eccfd0ca61",
  builtAt: "2026-12-20T00:00:00.000Z",
} as never;

const ENTRY = {
  id: "nucleo-android",
  previousIds: ["chela-android"],
  minVersion: "0.0.1-dev.440",
  capabilities: ["push.native.register"],
  installUrl: "https://nucleo.azuretek.com/clients",
  releasesUrl: "https://github.com/azuretek/nucleo-client/releases",
};

describe("gateway identity event", () => {
  it("tells a listening client after each publish, once the new identity is readable", () => {
    const target = new EventTarget();
    const heard: unknown[] = [];
    target.addEventListener(GATEWAY_IDENTITY_EVENT, () => {
      const published = Reflect.get(target, GATEWAY_IDENTITY_GLOBAL) as {
        client: { id: string } | null;
      };
      heard.push(published.client?.id ?? null);
    });
    const gateway = gatewayIdentity({ version: "2026.12.12", nucleoVersion: "0.0.1-dev.150" });
    publishGatewayIdentity({ gateway, webApp: webAppIdentity(BUILD), client: ENTRY }, target);
    publishGatewayIdentity({ gateway, webApp: webAppIdentity(BUILD), client: null }, target);
    expect(heard).toEqual(["nucleo-android", null]);
  });

  it("is the name the Núcleo app listens for", () => {
    expect(GATEWAY_IDENTITY_EVENT).toBe("nucleo:gateway-identity");
  });

  it("still publishes on a target that cannot dispatch", () => {
    const target = {} as Record<string, unknown>;
    const gateway = gatewayIdentity({ version: "2026.12.12" });
    publishGatewayIdentity({ gateway, webApp: webAppIdentity(BUILD), client: null }, target);
    expect(target[GATEWAY_IDENTITY_GLOBAL]).toBeDefined();
  });
});
