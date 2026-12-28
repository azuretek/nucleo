/**
 * The setup guide's patterns and what each one sets. A guided automation is an ordinary editor
 * form: the guide fills the same fields the advanced editor shows, so it saves through the same
 * request builder and stays editable there afterwards.
 */
import { DEFAULT_CRON_FORM } from "./editor-state.ts";
import { setupScheduleFields, type SetupWhen } from "./setup-schedule.ts";
import type { CronFormState } from "./types.ts";

/** The patterns the guide walks through; "Start from scratch" opens the advanced editor. */
export type GuidedSetupPattern = "brief" | "watch" | "reminder" | "report";

export const GUIDED_SETUP_PATTERNS: readonly GuidedSetupPattern[] = [
  "brief",
  "watch",
  "reminder",
  "report",
];

/** The label a guided automation carries, naming the pattern it was set up from. */
export const SETUP_PATTERN_LABEL = "setup.pattern";

/**
 * How a person hears about each run. `failuresAfter` is the number of failed runs in a row before
 * a failure notification; "default" keeps the automation's inherited failure alerts and "off"
 * turns them off. `failureCooldownMinutes` is the least time between two failure notifications;
 * 0 keeps the Gateway's own cooldown.
 */
export type SetupHearing = {
  notify: boolean;
  conversation: boolean;
  /** Each listed item opens its own conversation; only with `conversation`. */
  items: boolean;
  quiet: boolean;
  failuresAfter: number | "default" | "off";
  failureCooldownMinutes: number;
};

export type SetupAnswers = {
  pattern: GuidedSetupPattern;
  title: string;
  instruction: string;
  when: SetupWhen;
  hearing: SetupHearing;
};

const HEARING: Record<GuidedSetupPattern, SetupHearing> = {
  // A watcher speaks only when something changed, and one failed check is not yet news.
  watch: {
    notify: true,
    conversation: true,
    items: true,
    quiet: true,
    failuresAfter: 2,
    failureCooldownMinutes: 0,
  },
  // A brief is expected every time, so a single miss is worth hearing about.
  brief: {
    notify: true,
    conversation: true,
    items: true,
    quiet: false,
    failuresAfter: 1,
    failureCooldownMinutes: 0,
  },
  reminder: {
    notify: true,
    conversation: true,
    items: false,
    quiet: false,
    failuresAfter: "default",
    failureCooldownMinutes: 0,
  },
  report: {
    notify: true,
    conversation: true,
    items: true,
    quiet: false,
    failuresAfter: "default",
    failureCooldownMinutes: 0,
  },
};

/** The schedule each pattern starts from; every one can be changed in the When step. */
export function defaultSetupWhen(pattern: GuidedSetupPattern, now: Date): SetupWhen {
  switch (pattern) {
    case "watch":
      return { kind: "hours", every: 1 };
    case "reminder": {
      const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      const date = [
        tomorrow.getFullYear(),
        String(tomorrow.getMonth() + 1).padStart(2, "0"),
        String(tomorrow.getDate()).padStart(2, "0"),
      ].join("-");
      return { kind: "once", date, time: "09:00" };
    }
    case "report":
      return { kind: "weekly", day: 1, time: "09:00" };
    default:
      return { kind: "daily", time: "07:00" };
  }
}

export function defaultSetupHearing(pattern: GuidedSetupPattern): SetupHearing {
  return { ...HEARING[pattern] };
}

/** A fresh set of answers for a pattern, with its defaults filled in. */
export function startSetupAnswers(pattern: GuidedSetupPattern, now: Date): SetupAnswers {
  return {
    pattern,
    title: "",
    instruction: "",
    when: defaultSetupWhen(pattern, now),
    hearing: defaultSetupHearing(pattern),
  };
}

/**
 * The instruction the automation runs, with the result contract its hearing choice asks for.
 * Every unattended run is already told to stay quiet when an alert's condition is not met and to
 * return a requested report even when nothing changed; this names which of the two it is, in
 * words the person sees in the summary and can edit later.
 */
export function setupInstructionMessage(answers: Pick<SetupAnswers, "instruction" | "hearing">) {
  const instruction = answers.instruction.trim();
  if (!instruction) {
    return "";
  }
  const contract = answers.hearing.quiet ? SETUP_QUIET_CONTRACT : SETUP_ALWAYS_CONTRACT;
  const items =
    answers.hearing.conversation && answers.hearing.items ? `\n\n${SETUP_ITEMS_CONTRACT}` : "";
  return `${instruction}\n\n${contract}${items}`;
}

export const SETUP_QUIET_CONTRACT =
  "Only report what is new or changed since the last run. If nothing is new, there is nothing to report: stay quiet.";
/**
 * Asks an agent turn for the result item links contract (an `openclaw-items` block), the only
 * way an agent's final reply marks items; the Gateway strips the block from what people see.
 */
export const SETUP_ITEMS_CONTRACT =
  "When the result lists separate things I may want to act on, end your reply with an openclaw-items fenced block that marks each of those lines, with a short title and a card with the details you used.";
export const SETUP_ALWAYS_CONTRACT =
  "Always reply with the full result, even when nothing changed since the last run.";

/** The failure-alert fields a hearing choice stands for, as the editor's Failure alerts shows them. */
function failureFields(
  hearing: SetupHearing,
): Pick<CronFormState, "failureAlertMode" | "failureAlertAfter" | "failureAlertCooldownSeconds"> {
  if (hearing.failuresAfter === "off") {
    return { failureAlertMode: "disabled", failureAlertAfter: "", failureAlertCooldownSeconds: "" };
  }
  if (hearing.failuresAfter === "default") {
    return { failureAlertMode: "inherit", failureAlertAfter: "", failureAlertCooldownSeconds: "" };
  }
  return {
    // Notifications only: the person's own notification settings, no chat message or webhook.
    failureAlertMode: "notify",
    failureAlertAfter: String(Math.max(1, Math.floor(hearing.failuresAfter))),
    failureAlertCooldownSeconds:
      hearing.failureCooldownMinutes > 0 ? String(hearing.failureCooldownMinutes * 60) : "",
  };
}

/**
 * The editor form a set of answers fills in. Only fields the advanced editor itself edits are
 * set, so the saved request is exactly what the editor would send for the same choices.
 */
export function buildSetupForm(
  answers: SetupAnswers,
  timeZone: string,
  base: CronFormState = DEFAULT_CRON_FORM,
): CronFormState {
  return {
    ...base,
    description: answers.title.trim(),
    enabled: true,
    payloadKind: "agentTurn",
    payloadLocked: false,
    payloadText: setupInstructionMessage(answers),
    sessionTarget: "isolated",
    wakeMode: "now",
    deliveryMode: "none",
    notifyOnResult: answers.hearing.notify,
    resultConversation: answers.hearing.conversation,
    ...setupScheduleFields(answers.when, timeZone),
    ...failureFields(answers.hearing),
  };
}

/** The labels a guided automation is created with. */
export function setupLabels(pattern: GuidedSetupPattern): Record<string, string> {
  return { [SETUP_PATTERN_LABEL]: pattern };
}
