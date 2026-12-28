/**
 * A setup guide draft carried in a link: `?setup&pattern=watch&instruction=...`. The agent path
 * ends with one, so a draft the agent wrote opens the guide's review step for the person to check
 * and create, instead of the agent saving it. A link can come from anywhere, so every field is
 * read strictly, bounded and defaulted, and nothing is saved until the person chooses Create.
 */
import {
  defaultSetupHearing,
  defaultSetupWhen,
  GUIDED_SETUP_PATTERNS,
  type GuidedSetupPattern,
  type SetupAnswers,
  type SetupHearing,
} from "./setup-patterns.ts";
import { SETUP_MAX_EVERY_HOURS, type SetupWhen } from "./setup-schedule.ts";

export const SETUP_DRAFT_INSTRUCTION_MAX = 4_000;
export const SETUP_DRAFT_TITLE_MAX = 80;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const FAILURE_CHOICES = new Set(["default", "off", "1", "2", "3", "5"]);
const COOLDOWN_CHOICES = new Set(["0", "60", "360", "1440"]);

function flag(value: string | null, fallback: boolean): boolean {
  return value === "1" ? true : value === "0" ? false : fallback;
}

// Direction overrides could make the reviewed text read differently from what runs.
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/gu;

/** One line of plain text: control and format characters removed, bounded. */
function oneLine(value: string | null, max: number): string {
  return (value ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, max);
}

function readWhen(value: string | null, fallback: SetupWhen): SetupWhen {
  const parts = (value ?? "").split("~");
  switch (parts[0]) {
    case "daily":
    case "weekdays":
      return TIME.test(parts[1] ?? "") ? { kind: parts[0], time: parts[1]! } : fallback;
    case "weekly": {
      const day = Number(parts[1]);
      return Number.isInteger(day) && day >= 0 && day <= 6 && TIME.test(parts[2] ?? "")
        ? { kind: "weekly", day, time: parts[2]! }
        : fallback;
    }
    case "hours": {
      const every = Number(parts[1]);
      return Number.isInteger(every) && every >= 1 && every <= SETUP_MAX_EVERY_HOURS
        ? { kind: "hours", every }
        : fallback;
    }
    case "once":
      return DATE.test(parts[1] ?? "") && TIME.test(parts[2] ?? "")
        ? { kind: "once", date: parts[1]!, time: parts[2]! }
        : fallback;
    default:
      return fallback;
  }
}

/** The answers a draft link carries, or null when the search holds no draft. */
export function parseSetupDraft(search: string, now: Date): SetupAnswers | null {
  const params = new URLSearchParams(search);
  const pattern = params.get("pattern");
  if (!pattern || !GUIDED_SETUP_PATTERNS.includes(pattern as GuidedSetupPattern)) {
    return null;
  }
  const guided = pattern as GuidedSetupPattern;
  const defaults = defaultSetupHearing(guided);
  const failures = params.get("failures") ?? "";
  const cooldown = params.get("cooldown") ?? "";
  const hearing: SetupHearing = {
    notify: flag(params.get("notify"), defaults.notify),
    conversation: flag(params.get("conversation"), defaults.conversation),
    items: flag(params.get("items"), defaults.items),
    quiet: flag(params.get("quiet"), defaults.quiet),
    failuresAfter: FAILURE_CHOICES.has(failures)
      ? failures === "default" || failures === "off"
        ? failures
        : Number(failures)
      : defaults.failuresAfter,
    failureCooldownMinutes: COOLDOWN_CHOICES.has(cooldown)
      ? Number(cooldown)
      : defaults.failureCooldownMinutes,
  };
  return {
    pattern: guided,
    title: oneLine(params.get("title"), SETUP_DRAFT_TITLE_MAX),
    instruction: (params.get("instruction") ?? "")
      .replace(/[^\P{Cc}\n\t]/gu, " ")
      .replace(BIDI_CONTROLS, "")
      .trim()
      .slice(0, SETUP_DRAFT_INSTRUCTION_MAX),
    when: readWhen(params.get("when"), defaultSetupWhen(guided, now)),
    hearing,
  };
}

function whenValue(when: SetupWhen): string {
  switch (when.kind) {
    case "hours":
      return `hours~${when.every}`;
    case "weekly":
      return `weekly~${when.day}~${when.time}`;
    case "once":
      return `once~${when.date}~${when.time}`;
    default:
      return `${when.kind}~${when.time}`;
  }
}

/** The search of a draft link for a set of answers: `?setup&pattern=...`. */
export function setupDraftSearch(answers: SetupAnswers): string {
  const params = new URLSearchParams({
    pattern: answers.pattern,
    title: answers.title.trim(),
    instruction: answers.instruction.trim(),
    when: whenValue(answers.when),
    notify: answers.hearing.notify ? "1" : "0",
    conversation: answers.hearing.conversation ? "1" : "0",
    items: answers.hearing.items ? "1" : "0",
    quiet: answers.hearing.quiet ? "1" : "0",
    failures: String(answers.hearing.failuresAfter),
    cooldown: String(answers.hearing.failureCooldownMinutes),
  });
  return `?setup&${params.toString()}`;
}
