import { expect, it, vi } from "vitest";
import { createInitialCronState, startCronEdit } from "../../lib/cron/index.ts";
import { DEFAULT_CRON_FORM } from "../../test-helpers/cron.ts";
import { inputValue, text } from "./cron-assertions.test-support.ts";
import { createCronViewJob, getElement, renderCronView } from "./view.test-support.ts";

it.each([
  { displayName: "Morning health report", expected: "Morning health report", enabled: true },
  { displayName: undefined, expected: "cron:ops:weekday-health", enabled: false },
])(
  "shows $expected on the saved view and keeps a single editable name (enabled=$enabled)",
  async ({ displayName, expected, enabled }) => {
    const onRun = vi.fn();
    const job = createCronViewJob("display-name-job", {
      name: "cron:ops:weekday-health",
      configRevision: "fixture-config-revision",
      enabled,
      ...(displayName === undefined ? {} : { displayName }),
    });
    const state = createInitialCronState();
    startCronEdit(state, job);
    expect(state.cronEditingJob).toEqual(job);
    expect(state.cronForm.name).toBe("cron:ops:weekday-health");
    const props = {
      editingJob: state.cronEditingJob,
      form: { ...state.cronForm, name: "Unsaved stable name" },
      onRun,
    };
    const editor = await renderCronView(props);
    expect(text(editor, ".cron-detail-title")).toBe("Edit automation");
    expect(inputValue(editor, "#cron-name")).toBe("Unsaved stable name");
    const detail = await renderCronView({ ...props, detailTab: "history" });
    expect(text(detail, ".cron-detail-title")).toBe(expected);
    getElement(detail, '[data-test-id="cron-run-now"]', HTMLButtonElement).click();
    expect(onRun).toHaveBeenCalledExactlyOnceWith(job);

    expect(job.name).toBe("cron:ops:weekday-health");
    expect(job.displayName).toBe(displayName);
  },
);

it("shows the saved description and creator’s permissions on a paused script copy", async () => {
  const job = createCronViewJob("described-job", {
    description: "  Summarize overnight deployment activity  ",
    enabled: false,
    payload: { kind: "script", script: "return {};" },
    payloadSource: { kind: "scriptCopy", runAsProfileId: "alex" },
  });
  const detail = await renderCronView({
    editingJob: job,
    detailTab: "history",
    ownerOptions: [{ value: "alex", label: "Alex" }],
    form: { ...DEFAULT_CRON_FORM, description: "Unsaved description edit" },
  });
  const saved = text(detail, '[data-test-id="cron-detail-description"]');
  expect(saved?.trim()).toBe("Summarize overnight deployment activity");
  expect(text(detail, ".cron-prompt__note")).toContain("Alex’s permissions");
  expect(detail.querySelector('[data-test-id="cron-run-now"]')).toBeNull();
});

it("renders saved descriptions as escaped text", async () => {
  const description = '<img src="x" onerror="alert(1)"> & <script>alert(1)</script>';
  const job = createCronViewJob("escaped-description", { description, displayName: description });
  const container = await renderCronView({ editingJob: job, detailTab: "history" });

  expect(text(container, ".cron-detail-title")).toBe(description);
  expect(text(container, '[data-test-id="cron-detail-description"]')).toContain(description);
  expect(
    container.querySelectorAll(".cron-detail-header img, .cron-detail-header script"),
  ).toHaveLength(0);
});

it("offers a result notification toggle in the editor's Results section", async () => {
  const onFormChange = vi.fn();
  const editor = await renderCronView({
    editingJob: createCronViewJob("notify-job"),
    onFormChange,
  });
  const advanced = getElement(editor, ".cron-advanced", HTMLElement);
  const row = [...advanced.querySelectorAll<HTMLElement>(".settings-row--toggle")].find((entry) =>
    entry.textContent?.includes("Notify me when it has a result"),
  );
  const input = row?.querySelector<HTMLInputElement>("input");
  expect(input?.checked).toBe(false);
  input?.click();
  expect(onFormChange).toHaveBeenCalledWith({ notifyOnResult: true });
});

it("shows saved labels read-only in the editor's Advanced section", async () => {
  const labeled = await renderCronView({
    editingJob: createCronViewJob("labeled-job", { labels: { team: "ops", "tier.level": "two" } }),
  });
  const advanced = getElement(labeled, ".cron-advanced", HTMLElement);
  expect(advanced.textContent).toContain("Labels");
  expect(advanced.textContent).toContain("team=ops, tier.level=two");
  expect(advanced.querySelector('input[value*="team=ops"]')).toBeNull();

  const plain = await renderCronView({ editingJob: createCronViewJob("plain-job") });
  expect(getElement(plain, ".cron-advanced", HTMLElement).textContent).not.toContain("Labels");
});
