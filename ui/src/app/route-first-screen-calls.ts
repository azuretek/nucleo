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
  "agents.list",
  "models.authStatus",
  "sessions.subscribe",
  "config.get",
  "presence.activity",
  "users.self",
  "agent.identity.get",
] as const;

/** Settings forms also read the configuration schema they render. */
const CONFIG_FORM = [...SHELL, "config.schema"] as const;

/**
 * The sidebar's background reads: the session roster and its groups, automations,
 * update status and pending approvals. They wait until the first screen is drawn.
 */
const SHELL_BACKGROUND = [
  "sessions.groups.list",
  "sessions.groups.defaults",
  "sessions.list",
  "cron.list",
  "update.status",
  "exec.approval.list",
  "plugin.approval.list",
  "openclaw.approval.list",
] as const;

/**
 * A session route is drawn once its transcript shows. Its priority is the
 * transcript pane's own gate (the coordinator holds background work until the
 * pane is ready), so the shell's background reads may reach the wire before the
 * transcript text paints. The pane's own start reads (its header platform and
 * its model catalog among them) go out when the pane mounts, which can land in
 * the same frame as a transcript painted from the subscription's initial
 * history, before it or after it.
 */
const SESSION = [
  ...SHELL,
  ...SHELL_BACKGROUND,
  "sessions.messages.subscribe",
  "sessions.resolve",
  "sessions.describe",
  "question.list",
  "session.reactions.list",
  "progressCard.get",
  "talk.catalog",
  "talk.config",
  "system.info",
  "models.list",
  "sessions.branches.list",
  "sessions.companion.state",
] as const;

export const ROUTE_FIRST_SCREEN_CALLS: Readonly<Record<RouteId, RouteFirstScreenCalls>> = {
  // Settings on a browser opens the chat pane beside the settings shell.
  settings: SESSION,
  chat: SESSION,
  terminal: SHELL,
  dashboard: SESSION,
  // Drawn from the shell's session roster, so its first screen is not held behind it.
  dashboards: [...SHELL, ...SHELL_BACKGROUND],
  // The companion reads its saved transcript once its setup state is known, which a warm
  // load can know before the screen is drawn.
  custodian: [...SHELL, "health", "openclaw.chat.history"],
  "new-session": [
    ...SHELL,
    "talk.catalog",
    "talk.config",
    "system.info",
    "environments.list",
    "models.list",
  ],
  activity: [...SHELL, "sessions.list"],
  access: SHELL,
  meetings: [...SHELL, "transcripts.list"],
  apps: SHELL,
  portals: SHELL,
  templates: SHELL,
  agents: [...SHELL, "models.list"],
  channels: [...CONFIG_FORM, "plugins.list", "channels.status", "channels.pairing.list"],
  connection: [...SHELL, "system.info"],
  config: CONFIG_FORM,
  profile: [...SHELL, "tools.github.status"],
  communications: CONFIG_FORM,
  appearance: CONFIG_FORM,
  lobsterdex: SHELL,
  device: SHELL,
  "device-permissions": SHELL,
  // Without a push subscription the page reads this device's own notification overrides.
  notifications: [...CONFIG_FORM, "push.web.preferences.get"],
  security: CONFIG_FORM,
  secrets: SHELL,
  advanced: CONFIG_FORM,
  approvals: [...SHELL, "exec.approval.grants.list", "approval.history"],
  roles: [...SHELL, "users.list"],
  automation: CONFIG_FORM,
  mcp: [...CONFIG_FORM, "mcp.authStatus"],
  memory: [...CONFIG_FORM, "config.schema.lookup", "plugins.list"],
  search: [...SHELL, "models.list", "webSearch.status"],
  talk: [...CONFIG_FORM, "voicewake.get", "talk.catalog"],
  infrastructure: CONFIG_FORM,
  labs: SHELL,
  updates: [...SHELL, "update.runs.list", "update.status"],
  about: SHELL,
  "ai-agents": CONFIG_FORM,
  "model-setup": [...SHELL, "models.list", "usage.status"],
  "model-providers": [...SHELL, "models.list", "usage.status"],
  "memory-import": [...SHELL, "migrations.memory.plan"],
  workboard: SHELL,
  worktrees: [...SHELL, "worktrees.list"],
  projects: SHELL,
  sessions: [...SHELL, "sessions.list"],
  systems: [...SHELL, "environments.list", "system.info", "node.list"],
  usage: [...SHELL, "sessions.usage", "usage.status"],
  // Diagnostics read the selected agent's models, so a load that knows the agent before that
  // read (a warm roster) sends models.list with it; without one the page skips the read.
  debug: [...SHELL, "models.list", "diagnostics.lanes", "status", "health", "last-heartbeat"],
  logs: [...SHELL, "logs.tail"],
  "skill-workshop": [...SHELL, "plugins.list"],
  skills: [...SHELL, "skills.library.list", "skills.status", "skills.search"],
  "skill-settings": [...SHELL, "skills.library.list", "skills.status"],
  plugins: [...SHELL, "plugins.catalog.browse", "plugins.list", "plugins.catalog.categories"],
  "plugin-settings": [...SHELL, "plugins.list"],
  // /automations redirects to Activity's Watching tab, which draws before its automation read.
  cron: SHELL,
  devices: [
    ...SHELL,
    "system-presence",
    "system.info",
    "node.list",
    "device.pair.list",
    "exec.approvals.get",
  ],
  "cloud-workers": SHELL,
  plugin: SHELL,
};

/**
 * Routes whose first screen is drawn from the shell's own background reads. Holding
 * those reads would hold the screen itself, so these routes release them at once;
 * work queued to run after the first screen still waits for the screen to be drawn.
 */
export const ROUTES_DRAWN_FROM_SHELL_READS: ReadonlySet<string> = new Set<RouteId>(["dashboards"]);

/**
 * Repeats the census tolerates because they predate this budget: each is a
 * page that reads the same method twice before drawing. A new repeat still fails.
 */
export const ROUTE_KNOWN_REPEATED_CALLS: Readonly<Partial<Record<RouteId, readonly string[]>>> = {
  // The settings header and the form both read the selected agent's identity.
  appearance: ["agent.identity.get"],
  config: ["agent.identity.get"],
  // The updates page polls its run list and status while it draws.
  updates: ["update.runs.list", "update.status"],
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
  knownRepeats: readonly string[] = [],
): RouteCallBudgetViolations {
  const allowed = new Set(declared);
  const repeatable = new Set(knownRepeats);
  const undeclared = new Set<string>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const call of calls) {
    if (!allowed.has(call.method)) {
      undeclared.add(call.method);
    }
    const key = callKey(call);
    if (seen.has(key) && !repeatable.has(call.method)) {
      duplicates.add(key);
    }
    seen.add(key);
  }
  return { undeclared: [...undeclared], duplicates: [...duplicates] };
}
