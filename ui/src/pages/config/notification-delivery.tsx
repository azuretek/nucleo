import { onSettled, Show } from "solid-js";
import { SettingsRow } from "../../components/solid/settings-ui.tsx";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import { NotificationDeliveryState } from "./notification-delivery-state.ts";
import { SettingsSectionHeader } from "./settings-section-header.tsx";
import { SettingsSelectRow } from "./settings-select-row.tsx";

export function NotificationDelivery() {
  const context = useOptionalApplication();
  const { owner: state, view } = projectCallbackOwner(
    (publish) =>
      new NotificationDeliveryState(publish, (error) => {
        showToast({
          severity: "error",
          message:
            error.kind === "unconfirmed"
              ? t("configView.notifications.deliveryChangeUnconfirmed")
              : error.message || t("configView.notifications.updateFailed"),
        });
      }),
    (owner) => owner,
  );
  if (context) {
    onSettled(() => {
      const stop = context.gateway.subscribe((snapshot) => state.sync(snapshot));
      state.sync(context.gateway.snapshot);
      return () => {
        stop();
        state.dispose();
      };
    });
  }
  const disabled = () => view.read().disabled;
  return (
    <Show when={view.read().visible}>
      <section class="settings-section">
        <SettingsSectionHeader title={t("configView.notifications.delivery")} />
        <p class="settings-row__desc">{t("configView.notifications.deliveryHint")}</p>
        <div class="settings-group">
          <SettingsSelectRow
            setting="notifications.delivery.sendTo"
            disabled={disabled()}
            title={t("configView.notifications.sendTo")}
            description={t("configView.notifications.sendToHint")}
            value={view.read().settings.sendTo}
            options={[
              { value: "every-device", label: t("configView.notifications.sendToEveryDevice") },
              { value: "device-in-use", label: t("configView.notifications.sendToDeviceInUse") },
            ]}
            onChange={(value) =>
              void state.update({
                sendTo: value === "device-in-use" ? "device-in-use" : "every-device",
              })
            }
          />
          <SettingsSelectRow
            setting="notifications.delivery.clearWhenViewed"
            disabled={disabled()}
            title={t("configView.notifications.clearWhenViewed")}
            description={t("configView.notifications.clearWhenViewedHint")}
            value={view.read().settings.clearWhenViewed}
            options={[
              { value: "phones", label: t("configView.notifications.clearOnPhones") },
              { value: "every-device", label: t("configView.notifications.clearOnEveryDevice") },
            ]}
            onChange={(value) =>
              void state.update({
                clearWhenViewed: value === "every-device" ? "every-device" : "phones",
              })
            }
          />
          <Show when={view.read().readError}>
            {(error) => <SettingsRow info title={error()} role="alert" />}
          </Show>
        </div>
      </section>
    </Show>
  );
}
