import { createHash } from "node:crypto";
import { getIMessageRuntime } from "../runtime.js";
import type { CuateCursorStore } from "./source.js";

const CUATE_CURSOR_NAMESPACE = "imessage.cuate-cursor";
const CUATE_CURSOR_MAX_ENTRIES = 64;

export function openCuateCursorStore(accountId: string, serverUrl: string): CuateCursorStore {
  const store = getIMessageRuntime().state.openKeyedStoreV2<{ cursor: string }>({
    namespace: CUATE_CURSOR_NAMESPACE,
    maxEntries: CUATE_CURSOR_MAX_ENTRIES,
  });
  const key = createHash("sha256")
    .update(JSON.stringify([accountId, serverUrl]), "utf8")
    .digest("hex")
    .slice(0, 32);
  return {
    load: async () => (await store.lookup(key))?.cursor ?? null,
    save: async (cursor) => {
      await store.register(key, { cursor });
    },
  };
}
