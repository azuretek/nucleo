import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { CronJob } from "../../packages/gateway-protocol/src/schema/cron.types.js";

export type CronAgentScope = {
  agentId?: string | null;
  sessionKey?: string | null;
};

/** Invalid config-backed cron job captured for quarantine instead of runtime load. */
export type QuarantinedCronConfigJob = {
  sourceIndex: number;
  reason: string;
  job?: Record<string, unknown>;
  raw?: unknown;
  state?: Record<string, unknown>;
  updatedAtMs?: number;
  scheduleIdentity?: string;
};

/** Durable recovery record for a cron job skipped during store loading. */
export type CronQuarantinedJob = QuarantinedCronConfigJob & { quarantinedAtMs: number };

/**
 * When an automation's unread result waits on a person (Needs you). "flagged", the default,
 * means only a result whose outcome is blocked or needs_attention; every other result is
 * read in History.
 */
export type CronResultAttention = "never" | "flagged" | "always";

/** Optional dynamic-cadence bounds for one cron job. */
export type CronPacing = SchemaContract<NonNullable<CronJob["pacing"]>>;

/** Optional local-time execution window; the end is exclusive. */
export type CronActiveHours = {
  start: string;
  end: string;
  timezone?: string;
};

/** Shared persisted cron job envelope used by runtime and external config shapes. */
export type CronJobBase<TSchedule, TSessionTarget, TWakeMode, TPayload, TDelivery, TFailureAlert> =
  {
    id: string;
    agentId?: string;
    sessionKey?: string;
    name: string;
    description?: string;
    labels?: Record<string, string>;
    /** A successful run with a result raises an attention notification. */
    notifyOnResult?: boolean;
    /**
     * Archiving or deleting the creating conversation neither disables nor pauses the
     * job; it then runs detached, keeping its recorded requester check.
     */
    outliveConversation?: boolean;
    resultConversation?: boolean;
    /**
     * When an unread result waits on a person. Absent means "flagged": only a blocked or
     * needs_attention outcome does. "flagged" itself is never stored.
     */
    resultAttention?: CronResultAttention;
    enabled: boolean;
    deleteAfterRun?: boolean;
    createdAtMs: number;
    updatedAtMs: number;
    schedule: TSchedule;
    pacing?: CronPacing;
    activeHours?: CronActiveHours;
    idleOnly?: boolean;
    cyberAccessProgram?: CronJob["cyberAccessProgram"];
    sessionTarget: TSessionTarget;
    wakeMode: TWakeMode;
    payload: TPayload;
    delivery?: TDelivery;
    failureAlert?: TFailureAlert;
  };
