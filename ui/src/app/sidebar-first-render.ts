import { isSessionRouteId } from "../app-route-paths.ts";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import type { ApplicationGateway } from "./gateway.ts";

/** A bound for a Gateway that keeps connecting without ever delivering the opened chat. */
const SIDEBAR_HOLD_MAX_MS = 15_000;
const PROGRESSING_PHASES = new Set(["connecting", "starting", "connected"]);

/**
 * On a chat route's first load the opened transcript draws before the sidebar: the sidebar
 * is held until the pane reports its transcript ready, the Gateway cannot deliver it, or the
 * bound passes, so navigation is never withheld for long.
 */
export function holdSidebarForOpenedChat(
  coordinator: ConnectionBootstrapCoordinator,
  gateway: Pick<ApplicationGateway, "subscribe">,
  routeId: string | null,
): void {
  if (!isSessionRouteId(routeId)) {
    return;
  }
  coordinator.holdSidebar();
  let progressed = false;
  const stopWatching = gateway.subscribe((snapshot) => {
    if (PROGRESSING_PHASES.has(snapshot.phase)) {
      progressed = true;
      return;
    }
    if (progressed || snapshot.phase !== "stopped") {
      coordinator.releaseSidebar();
    }
  });
  const timer = setTimeout(() => coordinator.releaseSidebar(), SIDEBAR_HOLD_MAX_MS);
  coordinator.onSidebarRelease(() => {
    clearTimeout(timer);
    stopWatching();
  });
}
