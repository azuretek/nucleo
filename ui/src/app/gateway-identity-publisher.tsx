import { createEffect, createMemo } from "solid-js";
import { CONTROL_UI_BUILD_INFO } from "../build-info.ts";
import {
  gatewayIdentity,
  publishGatewayIdentity,
  webAppIdentity,
} from "../lib/product-identity.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";

/**
 * Keeps __NUCLEO_GATEWAY_IDENTITY__ equal to the live connection's hello, so a client's own About
 * shows the gateway that is running now. Renders nothing.
 */
export function GatewayIdentityPublisher() {
  const context = useApplication();
  const gateway = createMemo(() => projectGateway(context.gateway));
  createEffect(
    () => gatewayIdentity(gateway().read().snapshot.hello?.server),
    (live) => {
      publishGatewayIdentity({ gateway: live, webApp: webAppIdentity(CONTROL_UI_BUILD_INFO) });
    },
  );
  return null;
}
