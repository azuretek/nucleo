import { expect, it } from "vitest";
import {
  createCronRegressionState as createCronServiceState,
  createDefaultIsolatedRunner,
  createIsolatedRegressionJob,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { toPublicCronJob } from "../public-job.js";
import { cronScriptFailureMetadata } from "../script-failure.js";
import type { CronStoredJob } from "../types.js";
import type { DeferredCronNotifications } from "./state.js";
import { applyJobResult, applyTriggerNoFireResult } from "./timer-outcomes.js";

const startedAt = Date.parse("2026-12-31T14:30:00.000Z");

function watcher(overrides: Partial<CronStoredJob> = {}) {
  const job = {
    ...createIsolatedRegressionJob({
      id: "watch",
      name: "watch",
      scheduledAt: startedAt,
      schedule: { kind: "every", everyMs: 900_000, anchorMs: startedAt },
      payload: { kind: "agentTurn", message: "drive" },
    }),
    trigger: { script: "return { fire: false }" },
    failureAlert: { after: 3, notificationsOnly: true },
    ...overrides,
  } as CronStoredJob;
  const state = createCronServiceState({
    storePath: "/tmp/cron-recovered-check.json",
    nowMs: () => startedAt,
    runIsolatedAgentJob: createDefaultIsolatedRunner(),
  });
  const deferredNotifications: DeferredCronNotifications = [];
  const run = (result: Record<string, unknown>, at: number) =>
    applyJobResult(
      state,
      job,
      { startedAt: at, endedAt: at + 30_000, ...result } as Parameters<typeof applyJobResult>[2],
      { deferredNotifications },
    );
  const quietCheck = (at: number, triggerOwnership?: "stale") =>
    applyTriggerNoFireResult(
      state,
      job,
      { startedAt: at, endedAt: at + 2_000, triggerEval: { fired: false, stateChanged: false } },
      { deferredNotifications, ...(triggerOwnership ? { triggerOwnership } : {}) },
    );
  return { job, run, quietCheck };
}

const checkTimedOut = {
  status: "error",
  error: "cron trigger evaluation failed (timeout): code mode timeout exceeded",
  ...cronScriptFailureMetadata("trigger", "timeout"),
};

it("records when a later healthy check recovers a failed check, and shows it publicly", () => {
  const { job, run, quietCheck } = watcher();
  run(checkTimedOut, startedAt);
  expect(job.state.lastRunStatus).toBe("error");
  expect(job.state.lastRunRecoveredAtMs).toBeUndefined();
  quietCheck(startedAt + 900_000);
  expect(job.state.lastRunStatus).toBe("error");
  expect(job.state.lastRunRecoveredAtMs).toBe(startedAt + 902_000);
  const publicState = toPublicCronJob(job).state as Record<string, unknown>;
  expect(publicState.lastRunRecoveredAtMs).toBe(startedAt + 902_000);
  expect(publicState).not.toHaveProperty("lastRunFailureScope");
});

it("never calls a failed run recovered by a quiet check, since the check did not rerun it", () => {
  const { job, run, quietCheck } = watcher();
  run({ status: "error", error: "The agent turn failed" }, startedAt);
  quietCheck(startedAt + 900_000);
  expect(job.state.lastRunStatus).toBe("error");
  expect(job.state.lastRunRecoveredAtMs).toBeUndefined();
});

it("a stale check records no recovery, and the next run clears it", () => {
  const { job, run, quietCheck } = watcher();
  run(checkTimedOut, startedAt);
  quietCheck(startedAt + 900_000, "stale");
  expect(job.state.lastRunRecoveredAtMs).toBeUndefined();
  quietCheck(startedAt + 1_800_000);
  expect(job.state.lastRunRecoveredAtMs).toBe(startedAt + 1_802_000);
  run({ status: "error", error: "The agent turn failed" }, startedAt + 2_700_000);
  expect(job.state.lastRunRecoveredAtMs).toBeUndefined();
  expect(job.state.lastRunFailureScope).toBe("run");
  run({ status: "ok" }, startedAt + 3_600_000);
  expect(job.state.lastRunFailureScope).toBeUndefined();
});
