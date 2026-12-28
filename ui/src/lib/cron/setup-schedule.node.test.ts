// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_CRON_FORM } from "./editor-state.ts";
import { buildCronSchedule } from "./form-schedule.ts";
import {
  isSetupWhenComplete,
  nextSetupRuns,
  onceInstant,
  setupScheduleFields,
  type SetupWhen,
} from "./setup-schedule.ts";

/** The schedule the editor's own builder sends for a setup choice. */
function schedule(when: SetupWhen, zone: string) {
  return buildCronSchedule({ ...DEFAULT_CRON_FORM, ...setupScheduleFields(when, zone) });
}

function localTimes(dates: Date[], zone: string) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return dates.map((date) => format.format(date));
}

describe("setup guide schedule choices", () => {
  it("maps calendar choices to cron expressions pinned to the person's zone, on the minute", () => {
    expect(schedule({ kind: "daily", time: "07:00" }, "America/New_York")).toEqual({
      kind: "cron",
      expr: "0 7 * * *",
      tz: "America/New_York",
      staggerMs: 0,
    });
    expect(schedule({ kind: "weekdays", time: "08:15" }, "Europe/Berlin")).toMatchObject({
      expr: "15 8 * * 1-5",
      tz: "Europe/Berlin",
    });
    expect(schedule({ kind: "weekly", day: 0, time: "18:30" }, "Asia/Tokyo")).toMatchObject({
      expr: "30 18 * * 0",
      tz: "Asia/Tokyo",
    });
  });

  it("maps every N hours to an interval and a date to its exact instant", () => {
    expect(schedule({ kind: "hours", every: 6 }, "UTC")).toEqual({
      kind: "every",
      everyMs: 6 * 3_600_000,
    });
    expect(schedule({ kind: "once", date: "2027-06-01", time: "09:30" }, "Asia/Kolkata")).toEqual({
      kind: "at",
      at: "2027-06-01T04:00:00.000Z",
    });
    expect(
      setupScheduleFields({ kind: "once", date: "2027-06-01", time: "09:30" }, "UTC"),
    ).toMatchObject({ scheduleKind: "at", deleteAfterRun: true });
  });

  it("keeps a date's local time on either side of a daylight saving change", () => {
    // Clocks in New York go forward on 2027-03-14 at 02:00.
    expect(
      onceInstant({ kind: "once", date: "2027-03-13", time: "09:00" }, "America/New_York"),
    ).toBe("2027-03-13T14:00:00.000Z");
    expect(
      onceInstant({ kind: "once", date: "2027-03-14", time: "09:00" }, "America/New_York"),
    ).toBe("2027-03-14T13:00:00.000Z");
    // The same choice is a different instant in another zone.
    expect(onceInstant({ kind: "once", date: "2027-03-14", time: "09:00" }, "Europe/London")).toBe(
      "2027-03-14T09:00:00.000Z",
    );
  });

  it("runs a daily choice at the same local time across spring forward and fall back", () => {
    const spring = nextSetupRuns(
      { kind: "daily", time: "07:00" },
      "America/New_York",
      new Date("2027-03-12T00:00:00Z"),
      4,
    );
    expect(spring.map((date) => date.toISOString())).toEqual([
      "2027-03-12T12:00:00.000Z",
      "2027-03-13T12:00:00.000Z",
      "2027-03-14T11:00:00.000Z",
      "2027-03-15T11:00:00.000Z",
    ]);
    expect(localTimes(spring, "America/New_York").every((text) => text.endsWith("07:00"))).toBe(
      true,
    );
    // Clocks in London go back on 2027-10-31.
    const autumn = nextSetupRuns(
      { kind: "weekdays", time: "07:00" },
      "Europe/London",
      new Date("2027-10-28T12:00:00Z"),
      3,
    );
    expect(autumn.map((date) => date.toISOString())).toEqual([
      "2027-10-29T06:00:00.000Z",
      "2027-11-01T07:00:00.000Z",
      "2027-11-02T07:00:00.000Z",
    ]);
  });

  it("refuses an incomplete choice and offers no run for a date in the past", () => {
    expect(isSetupWhenComplete({ kind: "daily", time: "7am" }, "UTC")).toBe(false);
    expect(isSetupWhenComplete({ kind: "hours", every: 0 }, "UTC")).toBe(false);
    expect(isSetupWhenComplete({ kind: "hours", every: 169 }, "UTC")).toBe(false);
    expect(isSetupWhenComplete({ kind: "once", date: "2027-02-30", time: "09:00" }, "UTC")).toBe(
      false,
    );
    expect(
      nextSetupRuns(
        { kind: "once", date: "2027-01-01", time: "09:00" },
        "UTC",
        new Date("2027-06-01T00:00:00Z"),
      ),
    ).toEqual([]);
  });
});
