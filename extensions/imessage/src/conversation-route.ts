import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  getSessionBindingService,
  inspectRuntimeConversationBindingRoute,
  resolveConfiguredBindingRoute,
  type ConfiguredBindingRouteResult,
} from "openclaw/plugin-sdk/conversation-binding-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { resolveIMessageInboundConversationId } from "./conversation-id.js";

const UNBOUND_LOOKUP_AGENT_ID = "main";

type IMessageConversationRouteParams = {
  cfg: OpenClawConfig;
  accountId: string;
  isGroup: boolean;
  peerId: string;
  sender: string;
  chatId?: number;
};

export async function resolveIMessageConversationRoute(
  params: IMessageConversationRouteParams & { requireBinding?: false },
): Promise<ConfiguredBindingRouteResult>;
export async function resolveIMessageConversationRoute(
  params: IMessageConversationRouteParams & { requireBinding?: boolean },
): Promise<ConfiguredBindingRouteResult | null>;
export async function resolveIMessageConversationRoute(
  params: IMessageConversationRouteParams & { requireBinding?: boolean },
): Promise<ConfiguredBindingRouteResult | null> {
  const routeInput = {
    channel: "imessage",
    accountId: params.accountId,
    peer: {
      kind: params.isGroup ? ("group" as const) : ("direct" as const),
      id: params.peerId,
    },
    ...(params.requireBinding ? { defaultAgentId: UNBOUND_LOOKUP_AGENT_ID } : {}),
  };

  const conversationId = resolveIMessageInboundConversationId({
    isGroup: params.isGroup,
    sender: params.sender,
    chatId: params.chatId,
  });
  if (!conversationId) {
    const route = resolveAgentRoute({ ...routeInput, cfg: params.cfg });
    return params.requireBinding && route.matchedBy === "default"
      ? null
      : { route, bindingResolution: null };
  }

  const conversation = {
    channel: "imessage",
    accountId: params.accountId,
    conversationId,
  };
  const service = getSessionBindingService();
  const inspection = await service.inspectByConversationAsync(conversation);
  if (inspection.status === "unavailable") {
    throw new Error(
      "iMessage conversation binding owner is temporarily unavailable; retry the message.",
    );
  }
  let bindingResolution: ConfiguredBindingRouteResult["bindingResolution"] = null;
  const runtimeRoute = inspectRuntimeConversationBindingRoute({
    inspection,
    resolveRoute: ({ boundAgentId }) => {
      if (boundAgentId) {
        return resolveAgentRoute({
          ...routeInput,
          cfg: { session: params.cfg.session },
          defaultAgentId: boundAgentId,
        });
      }
      const configuredRoute = resolveConfiguredBindingRoute({
        cfg: params.cfg,
        route: resolveAgentRoute({ ...routeInput, cfg: params.cfg }),
        conversation,
      });
      bindingResolution = configuredRoute.bindingResolution;
      return configuredRoute.route;
    },
  });
  if (runtimeRoute.bindingRecord) {
    // Keep the captured selection through this await. The reply owner must reject a
    // revoked/reassigned binding, rather than silently dispatching under another owner.
    await service.touchAsync(
      runtimeRoute.bindingRecord.bindingId,
      undefined,
      runtimeRoute.bindingRecord.conversation,
    );
  }
  if (
    params.requireBinding &&
    !runtimeRoute.bindingRecord &&
    !bindingResolution &&
    runtimeRoute.route.matchedBy === "default"
  ) {
    return null;
  }
  return {
    route: runtimeRoute.route,
    bindingResolution: runtimeRoute.bindingRecord ? null : bindingResolution,
  };
}
