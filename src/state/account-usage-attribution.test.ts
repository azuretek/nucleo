import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PreparedCronRunContext } from "../cron/isolated-agent/run-prepare.js";
import { recordCronRunUsage } from "../cron/isolated-agent/run-usage.js";
import type { CronCompletedPromptRun } from "../cron/isolated-agent/run.types.js";
import {
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticAccountUsagePrivateData,
} from "../infra/diagnostic-events.js";
import { finalizePluginModelUsage } from "../plugins/runtime/runtime-model-usage.js";
import { toRepoRelativePath } from "../test-utils/repo-files.js";

// An emit of model.usage that carries no account key, so the usage ledger never sees it.
const UNKEYED_MODEL_USAGE_EMIT =
  /emitTrustedDiagnosticEvent\(\s*(?:markHostPluginUsageDiagnosticEvent\(\s*)?\{\s*type:\s*"model\.usage"/;

const UNKEYED_MODEL_USAGE_EMITTERS = new Set([
  // Per worker model call; the worker turn settles the same tokens through its run result.
  "src/gateway/worker-environments/inference-runtime.ts",
]);

const KEYED_MODEL_USAGE_EMITTERS = new Set([
  "src/agents/btw-stream.ts",
  "src/agents/command/ingress-diagnostics.ts",
  "src/agents/internal-run-usage.ts",
  "src/agents/isolated-completion-diagnostics.ts",
  "src/auto-reply/reply/agent-runner-result-payloads.ts",
  "src/cron/isolated-agent/run-usage.ts",
  "src/plugins/runtime/runtime-model-usage.ts",
]);

async function collectSourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectSourceFiles(fullPath)));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !/\.(?:test|test-support|test-helpers|e2e)\.ts$|\.test-/.test(entry.name)
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

async function captureAttribution(emit: () => Promise<void> | void) {
  setDiagnosticsEnabledForProcess(true);
  const seen: Array<DiagnosticAccountUsagePrivateData | undefined> = [];
  const stop = onTrustedInternalDiagnosticEvent(
    (event, _metadata, privateData) => {
      if (event.type === "model.usage") {
        seen.push(privateData.accountUsage);
      }
    },
    { include: ["model.usage"] },
  );
  try {
    await emit();
    await waitForDiagnosticEventsDrained();
  } finally {
    stop();
  }
  return seen;
}

afterEach(() => {
  resetDiagnosticEventsForTest();
});

describe("model usage emitters", () => {
  it("all carry an account key, except the per-call worker emitter", async () => {
    const root = process.cwd();
    const unkeyed: string[] = [];
    const keyed: string[] = [];
    for (const fullPath of [
      ...(await collectSourceFiles(path.join(root, "src"))),
      ...(await collectSourceFiles(path.join(root, "extensions"))),
    ]) {
      const content = await fs.readFile(fullPath, "utf8");
      const relativePath = toRepoRelativePath(root, fullPath);
      if (UNKEYED_MODEL_USAGE_EMIT.test(content)) {
        unkeyed.push(relativePath);
      }
      if (content.includes("emitTrustedModelUsageDiagnosticEvent(")) {
        keyed.push(relativePath);
      }
    }
    expect(unkeyed.toSorted()).toEqual([...UNKEYED_MODEL_USAGE_EMITTERS].toSorted());
    expect(keyed.filter((file) => file !== "src/infra/diagnostic-events.ts").toSorted()).toEqual(
      [...KEYED_MODEL_USAGE_EMITTERS].toSorted(),
    );
  });
});

describe("plugin completion usage", () => {
  const complete = (accountProfileId?: string) =>
    finalizePluginModelUsage({
      cfg: {},
      estimate: "none",
      ...(accountProfileId ? { accountProfileId } : {}),
      rawUsage: { input: 10, output: 5 },
      target: { provider: "anthropic", model: "claude" },
    });

  it("charges each completion once to the admitted profile", async () => {
    const seen = await captureAttribution(() => {
      complete("alice");
      complete("alice");
    });
    expect(seen.map((attribution) => attribution?.profileId)).toEqual(["alice", "alice"]);
    expect(new Set(seen.map((attribution) => attribution?.usageKey)).size).toBe(2);
  });

  it("counts a completion with no admitted person as unattributed", async () => {
    const seen = await captureAttribution(() => {
      complete();
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.usageKey).toMatch(/^plugin:/);
    expect(seen[0]?.profileId).toBeUndefined();
  });
});

describe("cron run usage", () => {
  it("charges each prompt of a run to the job owner, once", async () => {
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "account-usage-cron-"));
    try {
      const completed = (input: number) =>
        ({
          runResult: {
            meta: {
              agentMeta: {
                provider: "anthropic",
                model: "claude",
                usage: { input, output: 1, total: input + 1 },
                contextTokens: 1_000,
              },
            },
          },
          fallbackProvider: "anthropic",
          fallbackModel: "claude",
          runStartedAt: 0,
          runEndedAt: 1,
        }) as unknown as CronCompletedPromptRun;
      const prepared = {
        cfgWithAgentDefaults: {},
        agentDir,
        agentId: "main",
        runSessionId: "run-session-1",
        runSessionKey: "agent:main:cron:job-1",
        currentRunSessionId: () => "run-session-1",
        operatorAuthority: { profileId: "alice" },
        cronSession: { sessionEntry: {} },
      } as unknown as PreparedCronRunContext;
      const seen = await captureAttribution(() =>
        recordCronRunUsage({
          prepared,
          runs: [completed(10), completed(20)],
          contextTokens: 1_000,
        }),
      );
      expect(seen).toEqual([
        { usageKey: "cron:run-session-1:0", profileId: "alice" },
        { usageKey: "cron:run-session-1:1", profileId: "alice" },
      ]);
    } finally {
      await fs.rm(agentDir, { recursive: true, force: true });
    }
  });
});
