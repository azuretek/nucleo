import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerSecretsCli } from "./secrets-cli.js";

const value = "synthetic-cli-put-value";

const mocks = await vi.hoisted(async () => {
  const { createCliRuntimeMock } = await import("./test-runtime-mock.js");
  return {
    ...createCliRuntimeMock(vi),
    owner: vi.fn(),
    write: vi.fn(async (_params: unknown) => "secret"),
    input: vi.fn(async () => "synthetic-cli-put-value"),
  };
});

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.defaultRuntime,
}));
vi.mock("./one-shot-exit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./one-shot-exit.js")>()),
  exitCliAfterOutput: (runtime: typeof mocks.defaultRuntime, exitCode: number) =>
    runtime.exit(exitCode),
}));
vi.mock("./secrets-store-input.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./secrets-store-input.js")>()),
  readSecretStoreInput: mocks.input,
}));
vi.mock("../secrets/store/secret-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../secrets/store/secret-store.js")>()),
  writeSecretStoreEntry: (params: unknown) => mocks.write(params),
}));
// mock-isolation: The offline branch runs the provider write; owner routing has its own boundary suite.
vi.mock("./local-state-owner.js", () => ({
  runWithLocalStateOwner: async (params: {
    runLocal: (scope: Record<string, unknown>) => Promise<unknown>;
  }) => {
    mocks.owner(params);
    return params.runLocal({
      env: process.env,
      config: {},
      signal: new AbortController().signal,
      assertCurrent() {},
    });
  },
}));

function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerSecretsCli(program);
  return program.parseAsync(["secrets", "put", ...args], { from: "user" });
}

beforeEach(() => {
  mocks.runtimeLogs.length = 0;
  mocks.runtimeErrors.length = 0;
  mocks.owner.mockClear();
  mocks.write.mockClear();
  mocks.input.mockClear();
  for (const mock of Object.values(mocks.defaultRuntime)) {
    mock.mockClear();
  }
});

describe("secrets put CLI", () => {
  it("reads the value from standard input and writes it through the named provider", async () => {
    await run("--provider", "default", "CUATE_TOKEN");
    expect(mocks.input).toHaveBeenCalledOnce();
    expect(mocks.owner).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "secrets.put",
        params: { provider: "default", id: "CUATE_TOKEN", value },
      }),
    );
    expect(mocks.write).toHaveBeenCalledWith(
      expect.objectContaining({ name: "CUATE_TOKEN", value, kind: "secret" }),
    );
    expect(mocks.runtimeLogs.join("\n")).toContain("CUATE_TOKEN");
    expect(JSON.stringify([mocks.runtimeLogs, mocks.runtimeErrors])).not.toContain(value);
  });

  it("has no option that takes the value on the command line", async () => {
    await expect(run("--provider", "default", "CUATE_TOKEN", "--value", value)).rejects.toThrow();
    expect(mocks.owner).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("requires a provider alias", async () => {
    await expect(run("CUATE_TOKEN")).rejects.toThrow();
    expect(mocks.input).not.toHaveBeenCalled();
  });

  it("exits 2 with the reason when the provider cannot be written", async () => {
    await expect(run("--provider", "vars", "CUATE_TOKEN")).rejects.toThrow("__exit__:2");
    expect(mocks.defaultRuntime.exit).toHaveBeenCalledWith(2);
    expect(mocks.runtimeErrors.join("\n")).toMatch(/not configured/u);
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
