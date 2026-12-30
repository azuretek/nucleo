import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { privateFileStore } from "../infra/private-file-store.js";
import { collectCandidateAgentDirs } from "../secrets/runtime-fast-path.js";
import { isRecord } from "../utils.js";
import { MODELS_JSON_STATE, publishModelsJsonCostSource } from "./models-config-state.js";
import type { ProviderConfig } from "./models-config.providers.secrets.js";
import { enforceSourceManagedProviderSecrets } from "./models-config.providers.source-managed.js";

export async function scrubSourceManagedModelsJsonSecrets(params: {
  sourceConfig: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<string[]> {
  const env = params.env ?? process.env;
  const rewritten: string[] = [];
  for (const agentDir of collectCandidateAgentDirs(params.sourceConfig, env)) {
    const targetPath = path.join(agentDir, "models.json");
    await MODELS_JSON_STATE.writeQueue.enqueue(targetPath, async () => {
      const store = privateFileStore(agentDir);
      const raw = await store.readTextIfExists("models.json");
      if (raw === null) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isRecord(parsed) || !isRecord(parsed.providers)) {
        return;
      }
      const providers = parsed.providers as Record<string, ProviderConfig>;
      const scrubbed = enforceSourceManagedProviderSecrets({
        providers,
        sourceConfigForSecrets: params.sourceConfig,
      });
      if (!scrubbed || scrubbed === providers) {
        return;
      }
      const contents = `${JSON.stringify({ ...parsed, providers: scrubbed }, null, 2)}\n`;
      await store.writeText("models.json", contents);
      publishModelsJsonCostSource(agentDir, contents);
      rewritten.push(targetPath);
    });
  }
  return rewritten;
}
