import { createSignal, Show } from "solid-js";
import type { CronRunLogEntry } from "../api/types.ts";
import { registerCronEnglish } from "../i18n/locales/en-cron.ts";
import { cronRunOpensConversation, openCronRunConversation } from "../lib/cron/run-conversation.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { Icon } from "./solid/icon.tsx";

registerEnglishCatalog(registerCronEnglish);

/** Opens a finished run as a conversation, for a run with a result or a failure to talk about. */
export function RunConversationAction(props: { entry: CronRunLogEntry; class: string }) {
  const context = useOptionalApplication();
  const [opening, setOpening] = createSignal(false);
  return (
    <Show when={context && cronRunOpensConversation(props.entry) ? context : undefined}>
      {(application) => (
        <div class={props.class}>
          <button
            type="button"
            class="btn btn--sm"
            data-run-conversation={props.entry.runId ?? ""}
            disabled={opening()}
            onClick={(event) => {
              event.stopPropagation();
              setOpening(true);
              void openCronRunConversation(application(), props.entry).finally(() =>
                setOpening(false),
              );
            }}
          >
            <Icon name="messageSquare" />
            {t("cron.runEntry.openConversation")}
          </button>
        </div>
      )}
    </Show>
  );
}
