import {
  beginChatAttachmentStaging,
  deleteChatAttachmentStaging,
  readChatAttachmentStagingUpload,
  resolveChatAttachmentStagingTarget,
} from "./chat-attachment-staging.js";
import type { GatewayClient } from "./server-methods/client-types.js";

// chat.videoUpload and videoUploadId predate attachment staging. They stay, as a thin alias over
// it, until a versioned protocol removal, so shipped iOS builds keep working: the reserve is a
// staging begin bound to its message's idempotencyKey, the PUT is the staging upload limited to
// video, and videoUploadId is claimed as a staged id.

type Binding = { sessionKey: string; agentId?: string; idempotencyKey: string };
type Reservation = { id: string; ticket: string; size: number };

/** A retried reserve for the same file of the same message gets the same upload back. */
const reservations = new Map<string, Reservation>();
const MAX_RESERVATIONS = 1024;

/** The authenticated RPC reserves bytes for a single send. A ticket can PUT, never read or claim. */
export async function reserveChatVideo(
  client: GatewayClient | null,
  binding: Binding,
  size: number,
  index: number,
  limits: { maxFileBytes: number; capBytes: number },
) {
  const connection = client?.connectionSignal;
  if (
    !connection ||
    connection.aborted ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= 16 ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > limits.maxFileBytes
  ) {
    throw new Error("This video exceeds the available upload limit or the connection closed.");
  }
  const target = resolveChatAttachmentStagingTarget(client, binding);
  const key = JSON.stringify([
    target.owner,
    target.agentId,
    target.sessionKey,
    binding.idempotencyKey,
    index,
  ]);
  const previous = reservations.get(key);
  if (previous) {
    const upload = await readChatAttachmentStagingUpload(previous.id, previous.ticket);
    if (
      upload === "busy" ||
      ((upload === "ready" || upload === "open") && previous.size !== size)
    ) {
      throw new Error("The previous video upload has not finished.");
    }
    if (upload === "ready") {
      return { id: previous.id };
    }
    if (upload === "open") {
      return { id: previous.id, ticket: previous.ticket };
    }
    reservations.delete(key);
    if (upload === "gone") {
      // A reserve whose ticket lapsed unused would hold room under the cap until the sweep.
      await deleteChatAttachmentStaging(target, [previous.id]);
    }
  }
  const reserved = await beginChatAttachmentStaging(
    target,
    { size, contentType: "", fileName: "" },
    limits,
    { boundTo: binding.idempotencyKey, videoOnly: true },
  );
  reservations.set(key, { ...reserved, size });
  for (const oldest of reservations.keys()) {
    if (reservations.size <= MAX_RESERVATIONS) {
      break;
    }
    reservations.delete(oldest);
  }
  return reserved;
}
