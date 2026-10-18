// Covers the startup update check reading a distribution's own GitHub releases instead of npm.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { UpdateCheckResult } from "./update-check.js";
import {
  closeUpdateFixtureDatabases,
  resetUpdateFixtureModules,
} from "./update-fixture.test-support.js";
import { idleActiveWorkInspectors } from "./update-startup-suite.test-support.js";

const {
  checkTelemetryUpdateMock: telemetry,
  getRuntimeConfigMock: runtimeConfig,
  versionMock,
} = await vi.hoisted(() => import("./update-startup.test-support.js"));

const RELEASES = [
  {
    tag_name: "v0.0.1-dev.104.cccccccccc",
    html_url: "https://github.com/azuretek/nucleo/releases/tag/v0.0.1-dev.104.cccccccccc",
    draft: false,
    prerelease: true,
  },
  {
    tag_name: "v0.0.1-dev.103.2b17edcb88",
    html_url: "https://github.com/azuretek/nucleo/releases/tag/v0.0.1-dev.103.2b17edcb88",
    draft: false,
    prerelease: true,
  },
];

describe("update-startup with GitHub releases as the update source", () => {
  let testState: OpenClawTestState;
  let scheduler: ReturnType<
    (typeof import("../test-utils/gateway-scheduler-clock.js"))["createTestGatewayScheduler"]
  >;
  let readConfigMachineState: (typeof import("../state/config-machine-state.js"))["readConfigMachineState"];
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(RELEASES), { status: 200 }));

  beforeEach(async () => {
    await resetUpdateFixtureModules();
    versionMock.value = "0.0.1-dev.103";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T10:00:00Z"));
    const { createTestGatewayScheduler } = await import("../test-utils/gateway-scheduler-clock.js");
    const { createOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
    ({ readConfigMachineState } = await import("../state/config-machine-state.js"));
    scheduler = createTestGatewayScheduler("fake-timers");
    testState = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-update-github-releases-",
      env: {
        OPENCLAW_UPDATE_GITHUB_REPO: "azuretek/nucleo",
        OPENCLAW_NO_AUTO_UPDATE: undefined,
        OPENCLAW_SUPERVISOR_MODE: undefined,
        NODE_ENV: "test",
        VITEST: undefined,
      },
    });
    runtimeConfig.mockReset().mockReturnValue({});
    telemetry.mockReset().mockResolvedValue({ version: "2026.10.4" });
    const { resolveOpenClawPackageRoot } = await import("./openclaw-root.js");
    const { checkUpdateStatus, resolveNpmChannelTag } = await import("./update-check.js");
    vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue("/opt/openclaw");
    vi.mocked(checkUpdateStatus).mockResolvedValue({
      root: "/opt/openclaw",
      installKind: "package",
      packageManager: "npm",
    } satisfies UpdateCheckResult);
    vi.mocked(resolveNpmChannelTag)
      .mockReset()
      .mockResolvedValue({ tag: "latest", version: "2026.10.4" });
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    const { createGatewayUpdateLifecycle } = await import("./update-check-lifecycle.js");
    createGatewayUpdateLifecycle(scheduler);
  });

  afterEach(async () => {
    await scheduler.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await closeUpdateFixtureDatabases();
    vi.restoreAllMocks();
    await testState.cleanup();
  });

  afterAll(closeUpdateFixtureDatabases);

  async function runCheck(cfg: Record<string, unknown>) {
    const { runGatewayUpdateCheck } = await import("./update-startup.js");
    const { resolveNpmChannelTag } = await import("./update-check.js");
    const autoRun = await import("./update-startup-auto-run.js");
    const runAutoUpdate = vi.spyOn(autoRun, "runAutoUpdateCommand");
    const log = { info: vi.fn() };
    await runGatewayUpdateCheck({
      getConfig: () => cfg,
      log,
      isNixMode: false,
      allowInTests: true,
      activeWorkInspectors: idleActiveWorkInspectors(),
    });
    return { log, runAutoUpdate, resolveNpmChannelTag: vi.mocked(resolveNpmChannelTag) };
  }

  it("names the newer release, never the upstream npm version", async () => {
    const { log, resolveNpmChannelTag } = await runCheck({ update: { channel: "stable" } });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/azuretek/nucleo/releases?per_page=30",
      expect.anything(),
    );
    expect(log.info).toHaveBeenCalledWith(
      "update available (latest): v0.0.1-dev.104 (current v0.0.1-dev.103). Release: https://github.com/azuretek/nucleo/releases/tag/v0.0.1-dev.104.cccccccccc",
    );
    const notices = log.info.mock.calls.map((call) => String(call[0]));
    expect(notices.some((line) => line.includes("2026.10.4"))).toBe(false);
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
    expect(
      readConfigMachineState<{ lastAvailableVersion?: string }>("update.checkState")
        ?.lastAvailableVersion,
    ).toBe("0.0.1-dev.104");
  });

  it("stays quiet when the running build is the newest release", async () => {
    versionMock.value = "0.0.1-dev.104";
    const { log } = await runCheck({ update: { channel: "stable" } });
    const notices = log.info.mock.calls.map((call) => String(call[0]));
    expect(notices.some((line) => line.startsWith("update available"))).toBe(false);
  });

  it("never hands a release to the package auto-updater", async () => {
    const { log, runAutoUpdate } = await runCheck({
      update: { channel: "stable", auto: { enabled: true } },
    });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(runAutoUpdate).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "auto-update skipped: updates are releases of azuretek/nucleo",
      { version: "0.0.1-dev.104", tag: "latest" },
    );
  });
});
