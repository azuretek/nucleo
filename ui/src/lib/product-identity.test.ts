import { describe, expect, it } from "vitest";
import { resolveNucleoClientSupport } from "../../../src/nucleo-client-support.js";
import type { ControlUiBuildInfo } from "../build-info-types.ts";
import {
  CLIENT_IDENTITY_GLOBAL,
  GATEWAY_IDENTITY_EVENT,
  GATEWAY_IDENTITY_GLOBAL,
  clientName,
  clientSupport,
  gatewayIdentity,
  productLabel,
  publishGatewayIdentity,
  readClientIdentity,
  upstreamLabel,
  webAppIdentity,
} from "./product-identity.ts";

const BUILD: ControlUiBuildInfo = {
  version: "2026.12.12",
  nucleoVersion: "0.0.1-dev.142",
  commit: "9be44ce0d53dcf98897c0c7c6abef25c45308117",
  commitAt: null,
  builtAt: "2026-12-18T03:34:31.000Z",
  branch: null,
  dirty: null,
  release: false,
  buildId: "2026.12.12-9be44ce0d53d",
};

const CHELA = {
  product: "Chela",
  client: "chela-desktop",
  version: "0.0.1-dev.440",
  commit: "eccfd0ca61",
  dirty: false,
};

describe("product identity", () => {
  it("names the client first, Núcleo second, and leaves OpenClaw for the secondary line", () => {
    const gateway = gatewayIdentity({
      version: "2026.12.12",
      nucleoVersion: "0.0.1-dev.142",
      commit: BUILD.commit,
    });
    expect(
      productLabel({
        client: readClientIdentity({ [CLIENT_IDENTITY_GLOBAL]: CHELA }),
        gateway,
        webApp: webAppIdentity(BUILD),
      }),
    ).toBe("Chela 0.0.1-dev.440 · Núcleo 0.0.1-dev.142");
    expect(upstreamLabel(gateway)).toBe("OpenClaw 2026.12.12");
  });

  it("calls a client that shares the product name the app, so the line never says Núcleo twice", () => {
    const gateway = gatewayIdentity({ version: "2026.12.12", nucleoVersion: "0.0.1-dev.142" });
    const client = readClientIdentity({
      [CLIENT_IDENTITY_GLOBAL]: {
        ...CHELA,
        product: "Núcleo",
        client: "nucleo-desktop",
        version: "0.0.1-dev.441",
      },
    });
    expect(productLabel({ client, gateway, webApp: webAppIdentity(BUILD) })).toBe(
      "Núcleo app 0.0.1-dev.441 · Núcleo 0.0.1-dev.142",
    );
  });

  it("reads the old and the new client ids alike, so an installed older build keeps its label", () => {
    const ids = [
      "chela-desktop",
      "chela-mobile",
      "chela-android",
      "nucleo-desktop",
      "nucleo-mobile",
      "nucleo-android",
    ];
    for (const id of ids) {
      const client = readClientIdentity({
        [CLIENT_IDENTITY_GLOBAL]: { ...CHELA, product: "Núcleo", client: id },
      });
      expect(client?.client).toBe(id);
      expect(client && clientName(client)).toBe("Núcleo app");
    }
    const older = readClientIdentity({ [CLIENT_IDENTITY_GLOBAL]: CHELA });
    expect(older && clientName(older)).toBe("Chela");
  });

  it("shows Núcleo alone in a plain browser", () => {
    const gateway = gatewayIdentity({ version: "2026.12.12", nucleoVersion: "0.0.1-dev.142" });
    expect(
      productLabel({ client: readClientIdentity({}), gateway, webApp: webAppIdentity(BUILD) }),
    ).toBe("Núcleo 0.0.1-dev.142");
  });

  it("follows the live gateway, not the web app it was loaded with", () => {
    const updated = gatewayIdentity({ version: "2026.12.20", nucleoVersion: "0.0.1-dev.150" });
    expect(productLabel({ client: null, gateway: updated, webApp: webAppIdentity(BUILD) })).toBe(
      "Núcleo 0.0.1-dev.150",
    );
  });

  it("falls back to the web app while disconnected, and to OpenClaw for a build without a Núcleo version", () => {
    expect(
      productLabel({ client: null, gateway: gatewayIdentity(null), webApp: webAppIdentity(BUILD) }),
    ).toBe("Núcleo 0.0.1-dev.142");
    expect(
      productLabel({
        client: null,
        gateway: gatewayIdentity({ version: "2026.12.12" }),
        webApp: webAppIdentity({ ...BUILD, nucleoVersion: null }),
      }),
    ).toBe("OpenClaw 2026.12.12");
  });

  it("refuses a malformed client identity and a commit that is not one", () => {
    expect(readClientIdentity({ [CLIENT_IDENTITY_GLOBAL]: { product: "Chela" } })).toBeNull();
    expect(
      readClientIdentity({ [CLIENT_IDENTITY_GLOBAL]: { ...CHELA, commit: "not a sha" } })?.commit,
    ).toBeNull();
    expect(gatewayIdentity({ version: "2026.12.12", commit: "main" }).commit).toBeNull();
  });

  it("publishes the live identity for the client and replaces it on the next hello", () => {
    const target = {} as Record<string, unknown>;
    publishGatewayIdentity(
      {
        gateway: gatewayIdentity({ version: "2026.12.12", nucleoVersion: "0.0.1-dev.142" }),
        webApp: webAppIdentity(BUILD),
      },
      target,
    );
    publishGatewayIdentity(
      {
        gateway: gatewayIdentity({ version: "2026.12.20", nucleoVersion: "0.0.1-dev.150" }),
        webApp: webAppIdentity(BUILD),
      },
      target,
    );
    const published = target[GATEWAY_IDENTITY_GLOBAL] as {
      product: string;
      gateway: { version: string };
    };
    expect(published.product).toBe("Núcleo");
    expect(published.gateway.version).toBe("0.0.1-dev.150");
    expect(Object.isFrozen(published)).toBe(true);
  });
});

describe("client support", () => {
  const server = { version: "2026.12.12", clients: resolveNucleoClientSupport() };
  const running = (client: string) =>
    readClientIdentity({ [CLIENT_IDENTITY_GLOBAL]: { ...CHELA, product: "Núcleo", client } });

  it("finds the running client's entry by its current id and by the id an older build sends", () => {
    for (const [sent, id] of [
      ["nucleo-desktop", "nucleo-desktop"],
      ["chela-desktop", "nucleo-desktop"],
      ["nucleo-mobile", "nucleo-mobile"],
      ["chela-mobile", "nucleo-mobile"],
      ["nucleo-android", "nucleo-android"],
      ["chela-android", "nucleo-android"],
    ]) {
      const support = clientSupport(server, running(sent));
      expect(support?.id).toBe(id);
      expect(support?.minVersion).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/u);
      expect(support?.installUrl).toBe("https://nucleo.azuretek.com/clients");
      expect(support?.releasesUrl).toBe("https://github.com/azuretek/nucleo-client/releases");
      expect(support?.capabilities).toContain("gateway-identity");
    }
  });

  it("says nothing in a plain browser, for an unlisted client, or to an older gateway", () => {
    expect(clientSupport(server, readClientIdentity({}))).toBeNull();
    expect(clientSupport(server, running("someone-elses-app"))).toBeNull();
    expect(clientSupport({ version: "2026.12.12" }, running("nucleo-desktop"))).toBeNull();
    expect(clientSupport(null, running("nucleo-desktop"))).toBeNull();
  });

  it("refuses an entry without its version or with a link that is not https", () => {
    const [desktop] = resolveNucleoClientSupport();
    for (const broken of [
      { ...desktop, minVersion: "" },
      { ...desktop, installUrl: "http://nucleo.azuretek.com/clients" },
      { ...desktop, releasesUrl: "javascript:alert(1)" },
      { ...desktop, installUrl: undefined },
    ]) {
      expect(clientSupport({ clients: [broken] }, running("nucleo-desktop"))).toBeNull();
    }
  });

  it("publishes the running client's entry beside the gateway, and null when there is none", () => {
    const target = {} as Record<string, unknown>;
    const gateway = gatewayIdentity({ version: "2026.12.12", nucleoVersion: "0.0.1-dev.142" });
    publishGatewayIdentity(
      {
        gateway,
        webApp: webAppIdentity(BUILD),
        client: clientSupport(server, running("chela-mobile")),
      },
      target,
    );
    const published = target[GATEWAY_IDENTITY_GLOBAL] as {
      client: { id: string; minVersion: string; releasesUrl: string } | null;
    };
    expect(published.client?.id).toBe("nucleo-mobile");
    expect(Object.isFrozen(published.client)).toBe(true);
    publishGatewayIdentity({ gateway, webApp: webAppIdentity(BUILD) }, target);
    expect((target[GATEWAY_IDENTITY_GLOBAL] as { client: unknown }).client).toBeNull();
  });

  it("tells a listening client after each publish, once the new identity is readable", () => {
    const target = new EventTarget();
    const heard: unknown[] = [];
    target.addEventListener(GATEWAY_IDENTITY_EVENT, () => {
      heard.push(
        (Reflect.get(target, GATEWAY_IDENTITY_GLOBAL) as { client: { id: string } | null }).client
          ?.id,
      );
    });
    const gateway = gatewayIdentity({ version: "2026.12.12", nucleoVersion: "0.0.1-dev.142" });
    publishGatewayIdentity(
      {
        gateway,
        webApp: webAppIdentity(BUILD),
        client: clientSupport(server, running("nucleo-android")),
      },
      target,
    );
    publishGatewayIdentity({ gateway, webApp: webAppIdentity(BUILD) }, target);
    expect(heard).toEqual(["nucleo-android", undefined]);
  });
});
