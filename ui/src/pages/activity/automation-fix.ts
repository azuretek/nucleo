import type { CronCompactJob, CronJob } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { showToast } from "../../lib/toast.ts";
import { buildAutomationFixPrompt } from "./automation-fix-prompt.ts";

/** Opens a new chat with the default agent, its composer holding a reviewable, unsent prompt. */
export async function fixAutomationWithAgent(
  context: ApplicationContext,
  row: CronCompactJob,
): Promise<void> {
  const client = context.gateway.snapshot.client;
  if (!client) {
    return;
  }
  const scope = gatewayPresentationScope(context.gateway);
  const isCurrent = () =>
    scope === gatewayPresentationScope(context.gateway) &&
    client === context.gateway.snapshot.client;
  try {
    const [job, agents, openWithDraft] = await Promise.all([
      client.request<CronJob>("cron.get", { id: row.id }).catch(() => undefined),
      context.agents.state.agentsList ?? context.agents.ensureList(),
      import("../new-session/draft-navigation-handoff.ts").then(
        ({ openNewSessionWithDraft }) => openNewSessionWithDraft,
      ),
    ]);
    if (!isCurrent()) {
      return;
    }
    openWithDraft(
      context,
      agents?.defaultId ?? "",
      buildAutomationFixPrompt(row, job?.id === row.id ? job : undefined),
    );
  } catch (error) {
    if (isCurrent()) {
      showToast({ severity: "error", message: formatUiError(error) });
    }
  }
}
