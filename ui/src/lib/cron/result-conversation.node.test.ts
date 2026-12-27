// @vitest-environment node
import { Value } from "typebox/value";
import { expect, it } from "vitest";
import { CronJobSchema } from "../../../../packages/gateway-protocol/src/schema/cron.js";
import { cronJobReadView } from "../../../../src/cron/job-read-view.js";
import { normalizeCronJobPatch } from "../../../../src/cron/normalize.js";
import { applyJobPatch } from "../../../../src/cron/service/jobs.js";
import type { CronStoredJob } from "../../../../src/cron/types.js";
import type { CronJob } from "../../api/types.ts";
import { cronJobsListResponse } from "../../test-helpers/cron.ts";
import { createMethodRequest, createStateWithRequest } from "./cron.test-support.ts";
import { addCronJob, cancelCronEdit, startCronEdit } from "./index.ts";

function readPublicJob(stored: CronStoredJob): CronJob {
  const response = JSON.stringify(cronJobReadView(stored));
  const job: unknown = JSON.parse(response);
  if (!Value.Check(CronJobSchema, job)) {
    throw new Error("Expected a public automation job from the Gateway read projection");
  }
  return job;
}

it("saves the result conversation switch, reopens it, and clears it when turned off", async () => {
  const stored: CronStoredJob = {
    id: "saved-job",
    name: "Synthetic brief",
    enabled: false,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "run" },
    resultConversation: true,
    state: {},
  };
  const readJob = () => readPublicJob(stored);
  const state = createStateWithRequest(
    createMethodRequest(
      {
        "cron.status": { enabled: false, jobs: 1 },
        "cron.runs": { entries: [], hasMore: false, nextOffset: null },
      },
      {
        "cron.update": (params) => {
          const patch = normalizeCronJobPatch(
            (structuredClone(params) as { patch: unknown }).patch,
          );
          if (!patch) {
            throw new Error("Expected a valid automation update patch");
          }
          applyJobPatch(stored, patch);
          return readJob();
        },
        "cron.get": readJob,
        "cron.list": () => cronJobsListResponse([readJob()]),
      },
    ),
  );
  const saveAndReopen = async () => {
    await expect(addCronJob(state)).resolves.toEqual({ saved: true, jobId: stored.id });
    expect(state.cronError).toBeNull();
    cancelCronEdit(state, null);
    startCronEdit(state, readJob());
  };
  startCronEdit(state, readJob());
  expect(state.cronForm.resultConversation).toBe(true);

  state.cronForm.resultConversation = false;
  await saveAndReopen();
  expect(stored).not.toHaveProperty("resultConversation");
  expect(state.cronForm.resultConversation).toBe(false);

  state.cronForm.resultConversation = true;
  await saveAndReopen();
  expect(stored.resultConversation).toBe(true);
  expect(state.cronForm.resultConversation).toBe(true);
});
