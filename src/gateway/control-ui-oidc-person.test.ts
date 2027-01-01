import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { useProfileState } from "../state/user-profiles-fixture.test-support.js";
import { checkControlUiOidcPerson } from "./control-ui-oidc-http.js";

const roles = {
  default: "member",
  definitions: { member: { sessions: { others: "none" } } },
} as const;

function config(overrides: Record<string, unknown> = {}, oidc: Record<string, unknown> = {}) {
  return {
    gateway: {
      auth: {
        oidc: {
          issuer: "https://accounts.example.test",
          clientId: "control-ui-client",
          clientSecret: "client-secret-value",
          ...oidc,
        },
      },
      roles,
      ...overrides,
    },
  } as unknown as OpenClawConfig;
}

describe("checkControlUiOidcPerson", () => {
  const state = useProfileState();

  it("refuses everyone while gateway.roles names no default role", async () => {
    await state.hydrate();
    await ensureCanonicalUserProfileForEmail("avery@example.test");
    const cfg = config({ roles: undefined });
    await expect(
      checkControlUiOidcPerson({ email: "avery@example.test", config: cfg }),
    ).resolves.toEqual({
      ok: false,
      reason: "no_role",
    });
  });

  it("refuses an email with no profile unless createProfiles allows one", async () => {
    await state.hydrate();
    await expect(
      checkControlUiOidcPerson({ email: "stranger@example.test", config: config() }),
    ).resolves.toEqual({ ok: false, reason: "no_profile" });

    const created = await checkControlUiOidcPerson({
      email: "stranger@example.test",
      config: config({}, { createProfiles: true }),
    });
    expect(created).toMatchObject({ ok: true, role: "member" });
  });

  it("maps an existing profile to its gateway.roles role", async () => {
    await state.hydrate();
    const profile = await ensureCanonicalUserProfileForEmail("avery@example.test");
    await expect(
      checkControlUiOidcPerson({ email: "avery@example.test", config: config() }),
    ).resolves.toEqual({ ok: true, profileId: profile.id, role: "member" });
  });

  it("resolves the role from this sign-in's groups, below an explicit assignment", async () => {
    await state.hydrate();
    const profile = await ensureCanonicalUserProfileForEmail("avery@example.test");
    const cfg = config(
      {
        roles: {
          default: "member",
          definitions: {
            member: { sessions: { others: "none" } },
            admin: { sessions: { others: "write" } },
          },
          assignments: { byOidcGroup: { ops: "admin" } },
        },
      },
      { rolesClaim: "groups" },
    );
    const check = (groups?: string[]) =>
      checkControlUiOidcPerson({ email: "avery@example.test", config: cfg, groups });
    await expect(check(["ops"])).resolves.toEqual({
      ok: true,
      profileId: profile.id,
      role: "admin",
    });
    await expect(check([])).resolves.toEqual({ ok: true, profileId: profile.id, role: "member" });
    await setCanonicalUserProfileRole(profile.id, "member");
    await expect(check(["ops"])).resolves.toEqual({
      ok: true,
      profileId: profile.id,
      role: "member",
    });
  });
});
