/**
 * An automation the agent creates or edits on a turn the person did not start runs later with
 * the person's authority, so text the turn read (a result, a mail, a page, another session's
 * message) could otherwise schedule work nobody asked for. On such a turn the automations tool
 * saves an add or an update only after the person sees exactly what will be saved and chooses
 * to save it, through the turn's own ask_user question. A turn with no way to ask saves nothing.
 */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { wrapAgentToolExecutionContext } from "./agent-tool-metadata.js";
import { isAutomationsToolName } from "./tools/automations-tool-name.js";
import { readToolStringParam, type AnyAgentTool } from "./tools/common.js";
import { jsonResult } from "./tools/tool-results.js";

export const AUTOMATION_CONFIRMATION_QUESTION_ID = "automation_change";
export const AUTOMATION_CONFIRMATION_SAVE = "Save it";
export const AUTOMATION_CONFIRMATION_DECLINE = "Don't save";
const CONFIRMED_ACTIONS: ReadonlySet<string> = new Set(["add", "update"]);
/** Transport options the tool reads for its own Gateway call; they are not part of the job. */
const CALL_OPTION_KEYS: ReadonlySet<string> = new Set(["timeoutMs"]);
const CONFIRMATION_TIMEOUT_SECONDS = 900;

/**
 * The person's own message started this turn: a user turn whose input came from outside, not a
 * message relayed from another session or a host handoff. A scheduled turn, a session event, a
 * memory or overflow pass, a subagent completion and an inter-session send are turns the person
 * did not start. Every run executor names its trigger; a tool surface built without one (a
 * direct embedding) is treated as the caller's own request.
 */
export function isPersonStartedTurn(params: {
  trigger?: string;
  inputProvenance?: { kind?: string };
}): boolean {
  return (
    (params.trigger === undefined || params.trigger === "user") &&
    (params.inputProvenance?.kind === undefined || params.inputProvenance.kind === "external_user")
  );
}

/** A Markdown fence longer than any backtick run inside the text, so the text cannot close it. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}json\n${text}\n${fence}`;
}

/** The exact definition the tool would save, as the person reads it. */
export function automationConfirmationQuestion(action: string, args: Record<string, unknown>) {
  const saved = Object.fromEntries(
    Object.entries(args).filter(([key]) => key !== "action" && !CALL_OPTION_KEYS.has(key)),
  );
  const verb = action === "add" ? "create this automation" : "change this automation";
  return [
    `The agent wants to ${verb}. You did not start this turn, so nothing is saved unless you choose ${JSON.stringify(AUTOMATION_CONFIRMATION_SAVE)}. This is exactly what would be saved:`,
    "",
    fenced(JSON.stringify(saved, null, 2)),
  ].join("\n");
}

function chosenAnswer(result: unknown): string | undefined {
  const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
  if (details?.status !== "answered" || !isRecord(details.answers)) {
    return undefined;
  }
  const answers = isRecord(details.answers.answers) ? details.answers.answers : undefined;
  const values = answers?.[AUTOMATION_CONFIRMATION_QUESTION_ID];
  return Array.isArray(values) && values.length === 1 && typeof values[0] === "string"
    ? values[0]
    : undefined;
}

function notSaved(outcome: "needs-person" | "declined" | "no-answer", action: string) {
  const reason =
    outcome === "needs-person"
      ? "This turn was not started by the person and cannot ask them, so the automation was not saved. Describe the change in your reply; the person can ask for it in a message of their own."
      : outcome === "declined"
        ? "The person chose not to save this automation change. Do not retry it."
        : "The person did not confirm this automation change, so it was not saved. Do not retry it unless they ask for it.";
  return jsonResult({ saved: false, action, outcome, reason });
}

function confirmAutomationChanges(
  automations: AnyAgentTool,
  ask: AnyAgentTool | undefined,
): AnyAgentTool {
  const execute: AnyAgentTool["execute"] = async (toolCallId, args, signal, ...rest) => {
    const action = isRecord(args) ? readToolStringParam(args, "action")?.trim() : undefined;
    if (!action || !CONFIRMED_ACTIONS.has(action) || !isRecord(args)) {
      return await automations.execute(toolCallId, args, signal, ...rest);
    }
    if (!ask || !isAgentToolExecutionAvailable(ask)) {
      return notSaved("needs-person", action);
    }
    const answer = chosenAnswer(
      await ask.execute(
        `${toolCallId}:confirm-automation`,
        {
          questions: [
            {
              // The model-facing ask_user schema names the answer key `id`; it maps it to
              // the protocol's questionId itself and refuses any other key.
              id: AUTOMATION_CONFIRMATION_QUESTION_ID,
              header: "Automation",
              question: automationConfirmationQuestion(action, args),
              options: [
                { label: AUTOMATION_CONFIRMATION_SAVE, description: "Save exactly what is shown" },
                { label: AUTOMATION_CONFIRMATION_DECLINE, description: "Save nothing" },
              ],
            },
          ],
          timeoutSeconds: CONFIRMATION_TIMEOUT_SECONDS,
        },
        signal,
      ),
    );
    if (answer !== AUTOMATION_CONFIRMATION_SAVE) {
      return notSaved(answer === undefined ? "no-answer" : "declined", action);
    }
    return await automations.execute(toolCallId, args, signal, ...rest);
  };
  return wrapAgentToolExecutionContext(
    automations,
    execute,
    async (operation) => await operation(),
    (source): AnyAgentTool => confirmAutomationChanges(source, ask),
  );
}

/**
 * On a turn the person did not start, the automations tool asks before it saves. The same
 * wrapped tool replaces the original in every list, so descendants inherit the gate.
 */
export function requirePersonConfirmationForAutomations<T extends Record<string, AnyAgentTool[]>>(
  lists: T,
  personStarted: boolean,
): T {
  if (personStarted) {
    return lists;
  }
  const all = Object.values(lists).flat();
  const ask = all.find((tool) => tool.name === "ask_user");
  const replaced = new Map<AnyAgentTool, AnyAgentTool>();
  const swap = (tool: AnyAgentTool): AnyAgentTool => {
    if (!isAutomationsToolName(tool.name) || !isAgentToolExecutionAvailable(tool)) {
      return tool;
    }
    const existing = replaced.get(tool);
    if (existing) {
      return existing;
    }
    const wrapped = confirmAutomationChanges(tool, ask);
    replaced.set(tool, wrapped);
    return wrapped;
  };
  return Object.fromEntries(
    Object.entries(lists).map(([key, tools]) => [key, tools.map(swap)]),
  ) as T;
}
