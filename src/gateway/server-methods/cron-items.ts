import {
  validateCronItemsListParams,
  validateCronItemsOpenParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { listAutomationResultItems, openAutomationResultItem } from "../automation-result-items.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const cronItemsHandlers: GatewayRequestHandlers = {
  "cron.items.open": async (options) => {
    const { params, respond, context, client } = options;
    if (!assertValidParams(params, validateCronItemsOpenParams, "cron.items.open", respond)) {
      return;
    }
    const authority = readGatewayRequestMutationAuthority(options);
    const result = await openAutomationResultItem({
      ref: params.ref,
      cfg: context.getRuntimeConfig(),
      getCurrentConfig: context.getRuntimeConfig,
      client,
      commitGuard: authority.assertCurrent,
    });
    if (!result.ok) {
      respond(false, undefined, result.error);
      return;
    }
    const { agentId, sessionKey, created } = result;
    respond(true, { agentId, sessionKey, created }, undefined);
    if (created) {
      emitSessionsChanged(context, { agentId, sessionKey, reason: "create" });
    }
  },
  "cron.items.list": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateCronItemsListParams, "cron.items.list", respond)) {
      return;
    }
    const result = await listAutomationResultItems({
      sessionKey: params.sessionKey,
      cfg: context.getRuntimeConfig(),
      client,
    });
    if (!result.ok) {
      respond(false, undefined, result.error);
      return;
    }
    respond(true, { items: result.items }, undefined);
  },
};
