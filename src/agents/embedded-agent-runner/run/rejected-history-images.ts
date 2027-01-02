import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AssistantMessageEvent } from "../../../llm/types.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { parseUnprocessableImageError } from "../../embedded-agent-helpers/image-errors.js";
import type { StreamFn } from "../../runtime/index.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import type { SessionManager } from "../../sessions/session-manager.js";

/** Transcript record of an image the provider refused, so no later request sends it again. */
export const REJECTED_IMAGE_CUSTOM_TYPE = "rejected-image";

export type RejectedImageEntry = {
  digest: string;
  timestamp: number;
  source?: string;
  provider?: string;
  model?: string;
};

type Context = Parameters<StreamFn>[1];
type ContextMessage = Context["messages"][number];

const log = createSubsystemLogger("agents/rejected-images");
const digests = new WeakMap<object, { data: string; digest: string }>();

function imageDigest(block: { data: string }): string {
  const cached = digests.get(block);
  if (cached?.data === block.data) {
    return cached.digest;
  }
  const digest = sha256Hex(block.data);
  digests.set(block, { data: block.data, digest });
  return digest;
}

function isImageBlock(block: unknown): block is { type: "image"; data: string; mimeType?: string } {
  return isRecord(block) && block.type === "image" && typeof block.data === "string";
}

function imageSource(block: Record<string, unknown>): string | undefined {
  for (const key of ["path", "fileName", "filename", "url", "name"]) {
    const value = block[key];
    if (typeof value === "string" && value.trim() && !value.startsWith("data:")) {
      return value.trim();
    }
  }
  return undefined;
}

export function formatRejectedImagePlaceholder(source?: string): string {
  return `[image could not be processed by the model provider and was removed${source ? `: ${source}` : ""}]`;
}

export function readRejectedImagesFromEntries(
  entries: readonly { type: string; customType?: string; data?: unknown }[],
): Map<string, RejectedImageEntry> {
  const rejected = new Map<string, RejectedImageEntry>();
  for (const entry of entries) {
    if (entry?.type !== "custom" || entry.customType !== REJECTED_IMAGE_CUSTOM_TYPE) {
      continue;
    }
    const data = entry.data;
    if (isRecord(data) && typeof data.digest === "string" && data.digest) {
      // SAFETY: this module is the only writer of rejected-image entries.
      rejected.set(data.digest, data as RejectedImageEntry);
    }
  }
  return rejected;
}

function readRejectedImages(sessionManager: SessionManager): Map<string, RejectedImageEntry> {
  try {
    return readRejectedImagesFromEntries(sessionManager[sessionManagerReadTranscriptBranch]());
  } catch {
    return new Map();
  }
}

/** Replace every image the provider already refused with a text placeholder. */
export function replaceRejectedImages<T extends ContextMessage>(
  messages: T[],
  rejected: ReadonlyMap<string, RejectedImageEntry>,
): T[] {
  if (rejected.size === 0) {
    return messages;
  }
  let next: T[] | undefined;
  messages.forEach((message, index) => {
    if (
      (message.role !== "user" && message.role !== "toolResult") ||
      !Array.isArray(message.content)
    ) {
      return;
    }
    let changed = false;
    const content = message.content.map((block: unknown) => {
      if (!isImageBlock(block)) {
        return block;
      }
      const entry = rejected.get(imageDigest(block));
      if (!entry) {
        return block;
      }
      changed = true;
      return { type: "text" as const, text: formatRejectedImagePlaceholder(entry.source) };
    });
    if (changed) {
      next ??= messages.slice();
      next[index] = { ...message, content } as T;
    }
  });
  return next ?? messages;
}

function hasImage(messages: readonly ContextMessage[]): boolean {
  return messages.some(
    (message) =>
      (message.role === "user" || message.role === "toolResult") &&
      Array.isArray(message.content) &&
      message.content.some(isImageBlock),
  );
}

function payloadImageData(node: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4) {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      payloadImageData(item, out, depth + 1);
    }
    return;
  }
  if (!isRecord(node)) {
    return;
  }
  const source = isRecord(node.source) ? node.source : undefined;
  const imageUrl = isRecord(node.image_url) ? node.image_url.url : node.image_url;
  const inline = isRecord(node.inlineData) ? node.inlineData.data : undefined;
  for (const candidate of [
    source?.data,
    node.type === "image" ? node.data : undefined,
    imageUrl,
    inline,
  ]) {
    if (typeof candidate === "string" && candidate) {
      out.add(
        candidate.startsWith("data:") ? candidate.slice(candidate.indexOf(",") + 1) : candidate,
      );
    }
  }
  payloadImageData(node.content, out, depth + 1);
}

/** Resolve the refused part named by the provider error inside the request it answered. */
function rejectedPayloadImages(payload: unknown, errorMessage: string): Set<string> {
  const out = new Set<string>();
  const parsed = parseUnprocessableImageError(errorMessage);
  if (!parsed || parsed.messageIndex === undefined || !isRecord(payload)) {
    return out;
  }
  const messages = Array.isArray(payload.messages) ? payload.messages : undefined;
  let node: unknown = messages?.[parsed.messageIndex];
  for (const index of parsed.contentPath) {
    const content = isRecord(node) ? node.content : undefined;
    node = Array.isArray(content) ? content[index] : undefined;
  }
  payloadImageData(node, out);
  return out;
}

/**
 * A provider that refuses an image already in the history would refuse every later request too.
 * Replace the refused image with a placeholder, retry the request once, and record the refusal
 * in the transcript so later requests of this run and of later runs send the placeholder.
 */
export function wrapStreamFnWithRejectedImageRecovery(params: {
  streamFn: StreamFn;
  sessionManager: SessionManager;
  sessionKey?: string;
  runId?: string;
}): StreamFn {
  let rejected: Map<string, RejectedImageEntry> | undefined;
  return (model, context, options) => {
    const known = (rejected ??= readRejectedImages(params.sessionManager));
    const messages = replaceRejectedImages(context.messages, known);
    const request = messages === context.messages ? context : { ...context, messages };
    if (!hasImage(request.messages)) {
      return params.streamFn(model, request, options);
    }
    let payload: unknown;
    const call = (ctx: Context) =>
      params.streamFn(model, ctx, {
        ...options,
        onPayload: async (body, payloadModel) => {
          const replacement = await options?.onPayload?.(body, payloadModel);
          payload = replacement === undefined ? body : replacement;
          return replacement;
        },
      });
    const recordRefusal = async (errorMessage: string): Promise<Context | undefined> => {
      const refused = rejectedPayloadImages(payload, errorMessage);
      if (refused.size === 0) {
        return undefined;
      }
      let recorded = 0;
      for (const message of request.messages) {
        if (!Array.isArray(message.content)) {
          continue;
        }
        for (const block of message.content as unknown[]) {
          if (!isImageBlock(block) || !refused.has(block.data)) {
            continue;
          }
          const digest = imageDigest(block);
          if (known.has(digest)) {
            continue;
          }
          const source = imageSource(block);
          const entry: RejectedImageEntry = {
            digest,
            timestamp: Date.now(),
            ...(source ? { source } : {}),
            provider: model.provider,
            model: model.id,
          };
          known.set(digest, entry);
          recorded++;
          log.warn(
            `provider could not process an image in the history; replaced it with a placeholder and retrying once: ${source ?? "unnamed image"}`,
            {
              provider: model.provider,
              model: model.id,
              sessionKey: params.sessionKey,
              runId: params.runId,
              digest: digest.slice(0, 16),
            },
          );
          try {
            await params.sessionManager.appendCustomEntryAsync(REJECTED_IMAGE_CUSTOM_TYPE, entry);
          } catch (error) {
            log.warn(`could not record the refused image in the transcript: ${String(error)}`, {
              sessionKey: params.sessionKey,
            });
          }
        }
      }
      if (recorded === 0) {
        return undefined;
      }
      return { ...request, messages: replaceRejectedImages(request.messages, known) };
    };
    return (async () => {
      const stream = await call(request);
      const iterator = stream[Symbol.asyncIterator]();
      const held: AssistantMessageEvent[] = [];
      let first = await iterator.next();
      while (!first.done && first.value.type === "start") {
        held.push(first.value);
        first = await iterator.next();
      }
      if (!first.done && first.value.type === "error") {
        const retry = await recordRefusal(first.value.error.errorMessage ?? "");
        if (retry) {
          await iterator.return?.();
          return await call(retry);
        }
      }
      const out = createAssistantMessageEventStream();
      for (const event of held) {
        out.push(event);
      }
      if (first.done) {
        return stream;
      }
      out.push(first.value);
      void (async () => {
        try {
          for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
            out.push(next.value);
          }
        } finally {
          out.end();
        }
      })().catch(() => undefined);
      return out;
    })();
  };
}
