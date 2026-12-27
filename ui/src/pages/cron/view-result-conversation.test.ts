import { expect, it, vi } from "vitest";
import { createCronViewJob, getElement, renderCronView } from "./view.test-support.ts";

it("offers the result conversation switch beside the notification switch in Results", async () => {
  const onFormChange = vi.fn();
  const editor = await renderCronView({
    editingJob: createCronViewJob("conversation-job"),
    onFormChange,
  });
  const advanced = getElement(editor, ".cron-advanced", HTMLElement);
  const rows = [...advanced.querySelectorAll<HTMLElement>(".settings-row--toggle")];
  const labels = rows.map((row) => row.textContent ?? "");
  const notify = labels.findIndex((label) => label.includes("Notify me when it has a result"));
  const conversation = labels.findIndex((label) =>
    label.includes("Open each result as a conversation"),
  );
  expect(notify).toBeGreaterThanOrEqual(0);
  expect(conversation).toBe(notify + 1);
  const input = rows[conversation]?.querySelector<HTMLInputElement>("input");
  expect(input?.checked).toBe(false);
  input?.click();
  expect(onFormChange).toHaveBeenCalledWith({ resultConversation: true });
});
