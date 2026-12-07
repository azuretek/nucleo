// Effective tools: a dynamic model's prepared runtime is reused across sessions and reads.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCachedToolInventoryRuntimeModelAcquirer, testing } from "./tools-effective.js";

type Acquirer = Parameters<typeof createCachedToolInventoryRuntimeModelAcquirer>[0];
type Acquired = Awaited<ReturnType<Acquirer>>;
type Context = Parameters<Parameters<Acquired["run"]>[0]>[0];

const runtimeModel = {
  id: "dynamic-model",
  name: "Dynamic model",
  provider: "example",
  api: "openai-responses",
  baseUrl: "https://models.example.invalid/v1",
} as unknown as NonNullable<Context["runtimeModel"]>;

function fixture(context: Context = { modelApi: "openai-responses", runtimeModel }) {
  const dispose = vi.fn(async () => {});
  const acquire = vi.fn<Acquirer>(async () => ({
    run: (project) => project(context),
    [Symbol.asyncDispose]: dispose,
  }));
  const versions = { config: "runtime:1", registry: 1 };
  const cached = createCachedToolInventoryRuntimeModelAcquirer(acquire, {
    resolveRuntimeConfigCacheKey: () => versions.config,
    getActivePluginRegistryVersion: () => versions.registry,
  });
  return { acquire, dispose, versions, cached };
}

const params = {
  cfg: {},
  agentId: "main",
  agentDir: "/state/agents/main/agent",
  workspaceDir: "/state/workspace",
  modelProvider: "example",
  modelId: "dynamic-model",
};

beforeEach(() => testing.resetToolsEffectiveCacheForTest());
afterEach(() => testing.setToolsEffectiveNowForTest());

it("prepares a dynamic model's runtime once for repeated reads from any session", async () => {
  const { acquire, dispose, cached } = fixture();
  const first = await cached(params);
  expect(first.run((context) => context.runtimeModel)).toBe(runtimeModel);
  await first[Symbol.asyncDispose]();
  expect(dispose).toHaveBeenCalledTimes(1);

  const second = await cached({ ...params });
  expect(second.run((context) => context)).toEqual({ modelApi: "openai-responses", runtimeModel });
  await second[Symbol.asyncDispose]();
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(dispose).toHaveBeenCalledTimes(1);
});

it("prepares again when the config, plugin registry, agent or model changes", async () => {
  const { acquire, versions, cached } = fixture();
  await cached(params);
  versions.config = "runtime:2";
  await cached(params);
  versions.registry = 2;
  await cached(params);
  await cached({ ...params, agentId: "research", agentDir: "/state/agents/research/agent" });
  await cached({ ...params, modelId: "another-model" });
  expect(acquire).toHaveBeenCalledTimes(5);
  await cached({ ...params, modelId: "another-model" });
  expect(acquire).toHaveBeenCalledTimes(5);
});

it("keeps nothing when the runtime resolves no model", async () => {
  const { acquire, cached } = fixture({});
  await cached(params);
  await cached(params);
  expect(acquire).toHaveBeenCalledTimes(2);
});

it("prepares again after six hours", async () => {
  let now = 1_000;
  testing.setToolsEffectiveNowForTest(() => now);
  const { acquire, cached } = fixture();
  await cached(params);
  now += 6 * 60 * 60_000 - 1;
  await cached(params);
  expect(acquire).toHaveBeenCalledTimes(1);
  now += 1;
  await cached(params);
  expect(acquire).toHaveBeenCalledTimes(2);
});
