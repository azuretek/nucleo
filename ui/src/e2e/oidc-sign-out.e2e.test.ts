import type { Page } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI OpenID Connect sign-out" });
const desktop = { viewport: { width: 1280, height: 900 }, locale: "en-US" };
const SIGN_OUT_PATH = "/auth/oidc/signout";
const DEVICE_TOKEN = "oidc-paired-device-token";
const SIGN_OUT_ENTRY = '[data-value="command:oidc-sign-out"]';

function storedOperatorTokens(page: Page) {
  return page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.startsWith("openclaw.device.auth.v1:"))
      .flatMap((key) => {
        const store = JSON.parse(localStorage.getItem(key) ?? "{}") as {
          tokens?: { operator?: { token?: unknown } };
        };
        const token = store.tokens?.operator?.token;
        return typeof token === "string" ? [token] : [];
      }),
  );
}

function connectDeviceToken(request: { params?: unknown }): unknown {
  return (request.params as { auth?: { deviceToken?: unknown } } | undefined)?.auth?.deviceToken;
}

/** A browser the Gateway admitted through an OpenID Connect session, holding the device token it paired. */
async function openSignedInPage(
  page: Page,
  { signOutStatus, oidcSignOutPath }: { signOutStatus: number; oidcSignOutPath?: string },
) {
  const signOutRequests: Array<{ method: string; origin: string | null }> = [];
  await page.route(`**${SIGN_OUT_PATH}`, async (route) => {
    const request = route.request();
    signOutRequests.push({ method: request.method(), origin: await request.headerValue("origin") });
    // The Gateway answers a completed sign-out with a 303 to the base path.
    await route.fulfill(
      signOutStatus === 303
        ? { status: 303, headers: { location: "/" } }
        : { status: signOutStatus, body: "Sign-out refused" },
    );
  });
  const gateway = await installMockGateway(page, {
    sessions: [],
    historyMessages: [],
    deviceToken: DEVICE_TOKEN,
    ...(oidcSignOutPath ? { oidcSignOutPath } : {}),
  });
  await page.goto(`${suite.server.baseUrl}new`);
  await waitForControlUiGatewayReady(page);
  await expect.poll(() => storedOperatorTokens(page)).toEqual([DEVICE_TOKEN]);
  return { gateway, signOutRequests };
}

async function openIdentityMenu(page: Page) {
  await page.locator(".sidebar-identity-card").click();
  const menu = page.locator(".sidebar-identity-menu");
  await menu.waitFor({ state: "visible" });
  await expect.poll(() => menu.getAttribute("data-phase")).toBe("open");
  return menu;
}

suite.define(() => {
  it("revokes the session on the Gateway, then reloads without the paired device token", async () =>
    suite.withPage(desktop, async ({ page }) => {
      const { gateway, signOutRequests } = await openSignedInPage(page, {
        signOutStatus: 303,
        oidcSignOutPath: SIGN_OUT_PATH,
      });
      // Hold the credential-free reconnect that forgetting the token starts, so this document
      // cannot pair again before the reload replaces it.
      await gateway.deferNext("connect");
      const menu = await openIdentityMenu(page);
      const signOut = menu.locator(SIGN_OUT_ENTRY);
      expect((await signOut.textContent())?.trim()).toBe("Sign out");
      const reloaded = page.waitForEvent("load");
      await signOut.click();
      await reloaded;
      expect(signOutRequests).toEqual([
        { method: "POST", origin: new URL(suite.server.baseUrl).origin },
      ]);
      await waitForControlUiGatewayReady(page);
      const connects = await gateway.getRequests("connect");
      expect(connects.length).toBeGreaterThan(0);
      expect(connects.map(connectDeviceToken)).toEqual(connects.map(() => undefined));
    }));

  it("keeps the browser signed in and says so when the Gateway refuses the sign-out", async () =>
    suite.withPage(desktop, async ({ page }) => {
      const { gateway, signOutRequests } = await openSignedInPage(page, {
        signOutStatus: 403,
        oidcSignOutPath: SIGN_OUT_PATH,
      });
      const connectsBefore = (await gateway.getRequests("connect")).length;
      await (await openIdentityMenu(page)).locator(SIGN_OUT_ENTRY).click();
      const toast = page.locator(".app-toast[data-active='true']");
      await toast.waitFor();
      // Two-sentence copy renders as a title and a muted description.
      expect(await toast.locator(".app-toast__message").textContent()).toBe(
        "Couldn\u2019t sign out.",
      );
      expect(await toast.locator(".app-toast__description").textContent()).toBe(
        "You\u2019re still signed in. Try again.",
      );
      expect(signOutRequests.map(({ method }) => method)).toEqual(["POST"]);
      expect(await storedOperatorTokens(page)).toEqual([DEVICE_TOKEN]);
      expect((await gateway.getRequests("connect")).length).toBe(connectsBefore);
    }));

  it("offers no OpenID Connect sign-out to a browser signed in another way", async () =>
    suite.withPage(desktop, async ({ page }) => {
      const { signOutRequests } = await openSignedInPage(page, { signOutStatus: 303 });
      const menu = await openIdentityMenu(page);
      expect(await menu.getByRole("menuitem").count()).toBeGreaterThan(0);
      expect(await menu.locator(SIGN_OUT_ENTRY).count()).toBe(0);
      expect(signOutRequests).toEqual([]);
    }));
});
