import { describe, expect, it } from "vitest";
import { createAuthProfileStoreFixture } from "../agents/auth-profiles/credential-fixtures.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  buildTalkTestProviderConfig,
  TALK_TEST_PROVIDER_API_KEY_PATH,
  TALK_TEST_PROVIDER_ID,
} from "../test-utils/talk-test-provider.js";
import {
  buildConfigureCandidatesForScope,
  buildSecretsConfigurePlan,
  collectConfigureProviderChanges,
  configureCandidateKey,
  hasConfigurePlanChanges,
} from "./configure-plan.js";
import { SECRETS_PLAN_PROTOCOL_VERSION, SECRETS_PLAN_SHARED_PROTOCOL_VERSION } from "./plan.js";

const envRef = (id: string) => ({ source: "env" as const, provider: "default", id });

describe("secrets configure plan helpers", () => {
  it("collects provider upserts and deletes", () => {
    const envProvider = { source: "env" } as const;
    const original = { secrets: { providers: { default: envProvider, legacy: envProvider } } };
    const next = {
      secrets: {
        providers: {
          default: { ...envProvider, allowlist: ["OPENAI_API_KEY"] },
          modern: envProvider,
        },
      },
    };

    const changes = collectConfigureProviderChanges({ original, next });
    expect(Object.keys(changes.upserts).toSorted()).toEqual(["default", "modern"]);
    expect(changes.deletes).toEqual(["legacy"]);
  });

  it("marks shared-scope candidates with the shared owner and threads it into plans", () => {
    const candidates = buildConfigureCandidatesForScope({
      config: {} as OpenClawConfig,
      authProfiles: {
        agentId: "main",
        store: {
          version: 1,
          profiles: {
            "openai:default": {
              type: "api_key",
              provider: "openai",
              key: "sk",
            },
          },
        },
      },
      sharedAuthProfiles: {
        agentId: "main",
        store: {
          version: 1,
          profiles: {
            "openai:shared": {
              type: "api_key",
              provider: "openai",
              key: "sk",
            },
          },
        },
      },
    });
    const agentCandidate = candidates.find((entry) => entry.path === "profiles.openai:default.key");
    const sharedCandidate = candidates.find((entry) => entry.path === "profiles.openai:shared.key");
    expect(agentCandidate?.authProfileStore).toBeUndefined();
    expect(sharedCandidate?.authProfileStore).toBe("shared");
    expect(sharedCandidate?.agentId).toBe("main");
    expect(sharedCandidate?.label).toContain("shared store");
    if (!sharedCandidate) {
      throw new Error("Expected a shared auth-profile candidate.");
    }

    const plan = buildSecretsConfigurePlan({
      selectedTargets: new Map([
        [
          "shared",
          {
            ...sharedCandidate,
            ref: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
          },
        ],
      ]),
      providerChanges: { upserts: {}, deletes: [] },
    });
    expect(plan.targets).toHaveLength(1);
    expect(plan.targets[0]).toMatchObject({
      path: "profiles.openai:shared.key",
      agentId: "main",
      authProfileStore: "shared",
    });
    // Shared ownership requires the revision released readers reject.
    expect(plan.protocolVersion).toBe(SECRETS_PLAN_SHARED_PROTOCOL_VERSION);
  });

  it("keys an agent named shared apart from the shared store", () => {
    // Regression: without an owner discriminator an agent literally named `shared` and
    // the shared store produced the same key for the same profile path, so picking the
    // shared row resolved to the agent candidate and both could not be selected at once.
    const profile = {
      "openai:default": {
        type: "api_key" as const,
        provider: "openai",
        key: "sk",
      },
    };
    const candidates = buildConfigureCandidatesForScope({
      config: {} as OpenClawConfig,
      authProfiles: { agentId: "shared", store: createAuthProfileStoreFixture(profile) },
      sharedAuthProfiles: { agentId: "shared", store: createAuthProfileStoreFixture(profile) },
    });
    const matching = candidates.filter((entry) => entry.path === "profiles.openai:default.key");
    expect(matching).toHaveLength(2);
    expect(matching.map((entry) => configureCandidateKey(entry))).toEqual([
      "auth-profiles:agent:shared:profiles.openai:default.key",
      "auth-profiles:shared:profiles.openai:default.key",
    ]);

    const plan = buildSecretsConfigurePlan({
      selectedTargets: new Map(
        matching.map((entry) => [
          configureCandidateKey(entry),
          { ...entry, ref: { source: "env", provider: "default", id: "OPENAI_API_KEY" } },
        ]),
      ),
      providerChanges: { upserts: {}, deletes: [] },
    });
    expect(plan.targets.map((target) => target.authProfileStore)).toEqual([undefined, "shared"]);
    expect(plan.targets.every((target) => target.agentId === "shared")).toBe(true);
    expect(plan.protocolVersion).toBe(SECRETS_PLAN_SHARED_PROTOCOL_VERSION);
  });

  it("keeps agent-local plans at the released protocol revision", () => {
    const candidates = buildConfigureCandidatesForScope({
      config: {} as OpenClawConfig,
      authProfiles: {
        agentId: "main",
        store: createAuthProfileStoreFixture({
          "openai:default": {
            type: "api_key",
            provider: "openai",
            key: "sk",
          },
        }),
      },
    });
    const agentCandidate = candidates.find((entry) => entry.path === "profiles.openai:default.key");
    if (!agentCandidate) {
      throw new Error("Expected an agent auth-profile candidate.");
    }

    const plan = buildSecretsConfigurePlan({
      selectedTargets: new Map([
        [
          configureCandidateKey(agentCandidate),
          { ...agentCandidate, ref: { source: "env", provider: "default", id: "OPENAI_API_KEY" } },
        ],
      ]),
      providerChanges: { upserts: {}, deletes: [] },
    });
    expect(plan.protocolVersion).toBe(SECRETS_PLAN_PROTOCOL_VERSION);
    expect(plan.targets[0]?.authProfileStore).toBeUndefined();
  });

  it("captures existing refs for prefilled configure prompts", () => {
    const candidates = buildConfigureCandidatesForScope({
      config: {
        ...buildTalkTestProviderConfig(envRef("TALK_API_KEY")),
        channels: { telegram: { botToken: "token" }, nostr: { privateKey: "nostr-private-key" } },
      },
      authProfiles: {
        agentId: "main",
        store: createAuthProfileStoreFixture({
          "openai:default": {
            type: "api_key",
            provider: "openai",
            keyRef: envRef("OPENAI_API_KEY"),
          },
        }),
      },
    });

    expect(candidates.map(({ path, existingRef }) => [path, existingRef])).toStrictEqual(
      expect.arrayContaining([
        ["profiles.openai:default.key", envRef("OPENAI_API_KEY")],
        [TALK_TEST_PROVIDER_API_KEY_PATH, envRef("TALK_API_KEY")],
        ["channels.telegram.botToken", undefined],
        ["channels.nostr.privateKey", undefined],
      ]),
    );
  });

  it("reports configure change presence and builds deterministic plan shape", () => {
    const target = {
      type: "talk.providers.*.apiKey",
      path: TALK_TEST_PROVIDER_API_KEY_PATH,
      pathSegments: ["talk", "providers", TALK_TEST_PROVIDER_ID, "apiKey"],
      label: TALK_TEST_PROVIDER_API_KEY_PATH,
      configFile: "openclaw.json" as const,
      expectedResolvedValue: "string" as const,
      providerId: TALK_TEST_PROVIDER_ID,
      ref: envRef("TALK_API_KEY"),
    };
    const selected = new Map([[target.path, target]]);
    const providerChanges = { upserts: { default: { source: "env" as const } }, deletes: [] };
    expect(hasConfigurePlanChanges({ selectedTargets: selected, providerChanges })).toBe(true);

    const plan = buildSecretsConfigurePlan({
      selectedTargets: selected,
      providerChanges,
    });
    expect([plan.targets.map((entry) => entry.path), plan.providerUpserts, plan.options]).toEqual([
      [TALK_TEST_PROVIDER_API_KEY_PATH],
      { default: { source: "env" } },
      {
        scrubEnv: true,
        scrubAuthProfilesForProviderTargets: true,
        scrubLegacyAuthJson: false,
      },
    ]);
  });
});
