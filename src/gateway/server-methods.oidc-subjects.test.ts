import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { checkControlUiOidcPerson } from "./control-ui-oidc-http.js";
import {
  issueControlUiOidcSession,
  resetControlUiOidcSessionsForTest,
  resolveControlUiOidcSession,
} from "./control-ui-oidc-session.js";
import { gatewayRequest } from "./request-frame.test-support.js";
import { authorizationClient } from "./server-methods.authorization.test-support.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { gatewayProfile } from "./server/client-fixtures.test-support.js";

const issuer = "https://accounts.example.test";
const provider = { issuer, clientId: "control-ui-client" };
const cfg = {
  gateway: {
    auth: { oidc: { ...provider, clientSecret: "client-secret-value" } },
    roles: {
      default: "member",
      definitions: {
        admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
        member: { scopes: ["operator.read"], agents: [], sessions: { others: "none" } },
      },
    },
  },
} as unknown as OpenClawConfig;
const nonAdmin = ["operator.read", "operator.write"];

// A sign-in by one provider account: its subject, and the email its token carries.
const signIn = (subject: string, email: string) =>
  checkControlUiOidcPerson({ issuer, subject, email, config: cfg });
const reached = (profileId: string) => ({ ok: true, profileId, role: "member" });

async function withGateway(
  run: (gateway: {
    request: (method: string, params: unknown, scopes?: string[]) => Promise<unknown>;
    disconnected: string[];
  }) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const admin = ensureProfileForEmail("admin@example.test");
    setUserProfileRole(admin.id, "admin");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const disconnected: string[] = [];
    const request = async (method: string, params: unknown, scopes = ["operator.admin"]) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: { ...gatewayRequest(method, method, params), expectedProfileId: admin.id },
        respond,
        isWebchatConnect: () => false,
        client: authorizationClient("oidc-subject-test", scopes, {
          authenticatedUserId: "admin@example.test",
          authenticatedUserProfile: gatewayProfile(admin.id, "Admin"),
        }),
        context: {
          getRuntimeConfig: () => cfg,
          logGateway: { warn: vi.fn() },
          disconnectClientsForUserProfile: (profileId: string) => disconnected.push(profileId),
        } as unknown as GatewayRequestContext,
      });
      return respond.mock.calls[0];
    };
    try {
      await run({ request, disconnected });
    } finally {
      resetControlUiOidcSessionsForTest();
    }
  });
}

it("lets an administrator release a recreated account's subject so its new subject binds", async () => {
  await withGateway(async ({ request }) => {
    const avery = ensureProfileForEmail("avery@example.test");
    await expect(signIn("sub-old", "avery@example.test")).resolves.toEqual(reached(avery.id));
    // The provider account was deleted and recreated: same email, new subject.
    await expect(signIn("sub-new", "avery@example.test")).resolves.toEqual({
      ok: false,
      reason: "subject_mismatch",
    });
    await expect(request("users.listOidcSubjects", { profileId: avery.id })).resolves.toEqual([
      true,
      { bindings: [{ issuer, subject: "sub-old", boundAt: expect.any(Number) }] },
    ]);

    const binding = { profileId: avery.id, issuer, subject: "sub-old" };
    await expect(request("users.unbindOidcSubject", binding)).resolves.toEqual([
      true,
      { removed: true, revokedSessions: 0 },
    ]);
    await expect(request("users.listOidcSubjects", { profileId: avery.id })).resolves.toEqual([
      true,
      { bindings: [] },
    ]);
    await expect(signIn("sub-new", "avery@example.test")).resolves.toEqual(reached(avery.id));
    // The released subject does not come back: the profile is bound to the new one now.
    await expect(signIn("sub-old", "avery@example.test")).resolves.toEqual({
      ok: false,
      reason: "subject_mismatch",
    });
    await expect(request("users.unbindOidcSubject", binding)).resolves.toEqual([
      true,
      { removed: false, revokedSessions: 0 },
    ]);
  });
});

it("refuses to release a subject bound to a different profile, and changes nothing", async () => {
  await withGateway(async ({ request, disconnected }) => {
    const avery = ensureProfileForEmail("avery@example.test");
    const blake = ensureProfileForEmail("blake@example.test");
    await expect(signIn("sub-avery", "avery@example.test")).resolves.toEqual(reached(avery.id));
    await expect(signIn("sub-blake", "blake@example.test")).resolves.toEqual(reached(blake.id));
    const { token } = issueControlUiOidcSession({
      ...provider,
      subject: "sub-blake",
      email: "blake@example.test",
    });

    await expect(
      request("users.unbindOidcSubject", { profileId: avery.id, issuer, subject: "sub-blake" }),
    ).resolves.toEqual([false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" })]);
    await expect(request("users.listOidcSubjects", { profileId: blake.id })).resolves.toEqual([
      true,
      { bindings: [{ issuer, subject: "sub-blake", boundAt: expect.any(Number) }] },
    ]);
    await expect(signIn("sub-blake", "blake@example.test")).resolves.toEqual(reached(blake.id));
    expect(resolveControlUiOidcSession(token, provider)).toBeDefined();
    expect(disconnected).toEqual([]);
  });
});

it("signs out the released subject's Control UI sessions and disconnects the profile", async () => {
  await withGateway(async ({ request, disconnected }) => {
    const avery = ensureProfileForEmail("avery@example.test");
    const blake = ensureProfileForEmail("blake@example.test");
    await signIn("sub-avery", "avery@example.test");
    await signIn("sub-blake", "blake@example.test");
    const averySession = { ...provider, subject: "sub-avery", email: "avery@example.test" };
    const first = issueControlUiOidcSession({ ...averySession, profileId: avery.id });
    const second = issueControlUiOidcSession({ ...averySession, profileId: avery.id });
    const other = issueControlUiOidcSession({
      ...provider,
      subject: "sub-blake",
      email: "blake@example.test",
      profileId: blake.id,
    });

    await expect(
      request("users.unbindOidcSubject", { profileId: avery.id, issuer, subject: "sub-avery" }),
    ).resolves.toEqual([true, { removed: true, revokedSessions: 2 }]);
    expect(resolveControlUiOidcSession(first.token, provider)).toBeUndefined();
    expect(resolveControlUiOidcSession(second.token, provider)).toBeUndefined();
    expect(resolveControlUiOidcSession(other.token, provider)).toBeDefined();
    expect(disconnected).toEqual([avery.id]);
  });
});

it("refuses both methods to a caller without operator.admin", async () => {
  await withGateway(async ({ request, disconnected }) => {
    const avery = ensureProfileForEmail("avery@example.test");
    await signIn("sub-avery", "avery@example.test");
    const binding = { profileId: avery.id, issuer, subject: "sub-avery" };
    for (const [method, params] of [
      ["users.listOidcSubjects", { profileId: avery.id }],
      ["users.unbindOidcSubject", binding],
    ] as const) {
      await expect(request(method, params, nonAdmin)).resolves.toEqual([
        false,
        undefined,
        expect.objectContaining({ code: "FORBIDDEN" }),
      ]);
    }
    await expect(signIn("sub-avery", "avery@example.test")).resolves.toEqual(reached(avery.id));
    expect(disconnected).toEqual([]);
  });
});

it("rejects malformed release requests without changing the binding", async () => {
  await withGateway(async ({ request }) => {
    const avery = ensureProfileForEmail("avery@example.test");
    await signIn("sub-avery", "avery@example.test");
    const binding = { profileId: avery.id, issuer, subject: "sub-avery" };
    for (const params of [
      { ...binding, unexpected: true },
      { ...binding, subject: " " },
      { profileId: avery.id, issuer },
    ]) {
      await expect(request("users.unbindOidcSubject", params)).resolves.toMatchObject([
        false,
        undefined,
        { code: "INVALID_REQUEST" },
      ]);
    }
    await expect(signIn("sub-avery", "avery@example.test")).resolves.toEqual(reached(avery.id));
  });
});
