/**
 * Top-level config sections the chat screen reads before anything else opens.
 * Each entry names the readers that need it; a new boot reader of the config
 * snapshot adds its section here, and every other screen reads the whole config.
 */
export const CHAT_BOOT_CONFIG_SECTIONS = [
  // Synced appearance, locale and sidebar preferences (ui.prefs), applied by the shell on connect.
  "ui",
  // Public origin for links to other sessions inside rendered messages (gateway.publicOrigin).
  "gateway",
  // Follow-up queue mode for the composer (messages.queue).
  "messages",
  // Swarm availability (tools.swarm) and the composer's web search default (tools.web.search).
  "tools",
  // Per-agent swarm overrides (agents.entries.<id>.tools.swarm).
  "agents",
  // Composer connector list and its tool-cache fingerprint (mcp.servers).
  "mcp",
] as const;
