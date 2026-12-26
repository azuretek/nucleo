import { expect, it } from "vitest";
import { installMockGateway, startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Notification delivery settings",
  startServer: startControlUiE2eServer,
});

const deliveryKey = "notifications.delivery.v1";

suite.define(() => {
  it("shows where notifications go and saves a new choice to the account preferences", async () => {
    await suite.withPage(
      { locale: "en-US", reducedMotion: "reduce", serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          presenceUsers: [{ id: "profile-sam", name: "Sam Rivera", self: true }],
        });
        await page.goto(suite.server.baseUrl + "settings/notifications");
        const section = page
          .locator("section.settings-section")
          .filter({ has: page.getByRole("heading", { name: "Where notifications go" }) });
        await section.waitFor();
        const sendTo = section.getByRole("combobox", { name: "Send to" });
        const clearWhenViewed = section.getByRole("combobox", { name: "Clear when viewed" });
        await expect.poll(() => sendTo.isEnabled()).toBe(true);
        expect(await sendTo.inputValue()).toBe("every-device");
        expect(await clearWhenViewed.inputValue()).toBe("phones");
        const writesBefore = (await gateway.getRequests("users.prefs.set")).length;
        await sendTo.selectOption("device-in-use");
        const write = await gateway.waitForRequest("users.prefs.set", { after: writesBefore });
        expect(write.params).toEqual({
          entries: { [deliveryKey]: { sendTo: "device-in-use", clearWhenViewed: "phones" } },
        });
        await expect.poll(() => sendTo.isEnabled()).toBe(true);
        expect(await sendTo.inputValue()).toBe("device-in-use");
        await page.reload();
        await expect.poll(() => sendTo.isEnabled()).toBe(true);
        expect(await sendTo.inputValue()).toBe("device-in-use");
        expect(await clearWhenViewed.inputValue()).toBe("phones");
      },
    );
  });

  it("hides the section when the connection has no personal preferences", async () => {
    await suite.withPage(
      { locale: "en-US", reducedMotion: "reduce", serviceWorkers: "block" },
      async ({ page }) => {
        await installMockGateway(page, {});
        await page.goto(suite.server.baseUrl + "settings/notifications");
        await page.getByRole("heading", { name: "Notifications" }).first().waitFor();
        expect(await page.getByRole("heading", { name: "Where notifications go" }).count()).toBe(0);
      },
    );
  });
});
