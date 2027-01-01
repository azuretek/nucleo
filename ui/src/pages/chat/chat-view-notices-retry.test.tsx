/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { t } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { renderChatTopbarNotices } from "./chat-view-notices.tsx";

const error = "Attachment storage did not respond";
// The notices load lazily, and the first render in a worker pays for the import.
const LAZY_NOTICES = { timeout: 10_000 };

it("offers Retry on a send error that can simply be tried again", async () => {
  const retry = vi.fn();
  const { container } = mountSolid(() => renderChatTopbarNotices({ error, onRetryError: retry }));
  let button: HTMLButtonElement | undefined;
  await waitForSolid(() => {
    button = [...container.querySelectorAll<HTMLButtonElement>(".chat-error button")].find(
      (candidate) => candidate.textContent === t("common.retry"),
    );
    expect(button).toBeDefined();
  }, LAZY_NOTICES);
  button?.click();
  expect(retry).toHaveBeenCalledTimes(1);
});

it("offers no Retry on an error without one", async () => {
  const { container } = mountSolid(() => renderChatTopbarNotices({ error }));
  await waitForSolid(() => {
    expect(container.querySelector(".chat-error .app-toast__message")?.textContent).toBe(error);
  }, LAZY_NOTICES);
  expect(
    [...container.querySelectorAll(".chat-error button")].some(
      (candidate) => candidate.textContent === t("common.retry"),
    ),
  ).toBe(false);
});
