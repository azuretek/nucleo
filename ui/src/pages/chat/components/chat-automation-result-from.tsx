import "./chat-attribution.css";
import { pathForRoute } from "../../../app-route-paths.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { t } from "../../../lib/reactive/i18n.ts";

registerChatMessageMetadataEnglish();

export function AutomationItemFrom(props: {
  source: { automationTitle: string; sourceSessionKey: string };
}) {
  return (
    <span
      class="chat-reply-attribution chat-reply-attribution--forwarded"
      data-automation-item-from=""
    >
      <span class="chat-reply-attribution__icon" aria-hidden="true">
        <Icon name="clock" />
      </span>{" "}
      <span>{t("chat.messages.automationItem.contextFrom")}</span>{" "}
      <a
        class="markdown-session-link markdown-session-link--titled markdown-session-link--automation"
        data-session-key={props.source.sourceSessionKey}
        role="link"
        tabindex="0"
      >
        <span class="session-label" textContent={props.source.automationTitle} />
      </a>
      <span>{" · " + t("chat.messages.automationItem.untrustedNote")}</span>
    </span>
  );
}

export function AutomationResultFrom(props: {
  source: { jobId: string; runId: string; title: string };
  basePath?: string;
}) {
  return (
    <span
      class="chat-reply-attribution chat-reply-attribution--forwarded"
      data-automation-result-from=""
    >
      <span class="chat-reply-attribution__icon" aria-hidden="true">
        <Icon name="clock" />
      </span>{" "}
      <span>{t("chat.messages.forwardedFrom")}</span>{" "}
      <a
        class="markdown-session-link markdown-session-link--titled markdown-session-link--automation"
        href={`${pathForRoute("cron", props.basePath)}?${new URLSearchParams({ job: props.source.jobId, run: props.source.runId })}`}
        data-cron-run-link=""
      >
        <span class="session-label" textContent={props.source.title} />
      </a>
    </span>
  );
}
