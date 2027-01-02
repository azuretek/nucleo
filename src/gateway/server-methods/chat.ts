import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateChatInjectParams,
  validateChatToolTitlesParams,
  type ChatInjectParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { acquireSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import { runWithSessionActorStorage } from "../../config/sessions/session-actor-storage-binding.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  chatVideoUploadLimit,
  resolveChatAttachmentStagingCapBytes,
} from "../chat-attachment-policy.js";
import { chatFailedTurnHandlers } from "./chat-failed-turn.js";
import { chatHistoryHandlers } from "./chat-history-handler.js";
import { injectGatewayAssistantMessage } from "./chat-inject.js";
import { chatMessageGetHandlers } from "./chat-message-get-handler.js";
import { chatPendingInputsDismissHandlers } from "./chat-pending-inputs-dismiss-handler.js";
import { chatPendingInputsOwnHandlers } from "./chat-pending-inputs-own-handler.js";
import { chatPredictionHandlers } from "./chat-prediction-handler.js";
import { chatSteerNowHandlers } from "./chat-steer-now-handler.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

const isStagingSessionKey = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 512;
const isStagedIdList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= 64 &&
  value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 64);

export const chatHandlers: GatewayRequestHandlers = {
  ...chatHistoryHandlers,
  "chat.videoUpload": async ({ params, client, context, respond }) => {
    const { sessionKey, agentId, idempotencyKey, size, index } = params;
    if (
      typeof sessionKey !== "string" ||
      !sessionKey.trim() ||
      sessionKey.length > 512 ||
      (agentId !== undefined && typeof agentId !== "string") ||
      typeof idempotencyKey !== "string" ||
      !idempotencyKey ||
      idempotencyKey.length > 128 ||
      typeof size !== "number" ||
      typeof index !== "number"
    ) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Invalid video upload request."),
      );
      return;
    }
    const { reserveChatVideo } = await import("../chat-video-upload.js");
    const config = context.getRuntimeConfig();
    try {
      respond(
        true,
        await reserveChatVideo(client, { sessionKey, agentId, idempotencyKey }, size, index, {
          maxFileBytes: chatVideoUploadLimit(config),
          capBytes: resolveChatAttachmentStagingCapBytes(config),
        }),
      );
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          error instanceof Error ? error.message : "Video upload unavailable.",
        ),
      );
    }
  },
  "chat.staging.begin": async ({ params, client, context, respond }) => {
    const { sessionKey, agentId, size, contentType, fileName } = params;
    if (
      !isStagingSessionKey(sessionKey) ||
      (agentId !== undefined && typeof agentId !== "string") ||
      typeof size !== "number" ||
      (contentType !== undefined &&
        (typeof contentType !== "string" || contentType.length > 255)) ||
      (fileName !== undefined && (typeof fileName !== "string" || fileName.length > 255))
    ) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid staging request."));
      return;
    }
    const staging = await import("../chat-attachment-staging.js");
    try {
      respond(
        true,
        await staging.beginChatAttachmentStaging(
          staging.resolveChatAttachmentStagingTarget(client, { sessionKey, agentId }),
          { size, contentType: contentType ?? "", fileName: fileName ?? "" },
          {
            maxFileBytes: chatVideoUploadLimit(context.getRuntimeConfig()),
            capBytes: resolveChatAttachmentStagingCapBytes(context.getRuntimeConfig()),
          },
        ),
      );
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          error instanceof Error ? error.message : "Attachment staging unavailable.",
        ),
      );
    }
  },
  "chat.staging.status": async ({ params, client, respond }) => {
    const { sessionKey, agentId, ids } = params;
    if (
      !isStagingSessionKey(sessionKey) ||
      !isStagedIdList(ids) ||
      (agentId !== undefined && typeof agentId !== "string")
    ) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid staging request."));
      return;
    }
    const staging = await import("../chat-attachment-staging.js");
    respond(
      true,
      await staging.readChatAttachmentStagingStatus(
        staging.resolveChatAttachmentStagingTarget(client, { sessionKey, agentId }),
        ids,
      ),
    );
  },
  "chat.staging.delete": async ({ params, client, respond }) => {
    const { sessionKey, agentId, ids } = params;
    if (
      !isStagingSessionKey(sessionKey) ||
      !isStagedIdList(ids) ||
      (agentId !== undefined && typeof agentId !== "string")
    ) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid staging request."));
      return;
    }
    const staging = await import("../chat-attachment-staging.js");
    await staging.deleteChatAttachmentStaging(
      staging.resolveChatAttachmentStagingTarget(client, { sessionKey, agentId }),
      ids,
    );
    respond(true, { ok: true });
  },
  ...chatMessageGetHandlers,
  ...chatPredictionHandlers,
  ...chatPendingInputsDismissHandlers,
  ...chatPendingInputsOwnHandlers,
  ...chatSteerNowHandlers,
  ...chatFailedTurnHandlers,
  "chat.toolTitles": async ({ params, respond }) => {
    if (!assertValidParams(params, validateChatToolTitlesParams, "chat.toolTitles", respond)) {
      return;
    }
    // Keep the shipped disabled response until a versioned protocol removal;
    // older clients stop asking, while current clients read the tool call title.
    respond(true, { titles: {}, disabled: true });
  },
  "chat.inject": async (options) => {
    const { params, respond, sessionMutationCommitGuard } = options;
    if (!assertValidParams(params, validateChatInjectParams, "chat.inject", respond)) {
      return;
    }
    if (!isIncognitoSessionKey(params.sessionKey)) {
      return injectChat(options, params);
    }
    const assertCurrent = () => sessionMutationCommitGuard?.();
    const binding = await acquireSessionActorStorage(
      { sessionKey: params.sessionKey, agentId: normalizeOptionalString(params.agentId) },
      {
        lifetime: { assertCurrent, assertReadable: assertCurrent },
        authority: { assertCurrent, authorize: assertCurrent },
      },
    );
    if (!binding) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "session not found"));
      return;
    }
    try {
      await runWithSessionActorStorage(binding, () => injectChat(options, params));
    } finally {
      await binding.actor.release();
    }
  },
};

async function injectChat(
  { respond, context, sessionMutationCommitGuard }: GatewayRequestHandlerOptions,
  params: ChatInjectParams,
): Promise<void> {
  const result = await injectGatewayAssistantMessage(
    context,
    {
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      message: params.message,
      label: params.label,
    },
    sessionMutationCommitGuard,
  );
  if (result.ok) {
    respond(true, { ok: true, messageId: result.value.messageId });
  } else {
    respond(false, undefined, result.error);
  }
}
