// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { CHAT_BOOT_CONFIG_SECTIONS } from "./chat-boot-config-sections.ts";
import { readableConfigSnapshot } from "./config-state-model.ts";
import { createGatewayHarness } from "./config-test-harness.ts";
import { createRuntimeConfigCapability } from "./runtime-config-capability.ts";

const WHOLE = {
  config: { ui: { prefs: { accent: "#336699" } }, channels: { demo: { enabled: true } } },
  raw: '{ "ui": { "prefs": { "accent": "#336699" } }, "channels": { "demo": { "enabled": true } } }',
  hash: "whole-hash",
  valid: true,
  exists: true,
  issues: [],
};
const PARTIAL = {
  config: { ui: { prefs: { accent: "#336699" } } },
  raw: null,
  hash: "whole-hash",
  valid: true,
  exists: true,
  issues: [],
  partial: true,
  sections: [...CHAT_BOOT_CONFIG_SECTIONS],
};

function hello(withSections: boolean): GatewayHelloOk {
  const base = gatewayHelloForMethods([
    "config.schema",
    "config.set",
    "config.apply",
    "config.patch",
  ]);
  return {
    ...base,
    features: {
      ...base.features,
      capabilities: withSections ? [GATEWAY_SERVER_CAPS.CONFIG_GET_SECTIONS] : [],
    },
  };
}

function connectChatBoot(options: { sectionsAdvertised?: boolean; failSections?: boolean } = {}) {
  const request = vi.fn(async (method: string, params?: { sections?: string[] }) => {
    if (method !== "config.get") {
      throw new Error(`unexpected ${method}`);
    }
    if (params?.sections) {
      if (options.failSections) {
        throw new Error("invalid config.get params");
      }
      return structuredClone(PARTIAL);
    }
    return structuredClone(WHOLE);
  });
  const client = { request } as unknown as GatewayBrowserClient;
  const { gateway, publish } = createGatewayHarness(client);
  publish(false);
  const runtimeConfig = createRuntimeConfigCapability(gateway, {
    bootSections: CHAT_BOOT_CONFIG_SECTIONS,
  });
  publish(true, client, hello(options.sectionsAdvertised ?? true));
  return { request, runtimeConfig };
}

const configGetParams = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([method]) => method === "config.get").map(([, params]) => params);

describe("runtime config section reads", () => {
  it("asks only for the chat screen's sections at boot and never edits them", async () => {
    const { request, runtimeConfig } = connectChatBoot();
    try {
      await runtimeConfig.ensureBootLoaded();
      expect(configGetParams(request)).toEqual([{ sections: [...CHAT_BOOT_CONFIG_SECTIONS] }]);
      expect(runtimeConfig.state.configSnapshot).toBeNull();
      expect(runtimeConfig.state.configForm).toBeNull();
      expect(runtimeConfig.state.configSectionsSnapshot?.partial).toBe(true);
      expect(readableConfigSnapshot(runtimeConfig.state)?.config).toEqual(PARTIAL.config);
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("reads the whole config when a settings or config view opens, and keeps reading it whole", async () => {
    const { request, runtimeConfig } = connectChatBoot();
    try {
      await runtimeConfig.ensureBootLoaded();
      await runtimeConfig.ensureLoaded();
      expect(runtimeConfig.state.configSnapshot?.raw).toBe(WHOLE.raw);
      expect(runtimeConfig.state.configSnapshot?.partial).toBeUndefined();
      expect(readableConfigSnapshot(runtimeConfig.state)?.config).toEqual(WHOLE.config);
      await runtimeConfig.refresh();
      expect(configGetParams(request)).toEqual([
        { sections: [...CHAT_BOOT_CONFIG_SECTIONS] },
        {},
        {},
      ]);
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("reads the whole config once the user leaves the chat screen", async () => {
    const { request, runtimeConfig } = connectChatBoot();
    try {
      await runtimeConfig.ensureBootLoaded();
      runtimeConfig.requireWholeConfig();
      await vi.waitFor(() => expect(runtimeConfig.state.configSnapshot?.hash).toBe("whole-hash"));
      expect(configGetParams(request)).toEqual([{ sections: [...CHAT_BOOT_CONFIG_SECTIONS] }, {}]);
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("keeps the whole read for a gateway that does not advertise section reads", async () => {
    const { request, runtimeConfig } = connectChatBoot({ sectionsAdvertised: false });
    try {
      await runtimeConfig.ensureBootLoaded();
      expect(configGetParams(request)).toEqual([{}]);
      expect(runtimeConfig.state.configSnapshot?.hash).toBe("whole-hash");
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("falls back to the whole read when a section read fails", async () => {
    const { request, runtimeConfig } = connectChatBoot({ failSections: true });
    try {
      await runtimeConfig.ensureBootLoaded();
      await vi.waitFor(() => expect(runtimeConfig.state.configSnapshot?.hash).toBe("whole-hash"));
      expect(configGetParams(request)).toEqual([{ sections: [...CHAT_BOOT_CONFIG_SECTIONS] }, {}]);
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("reads the whole config, as before, when no boot sections are configured", async () => {
    const request = vi.fn(async () => structuredClone(WHOLE));
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway, publish } = createGatewayHarness(client);
    publish(true, client, hello(true));
    const runtimeConfig = createRuntimeConfigCapability(gateway);
    try {
      await runtimeConfig.ensureBootLoaded();
      expect(configGetParams(request)).toEqual([{}]);
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("refuses a partial answer to a whole-config read", async () => {
    const request = vi.fn(async () => structuredClone(PARTIAL));
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway } = createGatewayHarness(client);
    const runtimeConfig = createRuntimeConfigCapability(gateway);
    try {
      await runtimeConfig.ensureLoaded();
      expect(runtimeConfig.state.configSnapshot).toBeNull();
      expect(runtimeConfig.state.configForm).toBeNull();
      expect(runtimeConfig.state.lastError).toContain("part of the configuration");
    } finally {
      runtimeConfig.dispose();
    }
  });
});
