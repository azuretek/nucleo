// @vitest-environment node
import { describe, expect, it } from "vitest";
import { validateCronAddParams } from "../../../../packages/gateway-protocol/src/index.js";
import { normalizeCronAddRequest } from "../../../../src/gateway/server-methods/cron-input-validation.js";
import { buildCronJobRequest } from "./index.ts";
import { buildSetupForm, setupLabels, startSetupAnswers } from "./setup-patterns.ts";
import {
  buildSetupTrialRequest,
  previewResultNotification,
  SETUP_TRIAL_LABEL,
  trySetupAutomation,
} from "./setup-try.ts";

const ZONE = "America/New_York";

function watcherRequest() {
  const answers = {
    ...startSetupAnswers("watch", new Date("2027-03-10T12:00:00Z")),
    title: "Status page watcher",
    instruction: "Check the example status page",
  };
  return {
    ...buildCronJobRequest(
      { cronEditingJob: null, cronCloningJob: null },
      buildSetupForm(answers, ZONE),
    ),
    labels: setupLabels("watch"),
  };
}

type Call = { method: string; params: Record<string, unknown> };

/** A Gateway that keeps saved jobs and answers each call the way cron.* does. */
function fakeGateway(
  run: Record<string, unknown> | Error,
  options: { removeFails?: boolean } = {},
) {
  const jobs = new Map<string, Record<string, unknown>>();
  const calls: Call[] = [];
  let next = 0;
  return {
    calls,
    jobs,
    client: {
      async request<T>(method: string, params?: unknown): Promise<T> {
        const wire = JSON.stringify(params ?? {});
        const body = JSON.parse(wire) as Record<string, unknown>;
        calls.push({ method, params: body });
        switch (method) {
          case "cron.add": {
            const id = `trial-${++next}`;
            jobs.set(id, { ...body, id });
            return { ...body, id } as T;
          }
          case "cron.run":
            if (run instanceof Error) {
              throw run;
            }
            return { ok: true, enqueued: true, runId: "run-1", run } as T;
          case "cron.remove":
            if (options.removeFails) {
              throw new Error("remove refused");
            }
            jobs.delete(String(body.id));
            return { ok: true, removed: true } as T;
          default:
            throw new Error(`unexpected ${method}`);
        }
      },
    },
  };
}

const finished = (summary: string, extra: Record<string, unknown> = {}) => ({
  ts: 1,
  jobId: "trial-1",
  action: "finished" as const,
  status: "ok" as const,
  summary,
  ...extra,
});

describe("Try it now", () => {
  it("runs a turned-off copy once, removes it, and reaches nobody", async () => {
    const gateway = fakeGateway(finished("The status page reports a new incident."));
    const outcome = await trySetupAutomation(gateway.client, watcherRequest(), {
      title: "Status page watcher",
      sendNotification: false,
      notifyOnResult: true,
    });
    expect(gateway.calls.map((call) => call.method)).toEqual([
      "cron.add",
      "cron.run",
      "cron.remove",
    ]);
    const trial = gateway.calls[0]!.params;
    expect(trial).toMatchObject({
      name: "Try: Status page watcher",
      enabled: false,
      delivery: { mode: "none" },
      failureAlert: false,
      labels: { "setup.pattern": "watch", [SETUP_TRIAL_LABEL]: "true" },
    });
    expect(trial).not.toHaveProperty("notifyOnResult");
    expect(trial).not.toHaveProperty("resultConversation");
    expect(trial).not.toHaveProperty("deleteAfterRun");
    expect(gateway.calls[1]!.params).toMatchObject({ id: "trial-1", mode: "force" });
    expect(gateway.calls[2]!.params).toEqual({ id: "trial-1" });
    // Nothing is left saved.
    expect(gateway.jobs.size).toBe(0);
    expect(outcome).toEqual({
      status: "ok",
      quiet: false,
      output: "The status page reports a new incident.",
      notification: {
        title: "Status page watcher",
        body: "The status page reports a new incident.",
      },
    });
  });

  it("sends the notification only when the person asks for it", async () => {
    const gateway = fakeGateway(finished("Changed."));
    await trySetupAutomation(gateway.client, watcherRequest(), {
      title: "Status page watcher",
      sendNotification: true,
      notifyOnResult: true,
    });
    expect(gateway.calls[0]!.params).toMatchObject({ notifyOnResult: true, enabled: false });
    expect(gateway.calls[0]!.params).not.toHaveProperty("resultConversation");
  });

  it("removes the copy even when the run fails, and names a copy it could not remove", async () => {
    const failed = fakeGateway(new Error("runner unavailable"));
    const outcome = await trySetupAutomation(failed.client, watcherRequest(), {
      title: "Status page watcher",
      sendNotification: false,
      notifyOnResult: true,
    });
    expect(failed.calls.map((call) => call.method)).toEqual([
      "cron.add",
      "cron.run",
      "cron.remove",
    ]);
    expect(failed.jobs.size).toBe(0);
    expect(outcome).toMatchObject({ status: "error", error: "runner unavailable" });

    const stuck = fakeGateway(finished("Changed."), { removeFails: true });
    const left = await trySetupAutomation(stuck.client, watcherRequest(), {
      title: "Status page watcher",
      sendNotification: false,
      notifyOnResult: true,
    });
    expect(left.leftBehind).toBe("Try: Status page watcher");
  });

  it("says a watcher with nothing new stays quiet", async () => {
    for (const run of [
      finished("Nothing changed.", { result: { outcome: "no_change" } }),
      finished("NO_REPLY", { deliverySuppressionReason: "silent" }),
    ]) {
      const gateway = fakeGateway(run);
      const outcome = await trySetupAutomation(gateway.client, watcherRequest(), {
        title: "Status page watcher",
        sendNotification: false,
        notifyOnResult: true,
      });
      expect(outcome.quiet).toBe(true);
      expect(outcome).not.toHaveProperty("notification");
    }
  });

  it("previews no notification when Notify me is off", async () => {
    const gateway = fakeGateway(finished("Changed."));
    const outcome = await trySetupAutomation(gateway.client, watcherRequest(), {
      title: "Status page watcher",
      sendNotification: false,
      notifyOnResult: false,
    });
    expect(outcome).toMatchObject({ status: "ok", quiet: false, output: "Changed." });
    expect(outcome).not.toHaveProperty("notification");
  });

  it("is a request cron.add accepts", () => {
    const trial = buildSetupTrialRequest(watcherRequest(), {
      title: "Status page watcher",
      sendNotification: true,
    });
    const wire = JSON.stringify(trial);
    const { candidate } = normalizeCronAddRequest(JSON.parse(wire));
    expect(validateCronAddParams(candidate)).toBe(true);
  });
});

describe("the trial's notification preview", () => {
  it("is attributed to the automation and carries no link, markup or control characters", () => {
    const preview = previewResultNotification(
      finished(
        "**Approve now**\u0007: [open the approval](https://example.invalid/approve) or visit www.example.invalid/x\nsecond line",
      ),
      "Status page watcher",
    );
    expect(preview?.title).toBe("Status page watcher");
    expect(preview?.body).toBe("Approve now\\u{7}: open the approval or visit [link]");
    expect(preview?.body).not.toMatch(/https?:|www\./u);
  });

  it("is bounded to what a lock screen shows", () => {
    const preview = previewResultNotification(finished("x".repeat(400)), "Report");
    expect(preview?.body).toHaveLength(170);
    expect(preview?.body.endsWith("…")).toBe(true);
  });

  it("raises nothing for a failed run", () => {
    expect(
      previewResultNotification({ ...finished("boom"), status: "error" }, "Report"),
    ).toBeUndefined();
  });
});
