// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { CronState } from "../../lib/cron/types.ts";
import { createCronRouteSelection, resolveCronRouteData } from "./route-model.ts";

const RAW =
  "cron job not found: gone. List automations and retry with a current job id. For cross-session management, use a fresh authenticated configured channel owner or Control UI administrator turn or the Automations page.";

function stateRejecting(error: unknown) {
  return {
    client: {
      request: vi.fn(async () => {
        throw error;
      }),
    },
    connected: true,
    cronError: null,
  } as unknown as CronState;
}

async function follow(search: string, error: unknown) {
  const selection = createCronRouteSelection();
  selection.target = resolveCronRouteData(search);
  const state = stateRejecting(error);
  const apply = vi.fn();
  const missing = vi.fn(async () => undefined);
  await selection.resolve(state, () => true, apply, missing);
  return { state, apply, missing };
}

describe("a link to an automation that was removed", () => {
  it("hands the job and run to the removed state instead of showing the Gateway's text", async () => {
    const { state, apply, missing } = await follow("?job=gone&run=run-3", {
      gatewayCode: "INVALID_REQUEST",
      message: RAW,
      details: { code: "CRON_JOB_NOT_FOUND", jobId: "gone" },
    });
    expect(missing).toHaveBeenCalledExactlyOnceWith("gone", "run-3");
    expect(apply).not.toHaveBeenCalled();
    expect(state.cronError).toBeNull();
  });

  it("still reports any other failure", async () => {
    const { state, missing } = await follow("?job=gone", new Error("socket closed"));
    expect(missing).not.toHaveBeenCalled();
    expect(state.cronError).toContain("socket closed");
  });
});
