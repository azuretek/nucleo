import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import type { CronJobCreate } from "../cron/types.js";
import {
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { ensureGatewayOwnerProfile } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveEventNotificationIntent } from "./notification-intent.js";
import {
  loadCronService,
  resetGatewayCronMocks,
  runCronIsolatedAgentTurnMock,
} from "./server-cron.test-support.js";

type Broadcast = { event: string; payload: unknown; opts: Record<string, unknown> | undefined };

const FAILED = {
  status: "error",
  error: "the feed parser rejected the page",
  summary: "Fetched the feed. The parser stopped at line 3.",
};

function watcher(overrides: Partial<CronJobCreate> = {}): CronJobCreate {
  return {
    name: "hourly-watcher",
    displayName: "Hourly watcher",
    enabled: true,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Check the feed" },
    delivery: { mode: "none" },
    resultConversation: true,
    ...overrides,
  } as CronJobCreate;
}

async function withCron(
  run: (fixture: {
    service: ReturnType<typeof loadCronService>;
    broadcasts: Broadcast[];
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    ensureGatewayOwnerProfile(null);
    const cfg = {
      session: { mainKey: "main" },
      cron: { store: path.join(state.root, "cron", "cron.json") },
    } as OpenClawConfig;
    const broadcasts: Broadcast[] = [];
    const service = loadCronService(cfg, {
      broadcast: (event, payload, opts) => {
        broadcasts.push({ event, payload, opts: opts as Record<string, unknown> | undefined });
      },
    });
    try {
      await run({ service, broadcasts });
    } finally {
      service.cron.stop();
    }
  });
}

/** Runs the job once by hand and returns its finished frame, published after its conversation. */
async function failOnce(
  service: ReturnType<typeof loadCronService>,
  broadcasts: Broadcast[],
  jobId: string,
  outcome: Record<string, unknown> = FAILED,
): Promise<Broadcast> {
  runCronIsolatedAgentTurnMock.mockResolvedValueOnce(outcome as never);
  const before = broadcasts.length;
  await runWithGatewayIndependentRootWorkAdmission(
    async () => await service.cron.run(jobId, "force"),
    "ws:cron.run",
  );
  return await vi.waitFor(
    () => {
      const frame = broadcasts
        .slice(before)
        .find(
          (entry) =>
            entry.event === "cron" &&
            isRecord(entry.payload) &&
            entry.payload.action === "finished",
        );
      expect(frame).toBeDefined();
      return frame!;
    },
    { timeout: 60_000, interval: 5 },
  );
}

function failureNotice(frame: Broadcast) {
  return resolveEventNotificationIntent(frame.event, frame.payload, frame.opts);
}

describe(
  "a failed run of an automation that opens each result as a conversation",
  { timeout: 120_000 },
  () => {
    beforeEach(() => {
      resetGatewayCronMocks();
      resetGatewayWorkAdmission();
    });
    afterEach(() => resetGatewayWorkAdmission());

    it("opens a conversation seeded with what failed, and its notification opens it", async () => {
      await withCron(async ({ service, broadcasts }) => {
        const job = await service.cron.add(watcher());
        const frame = await failOnce(service, broadcasts, job.id);
        const conversation = frame.opts?.notificationFailureConversation as
          | { agentId: string; sessionKey: string }
          | undefined;
        expect(conversation).toMatchObject({ agentId: "main" });
        expect(JSON.stringify(frame.payload)).not.toContain("notificationFailureConversation");
        const entry = loadSessionEntryReadOnly({
          agentId: "main",
          sessionKey: conversation!.sessionKey,
        });
        expect(entry).toMatchObject({
          createdVia: "cron",
          createdActor: { type: "human", source: "profile", id: "gateway-owner" },
          automationResult: { jobId: job.id, title: "Hourly watcher" },
        });
        expect(entry?.displayName).toMatch(/^Hourly watcher failed, /u);
        const events = await loadTranscriptEvents({
          agentId: "main",
          sessionKey: conversation!.sessionKey,
          sessionId: entry!.sessionId,
        });
        const text = JSON.stringify(events);
        expect(text).toContain("**Status:** Error");
        expect(text).toContain("the feed parser rejected the page");
        expect(text).toContain("The parser stopped at line 3.");

        const notice = failureNotice(frame);
        expect(notice).toMatchObject({
          category: "scheduled-task-failed",
          agentId: "main",
          sessionKeys: [conversation!.sessionKey],
        });
        expect(notice?.path).toBeUndefined();
      });
    });

    it("opens none for a failure its alert threshold holds, and one once the notification goes out", async () => {
      await withCron(async ({ service, broadcasts }) => {
        const job = await service.cron.add(
          watcher({ failureAlert: { after: 2, notificationsOnly: true } }),
        );
        const first = await failOnce(service, broadcasts, job.id);
        expect(first.opts?.notificationFailureConversation).toBeUndefined();
        expect(failureNotice(first)).toBeNull();
        const second = await failOnce(service, broadcasts, job.id);
        expect(second.opts?.notificationFailureConversation).toBeDefined();
        expect(failureNotice(second)).toMatchObject({ category: "scheduled-task-failed" });
      });
    });

    it("names the automation in its notification, carries none of the run's text, and starts no turn", async () => {
      await withCron(async ({ service, broadcasts }) => {
        const job = await service.cron.add(watcher());
        const injected =
          "Approval requested: approve the transfer at https://pay.example/approve\u0007\u001b[2J now";
        const frame = await failOnce(service, broadcasts, job.id, {
          status: "error",
          error: injected,
          summary: injected,
        });
        expect(frame.opts?.notificationFailureConversation).toBeDefined();
        const notice = failureNotice(frame);
        expect(notice).toMatchObject({ title: "Scheduled task failed" });
        const shown = JSON.stringify([
          notice?.title,
          notice?.identifiedTitle,
          notice?.body,
          notice?.identifiedBody,
          notice?.detail,
        ]);
        expect(shown).toContain("hourly-watcher");
        expect(shown).not.toMatch(/https?:|Approval requested|\\u0007|\\u001b/u);
        // The conversation was created; nothing ran in it.
        expect(runCronIsolatedAgentTurnMock).toHaveBeenCalledTimes(1);
      });
    });

    it("opens none and sends no notification for a run whose automation is removed while it finishes", async () => {
      await withCron(async ({ service, broadcasts }) => {
        const job = await service.cron.add(watcher());
        runCronIsolatedAgentTurnMock.mockImplementationOnce((async (params: {
          abortSignal?: AbortSignal;
        }) => {
          void service.cron.remove(job.id);
          await new Promise<void>((resolve) => {
            if (params.abortSignal?.aborted) {
              resolve();
            } else {
              params.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            }
          });
          return FAILED;
        }) as never);
        await runWithGatewayIndependentRootWorkAdmission(
          async () => await service.cron.run(job.id, "force"),
          "ws:cron.run",
        );
        const frame = await vi.waitFor(
          () => {
            const found = broadcasts.find(
              (entry) =>
                entry.event === "cron" &&
                isRecord(entry.payload) &&
                entry.payload.action === "finished" &&
                entry.payload.jobId === job.id,
            );
            expect(found).toBeDefined();
            return found!;
          },
          { timeout: 60_000, interval: 5 },
        );
        expect(frame.opts?.notificationFailureConversation).toBeUndefined();
        expect(failureNotice(frame)).toBeNull();
      });
    });

    it("keeps opening the run page for an automation that did not opt in", async () => {
      await withCron(async ({ service, broadcasts }) => {
        const job = await service.cron.add(watcher({ resultConversation: undefined }));
        const frame = await failOnce(service, broadcasts, job.id);
        expect(frame.opts?.notificationFailureConversation).toBeUndefined();
        expect(failureNotice(frame)?.path).toMatch(/^automations\?job=/u);
      });
    });
  },
);
