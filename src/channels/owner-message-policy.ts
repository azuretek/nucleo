import type { z } from "zod";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  OWNER_REPLY_SENSITIVE_CATEGORIES,
  type OwnerBindingPolicySchema,
  type OwnerPrivateRouteSchema,
} from "../config/zod-schema.owner-bindings.js";

export { OWNER_REPLY_SENSITIVE_CATEGORIES };
export type OwnerReplySensitiveCategory = (typeof OWNER_REPLY_SENSITIVE_CATEGORIES)[number];
export type OwnerBindingPolicyConfig = z.infer<typeof OwnerBindingPolicySchema>;
export type OwnerPrivateRoute = z.infer<typeof OwnerPrivateRouteSchema>;

/** The effective answer policy of an owner binding, after binding, channel and global defaults. */
export type OwnerMessagePolicy = {
  reply: "chat" | "private";
  confirm: "never" | "risky" | "always";
  confirmTimeoutMs: number;
  sensitive: readonly OwnerReplySensitiveCategory[];
  /** A configured private route; unset means the channel's own route to the owner. */
  privateTo?: OwnerPrivateRoute;
};

const DEFAULT_CONFIRM_TIMEOUT_SECONDS = 300;

function ownerDefaults(cfg: OpenClawConfig, channel: string) {
  const global = cfg.messages?.ownerBindings;
  const perChannel = global?.channels?.[channel];
  return { global, perChannel };
}

/** False when owner-message routing is switched off globally or for the channel. */
export function isOwnerBindingRoutingEnabled(cfg: OpenClawConfig, channel: string): boolean {
  const { global, perChannel } = ownerDefaults(cfg, channel);
  return global?.enabled !== false && perChannel?.enabled !== false;
}

/** The binding's own policy over the channel default over the global default. */
export function resolveOwnerMessagePolicy(
  cfg: OpenClawConfig,
  channel: string,
  binding: OwnerBindingPolicyConfig | undefined,
): OwnerMessagePolicy {
  const { global, perChannel } = ownerDefaults(cfg, channel);
  const pick = <K extends keyof OwnerBindingPolicyConfig>(key: K) =>
    binding?.[key] ?? perChannel?.[key] ?? global?.[key];
  const privateTo = perChannel?.privateTo ?? global?.privateTo;
  return {
    reply: pick("reply") ?? "chat",
    confirm: pick("confirm") ?? "risky",
    confirmTimeoutMs: (pick("confirmTimeoutSeconds") ?? DEFAULT_CONFIRM_TIMEOUT_SECONDS) * 1000,
    sensitive: pick("sensitive") ?? OWNER_REPLY_SENSITIVE_CATEGORIES,
    ...(privateTo ? { privateTo } : {}),
  };
}
