// @vitest-environment node
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { CronJobSchema } from "../../../../packages/gateway-protocol/src/schema/cron.js";
import { cronJobReadView } from "../../../../src/cron/job-read-view.js";
import { normalizeCronJobPatch } from "../../../../src/cron/normalize.js";
import { applyJobPatch } from "../../../../src/cron/service/jobs.js";
import type { CronStoredJob } from "../../../../src/cron/types.js";
import type { CronJob } from "../../api/types.ts";
import { cronJobsListResponse } from "../../test-helpers/cron.ts";
import { createMethodRequest, createStateWithRequest } from "./cron.test-support.ts";
import { addCronJob, cancelCronEdit, startCronEdit } from "./index.ts";
import type { CronState } from "./types.ts";

function readPublicJob(stored: CronStoredJob): CronJob {
  const response = JSON.stringify(cronJobReadView(stored));
  const job: unknown = JSON.parse(response);
  if (!Value.Check(CronJobSchema, job)) {
    throw new Error("Expected a public automation job from the Gateway read projection");
  }
  return job;
}

function storedJob(failureAlert: CronStoredJob["failureAlert"]): CronStoredJob {
  return {
    id: "hourly-watcher",
    name: "Hourly watcher",
    enabled: false,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Check the feed" },
    ...(failureAlert === undefined ? {} : { failureAlert }),
    state: {},
  };
}

/** Opens the saved automation in the editor; saving applies the Gateway's own patch handling. */
function openEditor(stored: CronStoredJob) {
  const readJob = () => readPublicJob(stored);
  const state = createStateWithRequest(
    createMethodRequest(
      { "cron.status": { enabled: false, jobs: 1 }, "cron.runs": { entries: [], hasMore: false } },
      {
        "cron.update": (params) => {
          const serialized = JSON.stringify(params);
          const wire: { patch: unknown } = JSON.parse(serialized);
          applyJobPatch(stored, normalizeCronJobPatch(wire.patch)!);
          return readJob();
        },
        "cron.get": readJob,
        "cron.list": () => cronJobsListResponse([readJob()]),
      },
    ),
  );
  startCronEdit(state, readJob());
  return { state, readJob };
}

async function saveAndReopen(state: CronState, readJob: () => CronJob) {
  await expect(addCronJob(state)).resolves.toEqual({ saved: true, jobId: readJob().id });
  expect(state.cronError).toBeNull();
  cancelCronEdit(state, null);
  startCronEdit(state, readJob());
}

describe("failure alerts sent only as notifications", () => {
  it("turns an automation with alerts off into one notified after two failed runs in a row", async () => {
    const stored = storedJob(false);
    const { state, readJob } = openEditor(stored);
    expect(state.cronForm.failureAlertMode).toBe("disabled");

    state.cronForm = {
      ...state.cronForm,
      failureAlertMode: "notify",
      failureAlertAfter: "2",
      failureAlertCooldownSeconds: "600",
    };
    await saveAndReopen(state, readJob);
    expect(stored.failureAlert).toEqual({ after: 2, cooldownMs: 600_000, notificationsOnly: true });
    expect(state.cronForm).toMatchObject({
      failureAlertMode: "notify",
      failureAlertAfter: "2",
      failureAlertCooldownSeconds: "600",
    });
  });

  it("drops a chat route when switched to notifications only", async () => {
    const stored = storedJob({ after: 3, channel: "telegram", to: "19098680" });
    const { state, readJob } = openEditor(stored);
    expect(state.cronForm.failureAlertMode).toBe("custom");
    state.cronForm = { ...state.cronForm, failureAlertMode: "notify" };
    await saveAndReopen(state, readJob);
    expect(stored.failureAlert).toEqual({ after: 3, notificationsOnly: true });
  });

  it("keeps the threshold and adds the chat alert when switched to Custom", async () => {
    const stored = storedJob({ after: 2, notificationsOnly: true });
    const { state, readJob } = openEditor(stored);
    state.cronForm = {
      ...state.cronForm,
      failureAlertMode: "custom",
      failureAlertChannel: "telegram",
      failureAlertTo: "19098680",
    };
    await saveAndReopen(state, readJob);
    expect(stored.failureAlert).toEqual({ after: 2, channel: "telegram", to: "19098680" });
    expect(state.cronForm.failureAlertMode).toBe("custom");
  });
});
