import { describe, expect, it } from "vitest";
import { projectCronListJobs } from "../../gateway/server-methods/cron-list-projection.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { normalizeCronJobPatch } from "../normalize.js";
import type { CronServiceContract } from "../service-contract.js";
import { projectCronJobThroughStorageCodec } from "../store/row-codec.js";
import type { CronJob } from "../types.js";
import { assertDeliverySupport } from "./jobs-validation.js";
import { applyJobPatch } from "./jobs.js";

function makeSilentJob(delivery: CronJob["delivery"] = { mode: "none" }): CronJob {
  return makeCronJob({
    wakeMode: "now",
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "report" },
    delivery,
  });
}

describe("delivery.allowMessageTargets", () => {
  it("stores a normalized list, replaces it whole, and clears it", () => {
    const job = makeSilentJob();
    applyJobPatch(job, {
      delivery: {
        allowMessageTargets: [{ channel: " Telegram ", to: " 123 ", accountId: " " }],
      },
    });
    expect(job.delivery).toMatchObject({
      mode: "none",
      allowMessageTargets: [{ channel: "telegram", to: "123" }],
    });
    expect(projectCronJobThroughStorageCodec(job).delivery?.allowMessageTargets).toEqual([
      { channel: "telegram", to: "123" },
    ]);
    applyJobPatch(job, { delivery: { allowMessageTargets: [{ channel: "discord", to: "1" }] } });
    expect(job.delivery?.allowMessageTargets).toEqual([{ channel: "discord", to: "1" }]);
    applyJobPatch(job, { delivery: { allowMessageTargets: null } });
    expect(job.delivery).not.toHaveProperty("allowMessageTargets", expect.anything());
    applyJobPatch(job, { delivery: { allowMessageTargets: [{ channel: "discord", to: "1" }] } });
    applyJobPatch(job, { delivery: { allowMessageTargets: [] } });
    expect(job.delivery?.allowMessageTargets).toBeUndefined();
  });

  it("keeps a patch's other delivery fields when only the list changes", () => {
    const job = makeSilentJob({ mode: "none", channel: "telegram", to: "123" });
    applyJobPatch(job, { delivery: { allowMessageTargets: [{ channel: "telegram", to: "9" }] } });
    expect(job.delivery).toMatchObject({ mode: "none", channel: "telegram", to: "123" });
  });

  it("drops the list when delivery becomes a webhook", () => {
    const job = makeSilentJob({
      mode: "none",
      allowMessageTargets: [{ channel: "telegram", to: "1" }],
    });
    applyJobPatch(job, { delivery: { mode: "webhook", to: "https://example.invalid/hook" } });
    expect(job.delivery?.allowMessageTargets).toBeUndefined();
  });

  it("normalizes tool and gateway input without dropping malformed entries", () => {
    const patch = normalizeCronJobPatch({
      delivery: { allowMessageTargets: [{ channel: "DISCORD", to: " 1 " }, "telegram:2"] },
    }) as { delivery?: { allowMessageTargets?: unknown[] } };
    expect(patch.delivery?.allowMessageTargets).toEqual([
      { channel: "discord", to: "1" },
      "telegram:2",
    ]);
  });

  it.each([
    [[{ channel: "telegram" }], "allowMessageTargets[0] needs a non-empty channel and to"],
    [[{ channel: "last", to: "1" }], '"last" is not a destination'],
    [["telegram:1"], "allowMessageTargets[0] needs a non-empty channel and to"],
    [[{ channel: "telegram", to: "1", accountId: "" }], "optional non-empty accountId"],
  ])("rejects %j", (allowMessageTargets, message) => {
    const job = makeSilentJob({ mode: "none", allowMessageTargets } as never);
    expect(() => assertDeliverySupport(job)).toThrow(message);
  });

  it("rejects a list on webhook delivery", () => {
    const job = makeSilentJob({
      mode: "webhook",
      to: "https://example.invalid/hook",
      allowMessageTargets: [{ channel: "telegram", to: "1" }],
    });
    expect(() => assertDeliverySupport(job)).toThrow('use delivery.mode "none" or "announce"');
  });

  it("shows the list on compact list rows only when the job has one", () => {
    const listed = makeSilentJob({
      mode: "none",
      allowMessageTargets: [{ channel: "telegram", to: "1" }],
    });
    const plain = makeSilentJob();
    const owner = { getDefaultAgentId: () => "main" } as unknown as CronServiceContract;
    const page = { jobs: [listed, plain], snapshotRevision: "r1", offset: 0, limit: 10 };
    const [listedRow, plainRow] = projectCronListJobs(owner, page as never, true) as ReadonlyArray<
      Record<string, unknown>
    >;
    expect(listedRow?.allowMessageTargets).toEqual([{ channel: "telegram", to: "1" }]);
    expect(plainRow).not.toHaveProperty("allowMessageTargets");
  });
});
