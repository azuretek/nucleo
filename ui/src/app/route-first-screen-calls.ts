import type { RouteId } from "../app-route-paths.ts";

/**
 * The Gateway calls each route's first screen needs, cold and warm.
 *
 * Before a route's first screen is drawn it may call only the methods listed
 * here, and never one method with the same parameters twice. Everything else
 * loads when its view opens or once the first screen is drawn. The route census
 * (ui/src/e2e/route-call-budgets.e2e.test.ts) loads every route cold and warm
 * against this table and fails on an undeclared or repeated call.
 */
export type RouteFirstScreenCalls = readonly string[];

/** Every screen authenticates, observes sessions and reads the shell's own state. */
const SHELL = [
  "connect",
  "sessions.subscribe",
  "config.get",
  "sessions.observer.visibility",
  "presence.activity",
  "users.self",
  "agents.list",
] as const;

/** Settings screens also draw the selected agent's identity in their header. */
const SETTINGS = [...SHELL, "agent.identity.get"] as const;

/**
 * The chat route draws the saved transcript first: it resolves the session, subscribes and
 * reads the transcript, and every other call waits until the transcript is drawn.
 * cache-first-loading.e2e.test.ts asserts this order.
 */
const CHAT = [
  "connect",
  "sessions.resolve",
  "sessions.messages.subscribe",
  "chat.startup",
] as const;

/** Settings on a browser opens the chat route after the shell has started its own reads. */
const SETTINGS_TO_CHAT = [
  ...SHELL,
  "sessions.resolve",
  "sessions.messages.subscribe",
  "chat.startup",
] as const;

export const ROUTE_FIRST_SCREEN_CALLS: Readonly<Record<RouteId, RouteFirstScreenCalls>> = {
  chat: CHAT,
  settings: SETTINGS_TO_CHAT,
  terminal: SHELL,
  dashboard: [...SHELL, "sessions.resolve"],
  dashboards: [...SHELL, "sessions.list"],
  custodian: SETTINGS,
  "new-session": [
    ...SETTINGS,
    "environments.list",
    "talk.catalog",
    "models.list",
    "sessions.groups.list",
    "sessions.groups.defaults",
  ],
  activity: [...SHELL, "sessions.list"],
  meetings: [...SETTINGS, "transcripts.list"],
  apps: SHELL,
  portals: SHELL,
  "agents-home": SETTINGS,
  agents: [...SETTINGS, "models.list"],
  channels: [
    ...SETTINGS,
    "plugins.list",
    "channels.status",
    "channels.pairing.list",
    "config.schema",
  ],
  connection: [...SETTINGS, "last-heartbeat"],
  config: [...SETTINGS, "config.schema"],
  profile: [...SETTINGS, "tools.github.status"],
  communications: [...SETTINGS, "config.schema"],
  appearance: [...SETTINGS, "config.schema"],
  lobsterdex: SETTINGS,
  device: SETTINGS,
  "device-permissions": SETTINGS,
  notifications: [...SETTINGS, "config.schema"],
  security: [...SETTINGS, "config.schema"],
  secrets: SETTINGS,
  advanced: [...SETTINGS, "config.schema"],
  approvals: [...SETTINGS, "approval.history"],
  automation: [...SETTINGS, "config.schema"],
  mcp: [...SETTINGS, "config.schema"],
  memory: [
    ...SETTINGS,
    "config.schema",
    "config.schema.lookup",
    "plugins.list",
    "doctor.memory.status",
  ],
  search: [...SETTINGS, "models.list", "config.schema", "webSearch.status"],
  talk: [...SETTINGS, "config.schema", "talk.catalog"],
  infrastructure: [...SETTINGS, "config.schema"],
  labs: SETTINGS,
  updates: [...SETTINGS, "update.status"],
  about: SETTINGS,
  "ai-agents": [...SETTINGS, "config.schema"],
  "model-setup": [
    ...SETTINGS,
    "models.authStatus",
    "models.list",
    "usage.status",
    "sessions.usage",
  ],
  "model-providers": [
    ...SETTINGS,
    "models.authStatus",
    "models.list",
    "usage.status",
    "sessions.usage",
  ],
  "memory-import": [...SETTINGS, "migrations.memory.plan"],
  workboard: SHELL,
  worktrees: [...SHELL, "worktrees.list"],
  sessions: [...SHELL, "sessions.list"],
  systems: [...SHELL, "environments.list", "node.list", "system.info"],
  usage: [...SHELL, "usage.status", "sessions.usage"],
  debug: [...SETTINGS, "models.list", "diagnostics.lanes", "status", "health", "last-heartbeat"],
  logs: [...SETTINGS, "logs.tail"],
  "skill-workshop": [...SETTINGS, "skills.proposals.list"],
  skills: [...SHELL, "skills.library.list", "skills.status", "skills.search"],
  "skill-settings": [...SETTINGS, "skills.library.list", "skills.status"],
  plugins: [...SETTINGS, "plugins.list", "plugins.catalog.categories", "plugins.catalog.browse"],
  "plugin-settings": [...SETTINGS, "config.schema", "plugins.list"],
  cron: [...SHELL, "cron.runs", "channels.status", "cron.status", "cron.list", "models.list"],
  devices: [...SETTINGS, "node.list", "device.pair.list", "exec.approvals.get", "system-presence"],
  "cloud-workers": SETTINGS,
  plugin: SHELL,
};

export type RouteCallRecord = { method: string; params?: unknown };

export type RouteCallBudgetViolations = {
  /** Methods the load called that the route's first screen does not declare. */
  undeclared: string[];
  /** Calls repeated with the same method and parameters, as "method params". */
  duplicates: string[];
};

function sortedRecord(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).toSorted(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  );
}

function callKey(call: RouteCallRecord): string {
  // Every connect attempt signs a fresh nonce, so its parameters never repeat.
  if (call.method === "connect" || call.params === undefined) {
    return call.method;
  }
  return (
    call.method + " " + JSON.stringify(call.params, (_key, entry: unknown) => sortedRecord(entry))
  );
}

/** Compares one recorded load with a route's declared first-screen calls. */
export function routeCallBudgetViolations(
  declared: RouteFirstScreenCalls,
  calls: readonly RouteCallRecord[],
): RouteCallBudgetViolations {
  const allowed = new Set(declared);
  const undeclared = new Set<string>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const call of calls) {
    if (!allowed.has(call.method)) {
      undeclared.add(call.method);
    }
    const key = callKey(call);
    if (seen.has(key)) {
      duplicates.add(key);
    }
    seen.add(key);
  }
  return { undeclared: [...undeclared], duplicates: [...duplicates] };
}
