import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { useProfileState } from "../state/user-profiles-fixture.test-support.js";
import { checkControlUiOidcPerson } from "./control-ui-oidc-http.js";

const issuer = "https://accounts.example.test";

const roles = {
  default: "member",
  definitions: { member: { sessions: { others: "none" } } },
} as const;

function config(overrides: Record<string, unknown> = {}, oidc: Record<string, unknown> = {}) {
  return {
    gateway: {
      auth: {
        oidc: {
          issuer,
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

// A sign-in by one provider account: its subject, and the email its token carries.
function signIn(subject: string, email: string, cfg = config()) {
  return checkControlUiOidcPerson({ issuer, subject, email, config: cfg });
}

describe("checkControlUiOidcPerson", () => {
  const state = useProfileState();

  it("refuses everyone while gateway.roles names no default role", async () => {
    await state.hydrate();
    await ensureCanonicalUserProfileForEmail("avery@example.test");
    const cfg = config({ roles: undefined });
    await expect(
      checkControlUiOidcPerson({
        issuer,
        subject: "sub-avery",
        email: "avery@example.test",
        config: cfg,
      }),
    ).resolves.toEqual({
      ok: false,
      reason: "no_role",
    });
  });

  it("refuses an email with no profile unless createProfiles allows one", async () => {
    await state.hydrate();
    await expect(signIn("sub-stranger", "stranger@example.test")).resolves.toEqual({
      ok: false,
      reason: "no_profile",
    });

    const created = await signIn(
      "sub-stranger",
      "stranger@example.test",
      config({}, { createProfiles: true }),
    );
    expect(created).toMatchObject({ ok: true, role: "member" });
  });

  it("maps an existing profile to its gateway.roles role", async () => {
    await state.hydrate();
    const profile = await ensureCanonicalUserProfileForEmail("avery@example.test");
    await expect(signIn("sub-avery", "avery@example.test")).resolves.toEqual({
      ok: true,
      profileId: profile.id,
      role: "member",
    });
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
      checkControlUiOidcPerson({
        issuer,
        subject: "sub-avery",
        email: "avery@example.test",
        config: cfg,
        groups,
      });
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

describe("checkControlUiOidcPerson subject binding", () => {
  const state = useProfileState();
  const reached = (profileId: string) => ({ ok: true, profileId, role: "member" });

  it("binds the first sign-in's subject and follows it after the email changes", async () => {
    await state.hydrate();
    const avery = await ensureCanonicalUserProfileForEmail("avery@example.test");
    await expect(signIn("sub-avery", "avery@example.test")).resolves.toEqual(reached(avery.id));
    // The provider changed the person's primary address; the subject still reaches the profile.
    await expect(signIn("sub-avery", "avery.new@example.test")).resolves.toEqual(reached(avery.id));
  });

  it("refuses a new subject for an email whose profile is bound, and keeps the binding", async () => {
    await state.hydrate();
    const avery = await ensureCanonicalUserProfileForEmail("avery@example.test");
    await expect(signIn("sub-avery", "avery@example.test")).resolves.toEqual(reached(avery.id));
    // The address was given to someone new at the provider.
    await expect(signIn("sub-newcomer", "avery@example.test")).resolves.toEqual({
      ok: false,
      reason: "subject_mismatch",
    });
    await expect(signIn("sub-newcomer", "avery@example.test")).resolves.toMatchObject({
      ok: false,
    });
    await expect(signIn("sub-avery", "avery.moved@example.test")).resolves.toEqual(
      reached(avery.id),
    );
  });

  it("refuses a bound subject whose email now names another profile, changing neither", async () => {
    await state.hydrate();
    const avery = await ensureCanonicalUserProfileForEmail("avery@example.test");
    const blake = await ensureCanonicalUserProfileForEmail("blake@example.test");
    await expect(signIn("sub-avery", "avery@example.test")).resolves.toEqual(reached(avery.id));
    await expect(signIn("sub-avery", "blake@example.test")).resolves.toEqual({
      ok: false,
      reason: "email_mismatch",
    });
    // Blake's profile took no binding from the refusal, so Blake's own first sign-in binds it.
    await expect(signIn("sub-blake", "blake@example.test")).resolves.toEqual(reached(blake.id));
    await expect(signIn("sub-avery", "avery@example.test")).resolves.toEqual(reached(avery.id));
  });

  it("binds a profile createProfiles creates in the same step", async () => {
    await state.hydrate();
    const cfg = config({}, { createProfiles: true });
    const created = await signIn("sub-casey", "casey@example.test", cfg);
    expect(created).toMatchObject({ ok: true, role: "member" });
    const profileId = created.ok ? created.profileId : "";
    // Resolved by subject: a changed email creates no second profile.
    await expect(signIn("sub-casey", "casey.renamed@example.test", cfg)).resolves.toEqual(
      reached(profileId),
    );
    await expect(signIn("sub-other", "casey@example.test", cfg)).resolves.toEqual({
      ok: false,
      reason: "subject_mismatch",
    });
  });

  it("keys the binding by issuer, so the same subject at another issuer is a different person", async () => {
    await state.hydrate();
    const avery = await ensureCanonicalUserProfileForEmail("avery@example.test");
    await expect(signIn("sub-1", "avery@example.test")).resolves.toEqual(reached(avery.id));
    const other = config({}, { issuer: "https://login.example.test" });
    await expect(
      checkControlUiOidcPerson({
        issuer: "https://login.example.test",
        subject: "sub-1",
        email: "nobody@example.test",
        config: other,
      }),
    ).resolves.toEqual({ ok: false, reason: "no_profile" });
  });
});
