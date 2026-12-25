import type { GatewaySessionRow } from "../../api/types.ts";
import { normalizeAgentId, resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { currentWorkIdentity } from "./current-work.ts";

export type NowChild =
  | { kind: "subagent"; row: GatewaySessionRow }
  | { kind: "background"; count: number };

export type NowEntry = {
  identity: string;
  sessionKey: string;
  agentId?: string;
  /** Absent when only a running child names this session. */
  row?: GatewaySessionRow;
  state: "running" | "queued" | "waiting-children" | "waiting-background";
  children: NowChild[];
};

function parentKey(row: GatewaySessionRow): string | undefined {
  return [row.spawnedBy, row.parentSessionKey, row.controlOwnerSessionKey].find(
    (key): key is string => typeof key === "string" && key.length > 0 && key !== row.key,
  );
}

function backgroundCount(row: GatewaySessionRow): number {
  return row.backgroundProcessCount ?? (row.waitingForBackgroundProcess ? 1 : 0);
}

function agentOf(key: string, agentId: string | null | undefined): string | null {
  const resolved = agentId ?? resolveUiConversationIdentity({}, key, undefined).agentId;
  return resolved ? normalizeAgentId(resolved) : null;
}

/** A parent key names its own agent; a raw key inherits the child's. */
function parentAgentOf(key: string, childAgentId: string | null | undefined): string | null {
  return agentOf(key, resolveUiConversationIdentity({}, key, undefined).agentId ?? childAgentId);
}

/**
 * Running and queued sessions with their running subagents and background commands nested
 * under the session that started them. A session that only waits on a child or a background
 * command stays listed, so nothing looks finished while work it started still runs.
 */
export function buildNowEntries(
  active: readonly GatewaySessionRow[],
  roster: readonly GatewaySessionRow[] = [],
): NowEntry[] {
  const activeIds = new Set(active.map(currentWorkIdentity));
  const listed = [
    ...active,
    ...roster.filter((row) => backgroundCount(row) > 0 && !activeIds.has(currentWorkIdentity(row))),
  ];
  const listedIds = new Set(listed.map(currentWorkIdentity));
  const byKey = Map.groupBy([...listed, ...roster], (row) => row.key);
  const lookup = (key: string, agentId: string | null) =>
    byKey.get(key)?.find((row) => agentOf(row.key, row.agentId) === agentId);
  const entries = new Map<string, NowEntry>();
  const entryFor = (key: string, agentId: string | null, row: GatewaySessionRow | undefined) => {
    const identity = row ? currentWorkIdentity(row) : JSON.stringify([agentId, key, null]);
    let entry = entries.get(identity);
    if (!entry) {
      entry = {
        identity,
        sessionKey: key,
        ...(agentId ? { agentId } : {}),
        ...(row ? { row } : {}),
        state: "running",
        children: [],
      };
      entries.set(identity, entry);
    }
    return entry;
  };
  for (const row of listed) {
    // A child attaches to its outermost ancestor; an ancestor outside the list still anchors it.
    const agentId = agentOf(row.key, row.agentId);
    const seen = new Set([row.key]);
    let rootKey = row.key;
    let next = parentKey(row);
    while (next && !seen.has(next)) {
      seen.add(next);
      rootKey = next;
      const parent = lookup(next, parentAgentOf(next, row.agentId));
      next = parent ? parentKey(parent) : undefined;
    }
    if (rootKey === row.key) {
      entryFor(row.key, agentId, row);
    } else {
      const rootAgent = parentAgentOf(rootKey, row.agentId);
      entryFor(rootKey, rootAgent, lookup(rootKey, rootAgent)).children.push({
        kind: "subagent",
        row,
      });
    }
  }
  for (const entry of entries.values()) {
    const row = entry.row;
    if (!row || !listedIds.has(entry.identity)) {
      entry.state = "waiting-children";
      continue;
    }
    const background = backgroundCount(row);
    if (background > 0) {
      entry.children.push({ kind: "background", count: background });
    }
    const waiting = row.yieldWaitReasons ?? [];
    const runningChild = entry.children.some((child) => child.kind === "subagent");
    entry.state =
      row.hasActiveRun !== true
        ? runningChild
          ? "waiting-children"
          : "waiting-background"
        : waiting.includes("children") && runningChild
          ? "waiting-children"
          : row.waitingForBackgroundProcess || waiting.includes("background-command")
            ? "waiting-background"
            : row.status === "queued"
              ? "queued"
              : "running";
  }
  return [...entries.values()];
}
