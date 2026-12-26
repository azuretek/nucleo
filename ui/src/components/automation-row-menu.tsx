import { createMemo, createSignal, onSettled } from "solid-js";
import type { CronCompactJob } from "../api/types.ts";
import { readGatewayOperatorAccess } from "../app/operator-access.ts";
import {
  watchCronJobDefinition,
  type CronJobObservation,
} from "../lib/cron/watch-job-definition.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { SidebarDropdown, renderSidebarMenuAction } from "./app-sidebar-dropdown.tsx";
import { performAutomationRowAction, type AutomationRowAction } from "./automation-row-actions.ts";
import { resolveSidebarAttentionKey } from "./sidebar-attention-dismissals.ts";
import type { MenuItem } from "./solid/menu.tsx";

export type AutomationMenuPoint = { id: string; anchor: HTMLElement; x: number; y: number };

/** Compact inventory rows omit ownership, configuration revisions and script-copy restrictions.
 * Only the open menu observes a full definition. */
export function AutomationRowMenu(props: {
  point: AutomationMenuPoint;
  job: CronCompactJob;
  currentJob: () => CronCompactJob | undefined;
  unread: boolean;
  onClose: () => void;
  onRemoved: () => void;
  navigate: (search: string) => void;
  onFixWithAgent?: () => void;
  /** Label re-enabling "Turn back on", as every Activity control does. */
  turnBackOn?: boolean;
}) {
  const app = useApplication();
  const [state, publish] = createSignal<CronJobObservation>({ loading: true, writable: false });
  let watch: ReturnType<typeof watchCronJobDefinition> | undefined;
  onSettled(() => {
    const observer = watchCronJobDefinition(app.gateway, props.point.id, publish);
    watch = observer;
    return () => observer.dispose();
  });
  const name = () => props.job.displayName ?? props.job.name;
  const items = createMemo<MenuItem[]>(() => {
    const observed = state();
    const job = observed.job;
    const locked = !observed.writable;
    const enabled = job?.enabled ?? props.job.enabled;
    const fixing = Boolean(props.onFixWithAgent);
    const item = renderSidebarMenuAction;
    return [
      ...(fixing ? [item("fix", t("cron.actions.fixWithAgent"), "wandSparkles")] : []),
      ...(enabled || job?.payloadSource?.kind !== "scriptCopy"
        ? [
            item("run", t(fixing ? "cron.actions.runAgain" : "cron.actions.runNow"), "zap", {
              disabled: locked || Boolean(observed.running),
            }),
          ]
        : []),
      item(
        "toggle",
        t(
          enabled
            ? "cron.actions.disable"
            : fixing || props.turnBackOn
              ? "cron.actions.turnBackOn"
              : "cron.actions.enable",
        ),
        enabled ? "pause" : "play",
        { disabled: locked },
      ),
      item("edit", t("cron.detail.edit"), "pencil", { disabled: locked }),
      item("clone", t("cron.actions.clone"), "copy", {
        disabled: locked || !readGatewayOperatorAccess(app.gateway.snapshot).canAdmin,
      }),
      ...(props.unread
        ? [
            item("read", t("cron.actions.markRead"), "checkCheck", {
              disabled: !resolveSidebarAttentionKey(app.gateway),
            }),
          ]
        : []),
      {
        ...item("remove", t("cron.actions.remove"), "trash", { disabled: locked }),
        variant: "danger",
      },
    ];
  });
  async function select(id: string) {
    const row = props.job;
    if (id === "fix") {
      props.onFixWithAgent?.();
      return;
    }
    if (id === "read" && row.lastMeaningfulResult) {
      app.sidebarAttention.markAutomationResultRead(row.id, row.lastMeaningfulResult.atMs);
      return;
    }
    await performAutomationRowAction(app, id as AutomationRowAction, state(), () => watch?.run(), {
      currentJob: props.currentJob,
      navigate: props.navigate,
      onRemoved: props.onRemoved,
    });
  }
  return (
    <SidebarDropdown
      position={props.point}
      anchor={props.point.anchor}
      label={t("cron.actions.moreJob", { name: name() })}
      class="sidebar-customize-menu"
      items={items()}
      onSelect={(id) => void select(id)}
      onClose={props.onClose}
    />
  );
}
