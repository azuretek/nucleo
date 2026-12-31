import { isSessionRouteId } from "../app-route-paths.ts";
import type { ApplicationRouter } from "../app-routes.ts";
import { projectSource } from "../lib/reactive/projection.ts";
import { selectShellRouteState } from "./app-host-route-state.ts";
import type { ConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import type { ApplicationGateway } from "./gateway.ts";

/** A bound for a Gateway that keeps connecting without ever delivering the opened chat. */
const CHROME_HOLD_MAX_MS = 15_000;
const PROGRESSING_PHASES = new Set(["connecting", "starting", "connected"]);

/**
 * On a chat route's first load the opened transcript draws before the chrome around it: the
 * sidebar and the header's heavier controls are held until the pane has drawn its transcript,
 * the Gateway cannot deliver it, or the bound passes, so nothing is withheld for long. The
 * header itself and the composer are never held.
 */
export function holdChromeForOpenedChat(
  coordinator: ConnectionBootstrapCoordinator,
  gateway: Pick<ApplicationGateway, "subscribe">,
  router: Pick<ApplicationRouter, "subscribe" | "getState">,
  routeId: string | null,
): void {
  if (!isSessionRouteId(routeId)) {
    return;
  }
  coordinator.holdChrome();
  let progressed = false;
  const stopWatching = gateway.subscribe((snapshot) => {
    if (PROGRESSING_PHASES.has(snapshot.phase)) {
      progressed = true;
      return;
    }
    if (progressed || snapshot.phase !== "stopped") {
      coordinator.releaseChrome();
    }
  });
  // Leaving the opened chat for another kind of page ends its first load; routes the router
  // presents before the chat itself are not a departure.
  let presentedChat = false;
  const stopRouting = router.subscribe(() => {
    const presented = selectShellRouteState(router.getState()).routeId;
    if (!presented) {
      return;
    }
    if (isSessionRouteId(presented)) {
      presentedChat = true;
    } else if (presentedChat) {
      coordinator.releaseChrome();
    }
  });
  const timer = setTimeout(() => coordinator.releaseChrome(), CHROME_HOLD_MAX_MS);
  coordinator.onChromeRelease(() => {
    clearTimeout(timer);
    stopWatching();
    stopRouting();
  });
}

/** Whether the held chrome may render; without a held coordinator it renders at once. */
export function createFirstLoadChromeGate(
  coordinator: ConnectionBootstrapCoordinator | undefined,
): () => boolean {
  const held = projectSource(coordinator, {
    read: (current) => current?.chromeHeld ?? false,
    subscribe: (current, notify) => current?.onChromeRelease(notify) ?? (() => undefined),
    equality: (previous, next) => previous === next,
  });
  return () => !held.read();
}
