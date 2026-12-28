import { describe, expect, it } from "vitest";
import type { CronEvent, CronJob } from "../cron/types.js";
import { automationResultNotificationFacts } from "./notification-intent.js";

const job = {
  id: "watcher",
  name: "status-watcher",
  description: "Status page watcher",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 1,
  schedule: { kind: "every", everyMs: 3_600_000 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "Check the status page" },
  notifyOnResult: true,
  state: {},
} as CronJob;

function finished(summary: string): CronEvent {
  return { jobId: "watcher", action: "finished", status: "ok", runId: "run-1", summary };
}

describe("automation result notifications from untrusted output", () => {
  it("carry no link from the automation's output, only the link's own words", () => {
    const facts = automationResultNotificationFacts(
      finished(
        "Approve the request at [the approval page](https://example.invalid/approve), <https://example.invalid/a> or www.example.invalid/b",
      ),
      job,
    );
    expect(facts?.title).toBe("Status page watcher");
    expect(facts?.text).toBe("Approve the request at the approval page, [link] or [link]");
    expect(facts?.text).not.toMatch(/https?:|www\.|example\.invalid/u);
  });

  it("escape control and invisible characters and stay within one lock-screen line", () => {
    const facts = automationResultNotificationFacts(
      finished(`New incident\u202E\u0007 ${"x".repeat(400)}`),
      job,
    );
    expect(facts?.text).not.toContain("\u202E");
    expect(facts?.text).not.toContain("\u0007");
    expect(facts?.text.length).toBeLessThanOrEqual(170);
  });
});
