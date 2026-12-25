import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import * as gatewayModule from "../../agents/tools/gateway.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { CronRunLogEntry } from "../../cron/run-log-types.js";
import type { CronService } from "../../cron/service.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { defaultRuntime } from "../../runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withLocalGatewayRequestScope } from "../local-request-context.js";
import {
  callCron,
  createReadService,
  historyRecord,
  persistRuns,
} from "./cron-read.test-support.js";
import type { GatewayRequestContext } from "./types.js";

const cliGateway = vi.hoisted(() => ({
  context: undefined as GatewayRequestContext | undefined,
  methods: [] as string[],
}));
vi.mock("../../cli/gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("../../cli/gateway-rpc.js")>(
    "../../cli/gateway-rpc.js",
  );
  return {
    ...actual,
    callGatewayFromCli: async (method: string, _opts: unknown, params: Record<string, unknown>) => {
      cliGateway.methods.push(method);
      return unwrap(
        method,
        await callCron(expectDefined(cliGateway.context, "CLI context"), method, params),
      );
    },
  };
});
const { registerCronCli } = await import("../../cli/cron-cli.js");

afterEach(() => {
  cliGateway.context = undefined;
  cliGateway.methods = [];
  vi.restoreAllMocks();
});

const SINCE = 1_800_000_000_000;
const UNTIL = SINCE + 60_000;

const fixtureJob = {
  name: "Window fixture",
  enabled: false,
  schedule: { kind: "every", everyMs: 60_000 },
  sessionTarget: "main",
  wakeMode: "next-heartbeat",
  payload: { kind: "systemEvent", text: "Check the queue" },
};

function unwrap(method: string, respond: Awaited<ReturnType<typeof callCron>>) {
  const [ok, payload, error] = expectDefined(respond.mock.calls[0], method + " response");
  if (!ok) {
    throw new Error(error?.message ?? method + " failed");
  }
  return payload;
}

type Run = { runId: string; startedAt: number; endedAt?: number; status?: "ok" | "error" };

async function withWindowedHistory(
  run: (fixture: {
    context: GatewayRequestContext;
    first: string;
    second: string;
    record: (jobId: string, runs: Run[]) => void;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const storePath = path.join(state.root, "jobs.json");
    const cron: CronService = createReadService({
      storePath,
      cronEnabled: false,
      defaultAgentId: "main",
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });
    try {
      await withLocalGatewayRequestScope({ deps: {}, getRuntimeConfig: () => ({}) }, async () => {
        const base = expectDefined(
          getPluginRuntimeGatewayRequestScope()?.context,
          "local Gateway context",
        );
        const context = { ...base, cron, cronStorePath: storePath };
        const add = async (name: string) =>
          (
            unwrap("cron.add", await callCron(context, "cron.add", { ...fixtureJob, name })) as {
              id: string;
            }
          ).id;
        const record = (jobId: string, runs: Run[]) =>
          persistRuns(
            runs.map(({ runId, startedAt, endedAt = startedAt + 1, status = "ok" }) => {
              const entry: CronRunLogEntry = {
                action: "finished",
                jobId,
                runId,
                status,
                runAtMs: startedAt,
                ts: endedAt,
              };
              return historyRecord(entry, storePath, "main", runId);
            }),
          );
        await run({ context, first: await add("First"), second: await add("Second"), record });
      });
    } finally {
      cron.stop();
    }
  });
}

async function runsPage(context: GatewayRequestContext, params: Record<string, unknown>) {
  return unwrap("cron.runs", await callCron(context, "cron.runs", params)) as {
    entries: CronRunLogEntry[];
    total: number;
    hasMore: boolean;
    nextOffset: number | null;
  };
}

async function rejection(context: GatewayRequestContext, params: Record<string, unknown>) {
  const respond = await callCron(context, "cron.runs", params);
  const [ok, , error] = expectDefined(respond.mock.calls[0], "cron.runs response");
  expect(ok).toBe(false);
  return error as { code?: string; message?: string };
}

const runIds = (entries: readonly CronRunLogEntry[]) => entries.map((entry) => entry.runId);

describe("cron.runs time window", () => {
  it("keeps runs that start at sinceMs and drops runs that start at untilMs", async () => {
    await withWindowedHistory(async ({ context, first, second, record }) => {
      record(first, [
        { runId: "starts-before", startedAt: SINCE - 1, endedAt: SINCE + 30_000 },
        { runId: "starts-at-since", startedAt: SINCE },
        { runId: "starts-last", startedAt: UNTIL - 1, endedAt: UNTIL + 30_000, status: "error" },
        { runId: "starts-at-until", startedAt: UNTIL },
      ]);
      record(second, [{ runId: "other-job", startedAt: SINCE + 10, status: "error" }]);

      const job = await runsPage(context, { id: first, sinceMs: SINCE, untilMs: UNTIL });
      expect(runIds(job.entries)).toEqual(["starts-last", "starts-at-since"]);
      expect(job).toMatchObject({ total: 2, hasMore: false, nextOffset: null });

      const all = await runsPage(context, { scope: "all", sinceMs: SINCE, untilMs: UNTIL });
      expect(runIds(all.entries)).toEqual(["starts-last", "other-job", "starts-at-since"]);
      expect(all.total).toBe(3);

      expect(runIds((await runsPage(context, { id: first, sinceMs: UNTIL })).entries)).toEqual([
        "starts-at-until",
      ]);
      expect(runIds((await runsPage(context, { id: first, untilMs: SINCE })).entries)).toEqual([
        "starts-before",
      ]);
      expect((await runsPage(context, { id: first })).total).toBe(4);
    });
  });

  it("combines the window with job, status and run id filters", async () => {
    await withWindowedHistory(async ({ context, first, second, record }) => {
      record(first, [
        { runId: "early-error", startedAt: SINCE - 5, status: "error" },
        { runId: "inside-ok", startedAt: SINCE + 1 },
        { runId: "inside-error", startedAt: SINCE + 2, status: "error" },
      ]);
      record(second, [
        { runId: "second-error", startedAt: SINCE + 3, status: "error" },
        { runId: "second-late", startedAt: UNTIL + 5, status: "error" },
      ]);
      const window = { sinceMs: SINCE, untilMs: UNTIL };

      const errors = await runsPage(context, { scope: "all", status: "error", ...window });
      expect(runIds(errors.entries)).toEqual(["second-error", "inside-error"]);
      expect(errors.total).toBe(2);

      const jobErrors = await runsPage(context, { id: first, statuses: ["error"], ...window });
      expect(runIds(jobErrors.entries)).toEqual(["inside-error"]);

      const outside = await runsPage(context, { id: first, runId: "early-error", ...window });
      expect(outside).toMatchObject({ entries: [], total: 0 });
    });
  });

  it.each(["desc", "asc"] as const)(
    "pages %s through a window larger than the limit without gaps or repeats",
    async (sortDir) => {
      await withWindowedHistory(async ({ context, first, second, record }) => {
        const inside = Array.from({ length: 23 }, (_, index) => ({
          runId: "inside-" + String(index).padStart(2, "0"),
          startedAt: SINCE + index * 1_000,
        }));
        record(first, [
          ...inside,
          { runId: "before-1", startedAt: SINCE - 2_000 },
          { runId: "before-2", startedAt: SINCE - 1 },
          { runId: "after-1", startedAt: UNTIL },
          { runId: "after-2", startedAt: UNTIL + 2_000 },
        ]);
        record(second, [{ runId: "second-inside", startedAt: SINCE + 500 }]);

        const seen: string[] = [];
        let offset: number | null = 0;
        for (let pages = 0; offset !== null; pages += 1) {
          expect(pages).toBeLessThan(10);
          const page = await runsPage(context, {
            id: first,
            sinceMs: SINCE,
            untilMs: UNTIL,
            limit: 5,
            offset,
            sortDir,
          });
          expect(page.total).toBe(23);
          seen.push(...runIds(page.entries).map((runId) => expectDefined(runId, "run id")));
          expect(page.hasMore).toBe(page.nextOffset !== null);
          offset = page.nextOffset;
        }
        const expected = inside.map((row) => row.runId);
        expect(seen).toEqual(sortDir === "asc" ? expected : expected.toReversed());
      });
    },
  );

  it("returns an empty page, not a missing automation, for retained history outside the window", async () => {
    await withWindowedHistory(async ({ context, record }) => {
      record("retired-job", [{ runId: "retired-run", startedAt: SINCE }]);
      expect((await runsPage(context, { id: "retired-job" })).total).toBe(1);
      expect(await runsPage(context, { id: "retired-job", sinceMs: UNTIL })).toMatchObject({
        entries: [],
        total: 0,
      });
      const missing = await rejection(context, { id: "never-existed", sinceMs: SINCE });
      expect(missing.message).toContain("never-existed");
    });
  });

  it.each([
    [
      "sinceMs equal to untilMs",
      { sinceMs: SINCE, untilMs: SINCE },
      "sinceMs must be less than untilMs",
    ],
    [
      "sinceMs after untilMs",
      { sinceMs: UNTIL, untilMs: SINCE },
      "sinceMs must be less than untilMs",
    ],
    ["a negative sinceMs", { sinceMs: -1 }, "sinceMs"],
    ["a fractional untilMs", { untilMs: SINCE + 0.5 }, "untilMs"],
    ["a string sinceMs", { sinceMs: String(SINCE) }, "sinceMs"],
  ])("rejects %s as INVALID_REQUEST", async (_case, window, field) => {
    await withWindowedHistory(async ({ context, first }) => {
      const error = await rejection(context, { id: first, ...window });
      expect(error.code).toBe("INVALID_REQUEST");
      expect(error.message).toContain(field);
      expect(error.message).not.toContain("unexpected property");
    });
  });

  it("filters through the automations tool runs action", async () => {
    await withWindowedHistory(async ({ context, first, record }) => {
      record(first, [
        { runId: "tool-before", startedAt: SINCE - 1 },
        { runId: "tool-inside", startedAt: SINCE },
        { runId: "tool-after", startedAt: UNTIL },
      ]);
      vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(
        async <T>(method: string, _options: unknown, params: unknown) => {
          if (!isRecord(params)) {
            throw new Error("automations tool requests require object parameters");
          }
          return unwrap(method, await callCron(context, method, params)) as T;
        },
      );
      const result = await createCronTool().execute("window-runs", {
        action: "runs",
        jobId: first,
        sinceMs: SINCE,
        untilMs: UNTIL,
      });
      expect(result.details).toMatchObject({
        total: 1,
        entries: [expect.objectContaining({ runId: "tool-inside" })],
      });
    });
  });

  it("filters through openclaw cron runs --since and --until", async () => {
    await withWindowedHistory(async ({ context, first, record }) => {
      const now = Date.now();
      const pinned = 1_700_000_000_000;
      record(first, [
        { runId: "cli-old", startedAt: now - 3 * 3_600_000 },
        { runId: "cli-recent", startedAt: now - 3_600_000 },
        { runId: "cli-pinned", startedAt: pinned },
      ]);
      cliGateway.context = context;
      const written: unknown[] = [];
      vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
        written.push(value);
      });
      const run = async (args: string[]) => {
        const program = new Command().exitOverride();
        registerCronCli(program);
        await program.parseAsync(["cron", "runs", first, ...args], { from: "user" });
        return runIds((written.at(-1) as { entries: CronRunLogEntry[] }).entries);
      };
      expect(await run(["--since", "2h"])).toEqual(["cli-recent"]);
      expect(
        await run(["--since", new Date(pinned).toISOString(), "--until", String(pinned + 1)]),
      ).toEqual(["cli-pinned"]);
    });
  });

  it("rejects an unreadable --since before calling the Gateway", async () => {
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new Error("exit " + code);
    });
    const program = new Command().exitOverride();
    registerCronCli(program);
    await expect(
      program.parseAsync(["cron", "runs", "job-1", "--since", "yesterday"], { from: "user" }),
    ).rejects.toThrow();
    expect(error.mock.calls.flat().join("\n")).toContain("--since");
    expect(cliGateway.methods).toEqual([]);
  });
});
