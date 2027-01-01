import { describe, expect, it, vi } from "vitest";
import { signOutOfOidcSession } from "./oidc-sign-out.ts";

function run(response: Response | Error) {
  const order: string[] = [];
  const fetchImpl = vi.fn(async () => {
    order.push("post");
    if (response instanceof Error) {
      throw response;
    }
    return response;
  });
  const forgetDeviceToken = vi.fn(() => {
    order.push("forget");
    return true;
  });
  const navigate = vi.fn((href: string) => order.push("navigate " + href));
  const result = signOutOfOidcSession({
    signOutPath: "/control/auth/oidc/signout",
    basePath: "/control",
    forgetDeviceToken,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    navigate,
  });
  return { result, order, fetchImpl, forgetDeviceToken, navigate };
}

describe("OpenID Connect sign-out", () => {
  it("revokes on the Gateway before dropping the device token, then reloads", async () => {
    const redirect = { type: "opaqueredirect", ok: false, status: 0 } as Response;
    const { result, order, fetchImpl } = run(redirect);
    await expect(result).resolves.toBe(true);
    expect(order).toEqual(["post", "forget", "navigate /control/"]);
    expect(fetchImpl).toHaveBeenCalledWith("/control/auth/oidc/signout", {
      method: "POST",
      credentials: "same-origin",
      redirect: "manual",
    });
  });

  it.each([
    ["a refused sign-out", new Response("Sign-out refused", { status: 403 })],
    ["an unreachable Gateway", new Error("offline")],
  ])("keeps the browser signed in after %s", async (_label, response) => {
    const { result, forgetDeviceToken, navigate } = run(response);
    await expect(result).resolves.toBe(false);
    expect(forgetDeviceToken).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
});
