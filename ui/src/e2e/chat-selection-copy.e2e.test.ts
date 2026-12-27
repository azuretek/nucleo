import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { waitForChatScrollIdle } from "./chat-flow.test-support.ts";
import { selectTextAndReleasePointer } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { pollText } from "./new-session-page.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI selection toolbar Copy" });
const passage = "Review the deployment checklist.";

suite.define(() => {
  it.each([
    { width: 1320, height: 900 },
    { width: 390, height: 844 },
  ])("copies the selected passage from the selection toolbar at $width px", async (viewport) => {
    await suite.withPage(
      {
        viewport,
        locale: "en-US",
        reducedMotion: "reduce",
        permissions: ["clipboard-read", "clipboard-write"],
      },
      async ({ page }) => {
        await installMockGateway(page, {
          historyMessages: [{ role: "assistant", content: passage }],
        });
        await page.goto(suite.server.baseUrl + "chat");
        const source = page.locator(".chat-bubble .chat-text p").filter({ hasText: passage });
        await source.waitFor({ state: "visible" });
        await waitForChatScrollIdle(page);
        await selectTextAndReleasePointer(source);
        const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
        await toolbar.waitFor({ state: "visible" });
        if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
          const dir = createControlUiE2eArtifactDir("selection-toolbar-copy");
          await page.screenshot({ path: path.join(dir, `toolbar-${viewport.width}.png`) });
        }

        expect(await toolbar.getAttribute("data-chat-selection-toolbar")).toBe("");
        expect(await toolbar.getByRole("button").first().textContent()).toBe("Copy");
        await toolbar.getByRole("button", { name: "Copy", exact: true }).click();

        await toolbar.waitFor({ state: "detached" });
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(passage);
        await pollText(page.getByRole("status").filter({ hasText: "Copied" })).toContain("Copied");
      },
    );
  });
});
