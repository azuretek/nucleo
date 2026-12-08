import type { ConfigSnapshot } from "../../api/types.ts";
import {
  currentConfigConnectionEpoch,
  isCurrentConfigConnection,
  setConfigSectionsSnapshot,
  type RuntimeConfigState,
} from "./config-state-model.ts";

/**
 * Reads only the named top-level sections for screens that never edit the config.
 * "failed" lets the caller fall back to the whole config; "superseded" means the connection changed.
 */
export async function loadConfigSections(
  state: RuntimeConfigState,
  sections: readonly string[],
): Promise<"loaded" | "failed" | "superseded"> {
  const client = state.client;
  if (!client || !state.connected) {
    return "superseded";
  }
  const connectionEpoch = currentConfigConnectionEpoch(state);
  let res: ConfigSnapshot | undefined;
  try {
    res = await client.request<ConfigSnapshot>("config.get", { sections: [...sections] });
  } catch {
    res = undefined;
  }
  if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
    return "superseded";
  }
  if (res?.partial !== true) {
    return "failed";
  }
  setConfigSectionsSnapshot(state, res);
  return "loaded";
}
