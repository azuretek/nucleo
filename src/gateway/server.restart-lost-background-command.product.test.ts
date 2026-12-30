import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import {
  getSubagentRunByRunId,
  resetSubagentRegistryForTests,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { GatewayClient } from "./client.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  createSubagentModelConfig,
  findSubagentSpawnReceipt,
  type SpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const rootPrompt = "Delegate the long check to a child and report its result.";
const childTask = "Child: start the long check in the background, then wait for it.";
const watchPrompt = "Start the long check in the background and tell me when it ends.";
const CHILD_TITLE = "child long check watcher";
const ROOT_TITLE = "root long check watcher";
const CHILD_DONE = "CHILD-REPORTED-LOST-6d2e";
const RESTART_NOTICE = "The Gateway restarted while you were working.";
const LOST_NOTE = "is no longer tracked after the restart";
const ROOT_LOST_NOTICE = "was stopped when the Gateway shut down";

type ResponsesItem = { type?: unknown; name?: unknown; call_id?: unknown; output?: unknown };

function inputItems(body: unknown): ResponsesItem[] {
  const input = (body as { input?: unknown }).input;
  return Array.isArray(input) ? (input as ResponsesItem[]) : [];
}

function calledTools(body: unknown): string[] {
  return inputItems(body).flatMap((item) =>
    item?.type === "function_call" && typeof item.name === "string" ? [item.name] : [],
  );
}

function promptStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(promptStrings);
  }
  return value && typeof value === "object" ? Object.values(value).flatMap(promptStrings) : [];
}

function toolOutput(body: unknown, name: string): string | undefined {
  const items = inputItems(body);
  const call = items.find((item) => item?.type === "function_call" && item.name === name);
  const output = items.find(
    (item) => item?.type === "function_call_output" && item.call_id === call?.call_id,
  )?.output;
  return output === undefined ? undefined : promptStrings(output).join("");
}

function textAfterToolOutput(body: unknown, name: string): string {
  const items = inputItems(body);
  const call = items.findLast((item) => item?.type === "function_call" && item.name === name);
  const outputIndex = items.findIndex(
    (item) => item?.type === "function_call_output" && item.call_id === call?.call_id,
  );
  return outputIndex < 0 ? "" : promptStrings(items.slice(outputIndex + 1)).join("\n");
}

// The watcher would exit only on a release file nobody writes, like a long CI wait.
function watcherCall(title: string) {
  return {
    command: nodeCommand(
      'const fs = require("node:fs");' +
        'const timer = setInterval(() => { if (fs.existsSync("never-released")) clearInterval(timer); }, 50);',
    ),
    title,
    yieldMs: 10,
    timeoutSeconds: 120,
  };
}

function execSessionId(output: string | undefined): string | undefined {
  return /Command still running \(session ([^,\s)]+)/.exec(output ?? "")?.[1];
}

async function startModelServer(options: { holdChildYield?: boolean } = {}) {
  const spawned = createDeferred<SpawnReceipt>();
  const childExecId = createDeferred<string>();
  const rootExecId = createDeferred<string>();
  const rootDone = createDeferred<string>();
  const childYieldHeld = createDeferred<void>();
  const childResumes: string[] = [];
  const rootSettlements: string[] = [];
  const rootLostNotices: string[] = [];
  const trace: string[] = [];
  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const raw = await readRequestText(request);
    const body = JSON.parse(raw) as unknown;
    const reply = (text: string, id: string) =>
      writeOpenAiResponsesText(response, { text, messageId: id, responseId: id + "_response" });
    const calls = calledTools(body);
    trace.push(
      (raw.includes(rootPrompt)
        ? "root"
        : raw.includes(watchPrompt)
          ? "watch"
          : raw.includes(childTask)
            ? "child"
            : "other") +
        " calls=" +
        calls.join(","),
    );
    if (raw.includes(watchPrompt)) {
      // A parent that armed a watcher and ended its turn without yielding.
      if (!calls.includes("exec")) {
        writeToolCall(response, "exec", watcherCall(ROOT_TITLE));
        return;
      }
      const id = execSessionId(toolOutput(body, "exec"));
      if (id) {
        rootExecId.resolve(id);
      }
      const after = textAfterToolOutput(body, "exec");
      if (after.includes(ROOT_LOST_NOTICE)) {
        rootLostNotices.push(after);
        reply("The long check was lost in the restart; I will rerun it.", "watch_lost");
        return;
      }
      reply("The long check is running; I will report when it ends.", "watch_armed");
      return;
    }
    if (raw.includes(rootPrompt)) {
      if (!calls.includes("sessions_spawn")) {
        writeToolCall(response, "sessions_spawn", { task: childTask, context: "isolated" });
        return;
      }
      if (!calls.includes("sessions_yield")) {
        const receipt = findSubagentSpawnReceipt(toolOutput(body, "sessions_spawn"));
        if (!receipt) {
          throw new Error("Requester did not receive its child spawn receipt");
        }
        spawned.resolve(receipt);
        writeToolCall(response, "sessions_yield", {});
        return;
      }
      const settlement = textAfterToolOutput(body, "sessions_yield");
      if (settlement) {
        rootSettlements.push(settlement);
        if (settlement.includes(CHILD_DONE)) {
          rootDone.resolve(settlement);
        }
        reply("NO_REPLY", "root_settle_" + rootSettlements.length);
        return;
      }
      reply("Waiting for the child.", "root_waiting");
      return;
    }
    if (raw.includes(childTask)) {
      if (!calls.includes("exec")) {
        writeToolCall(response, "exec", watcherCall(CHILD_TITLE));
        return;
      }
      const id = execSessionId(toolOutput(body, "exec"));
      if (id) {
        childExecId.resolve(id);
      }
      const afterExec = textAfterToolOutput(body, "exec");
      if (afterExec.includes(RESTART_NOTICE)) {
        childResumes.push(afterExec);
        reply(CHILD_DONE, "child_reported_lost");
        return;
      }
      if (!calls.includes("sessions_yield")) {
        if (options.holdChildYield) {
          const aborted = once(response, "close");
          childYieldHeld.resolve();
          await aborted;
          return;
        }
        writeToolCall(response, "sessions_yield", {});
        return;
      }
      reply("NO_REPLY", "child_waiting");
      return;
    }
    reply("NO_REPLY", "fallback");
  }
  const server = await startOpenAiResponsesModelServer({
    modelId: "restart-lost-command",
    bindError: "Expected restart lost command model server address",
    onRequest: async (request, response) => {
      try {
        await handleRequest(request, response);
      } catch (error) {
        response.destroy(error instanceof Error ? error : undefined);
      }
    },
  });
  return {
    url: server.baseUrl + "/v1",
    spawned: spawned.promise,
    childExecId: childExecId.promise,
    rootExecId: rootExecId.promise,
    rootDone: rootDone.promise,
    childYieldHeld: childYieldHeld.promise,
    childResumes,
    rootSettlements,
    rootLostNotices,
    trace,
    close: server.close,
  };
}

async function within<T>(promise: Promise<T>, ms: number, describe: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(describe())), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function withRestartableGateway(
  model: Awaited<ReturnType<typeof startModelServer>>,
  run: (gateway: {
    client: () => GatewayClient;
    restart: () => Promise<void>;
    workspaceDir: string;
  }) => Promise<void>,
) {
  const state = await createOpenClawTestState({ label: "restart-lost-command" });
  const base = createSubagentModelConfig(state.workspaceDir, {
    baseUrl: model.url,
    modelId: "restart-lost-command",
    name: "Restart lost command",
    runtime: true,
  });
  const startup = {
    cfg: {
      ...base,
      plugins: { slots: { memory: "none" } },
      tools: {
        ...base.tools,
        exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
      },
      gateway: { controlUi: { enabled: false } },
    },
    configPath: state.configPath,
    token: "restart-lost-command-token",
  };
  let gateway = await startGatewayWithClient(startup);
  try {
    await gateway.server.startupSettled;
    await run({
      client: () => gateway.client,
      workspaceDir: state.workspaceDir,
      restart: async () => {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "restart lost command proof restart" });
        // The run loop's in-process restart starts a new lifecycle generation.
        const [lifecycleRuntime, { prepareGatewayRestartIteration }] = await Promise.all([
          import("../cli/gateway-cli/lifecycle.runtime.js"),
          import("../cli/gateway-cli/run-loop-startup.js"),
        ]);
        await prepareGatewayRestartIteration(lifecycleRuntime, { warn: console.warn }, () => true);
        gateway = await startGatewayWithClient(startup);
        await gateway.server.startupSettled;
      },
    });
  } finally {
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: "restart lost command proof complete" });
    await model.close();
    await state.cleanup();
  }
}

function waitForRun(client: GatewayClient, runId: string) {
  return client.request("agent.wait", { runId, timeoutMs: 30_000 }, { timeoutMs: 35_000 });
}

function expectFramedLostCommand(text: string, id: string, title: string) {
  // The id and title arrive as framed data, never as loose instructions.
  const frame =
    /<<<EXTERNAL_UNTRUSTED_CONTENT id="[^"]+">>>([\s\S]*?)<<<END_EXTERNAL_UNTRUSTED_CONTENT/.exec(
      text,
    )?.[1];
  expect(frame, text).toBeDefined();
  expect(frame).toContain("session " + id);
  expect(frame).toContain(title);
}

afterEach(() => resetSubagentRegistryForTests({ persist: false }));

it(
  "resumes a subagent whose background watcher the restart lost, naming the lost command, once",
  { timeout: 150_000 },
  async () => {
    const model = await startModelServer();
    await withRestartableGateway(model, async (gateway) => {
      const accepted = await gateway.client().request<{ runId: string }>("chat.send", {
        sessionKey: "main",
        message: rootPrompt,
        idempotencyKey: "restart-lost-child-" + randomUUID(),
        deliver: false,
      });
      expect(await waitForRun(gateway.client(), accepted.runId)).toMatchObject({ status: "ok" });
      const child = await within(model.spawned, 30_000, () => "parent never spawned the child");
      const execId = await within(
        model.childExecId,
        30_000,
        () => "child never started its watcher: " + JSON.stringify(model.trace),
      );
      const isPaused = () => {
        const row = getSubagentRunByRunId(child.runId);
        return row?.pauseReason === "sessions_yield" && row.execution.outcome === undefined;
      };
      await expect.poll(isPaused, { timeout: 30_000 }).toBe(true);
      expect(model.childResumes).toEqual([]);

      await gateway.restart();

      // No person acts: the restart alone resumes the child, which hears its command is gone.
      const settlement = await within(
        model.rootDone,
        60_000,
        () =>
          "parent never heard from the child after the restart: " +
          JSON.stringify({ trace: model.trace, childResumes: model.childResumes }),
      );
      expect(settlement).toContain(CHILD_DONE);
      expect(model.childResumes).toHaveLength(1);
      const resume = model.childResumes[0]!;
      expect(resume).toContain(LOST_NOTE);
      expect(resume).toContain("output is unavailable");
      expectFramedLostCommand(resume, execId, CHILD_TITLE);
      // Never resumed twice for the same wait.
      await delay(2_000);
      expect(model.childResumes).toHaveLength(1);
      expect(model.rootSettlements.filter((text) => text.includes(CHILD_DONE))).toHaveLength(1);
    });
  },
);

it(
  "names the lost command to a subagent whose turn the restart interrupted, once",
  { timeout: 150_000 },
  async () => {
    const model = await startModelServer({ holdChildYield: true });
    await withRestartableGateway(model, async (gateway) => {
      const accepted = await gateway.client().request<{ runId: string }>("chat.send", {
        sessionKey: "main",
        message: rootPrompt,
        idempotencyKey: "restart-interrupted-child-" + randomUUID(),
        deliver: false,
      });
      expect(await waitForRun(gateway.client(), accepted.runId)).toMatchObject({ status: "ok" });
      const execId = await within(
        model.childExecId,
        30_000,
        () => "child never started its watcher: " + JSON.stringify(model.trace),
      );
      await within(
        model.childYieldHeld,
        30_000,
        () => "child never returned to the model with its watcher: " + JSON.stringify(model.trace),
      );

      await gateway.restart();

      const settlement = await within(
        model.rootDone,
        60_000,
        () =>
          "parent never heard from the child after the restart: " +
          JSON.stringify({ trace: model.trace, childResumes: model.childResumes }),
      );
      expect(settlement).toContain(CHILD_DONE);
      expect(model.childResumes).toHaveLength(1);
      const resume = model.childResumes[0]!;
      expect(resume).toContain(LOST_NOTE);
      expect(resume).toContain("output is unavailable");
      expectFramedLostCommand(resume, execId, CHILD_TITLE);
      expect(model.rootSettlements.filter((text) => text.includes(CHILD_DONE))).toHaveLength(1);
    });
  },
);

it(
  "wakes a parent whose background watcher the restart lost, naming the lost command, once",
  { timeout: 150_000 },
  async () => {
    const model = await startModelServer();
    await withRestartableGateway(model, async (gateway) => {
      const accepted = await gateway.client().request<{ runId: string }>("chat.send", {
        sessionKey: "main",
        message: watchPrompt,
        idempotencyKey: "restart-lost-root-" + randomUUID(),
        deliver: false,
      });
      expect(await waitForRun(gateway.client(), accepted.runId)).toMatchObject({ status: "ok" });
      const execId = await within(
        model.rootExecId,
        30_000,
        () => "parent never started its watcher: " + JSON.stringify(model.trace),
      );
      expect(model.rootLostNotices).toEqual([]);

      await gateway.restart();

      await expect
        .poll(() => model.rootLostNotices.length, { timeout: 60_000 })
        .toBe(1)
        .catch((error: unknown) => {
          throw new Error(
            "parent never woke with the lost command: " + JSON.stringify(model.trace),
            {
              cause: error,
            },
          );
        });
      const notice = model.rootLostNotices[0]!;
      expect(notice).toContain("session " + execId);
      expectFramedLostCommand(notice, execId, ROOT_TITLE);
      await delay(2_000);
      expect(model.rootLostNotices).toHaveLength(1);
    });
  },
);
