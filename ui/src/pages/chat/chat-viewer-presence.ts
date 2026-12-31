import { onCleanup } from "solid-js";
import { showAttentionSession } from "../../app/attention-view.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { sessionViewerPresenceForGateway } from "../../lib/session-viewer-presence.ts";
import type { ChatSplitLayout } from "./split-layout-types.ts";
import { visiblePanesOf } from "./split-layout.ts";

export function createChatViewerPresence() {
  const owner = {};
  let current: ApplicationGateway | undefined;
  function clear() {
    showAttentionSession(null);
    if (current) {
      sessionViewerPresenceForGateway(current).unwatch(owner);
      current = undefined;
    }
  }
  onCleanup(clear);
  return {
    clear,
    sync(
      gateway: ApplicationGateway | undefined,
      layout: ChatSplitLayout,
      narrow: boolean,
      unboundPaneIds: ReadonlySet<string>,
    ) {
      if (current !== gateway) {
        clear();
        current = gateway;
      }
      const visible = visiblePanesOf(layout, narrow).filter((pane) => !unboundPaneIds.has(pane.id));
      const shown = visible.find((pane) => pane.id === layout.activePaneId) ?? visible[0];
      showAttentionSession(shown?.sessionKey ?? null);
      if (gateway) {
        sessionViewerPresenceForGateway(gateway).watch(
          owner,
          visible.map((pane) => pane.sessionKey),
        );
      }
    },
  };
}
