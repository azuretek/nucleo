/**
 * The unsent prompt "Set this up with the agent" opens a new chat with. It carries the pattern,
 * the person's own description and the choices made so far, names the automations tool fields
 * those choices map to, and asks the agent to show exactly what will run and wait for a yes. The
 * agent's create still goes through the automations tool's normal policy and approvals; nothing
 * here grants it anything.
 */
import { t } from "../../i18n/index.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import {
  SETUP_PATTERN_LABEL,
  setupInstructionMessage,
  type SetupAnswers,
} from "./setup-patterns.ts";
import { setupScheduleFields } from "./setup-schedule.ts";

registerCronEnglish();

const INSTRUCTION_MAX = 2_000;

function quoted(value: string): string {
  const text = value.trim();
  return JSON.stringify(
    text.length > INSTRUCTION_MAX ? `${text.slice(0, INSTRUCTION_MAX)}…` : text,
  );
}

/** The automations tool job fields the guide's choices stand for. */
export function setupAgentJobFields(answers: SetupAnswers, timeZone: string) {
  const schedule = setupScheduleFields(answers.when, timeZone);
  const failure =
    answers.hearing.failuresAfter === "off"
      ? { failureAlert: false }
      : answers.hearing.failuresAfter === "default"
        ? {}
        : {
            failureAlert: {
              after: answers.hearing.failuresAfter,
              notificationsOnly: true,
              ...(answers.hearing.failureCooldownMinutes > 0
                ? { cooldownMs: answers.hearing.failureCooldownMinutes * 60_000 }
                : {}),
            },
          };
  return {
    ...(answers.title.trim() ? { description: answers.title.trim() } : {}),
    schedule:
      schedule.scheduleKind === "every"
        ? { kind: "every", everyMs: Number(schedule.everyAmount) * 3_600_000 }
        : schedule.scheduleKind === "at"
          ? { kind: "at", at: schedule.originalScheduleAt?.at ?? schedule.scheduleAt }
          : { kind: "cron", expr: schedule.cronExpr, tz: timeZone, staggerMs: 0 },
    ...(schedule.scheduleKind === "at" ? { deleteAfterRun: schedule.deleteAfterRun } : {}),
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: setupInstructionMessage(answers) || "…" },
    delivery: { mode: "none" },
    ...(answers.hearing.notify ? { notifyOnResult: true } : {}),
    ...(answers.hearing.conversation ? { resultConversation: true } : {}),
    ...failure,
    labels: { [SETUP_PATTERN_LABEL]: answers.pattern },
  };
}

export function buildSetupAgentPrompt(answers: SetupAnswers, timeZone: string): string {
  const lines = [
    t("cron.setup.agent.intro", { pattern: t(`cron.setup.patterns.${answers.pattern}.title`) }),
    "",
    t("cron.setup.agent.description", {
      value: answers.instruction.trim() ? quoted(answers.instruction) : t("cron.setup.agent.none"),
    }),
    t("cron.setup.agent.timeZone", { value: timeZone }),
    "",
    t("cron.setup.agent.fields"),
    "```json",
    JSON.stringify(setupAgentJobFields(answers, timeZone), null, 2),
    "```",
    "",
    t("cron.setup.agent.confirm"),
  ];
  return lines.join("\n");
}
