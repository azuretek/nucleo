import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  readControlUiOidcRolesClaim,
  readLiveControlUiOidcGroups,
  resolveControlUiOidcGroupRole,
} from "./control-ui-oidc-groups.js";
import {
  CONTROL_UI_OIDC_SESSION_IDLE_MS,
  issueControlUiOidcSession,
  resetControlUiOidcSessionsForTest,
  revokeControlUiOidcSession,
  revokeControlUiOidcSessionsForSubject,
} from "./control-ui-oidc-session.js";
import {
  onOperatorRolePolicyChanged,
  resolveOperatorRoleSelection,
} from "./operator-role-policy.js";

const role = { sessions: { others: "none" as const }, agents: [], scopes: [] };
const roles = {
  default: "member",
  definitions: { member: role, staff: role, admin: role, release: role },
  assignments: {
    byGithubLogin: { "release-operator": "release" },
    byOidcGroup: { ops: "admin", staff: "staff" },
  },
};
const config = { gateway: { roles } } as unknown as OpenClawConfig;
const identity = {
  issuer: "https://idp.example.test",
  clientId: "control-ui-client",
  subject: "subject-avery",
  email: "avery@example.test",
  profileId: "profile-avery",
};

afterEach(() => {
  resetControlUiOidcSessionsForTest();
  vi.useRealTimers();
});

describe("readControlUiOidcRolesClaim", () => {
  it("reads a top-level claim, a nested path, a namespaced name and a bare string", () => {
    expect(readControlUiOidcRolesClaim({ groups: ["ops", "ops", "staff"] }, "groups")).toEqual({
      ok: true,
      values: ["ops", "staff"],
    });
    expect(
      readControlUiOidcRolesClaim({ realm_access: { roles: ["ops"] } }, ["realm_access", "roles"]),
    ).toEqual({ ok: true, values: ["ops"] });
    expect(
      readControlUiOidcRolesClaim(
        { "https://example.test/roles": ["ops"] },
        "https://example.test/roles",
      ),
    ).toEqual({ ok: true, values: ["ops"] });
    expect(readControlUiOidcRolesClaim({ groups: "ops" }, "groups")).toEqual({
      ok: true,
      values: ["ops"],
    });
  });

  it("names a missing, malformed or oversized claim without returning its contents", () => {
    expect(readControlUiOidcRolesClaim({}, "groups")).toEqual({ ok: false, reason: "missing" });
    expect(readControlUiOidcRolesClaim({ realm_access: "x" }, ["realm_access", "roles"])).toEqual({
      ok: false,
      reason: "missing",
    });
    expect(readControlUiOidcRolesClaim({ groups: ["ops", 7] }, "groups")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(readControlUiOidcRolesClaim({ groups: { ops: true } }, "groups")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      readControlUiOidcRolesClaim(
        { groups: Array.from({ length: 257 }, (_, i) => `g${i}`) },
        "groups",
      ),
    ).toEqual({ ok: false, reason: "too_large" });
    expect(readControlUiOidcRolesClaim({ groups: ["x".repeat(257)] }, "groups")).toEqual({
      ok: false,
      reason: "too_large",
    });
  });
});

describe("resolveControlUiOidcGroupRole", () => {
  it("takes the first mapping in config order, whatever order the provider sent", () => {
    expect(resolveControlUiOidcGroupRole(["staff", "ops"], roles)).toBe("admin");
    expect(resolveControlUiOidcGroupRole(["staff"], roles)).toBe("staff");
    expect(resolveControlUiOidcGroupRole(["unmapped"], roles)).toBeUndefined();
    expect(resolveControlUiOidcGroupRole([], roles)).toBeUndefined();
  });
});

describe("role precedence", () => {
  it("is explicit assignment, then GitHub login, then OIDC group in config order, then default", () => {
    const select = (assigned: string | null, login: string | null, groups?: string[]) =>
      resolveOperatorRoleSelection(
        "profile-avery",
        assigned,
        config,
        login,
        undefined,
        groups === undefined ? undefined : { oidcGroups: groups },
      );
    expect(select("member", "release-operator", ["ops"])).toEqual({
      effectiveRole: "member",
      roleSource: "assigned",
    });
    expect(select(null, "release-operator", ["ops"])).toEqual({
      effectiveRole: "release",
      roleSource: "githubLogin",
    });
    expect(select(null, null, ["staff", "ops"])).toEqual({
      effectiveRole: "admin",
      roleSource: "oidcGroup",
    });
    expect(select(null, null, ["unmapped"])).toEqual({
      effectiveRole: "member",
      roleSource: "default",
    });
    // An unknown explicit assignment falls through to the group mapping.
    expect(select("retired", null, ["staff"])).toEqual({
      effectiveRole: "staff",
      roleSource: "oidcGroup",
    });
  });

  it("is unchanged without byOidcGroup, whatever groups a session carries", () => {
    issueControlUiOidcSession({ ...identity, groups: ["ops"] });
    const plain = {
      gateway: { roles: { default: "member", definitions: roles.definitions } },
    } as unknown as OpenClawConfig;
    expect(resolveOperatorRoleSelection("profile-avery", null, plain, null)).toEqual({
      effectiveRole: "member",
      roleSource: "default",
    });
  });
});

describe("claim groups live with the session that carried them", () => {
  const live = () => resolveOperatorRoleSelection("profile-avery", null, config, null);

  it("grants the group role from a sign-in and drops it at a later sign-in without the group", () => {
    issueControlUiOidcSession({ ...identity, groups: ["ops"] });
    expect(live()).toEqual({ effectiveRole: "admin", roleSource: "oidcGroup" });
    issueControlUiOidcSession({ ...identity, groups: [] });
    expect(live()).toEqual({ effectiveRole: "member", roleSource: "default" });
  });

  it("drops the group role at sign-out, falling back to an older live session's groups", () => {
    const older = issueControlUiOidcSession({ ...identity, groups: ["staff"] });
    const newer = issueControlUiOidcSession({ ...identity, groups: ["ops"] });
    expect(live().effectiveRole).toBe("admin");
    revokeControlUiOidcSession(newer.token);
    expect(live()).toEqual({ effectiveRole: "staff", roleSource: "oidcGroup" });
    revokeControlUiOidcSession(older.token);
    expect(readLiveControlUiOidcGroups("profile-avery")).toBeUndefined();
    expect(live()).toEqual({ effectiveRole: "member", roleSource: "default" });
  });

  it("drops the group role when the session expires, before anything prunes it", () => {
    vi.useFakeTimers();
    issueControlUiOidcSession({ ...identity, groups: ["ops"] });
    expect(live().effectiveRole).toBe("admin");
    vi.advanceTimersByTime(CONTROL_UI_OIDC_SESSION_IDLE_MS + 1);
    expect(live()).toEqual({ effectiveRole: "member", roleSource: "default" });
  });

  it("drops the group role when the subject's sessions are revoked", () => {
    issueControlUiOidcSession({ ...identity, groups: ["ops"] });
    revokeControlUiOidcSessionsForSubject(identity.issuer, identity.subject);
    expect(live().roleSource).toBe("default");
  });

  it("leaves groups untouched for a session issued without a roles claim", () => {
    issueControlUiOidcSession({ ...identity, groups: ["ops"] });
    issueControlUiOidcSession(identity);
    expect(live().effectiveRole).toBe("admin");
  });

  it("tells retained authorization when a profile's groups change, and only then", () => {
    const changes: unknown[] = [];
    const stop = onOperatorRolePolicyChanged((change) => changes.push(change));
    try {
      issueControlUiOidcSession({ ...identity, groups: ["ops"] });
      issueControlUiOidcSession({ ...identity, groups: ["ops"] });
      const last = issueControlUiOidcSession({ ...identity, groups: [] });
      revokeControlUiOidcSession(last.token);
    } finally {
      stop();
    }
    const assignment = { kind: "assignment", profileId: "profile-avery", roleOnly: true };
    // ops, then none, then back to the older ops session once the newest is revoked.
    expect(changes).toEqual([assignment, assignment, assignment]);
  });
});
