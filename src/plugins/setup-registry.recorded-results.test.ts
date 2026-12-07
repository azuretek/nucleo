// A setup pass records the inputs it read and its answer, and a later pass over the same config,
// environment and plugin files reuses the answer instead of loading every setup entry again.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "./test-helpers/fs-fixtures.js";
import {
  getRegistryJitiMocks,
  resetRegistryJitiMocks,
} from "./test-helpers/registry-jiti-mocks.js";

// Registry tests script exports at module binding; real setup ownership stays active.
vi.mock("./plugin-instance-module-loader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plugin-instance-module-loader.js")>();
  const { getCachedPluginModuleLoader } = await import("./plugin-module-loader-cache.js");
  return {
    ...actual,
    bindPluginInstanceModuleLoader: (
      params: Parameters<typeof actual.bindPluginInstanceModuleLoader>[0],
    ) =>
      params.instance.bindModuleLoader(
        getCachedPluginModuleLoader({
          modulePath: params.source,
          importerUrl: import.meta.url,
          tryNative: false,
          createLoader: getRegistryJitiMocks().createJiti,
        }),
      ),
  };
});

const tempDirs: string[] = [];
const mocks = getRegistryJitiMocks();

type SetupApi = Pick<
  import("./types.js").OpenClawPluginApi,
  "registerConfigMigration" | "registerAutoEnableProbe"
>;

let runPluginSetupConfigMigrations: typeof import("./setup-registry.js").runPluginSetupConfigMigrations;
let resolvePluginSetupAutoEnableReasons: typeof import("./setup-registry.js").resolvePluginSetupAutoEnableReasons;
let clearPluginSetupRegistryCache: typeof import("./setup-registry.test-fixtures.js").clearPluginSetupRegistryCache;
let markerFile: typeof import("./plugin-setup-results.js").PLUGIN_SETUP_RESULTS_FILE;

beforeAll(async () => {
  resetRegistryJitiMocks();
  vi.resetModules();
  ({ runPluginSetupConfigMigrations, resolvePluginSetupAutoEnableReasons } =
    await import("./setup-registry.js"));
  ({ clearPluginSetupRegistryCache } = await import("./setup-registry.test-fixtures.js"));
  ({ PLUGIN_SETUP_RESULTS_FILE: markerFile } = await import("./plugin-setup-results.js"));
});

let stateDir: string;
let pluginRoot: string;
let changes: string[];
let probeReasons: string[];

const config = {
  plugins: { entries: { "chat-relay": { config: { mode: "fast" } } } },
} as unknown as OpenClawConfig;

function mockInstalledPlugin(origin = "global") {
  pluginRoot = makeTrackedTempDir("openclaw-setup-noop-plugin", tempDirs);
  fs.writeFileSync(path.join(pluginRoot, "setup-api.js"), "export default {};\n");
  fs.writeFileSync(path.join(pluginRoot, "openclaw.plugin.json"), '{"id":"chat-relay"}\n');
  mocks.loadPluginManifestRegistry.mockReturnValue({
    plugins: [
      {
        id: "chat-relay",
        origin,
        rootDir: pluginRoot,
        manifestPath: path.join(pluginRoot, "openclaw.plugin.json"),
      },
    ],
    diagnostics: [],
  });
  mocks.createJiti.mockImplementation(() => () => ({
    default: {
      register(api: SetupApi) {
        api.registerConfigMigration((next) => ({ config: next, changes: [...changes] }));
        api.registerAutoEnableProbe(() => [...probeReasons]);
      },
    },
  }));
}

function migrate() {
  // Each Doctor run is a new process: nothing loaded by an earlier pass survives in memory.
  clearPluginSetupRegistryCache();
  return runPluginSetupConfigMigrations({ config });
}

beforeEach(() => {
  resetRegistryJitiMocks();
  stateDir = makeTrackedTempDir("openclaw-setup-noop-state", tempDirs);
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_PLUGIN_SETUP_RESULTS", "1");
  changes = [];
  probeReasons = [];
});

afterEach(() => {
  clearPluginSetupRegistryCache();
  vi.unstubAllEnvs();
  cleanupTrackedTempDirs(tempDirs);
});

describe("recorded no-op plugin setup migrations", () => {
  it("skips loading setup entries when the same config and plugin files already migrated nothing", () => {
    mockInstalledPlugin();
    expect(migrate()).toEqual({ config, changes: [] });
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(stateDir, markerFile))).toBe(true);

    mocks.createJiti.mockClear();
    expect(migrate()).toEqual({ config, changes: [] });
    expect(mocks.createJiti).not.toHaveBeenCalled();
  });

  it("loads setup entries again after a plugin file changes", () => {
    mockInstalledPlugin();
    migrate();
    fs.writeFileSync(path.join(pluginRoot, "setup-api.js"), "export default { edited: true };\n");
    mocks.createJiti.mockClear();
    migrate();
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
  });

  it("loads setup entries again after a file is added under the plugin root", () => {
    mockInstalledPlugin();
    migrate();
    fs.mkdirSync(path.join(pluginRoot, "dist"));
    fs.writeFileSync(path.join(pluginRoot, "dist", "migrations.js"), "export {};\n");
    mocks.createJiti.mockClear();
    migrate();
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
  });

  it("loads setup entries again when the config changes", () => {
    mockInstalledPlugin();
    migrate();
    mocks.createJiti.mockClear();
    clearPluginSetupRegistryCache();
    runPluginSetupConfigMigrations({
      config: {
        plugins: { entries: { "chat-relay": { config: { mode: "slow" } } } },
      } as unknown as OpenClawConfig,
    });
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
  });

  it("records nothing for a pass that migrated something", () => {
    mockInstalledPlugin();
    changes = ["Moved chat-relay.mode."];
    expect(migrate().changes).toEqual(["Moved chat-relay.mode."]);
    expect(fs.existsSync(path.join(stateDir, markerFile))).toBe(false);
    mocks.createJiti.mockClear();
    migrate();
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
  });

  it("records nothing when a setup entry failed to load", () => {
    mockInstalledPlugin();
    mocks.createJiti.mockImplementation(() => () => {
      throw new Error("setup entry is broken");
    });
    migrate();
    expect(fs.existsSync(path.join(stateDir, markerFile))).toBe(false);
  });

  it("never skips a plugin loaded from a workspace, which is edited in place", () => {
    mockInstalledPlugin("workspace");
    migrate();
    mocks.createJiti.mockClear();
    migrate();
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
  });

  it("loads setup entries on every pass when switched off", () => {
    mockInstalledPlugin();
    vi.stubEnv("OPENCLAW_PLUGIN_SETUP_RESULTS", "0");
    migrate();
    mocks.createJiti.mockClear();
    migrate();
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(stateDir, markerFile))).toBe(false);
  });

  it("loads setup entries again when the environment changes", () => {
    mockInstalledPlugin();
    migrate();
    vi.stubEnv("CHAT_RELAY_TOKEN", "rotated");
    mocks.createJiti.mockClear();
    migrate();
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
  });
});

describe("recorded plugin setup auto-enable reasons", () => {
  function autoEnable() {
    clearPluginSetupRegistryCache();
    return resolvePluginSetupAutoEnableReasons({ config, pluginIds: ["chat-relay"] });
  }

  it("returns the recorded reasons without loading setup entries", () => {
    mockInstalledPlugin();
    probeReasons = ["chat relay token configured"];
    const first = autoEnable();
    expect(first).toEqual([{ pluginId: "chat-relay", reason: "chat relay token configured" }]);
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);

    mocks.createJiti.mockClear();
    expect(autoEnable()).toEqual(first);
    expect(mocks.createJiti).not.toHaveBeenCalled();
  });

  it("records an empty answer as an answer", () => {
    mockInstalledPlugin();
    expect(autoEnable()).toEqual([]);
    mocks.createJiti.mockClear();
    expect(autoEnable()).toEqual([]);
    expect(mocks.createJiti).not.toHaveBeenCalled();
  });

  it("asks the probes again after a plugin file changes", () => {
    mockInstalledPlugin();
    autoEnable();
    fs.writeFileSync(path.join(pluginRoot, "setup-api.js"), "export default { edited: true };\n");
    probeReasons = ["chat relay enabled by edit"];
    mocks.createJiti.mockClear();
    expect(autoEnable()).toEqual([
      { pluginId: "chat-relay", reason: "chat relay enabled by edit" },
    ]);
    expect(mocks.createJiti).toHaveBeenCalledTimes(1);
  });
});
