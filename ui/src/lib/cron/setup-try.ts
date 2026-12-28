/**
 * "Try it now" for the setup guide: one run of exactly what Create would save, without leaving an
 * automation behind and without telling anyone unless the person asks to see the notification.
 *
 * Neither upstream nor this tree has a way to run a definition that is not saved: `cron.run`
 * starts a saved job. So the trial composes the existing calls with the person's own authority:
 * `cron.add` saves a turned-off copy that cannot fire on its schedule and has no delivery,
 * result notification, result conversation or failure alert; `cron.run` runs it once and waits;
 * `cron.remove` deletes it, whatever happened. Every call is checked by the same policy as the
 * editor's own.
 */
import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  NOTIFICATION_PUSH_BODY_MAX,
  automationResultNotificationLines,
  automationResultText,
  stripResultLinks,
  type AutomationRunRecord,
} from "../../../../src/cron/automation-result-text.js";
import { sanitizeExecApprovalDisplayText } from "../../../../src/infra/exec-approval-text-sanitize.js";
import type { CronRunLogEntry } from "../../api/types.ts";
import { redactToolDetail } from "../browser-redact.ts";

/** The label that marks a trial copy, so a copy left by a lost connection can be recognised. */
export const SETUP_TRIAL_LABEL = "setup.trial";
/** How long a trial waits for its run, the longest an unattended agent turn usually takes. */
export const SETUP_TRIAL_WAIT_MS = 5 * 60_000;
/** The most of a trial's output the guide shows; the rest is in the run history of a saved job. */
export const SETUP_TRIAL_OUTPUT_MAX = 4_000;
const TITLE_MAX = 80;

type RequestClient = {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
};

export type SetupTrialOutcome = {
  status: "ok" | "error" | "skipped" | "timeout";
  /** The run's output as plain, bounded text; it came from the automation, not from Núcleo. */
  output?: string;
  /** True when the run had nothing to report, so a real run would stay quiet. */
  quiet: boolean;
  /** The result notification a real run would raise, when it is turned on and the run had one. */
  notification?: { title: string; body: string };
  error?: string;
  /** The trial copy could not be removed; the person is told its name to delete it. */
  leftBehind?: string;
};

/**
 * The trial copy of a create request: saved turned off, so its schedule never fires, and with
 * every way of reaching someone switched off unless the person chose to see the notification.
 */
export function buildSetupTrialRequest(
  request: Record<string, unknown>,
  options: { title: string; sendNotification: boolean },
): Record<string, unknown> {
  const {
    deleteAfterRun: _deleteAfterRun,
    notifyOnResult: _notifyOnResult,
    resultConversation: _resultConversation,
    ...rest
  } = request;
  const labels = typeof request.labels === "object" && request.labels ? request.labels : {};
  return {
    ...rest,
    name: truncateUtf16Safe(`Try: ${options.title.trim() || "new automation"}`, TITLE_MAX),
    enabled: false,
    delivery: { mode: "none" },
    failureAlert: false,
    ...(options.sendNotification ? { notifyOnResult: true } : {}),
    labels: { ...labels, [SETUP_TRIAL_LABEL]: "true" },
  };
}

/** Plain, bounded text for automation output shown in the guide: never Markdown, links or HTML. */
export function plainTrialOutput(text: string): string {
  const plain = sanitizeExecApprovalDisplayText(
    redactToolDetail(stripResultLinks(flattenMarkdownToPlainText(text))),
  ).trim();
  return plain.length > SETUP_TRIAL_OUTPUT_MAX
    ? `${truncateUtf16Safe(plain, SETUP_TRIAL_OUTPUT_MAX - 1).trimEnd()}…`
    : plain;
}

/**
 * The result notification a finished run would raise, by the Gateway's own rules: the
 * automation's title as its source, and the first line of the result with its links removed,
 * flattened, masked and bounded, so a result cannot pass for the assistant, Núcleo or a prompt.
 */
export function previewResultNotification(
  run: AutomationRunRecord,
  title: string,
  command = false,
): { title: string; body: string } | undefined {
  const result = automationResultText(run);
  if (!result) {
    return undefined;
  }
  for (const line of automationResultNotificationLines(result, command)) {
    const body = sanitizeLine(line);
    if (body) {
      return {
        title:
          truncateUtf16Safe(sanitizeExecApprovalDisplayText(title.trim()), TITLE_MAX) ||
          "Automation",
        body,
      };
    }
  }
  return undefined;
}

function sanitizeLine(line: string): string | undefined {
  const text = sanitizeExecApprovalDisplayText(
    redactToolDetail(flattenMarkdownToPlainText(stripResultLinks(line)))
      .replace(/\s+/gu, " ")
      .trim(),
  );
  if (text.length <= NOTIFICATION_PUSH_BODY_MAX) {
    return text || undefined;
  }
  return `${truncateUtf16Safe(text, NOTIFICATION_PUSH_BODY_MAX - 1).trimEnd()}…`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type RunAck = {
  ok?: boolean;
  ran?: boolean;
  reason?: string;
  run?: CronRunLogEntry;
  finished?: boolean;
};

/** Runs a create request once as a trial and reports what a real run would show. */
export async function trySetupAutomation(
  client: RequestClient,
  request: Record<string, unknown>,
  options: { title: string; sendNotification: boolean; notifyOnResult: boolean },
): Promise<SetupTrialOutcome> {
  const trial = buildSetupTrialRequest(request, options);
  const added = await client.request<{ id?: string; job?: { id?: string } }>("cron.add", trial);
  const id = added.job?.id ?? added.id;
  if (!id) {
    return { status: "error", quiet: false, error: "The trial was not saved." };
  }
  let outcome: SetupTrialOutcome;
  try {
    outcome = await runTrial(client, id, options);
  } catch (error) {
    outcome = { status: "error", quiet: false, error: errorText(error) };
  }
  try {
    await client.request("cron.remove", { id });
  } catch {
    outcome = { ...outcome, leftBehind: String(trial.name) };
  }
  return outcome;
}

async function runTrial(
  client: RequestClient,
  id: string,
  options: { title: string; notifyOnResult: boolean },
): Promise<SetupTrialOutcome> {
  const ack = await client.request<RunAck>("cron.run", {
    id,
    mode: "force",
    waitTimeoutMs: SETUP_TRIAL_WAIT_MS,
  });
  if (ack.ok === false || ack.ran === false) {
    return { status: "skipped", quiet: false, error: ack.reason };
  }
  let run = ack.run;
  if (!run && ack.finished) {
    const page = await client.request<{ entries?: CronRunLogEntry[] }>("cron.runs", {
      id,
      limit: 1,
    });
    run = page.entries?.[0];
  }
  if (!run) {
    return { status: "timeout", quiet: false };
  }
  const status = run.status === "ok" ? "ok" : run.status === "skipped" ? "skipped" : "error";
  const summary = run.summary?.trim();
  const notification = previewResultNotification(run, options.title);
  return {
    status,
    quiet: status === "ok" && !automationResultText(run),
    ...(summary ? { output: plainTrialOutput(summary) } : {}),
    ...(options.notifyOnResult && notification ? { notification } : {}),
    ...(status !== "ok" && run.error ? { error: plainTrialOutput(run.error) } : {}),
  };
}
