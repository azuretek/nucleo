/**
 * The unsent prompt "Set this up with the agent" opens a new chat with. It carries the pattern,
 * the person's own description and the choices made so far, and asks the agent to draft the
 * automation with them and answer with a setup guide link, never to save it: the link opens the
 * guide's review step with the draft filled in, where the person checks exactly what will run and
 * creates it. Nothing here grants the agent anything; its tools keep their normal policy.
 */
import { t } from "../../i18n/index.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { setupDraftSearch } from "./setup-draft.ts";
import type { SetupAnswers } from "./setup-patterns.ts";

registerCronEnglish();

const INSTRUCTION_MAX = 2_000;

function quoted(value: string): string {
  const text = value.trim();
  return JSON.stringify(
    text.length > INSTRUCTION_MAX ? `${text.slice(0, INSTRUCTION_MAX)}…` : text,
  );
}

/**
 * @param automationsUrl The absolute Automations page URL of this Control UI, without a search.
 */
export function buildSetupAgentPrompt(
  answers: SetupAnswers,
  timeZone: string,
  automationsUrl: string,
): string {
  return [
    t("cron.setup.agent.intro", { pattern: t(`cron.setup.patterns.${answers.pattern}.title`) }),
    "",
    t("cron.setup.agent.description", {
      value: answers.instruction.trim() ? quoted(answers.instruction) : t("cron.setup.agent.none"),
    }),
    t("cron.setup.agent.timeZone", { value: timeZone }),
    "",
    t("cron.setup.agent.link"),
    `${automationsUrl}${setupDraftSearch(answers)}`,
    "",
    t("cron.setup.agent.fields"),
    "",
    t("cron.setup.agent.confirm"),
  ].join("\n");
}
