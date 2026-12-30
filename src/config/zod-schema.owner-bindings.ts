import { z } from "zod";

/** Categories an owner reply is screened for before it is sent into a shared chat. */
export const OWNER_REPLY_SENSITIVE_CATEGORIES = [
  "finance",
  "health",
  "legal",
  "credentials",
  "personal",
] as const;

/**
 * How a binding with match.from "owner" answers. Set on the binding as `owner`, or as a
 * default in messages.ownerBindings (globally or per channel).
 */
export const OwnerBindingPolicySchema = z.strictObject({
  /** false switches this binding (or every owner binding under a default) off. */
  enabled: z.boolean().optional(),
  /** "chat": reply in the chat the message came from. "private": reply to the owner only. */
  reply: z.enum(["chat", "private"]).optional(),
  /** Approval before a reply goes into the shared chat: never, risky (the default) or always. */
  confirm: z.enum(["never", "risky", "always"]).optional(),
  /** How long an approval may wait before the reply is dropped. Default: 300. */
  confirmTimeoutSeconds: z.number().int().min(10).max(3600).optional(),
  /** Categories that always need approval under confirm "risky". Default: all of them. */
  sensitive: z.array(z.enum(OWNER_REPLY_SENSITIVE_CATEGORIES)).optional(),
});

/** Where an owner's private reply and approval prompt go; default: the channel's own owner route. */
export const OwnerPrivateRouteSchema = z.strictObject({
  channel: z.string().min(1),
  to: z.string().min(1),
  accountId: z.string().min(1).optional(),
});

export const OwnerBindingDefaultsSchema = OwnerBindingPolicySchema.extend({
  privateTo: OwnerPrivateRouteSchema.optional(),
  channels: z
    .record(
      z.string(),
      OwnerBindingPolicySchema.extend({ privateTo: OwnerPrivateRouteSchema.optional() }),
    )
    .optional(),
}).optional();
