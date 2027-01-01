import { describe, expect, it } from "vitest";
import type { ControlUiBuildInfo } from "../build-info-types.ts";
import {
  CLIENT_IDENTITY_GLOBAL,
  GATEWAY_IDENTITY_GLOBAL,
  clientEntry,
  clientName,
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
        client: null,
      },
      target,
    );
    publishGatewayIdentity(
      {
        gateway: gatewayIdentity({ version: "2026.12.20", nucleoVersion: "0.0.1-dev.150" }),
        webApp: webAppIdentity(BUILD),
        client: null,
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

  const MOBILE = {
    id: "nucleo-mobile",
    previousIds: ["chela-mobile"],
    minVersion: "0.0.1-dev.440",
    capabilities: ["push.native.register"],
    installUrl: "https://nucleo.example.test/clients",
    releasesUrl: "https://example.test/releases",
  };
  const SERVER = {
    version: "2026.12.12",
    clients: [{ ...MOBILE, id: "nucleo-desktop", previousIds: ["chela-desktop"] }, MOBILE],
  };

  function publishFor(source: object) {
    const target = {} as Record<string, unknown>;
    publishGatewayIdentity(
      {
        gateway: gatewayIdentity(SERVER),
        webApp: webAppIdentity(BUILD),
        client: clientEntry(SERVER, readClientIdentity(source)),
      },
      target,
    );
    return target[GATEWAY_IDENTITY_GLOBAL] as { client: unknown };
  }

  it("publishes the gateway's entry for the app by its new or its previous id", () => {
    for (const id of ["nucleo-mobile", "chela-mobile"]) {
      const published = publishFor({
        [CLIENT_IDENTITY_GLOBAL]: { ...CHELA, product: "Núcleo", client: id },
      });
      expect(published.client).toEqual(MOBILE);
      expect(Object.isFrozen(published.client)).toBe(true);
    }
  });

  it("publishes no entry in a plain browser or for an app the gateway does not list", () => {
    expect(publishFor({}).client).toBeNull();
    expect(
      publishFor({ [CLIENT_IDENTITY_GLOBAL]: { ...CHELA, client: "other-desktop" } }).client,
    ).toBeNull();
    expect(
      clientEntry(
        { version: "2026.12.12" },
        readClientIdentity({ [CLIENT_IDENTITY_GLOBAL]: CHELA }),
      ),
    ).toBeNull();
  });
});
