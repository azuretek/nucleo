import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerModelLadder } from "./index.js";
import { PROBE_INTERVAL_MS } from "./src/ladder.js";

const TOP = "anthropic/claude-opus-5-5";
const NEXT = "openai/gpt-6.1-sol";

type Service = Parameters<OpenClawPluginApi["registerService"]>[0];
type Complete = OpenClawPluginApi["runtime"]["llm"]["complete"];
type Outcome = { stopReason: string; failoverReason?: string } | Error;

function lifecycleError(): Error {
  return Object.assign(new Error("plugin runtime is reloading"), { code: "LLM_RUNTIME_LIFECYCLE" });
}

function setup(answers: Record<string, Outcome>) {
  const services: Service[] = [];
  const hooks: Array<(event: unknown, ctx: Record<string, unknown>) => unknown> = [];
  const complete = vi.fn(async ({ model }: { model?: string }) => {
    const answer = answers[model ?? ""] ?? { stopReason: "stop" };
    if (answer instanceof Error) {
      throw answer;
    }
    return { text: "", provider: "", model: model ?? "", agentId: "main", usage: {}, ...answer };
  });
  const configWrites = new Proxy(
    {},
    {
      get(_target, key) {
        throw new Error(`model ladder touched runtime.config.${String(key)}`);
      },
    },
  );
  const api = createTestPluginApi({
    id: "model-ladder",
    pluginConfig: { enabled: true, rungs: [TOP, NEXT], sessionFailover: [] },
    runtime: {
      llm: { complete: complete as unknown as Complete },
      config: configWrites,
    } as unknown as OpenClawPluginApi["runtime"],
    registerService: (service) => services.push(service),
    on: ((name: string, handler: (event: unknown, ctx: Record<string, unknown>) => unknown) => {
      if (name === "before_model_resolve") {
        hooks.push(handler);
      }
    }) as OpenClawPluginApi["on"],
  });
  registerModelLadder(api);
  const scheduler = createTestPluginServiceScheduler();
  const health = { reportFailure: vi.fn(), clearFailure: vi.fn() };
  const ctx = {
    config: { agents: { defaults: { model: { primary: TOP } } } },
    stateDir: "/tmp/model-ladder-test",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    serviceHealth: health,
    scheduler,
  };
  const service = services[0]!;
  const resolve = (model: string) => {
    const slash = model.indexOf("/");
    return hooks[0]!(
      { prompt: "hello" },
      { modelProviderId: model.slice(0, slash), modelId: model.slice(slash + 1) },
    );
  };
  return {
    answers,
    complete,
    health,
    resolve,
    start: () => service.start(ctx as never),
    stop: () => service.stop?.(ctx as never),
  };
}

describe("model ladder service", () => {
  beforeEach(() => {
    // The service scheduler reads due times from Date and performance.
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("registers nothing unless enabled", () => {
    const services: Service[] = [];
    const on = vi.fn();
    registerModelLadder(
      createTestPluginApi({
        pluginConfig: { rungs: [TOP] },
        registerService: (service) => services.push(service),
        on: on as unknown as OpenClawPluginApi["on"],
      }),
    );
    expect(services).toHaveLength(0);
    expect(on).not.toHaveBeenCalled();
  });

  it("steps down on a refusal and back up when the top rung serves, without touching config", async () => {
    const ladder = setup({ [TOP]: { stopReason: "error", failoverReason: "rate_limit" } });
    await ladder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(ladder.resolve(TOP)).toEqual({
      providerOverride: "openai",
      modelOverride: "gpt-6.1-sol",
      fallbacksOverride: [],
    });
    expect(ladder.complete).toHaveBeenCalledWith(
      expect.objectContaining({ model: TOP, maxTokens: 1, purpose: "model-ladder probe" }),
    );

    ladder.answers[TOP] = { stopReason: "stop" };
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    expect(ladder.resolve(TOP)).toBeUndefined();
    expect(ladder.health.reportFailure).not.toHaveBeenCalled();
    await ladder.stop();
  });

  it("makes no decision when the gateway cannot make the call", async () => {
    const ladder = setup({ [TOP]: { stopReason: "error", failoverReason: "rate_limit" } });
    await ladder.start();
    await vi.advanceTimersByTimeAsync(0);
    const decided = ladder.resolve(TOP);

    ladder.answers[TOP] = lifecycleError();
    ladder.answers[NEXT] = lifecycleError();
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    expect(ladder.resolve(TOP)).toEqual(decided);
    await ladder.stop();
  });

  it("routes nothing once the service stops", async () => {
    const ladder = setup({ [TOP]: { stopReason: "error", failoverReason: "rate_limit" } });
    await ladder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(ladder.resolve(TOP)).toBeDefined();
    await ladder.stop();
    expect(ladder.resolve(TOP)).toBeUndefined();
  });

  it("reports when no rung can serve", async () => {
    const ladder = setup({
      [TOP]: { stopReason: "error", failoverReason: "billing" },
      [NEXT]: { stopReason: "error", failoverReason: "rate_limit" },
    });
    await ladder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(ladder.resolve(TOP)).toBeUndefined();
    expect(ladder.health.reportFailure).toHaveBeenCalledWith(
      new Error("model ladder: no rung can serve"),
    );
    await ladder.stop();
  });
});
