/**
 * The setup guide's friendly "when" choices, mapped onto the editor's own schedule fields so a
 * guided automation saves through the same schedule builder as one made in the advanced editor.
 */
import { Cron } from "croner";
import { parseOffsetlessIsoDateTimeInTimeZone } from "../../../../src/infra/format-time/parse-offsetless-zoned-datetime.js";
import {
  ALL_DAYS,
  WEEKDAYS,
  formatCronSentence,
  scheduleKindPatch,
} from "../../pages/cron/schedule-sentence.ts";
import type { CronFormState } from "./types.ts";

export type SetupWhen =
  /** Every day at a time of day. */
  | { kind: "daily"; time: string }
  /** Monday to Friday at a time of day. */
  | { kind: "weekdays"; time: string }
  /** One day of the week (0 is Sunday) at a time of day. */
  | { kind: "weekly"; day: number; time: string }
  /** Every N hours, counted from when it is created. */
  | { kind: "hours"; every: number }
  /** Once, on a calendar date at a time of day. */
  | { kind: "once"; date: string; time: string };

export type SetupScheduleFields = Pick<
  CronFormState,
  | "scheduleKind"
  | "cronExpr"
  | "cronTz"
  | "scheduleExact"
  | "staggerAmount"
  | "everyAmount"
  | "everyUnit"
  | "scheduleAt"
  | "originalScheduleAt"
  | "deleteAfterRun"
>;

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/u;
const DATE_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u;
/** The longest interval the hours picker offers: one week. */
export const SETUP_MAX_EVERY_HOURS = 168;

function parseTime(time: string): { hour: number; minute: number } | null {
  const match = TIME_PATTERN.exec(time);
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

/** Whether a choice can be saved: a real time, a sane interval, a real date in that zone. */
export function isSetupWhenComplete(when: SetupWhen, timeZone: string): boolean {
  switch (when.kind) {
    case "hours":
      return Number.isInteger(when.every) && when.every >= 1 && when.every <= SETUP_MAX_EVERY_HOURS;
    case "once":
      return onceInstant(when, timeZone) !== undefined;
    case "weekly":
      return (
        Number.isInteger(when.day) &&
        when.day >= 0 &&
        when.day <= 6 &&
        parseTime(when.time) !== null
      );
    default:
      return Boolean(parseTime(when.time));
  }
}

/** The exact instant of a one-time choice in the person's zone, DST offset included. */
export function onceInstant(
  when: Extract<SetupWhen, { kind: "once" }>,
  timeZone: string,
): string | undefined {
  if (!DATE_PATTERN.test(when.date) || !parseTime(when.time)) {
    return undefined;
  }
  const parsed = parseOffsetlessIsoDateTimeInTimeZone(`${when.date}T${when.time}`, timeZone);
  return parsed.ok ? parsed.iso : undefined;
}

/**
 * The editor fields one choice stands for. Calendar choices are cron expressions pinned to the
 * person's zone and run on the minute they name; a one-time choice carries its exact instant,
 * so the editor's own builder sends it unchanged.
 */
export function setupScheduleFields(when: SetupWhen, timeZone: string): SetupScheduleFields {
  const base = {
    cronExpr: "",
    cronTz: "",
    scheduleExact: false,
    staggerAmount: "",
    everyAmount: "",
    everyUnit: "hours" as const,
    scheduleAt: "",
    originalScheduleAt: undefined,
  };
  if (when.kind === "hours") {
    return {
      ...base,
      ...kindPatch("every"),
      everyAmount: String(when.every),
      everyUnit: "hours",
    };
  }
  if (when.kind === "once") {
    const at = onceInstant(when, timeZone);
    const local = `${when.date}T${when.time}`;
    return {
      ...base,
      ...kindPatch("at"),
      scheduleAt: local,
      originalScheduleAt: at ? { at, local } : undefined,
    };
  }
  const time = parseTime(when.time) ?? { hour: 9, minute: 0 };
  const cronExpr =
    when.kind === "weekly"
      ? formatCronSentence({ frequency: "weekly", day: when.day, ...time })
      : formatCronSentence({
          frequency: "daily",
          days: when.kind === "weekdays" ? [...WEEKDAYS] : [...ALL_DAYS],
          ...time,
        });
  return {
    ...base,
    ...kindPatch("cron"),
    cronExpr,
    cronTz: timeZone,
    scheduleExact: true,
  };
}

function kindPatch(kind: "cron" | "every" | "at"): Pick<SetupScheduleFields, "scheduleKind"> & {
  deleteAfterRun: boolean;
} {
  // The editor's own default: a one-time automation removes itself after it runs.
  const patch = scheduleKindPatch({ scheduleKind: "cron" }, kind);
  return { scheduleKind: kind, deleteAfterRun: patch.deleteAfterRun ?? kind === "at" };
}

/** The next start times a choice gives, in the person's zone, for the summary. */
export function nextSetupRuns(when: SetupWhen, timeZone: string, from: Date, count = 1): Date[] {
  if (!isSetupWhenComplete(when, timeZone)) {
    return [];
  }
  if (when.kind === "once") {
    const at = Date.parse(onceInstant(when, timeZone) ?? "");
    return at > from.getTime() ? [new Date(at)] : [];
  }
  if (when.kind === "hours") {
    return Array.from(
      { length: count },
      (_, index) => new Date(from.getTime() + (index + 1) * when.every * 3_600_000),
    );
  }
  const fields = setupScheduleFields(when, timeZone);
  return new Cron(fields.cronExpr, { timezone: timeZone, catch: false }).nextRuns(count, from);
}
