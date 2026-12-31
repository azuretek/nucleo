import type { HelloOk } from "../../packages/gateway-protocol/src/index.js";

type NucleoClient = NonNullable<HelloOk["server"]["clients"]>[number];

// Each value carries its reason beside it, so raising a floor or moving a link
// is one edit that also says why.
type Reasoned<T> = { value: T; reason: string };

const INSTALL_URL: Reasoned<string> = {
  value: "https://nucleo.azuretek.com/clients",
  reason: "The app's install page; moving it means changing this value, not shipping every client.",
};

const RELEASES_URL: Reasoned<string> = {
  value: "https://github.com/azuretek/nucleo-client/releases",
  reason: "Every published build of the app, newest first.",
};

const MIN_VERSION: Reasoned<string> = {
  value: "0.0.1-dev.440",
  reason:
    "0.0.1-dev.440 is the oldest build published at the releases link, and no gateway change needs a newer app yet. Raise a floor in the same change as the gateway change that needs it.",
};

const RENAMED_FROM_CHELA =
  "Builds made before the app was renamed from Chela still send their chela-* id, so each entry matches it too.";

const APPS = {
  "nucleo-desktop": {
    previousIds: { value: ["chela-desktop"], reason: RENAMED_FROM_CHELA },
    capabilities: {
      value: ["attention.notify"],
      reason:
        "A desktop window cannot hold a push subscription, so the gateway sends attention.notify to it while it is connected (nucleo/local-attention-notifications).",
    },
  },
  "nucleo-mobile": {
    previousIds: { value: ["chela-mobile"], reason: RENAMED_FROM_CHELA },
    capabilities: {
      value: ["push.native.register"],
      reason:
        "The iPhone app registers with push.native.register, and the gateway reaches it through the push relay while it is closed (nucleo/native-attention-push).",
    },
  },
  "nucleo-android": {
    previousIds: { value: ["chela-android"], reason: RENAMED_FROM_CHELA },
    capabilities: {
      value: ["push.native.register"],
      reason:
        "push.native.register accepts the android platform, so the gateway reaches the Android app through the push relay while it is closed (nucleo/native-attention-push).",
    },
  },
} satisfies Record<string, { previousIds: Reasoned<string[]>; capabilities: Reasoned<string[]> }>;

export const NUCLEO_CLIENTS: NucleoClient[] = Object.entries(APPS).map(([id, app]) => ({
  id,
  previousIds: [...app.previousIds.value],
  minVersion: MIN_VERSION.value,
  capabilities: [...app.capabilities.value],
  installUrl: INSTALL_URL.value,
  releasesUrl: RELEASES_URL.value,
}));
