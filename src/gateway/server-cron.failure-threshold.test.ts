import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CronJobCreate } from "../cron/types.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { resolveEventNotificationIntent } from "./notification-intent.js";
import {
  addAgentTurnJob,
  createCronConfig,
  loadCronService,
  resetGatewayCronMocks,
  runCronIsolatedAgentTurnMock,
} from "./server-cron.test-support.js";

beforeEach(() => resetGatewayCronMocks());

const FAILED = { status: "error", error: "the feed parser rejected the page" };

/**
 * Runs an hourly watcher through the Gateway's cron service once per outcome and reports, for
 * each failed run, whether its finished broadcast raised a Scheduled task failed notification.
 */
async function failureNotices(
  failureAlert: CronJobCreate["failureAlert"],
  outcomes: Array<"fail" | "ok">,
): Promise<Array<"notified" | "held" | "ok">> {
  const broadcast = vi.fn();
  // Each run starts at its own time, as on a live Gateway; the cycle names its run by its start.
  const service = loadCronService(createCronConfig("server-cron-failure-threshold"), {
    broadcast,
    scheduler: createTestGatewayScheduler("fake-timers"),
  });
  try {
    const job = await addAgentTurnJob(service, "Hourly watcher", "Check the feed", {
      schedule: { kind: "every", everyMs: 3_600_000 },
      delivery: { mode: "none" },
      ...(failureAlert === undefined ? {} : { failureAlert }),
    });
    const seen: Array<"notified" | "held" | "ok"> = [];
    for (const step of outcomes) {
      runCronIsolatedAgentTurnMock.mockResolvedValueOnce(
        (step === "fail" ? FAILED : { status: "ok", summary: "nothing new" }) as never,
      );
      const before = broadcast.mock.calls.length;
      await service.cron.run(job.id, "force");
      const [event, payload, opts] = await vi.waitFor(() => {
        const call = broadcast.mock.calls
          .slice(before)
          .find(
            ([name, frame]) => name === "cron" && isRecord(frame) && frame.action === "finished",
          );
        expect(call).toBeDefined();
        return call!;
      });
      if (step === "ok") {
        seen.push("ok");
        continue;
      }
      expect(payload).toMatchObject({ status: "error" });
      // The decision travels beside the broadcast; clients never receive it.
      expect(JSON.stringify(payload)).not.toContain("notificationFailureHeld");
      seen.push(
        resolveEventNotificationIntent(event, payload, opts)?.category === "scheduled-task-failed"
          ? "notified"
          : "held",
      );
    }
    return seen;
  } finally {
    service.cron.stop();
  }
}

describe("Scheduled task failed notifications follow the automation's failure threshold", () => {
  it("are held until the failures in a row reach the threshold, then wait out the cooldown", async () => {
    expect(
      await failureNotices({ after: 2, notificationsOnly: true }, ["fail", "fail", "fail"]),
    ).toEqual(["held", "notified", "held"]);
  });

  it("start counting again after a successful run", async () => {
    expect(
      await failureNotices({ after: 2, notificationsOnly: true }, [
        "fail",
        "fail",
        "ok",
        "fail",
        "fail",
      ]),
    ).toEqual(["held", "notified", "ok", "held", "notified"]);
  });

  it("are never raised for an automation whose failure alerts are off", async () => {
    expect(await failureNotices(false, ["fail", "fail"])).toEqual(["held", "held"]);
  });

  it("keep notifying on every failure for an automation without a failure-alert policy", async () => {
    expect(await failureNotices(undefined, ["fail", "fail", "fail"])).toEqual([
      "notified",
      "notified",
      "notified",
    ]);
  });
});
