import { describe, expect, it } from "vitest";
import { OpenClawSchema } from "./zod-schema.js";

const role = { sessions: { others: "none" }, agents: [], scopes: [] };

function gateway(params: {
  rolesClaim?: unknown;
  byOidcGroup?: Record<string, string>;
  withDefault?: boolean;
}) {
  return {
    gateway: {
      auth: {
        oidc: {
          issuer: "https://idp.example.test",
          clientId: "control-ui-client",
          clientSecret: "client-secret-value",
          ...(params.rolesClaim === undefined ? {} : { rolesClaim: params.rolesClaim }),
        },
      },
      roles: {
        ...(params.withDefault === false ? {} : { default: "member" }),
        definitions: { member: role, admin: role },
        ...(params.byOidcGroup === undefined
          ? {}
          : { assignments: { byOidcGroup: params.byOidcGroup } }),
      },
    },
  };
}

function issues(raw: unknown) {
  return OpenClawSchema.safeParse(raw).error?.issues ?? [];
}

describe("gateway.auth.oidc.rolesClaim and gateway.roles.assignments.byOidcGroup", () => {
  it("accepts a top-level claim name or the path segments of a nested claim", () => {
    for (const rolesClaim of ["groups", ["realm_access", "roles"], "https://example.test/roles"]) {
      const parsed = OpenClawSchema.safeParse(
        gateway({ rolesClaim, byOidcGroup: { ops: "admin" } }),
      );
      expect(parsed.success).toBe(true);
    }
  });

  it("rejects an empty claim name or an empty path", () => {
    for (const rolesClaim of ["", " ", [], [""]]) {
      expect(OpenClawSchema.safeParse(gateway({ rolesClaim })).success).toBe(false);
    }
  });

  it("keeps the mapping in the order it was written", () => {
    const parsed = OpenClawSchema.parse(
      gateway({ rolesClaim: "groups", byOidcGroup: { staff: "member", ops: "admin" } }),
    );
    expect(Object.keys(parsed.gateway?.roles?.assignments?.byOidcGroup ?? {})).toEqual([
      "staff",
      "ops",
    ]);
  });

  it("rejects a mapping that names an undefined role", () => {
    expect(issues(gateway({ rolesClaim: "groups", byOidcGroup: { ops: "owner" } }))).toContainEqual(
      expect.objectContaining({
        path: ["gateway", "roles", "assignments", "byOidcGroup", "ops"],
        message: expect.stringContaining("must name a configured role definition"),
      }),
    );
  });

  it("rejects integer-like keys, which JavaScript would move ahead of the written order", () => {
    expect(
      issues(gateway({ rolesClaim: "groups", byOidcGroup: { ops: "admin", "1001": "member" } })),
    ).toContainEqual(
      expect.objectContaining({
        path: ["gateway", "roles", "assignments", "byOidcGroup", "1001"],
        message: expect.stringContaining("config order"),
      }),
    );
    expect(
      OpenClawSchema.safeParse(
        gateway({ rolesClaim: "groups", byOidcGroup: { "01": "member", "g-1001": "admin" } }),
      ).success,
    ).toBe(true);
  });

  it("requires gateway.roles.default, like byGithubLogin", () => {
    expect(
      issues(gateway({ rolesClaim: "groups", byOidcGroup: { ops: "admin" }, withDefault: false })),
    ).toContainEqual(
      expect.objectContaining({
        path: ["gateway", "roles", "assignments", "byOidcGroup"],
        message: expect.stringContaining("gateway.roles.default"),
      }),
    );
  });

  it("requires rolesClaim, without which the mapping could never match", () => {
    expect(issues(gateway({ byOidcGroup: { ops: "admin" } }))).toContainEqual(
      expect.objectContaining({
        path: ["gateway", "roles", "assignments", "byOidcGroup"],
        message: expect.stringContaining("gateway.auth.oidc.rolesClaim"),
      }),
    );
  });
});
