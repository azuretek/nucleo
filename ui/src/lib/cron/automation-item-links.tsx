import { onSettled } from "solid-js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { t } from "../reactive/i18n.ts";
import { openAutomationItem } from "./automation-item-open.ts";
import { automationItemRefFromHref } from "./automation-item-ref.ts";

const prompted = new Set<string>();

function promptAutomationItemFromLocation(
  context: ApplicationContext,
  location: { pathname: string; search: string },
): void {
  const ref = automationItemRefFromHref(location.pathname + location.search, context.basePath);
  if (!ref || prompted.has(ref)) {
    return;
  }
  prompted.add(ref);
  void showConfirmDialog({
    title: t("chat.messages.automationItem.openTitle"),
    message: t("chat.messages.automationItem.openMessage"),
    confirmLabel: t("chat.messages.automationItem.open"),
  }).then(
    (confirmed) => (confirmed ? openAutomationItem(context, ref) : false),
    () => false,
  );
}

export function AutomationItemLinks(props: { context: ApplicationContext }) {
  onSettled(() => {
    const { context } = props;
    const check = () => {
      const state = context.router.getState();
      if (context.gateway.snapshot.phase === "connected" && state.status === "success") {
        promptAutomationItemFromLocation(context, state.location);
      }
    };
    const stopRouter = context.router.subscribe(check);
    const stopGateway = context.gateway.subscribe(check);
    check();
    return () => {
      stopRouter();
      stopGateway();
    };
  });
  return null;
}
