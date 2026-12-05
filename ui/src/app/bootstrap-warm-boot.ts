import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import type { RouteLocation } from "@openclaw/uirouter";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { buildAgentMainSessionKey, parseAgentSessionKey } from "../lib/sessions/session-key.ts";
import { clearStoredChatSnapshots } from "../pages/chat/session-snapshot-invalidation.runtime.ts";
import { resolveChatSnapshotKey } from "../pages/chat/session-snapshot-key.ts";
import { prewarmChatSnapshot } from "../pages/chat/session-snapshot-prewarm.ts";
import {
  clearBootRecords,
  persistBootRecord,
  resolveBootRecordAuth,
  type BootRecord,
} from "./boot-record.ts";
import type { ApplicationContext } from "./context.ts";
import type { ApplicationGateway } from "./gateway.ts";

export function prewarmBootChat(
  record: BootRecord,
  sessionKey: string,
  location: RouteLocation,
  basePath: string,
): void {
  let cacheSessionKey = sessionKey;
  const target = sessionRefFromPath(location.pathname, basePath, record.agents.mainKey);
  if (target?.namespace === "chat") {
    if (target.kind === "literal") {
      cacheSessionKey = target.sessionKey;
    } else if (target.kind === "main") {
      cacheSessionKey = buildAgentMainSessionKey({
        agentId: target.agentId,
        mainKey: record.agents.mainKey,
      });
    } else {
      // The route owner must resolve ambiguous short references before cache admission.
      return;
    }
  } else if (
    !/^\/chat\/?$/u.test(location.pathname.slice(basePath.length)) &&
    location.pathname !== basePath + "/"
  ) {
    return;
  }
  if (parseAgentSessionKey(cacheSessionKey)) {
    prewarmChatSnapshot(
      resolveChatSnapshotKey(
        { agentsList: record.agents, hello: null, assistantAgentId: null },
        { sessionKey: cacheSessionKey },
      ),
    );
  }
}

export function clearWarmBootState(): void {
  // The boot record gates the next warm boot, so it must be gone before any
  // await: a reload during the lazy IndexedDB cleanup must fail closed.
  clearBootRecords();
  // Invalidate visible history and its cursor before pane subscribers resume startup.
  void clearStoredChatSnapshots();
  void import("../lib/sessions/session-roster-cache.runtime.ts").then(({ clearCachedBootState }) =>
    clearCachedBootState(),
  );
}

export function subscribeWarmBootConnection(
  gateway: ApplicationGateway,
  profileId: string | null | undefined,
): () => void {
  const bootConnectionRevision = gateway.connectionRevision;
  let pendingBootProfileId = profileId;
  return gateway.subscribe((snapshot) => {
    if (gateway.connectionRevision !== bootConnectionRevision) {
      pendingBootProfileId = undefined;
    }
    if (snapshot.phase !== "connected" || pendingBootProfileId === undefined) {
      return;
    }
    const profileMismatch = pendingBootProfileId !== (snapshot.selfUser?.id ?? null);
    pendingBootProfileId = undefined;
    if (profileMismatch) {
      clearWarmBootState();
    }
  });
}

export function subscribeBootRecordPersistence({
  gateway,
  agents,
  sessions,
}: Pick<ApplicationContext, "gateway" | "agents" | "sessions">): () => void {
  const persistLiveBootRecord = () => {
    if (gateway.snapshot.phase !== "connected") {
      return;
    }
    const scope = gatewayCredentialScope(gateway.connection.gatewayUrl);
    const auth = resolveBootRecordAuth(gateway.snapshot.hello?.auth, gateway.connection.token);
    if (!auth) {
      clearBootRecords(scope);
      return;
    }
    const agentsList = agents.state.agentsList;
    if (agentsList && !agents.state.agentsListCached && sessions.groupsStatus() === "ready") {
      persistBootRecord({
        version: 2,
        ...auth,
        savedAt: Date.now(),
        scope,
        profileId: gateway.snapshot.selfUser?.id ?? null,
        agents: agentsList,
        groups: [...sessions.state.groupSettings],
        sectionOrder: [...sessions.state.sectionOrder],
      });
    }
  };
  const stops = [gateway, agents, sessions].map((capability) =>
    capability.subscribe(persistLiveBootRecord),
  );
  return () => stops.forEach((stop) => stop());
}
