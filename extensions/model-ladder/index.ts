import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  Ladder,
  parseLadderConfig,
  PROBE_INTERVAL_MS,
  PROBE_TIMEOUT_MS,
  type ProbeOutcome,
  verdictOf,
} from "./src/ladder.js";

function configuredDefault(config: unknown): string | undefined {
  // SAFETY: optional chaining reads each level, and every leaf is type-checked before use.
  const model = (config as { agents?: { defaults?: { model?: unknown } } } | undefined)?.agents
    ?.defaults?.model;
  if (typeof model === "string") {
    return model;
  }
  // SAFETY: only reached for a non-string model; primary is type-checked before use.
  const primary = (model as { primary?: unknown } | undefined)?.primary;
  return typeof primary === "string" ? primary : undefined;
}

export function registerModelLadder(api: OpenClawPluginApi): void {
  const config = parseLadderConfig(api.pluginConfig);
  if (!config?.enabled || config.rungs.length === 0) {
    return;
  }
  const ladder = new Ladder(config);
  let running = false;

  const probe = async (model: string, lifetime: AbortSignal): Promise<ProbeOutcome> => {
    const deadline = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    try {
      const result = await api.runtime.llm.complete({
        model,
        maxTokens: 1,
        messages: [{ role: "user", content: "ping" }],
        purpose: "model-ladder probe",
        signal: AbortSignal.any([lifetime, deadline]),
      });
      if (lifetime.aborted) {
        return { kind: "stopped" };
      }
      if (deadline.aborted && result.stopReason === "aborted") {
        return { kind: "timeout" };
      }
      return {
        kind: "result",
        stopReason: result.stopReason,
        failoverReason: result.failoverReason,
      };
    } catch (error) {
      if (lifetime.aborted) {
        return { kind: "stopped" };
      }
      if (deadline.aborted) {
        return { kind: "timeout" };
      }
      const code =
        error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : undefined;
      return { kind: "error", code };
    }
  };

  api.registerService({
    id: "model-ladder",
    apiVersion: 2,
    start(ctx) {
      running = true;
      ladder.reset();
      if (configuredDefault(ctx.config) !== config.rungs[0]) {
        ctx.serviceHealth?.reportFailure(
          new Error(
            `model ladder top rung ${config.rungs[0]} is not the configured default model; runs on the default are not routed`,
          ),
        );
      }
      let serving = ladder.servedRung();
      const tick = async () => {
        const lifetime = ctx.scheduler.signal;
        let notAuthorized = false;
        const probed = new Set<string>();
        for (let model = ladder.nextProbe(probed); model; model = ladder.nextProbe(probed)) {
          probed.add(model);
          const outcome = await probe(model, lifetime);
          if (outcome.kind === "stopped") {
            return;
          }
          notAuthorized ||=
            outcome.kind === "error" && outcome.code === "LLM_COMPLETION_NOT_AUTHORIZED";
          const verdict = verdictOf(outcome);
          if (verdict) {
            ladder.record(model, verdict);
          }
        }
        const next = ladder.servedRung();
        if (next !== serving) {
          ctx.logger.info(
            next
              ? `model ladder now serving ${next}`
              : "model ladder: no rung serves; runs keep the configured model chain",
          );
          serving = next;
        }
        if (notAuthorized) {
          ctx.serviceHealth?.reportFailure(
            new Error(
              "model ladder probes are not authorized; set plugins.entries.model-ladder.llm.allowModelOverride and allowedModels to the ladder's models",
            ),
          );
        } else if (!next) {
          ctx.serviceHealth?.reportFailure(new Error("model ladder: no rung can serve"));
        } else if (configuredDefault(ctx.config) === config.rungs[0]) {
          ctx.serviceHealth?.clearFailure();
        }
      };
      ctx.scheduler.schedule({ id: "probe", delayMs: 0, everyMs: PROBE_INTERVAL_MS, run: tick });
    },
    async stop(ctx) {
      running = false;
      ladder.reset();
      await ctx.scheduler.stop();
    },
  });

  api.on("before_model_resolve", (_event, ctx) => {
    if (!running || !ctx.modelProviderId || !ctx.modelId) {
      return undefined;
    }
    return ladder.resolve(`${ctx.modelProviderId}/${ctx.modelId}`);
  });
}

export default definePluginEntry({
  id: "model-ladder",
  name: "Model ladder",
  description:
    "Probes an ordered list of models with real one-token calls and routes default-model runs to the first one that serves, without writing the config file.",
  register: registerModelLadder,
});
