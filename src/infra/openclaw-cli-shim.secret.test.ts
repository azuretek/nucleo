import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvePreparedExecEnvironment } from "../agents/bash-tools.exec-request-preparation.js";
import { createExecTool } from "../agents/bash-tools.js";
import { resolveExecToolConfig } from "../agents/lazy-exec-tool.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
import * as cliInvocation from "./openclaw-cli-invocation.js";
import { clearGatewayAgentCliShim, prepareGatewayAgentCliShim } from "./openclaw-cli-shim.js";

const TOKEN = "synthetic-launcher-token-7f3a";
const PASSWORD = "synthetic-launcher-password-91c2";

afterEach(() => {
  vi.restoreAllMocks();
  clearGatewayAgentCliShim();
});

function gatewayEnv(stateDir: string) {
  return {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: undefined,
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_GATEWAY_TOKEN: TOKEN,
    OPENCLAW_GATEWAY_PASSWORD: PASSWORD,
    OPENCLAW_GATEWAY_PORT: "18811",
    OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
  };
}

describe.skipIf(process.platform === "win32")("Gateway agent CLI launcher secrets", () => {
  it("writes no Gateway secret into the launcher on disk", () =>
    withTempDir("openclaw-agent-cli-secret-", async (root) => {
      const stateDir = path.join(root, "state");
      vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
        command: "/bin/sh",
        args: ["-c", "true", "openclaw"],
        cwd: root,
      });
      await withEnvAsync(gatewayEnv(stateDir), prepareGatewayAgentCliShim);

      const binDir = path.join(stateDir, "tmp", "agent-cli");
      const launcher = path.join(binDir, "openclaw");
      const content = await fs.readFile(launcher, "utf8");
      expect(content).not.toContain(TOKEN);
      expect(content).not.toContain(PASSWORD);
      expect(content).toContain("18811");
      expect((await fs.stat(launcher)).mode & 0o777).toBe(0o500);
      expect((await fs.stat(binDir)).mode & 0o777).toBe(0o700);
    }));

  it("grants the secret when the launcher runs, only on the Gateway's own state", () =>
    withTempDir("openclaw-agent-cli-secret-run-", async (root) => {
      const stateDir = path.join(root, "state");
      const probe =
        'printf "%s,%s,%s;" "${OPENCLAW_GATEWAY_TOKEN-}" "${OPENCLAW_GATEWAY_PASSWORD-}" "${OPENCLAW_AGENT_CLI_GATEWAY_TOKEN:+carrier}"';
      vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
        command: "/bin/sh",
        args: ["-c", probe, "openclaw"],
        cwd: root,
      });
      const shellProbe = 'printf "%s;" "${OPENCLAW_GATEWAY_TOKEN-}"';
      const output = await withEnvAsync(gatewayEnv(stateDir), async () => {
        await prepareGatewayAgentCliShim();
        const tool = createExecTool({
          ...resolveExecToolConfig({ cfg: {} }),
          host: "gateway",
          security: "full",
          ask: "off",
          cwd: root,
          notifyOnExit: false,
        });
        const result = await tool.execute("gateway-secret-probe", {
          command: `${shellProbe}; openclaw; OPENCLAW_STATE_DIR=${quoteCliArg(path.join(root, "scratch"))} openclaw; OPENCLAW_GATEWAY_TOKEN=chosen openclaw`,
          yieldMs: 120_000,
        });
        return result.content.find((entry) => entry.type === "text")?.text?.trim() ?? "";
      });
      // Shell, own state, scratch state, then a token the caller chose.
      expect(output).toBe(`;${TOKEN},${PASSWORD},;,,;chosen,${PASSWORD},;`);
    }));

  it("sends the secret carrier to no host but the Gateway's own", () =>
    withTempDir("openclaw-agent-cli-secret-node-", async (root) => {
      const stateDir = path.join(root, "state");
      await withEnvAsync(gatewayEnv(stateDir), async () => {
        await prepareGatewayAgentCliShim();
        const prepare = (host: "gateway" | "node") =>
          resolvePreparedExecEnvironment({
            execParams: { command: "openclaw status" },
            host,
            defaultPathPrepend: [],
            warnings: [],
          });
        const node = prepare("node");
        expect(Object.values(node.env)).not.toContain(TOKEN);
        expect(Object.values(node.requestedEnv ?? {})).not.toContain(TOKEN);
        const gateway = prepare("gateway");
        expect(gateway.env.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
        expect(gateway.env.OPENCLAW_AGENT_CLI_GATEWAY_TOKEN).toBe(TOKEN);
        expect(Object.values(gateway.requestedEnv ?? {})).not.toContain(TOKEN);
        expect(gateway.hostAddedEnvKeys ?? []).not.toContain("OPENCLAW_AGENT_CLI_GATEWAY_TOKEN");
      });
    }));
});

it("writes no Gateway secret into the Windows launcher on disk", () =>
  withTempDir("openclaw-agent-cli-secret-win-", async (root) => {
    vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\OpenClaw\\dist\\index.js"],
      cwd: "C:\\OpenClaw",
    });
    await withMockedWindowsPlatform(() =>
      withEnvAsync(gatewayEnv(root), prepareGatewayAgentCliShim),
    );
    const content = await fs.readFile(path.join(root, "tmp", "agent-cli", "openclaw.cmd"), "utf8");
    expect(content).not.toContain(TOKEN);
    expect(content).not.toContain(PASSWORD);
    expect(content).toContain('set "OPENCLAW_GATEWAY_TOKEN=!OPENCLAW_AGENT_CLI_GATEWAY_TOKEN!"');
    expect(content).toContain('set "OPENCLAW_AGENT_CLI_GATEWAY_TOKEN="');
  }));
