// config.get section reads over a real Gateway connection: the filter, redaction and the default.
import fs from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import {
  getCurrentConfigObject,
  installReadOnlyConfigGatewayHooks,
  requireClient,
  requireHello,
  rpcReq,
  writeJsonFile,
} from "../../test/helpers/gateway/config-rpc-gateway.js";
import { REDACTED_SENTINEL } from "../config/redact-snapshot.js";
import { invalidateConfigGetResponseCache } from "./config-get-response.js";
import { withConfigFileFixture } from "./server.config-patch.test-support.js";

type ConfigGetPayload = Record<string, unknown> & {
  raw?: string | null;
  partial?: boolean;
  sections?: string[];
  config?: Record<string, unknown>;
};

// The chat screen's boot sections, as ui/src/lib/config/chat-boot-config-sections.ts lists them.
const CHAT_BOOT_SECTIONS = ["ui", "gateway", "messages", "tools", "agents", "mcp"];

const PROJECTIONS = ["config", "runtimeConfig", "sourceConfig", "resolved", "parsed"] as const;
const METADATA = [
  "path",
  "exists",
  "valid",
  "hash",
  "configRevisionHash",
  "appliedConfigHash",
  "issues",
  "warnings",
  "legacyIssues",
] as const;

async function withSecretsFixture(run: () => Promise<void>) {
  const original = await getCurrentConfigObject();
  await withConfigFileFixture(original.path, async () => {
    await writeJsonFile(original.path, {
      ...original.config,
      ui: { prefs: { accent: "#336699" } },
      browser: {
        cdpUrl: "https://reader:browser-pass@chrome.example.invalid?token=browser-secret-token",
      },
      models: {
        providers: {
          "sections-proof": {
            apiKey: "sk-sections-proof-secret",
            baseUrl: "https://models.example.invalid/v1",
            models: [],
          },
        },
      },
    });
    invalidateConfigGetResponseCache();
    await run();
  });
}

async function configGet(params?: unknown) {
  const response = await rpcReq<ConfigGetPayload>(requireClient(), "config.get", params);
  expect(response.ok, response.error?.message).toBe(true);
  return response.payload as ConfigGetPayload;
}

describe("config.get sections", () => {
  installReadOnlyConfigGatewayHooks();

  it("returns the whole config, unmarked, when no sections are asked for", async () => {
    await withSecretsFixture(async () => {
      const empty = await configGet({});
      const absent = await configGet();
      expect(absent).toEqual(empty);
      expect(empty.partial).toBeUndefined();
      expect(empty.sections).toBeUndefined();
      expect(typeof empty.raw).toBe("string");
      expect(Object.keys(empty.config ?? {})).toEqual(
        expect.arrayContaining(["ui", "browser", "models"]),
      );
    });
  });

  it("returns only the requested sections, marked partial, with the full read's metadata", async () => {
    await withSecretsFixture(async () => {
      const full = await configGet({});
      const partial = await configGet({ sections: ["ui", "browser", "not-a-section"] });
      expect(partial.partial).toBe(true);
      expect(partial.sections).toEqual(["ui", "browser", "not-a-section"]);
      expect(partial.raw).toBeNull();
      for (const projection of PROJECTIONS) {
        const whole = full[projection] as Record<string, unknown>;
        const narrowed = partial[projection] as Record<string, unknown>;
        expect(Object.keys(narrowed).toSorted(), projection).toEqual(["browser", "ui"]);
        expect(narrowed.ui, projection).toEqual(whole.ui);
        expect(narrowed.browser, projection).toEqual(whole.browser);
      }
      for (const field of METADATA) {
        expect(partial[field], field).toEqual(full[field]);
      }
      expect(partial.valid).toBe(true);
      expect(partial.exists).toBe(true);
      expect(typeof partial.hash).toBe("string");
    });
  });

  it("redacts secrets in a section exactly as the full read does", async () => {
    await withSecretsFixture(async () => {
      const full = await configGet({});
      const partial = await configGet({ sections: ["browser", "models"] });
      for (const projection of PROJECTIONS) {
        const whole = full[projection] as Record<string, unknown>;
        const narrowed = partial[projection] as Record<string, unknown>;
        expect(narrowed.browser, projection).toEqual(whole.browser);
        expect(narrowed.models, projection).toEqual(whole.models);
      }
      const browser = partial.config?.browser as { cdpUrl?: string };
      expect(browser.cdpUrl).toBe(REDACTED_SENTINEL);
      const serialized = JSON.stringify(partial);
      for (const secret of ["browser-pass", "browser-secret-token", "sk-sections-proof-secret"]) {
        expect(serialized).not.toContain(secret);
        expect(JSON.stringify(full)).not.toContain(secret);
      }
    });
  });

  it.each([
    ["an empty list", { sections: [] }],
    ["a malformed name", { sections: ["not a section"] }],
    ["a non-list", { sections: "ui" }],
    ["an unknown parameter", { sections: ["ui"], extra: true }],
  ])("rejects %s", async (_label, params) => {
    const response = await rpcReq(requireClient(), "config.get", params);
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("INVALID_REQUEST");
  });

  it("narrows a realistic config's chat boot read to a fraction of the whole read", async () => {
    const realistic = JSON.parse(
      await fs.readFile(
        new URL("../../test/fixtures/config/realistic-config.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const original = await getCurrentConfigObject();
    await withConfigFileFixture(original.path, async () => {
      await writeJsonFile(original.path, realistic);
      invalidateConfigGetResponseCache();
      const full = await configGet({});
      expect(full.valid, JSON.stringify(full.issues)).toBe(true);
      const partial = await configGet({ sections: CHAT_BOOT_SECTIONS });
      const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
      console.info(
        `[config.get sections] realistic config: whole ${bytes(full)} bytes, chat boot sections ${bytes(partial)} bytes`,
      );
      console.info(
        `[config.get sections] whole response fields: ${Object.keys(full).join(",")}; section response fields: ${Object.keys(partial).join(",")}; section config keys: ${Object.keys(partial.config ?? {}).join(",")}`,
      );
      expect(bytes(partial)).toBeLessThan(bytes(full));
    });
  });

  it("advertises section reads in hello so clients can detect them", () => {
    expect(requireHello().features.capabilities).toContain(GATEWAY_SERVER_CAPS.CONFIG_GET_SECTIONS);
  });
});
