import { describe, expect, it, vi } from "vitest";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite } from "./service.test-harness.js";
import type { CronServiceDeps } from "./service/state.js";
import type { CronJobCreate } from "./types.js";

const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "openclaw-cron-failure-notice-",
  baseTimeIso: "2026-01-01T00:00:00.000Z",
});

/** "ok", "skipped", or the error a failed run reports. */
type Outcome = string;
type Seen = "notified" | "held" | "ok" | "skipped";

const MINUTE = 60_000;

function outcome(value: Outcome) {
  if (value === "ok") {
    return { status: "ok" as const, summary: "nothing new" };
  }
  if (value === "skipped") {
    return { status: "skipped" as const, error: "the feed was not reachable" };
  }
  return { status: "error" as const, error: value };
}

/**
 * Runs the watcher once per outcome. For each failed run it reports whether the finished
 * event the Gateway turns into a Scheduled task failed notification was held.
 */
async function notices(
  failureAlert: CronJobCreate["failureAlert"],
  outcomes: Array<Outcome | { advanceMs: number }>,
  options: { overrides?: Partial<CronJobCreate>; cronConfig?: CronServiceDeps["cronConfig"] } = {},
) {
  const { storePath } = await makeStorePath();
  const held: boolean[] = [];
  const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
    async () => undefined,
  );
  const runCronFailureRepair = vi.fn<NonNullable<CronServiceDeps["runCronFailureRepair"]>>(
    async () => undefined,
  );
  const runIsolatedAgentJob = vi.fn<NonNullable<CronServiceDeps["runIsolatedAgentJob"]>>(
    async () => ({ status: "ok" }),
  );
  const cron = new CronService({
    ...cronTestDeps({ storePath }),
    cronConfig: options.cronConfig,
    log: logger,
    enqueueSystemEvent: vi.fn(),
    enqueueSessionEvent: vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>(async () => ({
      ok: true,
    })),
    requestHeartbeat: vi.fn(),
    runIsolatedAgentJob,
    runCronFailureRepair,
    sendCronFailureAlert,
    onEvent: (evt, context) => {
      if (evt.action === "finished" && evt.status === "error") {
        held.push(context?.failureNotificationHeld === true);
      }
    },
  });
  await cron.start();
  try {
    const job = await cron.add({
      ...cronTestInput(),
      name: "Hourly watcher",
      payload: { kind: "agentTurn", message: "Check the feed" },
      delivery: { mode: "none" },
      ...(failureAlert === undefined ? {} : { failureAlert }),
      ...options.overrides,
    });
    const seen: Seen[] = [];
    for (const step of outcomes) {
      if (typeof step === "object") {
        vi.setSystemTime(Date.now() + step.advanceMs);
        continue;
      }
      runIsolatedAgentJob.mockResolvedValueOnce(outcome(step));
      const before = held.length;
      await cron.run(job.id, "force");
      if (step === "ok" || step === "skipped") {
        seen.push(step);
      } else {
        await vi.waitFor(() => expect(held.length).toBe(before + 1));
        seen.push(held[before] ? "held" : "notified");
      }
      vi.setSystemTime(Date.now() + 1_000);
    }
    const [stored] = await cron.list({ includeDisabled: true });
    return { seen, sendCronFailureAlert, runCronFailureRepair, stored };
  } finally {
    cron.stop();
  }
}

const failed = "the feed parser rejected the page";
const otherFailure = "the feed returned an empty document";

describe("the failure notice shares the automation's failure-alert threshold", () => {
  it("is held until the threshold of failures in a row is reached", async () => {
    const { seen } = await notices({ after: 3, notificationsOnly: true }, [failed, failed, failed]);
    expect(seen).toEqual(["held", "held", "notified"]);
  });

  it("then waits out the cooldown, and a repeat of the same failure the daily reminder", async () => {
    const { seen } = await notices({ after: 1, cooldownMs: 10 * MINUTE, notificationsOnly: true }, [
      failed,
      otherFailure,
      { advanceMs: 11 * MINUTE },
      otherFailure,
      { advanceMs: 11 * MINUTE },
      otherFailure,
      { advanceMs: 25 * 60 * MINUTE },
      otherFailure,
    ]);
    expect(seen).toEqual(["notified", "held", "notified", "held", "notified"]);
  });

  it("starts the count again after a skipped run, as the chat alert does", async () => {
    const { seen, sendCronFailureAlert } = await notices(
      { after: 2, notificationsOnly: true, includeSkipped: true },
      [failed, "skipped", failed, failed],
    );
    expect(seen).toEqual(["held", "skipped", "held", "notified"]);
    expect(sendCronFailureAlert).not.toHaveBeenCalled();
  });

  it("starts over after a successful run, cooldown included", async () => {
    const { seen } = await notices({ after: 2, notificationsOnly: true }, [
      failed,
      failed,
      "ok",
      failed,
      failed,
    ]);
    expect(seen).toEqual(["held", "notified", "ok", "held", "notified"]);
  });

  it("is never sent for an automation whose failure alerts are off", async () => {
    const { seen } = await notices(false, [failed, otherFailure]);
    expect(seen).toEqual(["held", "held"]);
  });

  it("keeps notifying on every failure for an automation without a failure-alert policy", async () => {
    const { seen } = await notices(undefined, [failed, failed, failed]);
    expect(seen).toEqual(["notified", "notified", "notified"]);
  });

  it("goes out with the chat alert when the policy also names a chat", async () => {
    const { seen, sendCronFailureAlert } = await notices(
      { after: 2, channel: "telegram", to: "19098680" },
      [failed, failed],
      { overrides: { delivery: { mode: "announce", channel: "telegram", to: "19098680" } } },
    );
    expect(seen).toEqual(["held", "notified"]);
    expect(sendCronFailureAlert).toHaveBeenCalledTimes(1);
  });

  it("sends no chat alert or repair request when the policy is notifications only", async () => {
    const { seen, sendCronFailureAlert, runCronFailureRepair, stored } = await notices(
      { after: 1, notificationsOnly: true },
      [failed],
      {
        cronConfig: { failureAlert: { enabled: true, channel: "telegram", to: "1" } },
        overrides: {
          owner: { sessionKey: "agent:main:owner" },
          delivery: { mode: "announce", channel: "telegram", to: "19098680" },
        },
      },
    );
    expect(seen).toEqual(["notified"]);
    expect(sendCronFailureAlert).not.toHaveBeenCalled();
    expect(runCronFailureRepair).not.toHaveBeenCalled();
    expect(stored?.state.lastFailureNotificationDeliveryStatus).toBe("not-requested");
  });
});
