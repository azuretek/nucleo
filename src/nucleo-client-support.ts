// ★ Which Núcleo app builds this gateway supports, and where a person gets a newer one.
//
// The ONE owner of these values. The gateway advertises them in hello-ok.server.clients, the
// Control UI republishes the running app's entry on __NUCLEO_GATEWAY_IDENTITY__ (see
// ui/src/lib/product-identity.ts), and the app reads it there with the read it already runs. An
// app older than minVersion then shows an update prompt that links to these pages, instead of
// failing silently against a gateway that needs something it lacks. The app hardcodes none of it,
// so a gateway release that needs a newer app says so here and every installed app hears it on
// its next connection, and moving a link never waits for a client release.
//
// minVersion is the oldest app build this gateway is known to work with. Raise it in the same
// change as the gateway change that needs a newer app, and never ahead of one: a prompt with
// nothing behind it teaches people to ignore the prompt. The floor today is 0.0.1-dev.443, the
// first build that names itself to the gateway page (__NUCLEO_CLIENT_IDENTITY__); an older build
// sends no id, so no entry here can ever reach it.
//
// ids are the app's current shorthand and every one it used before, newest first, as the app's
// core/spec/naming.json lists them, because an installed older build still names itself by its
// old id and is the one most likely to need the prompt.
//
// capabilities name what this gateway offers that app, in the app's own vocabulary, so an app can
// tell a gateway that lacks a feature from one where the feature failed:
//   client-identity        the Control UI names the app first on every version surface
//   gateway-identity       the Control UI publishes the live gateway on __NUCLEO_GATEWAY_IDENTITY__
//   attention-withdrawals  attention.withdrawals.since, so an app clears what was read elsewhere
//   native-attention-push  push.native.register, so a closed phone app is still notified

/** Where a person installs the Núcleo app, on any platform. */
export const NUCLEO_CLIENT_INSTALL_URL = "https://nucleo.azuretek.com/clients";
/** Every Núcleo app build, the newest first. */
export const NUCLEO_CLIENT_RELEASES_URL = "https://github.com/azuretek/nucleo-client/releases";

const FLOOR = "0.0.1-dev.443";
const EVERY_APP = ["client-identity", "gateway-identity", "attention-withdrawals"] as const;

export type NucleoClientSupport = Readonly<{
  id: string;
  previousIds: readonly string[];
  minVersion: string;
  capabilities: readonly string[];
  installUrl: string;
  releasesUrl: string;
}>;

function entry(
  id: string,
  previousIds: readonly string[],
  capabilities: readonly string[],
): NucleoClientSupport {
  return Object.freeze({
    id,
    previousIds: Object.freeze([...previousIds]),
    minVersion: FLOOR,
    capabilities: Object.freeze([...capabilities]),
    installUrl: NUCLEO_CLIENT_INSTALL_URL,
    releasesUrl: NUCLEO_CLIENT_RELEASES_URL,
  });
}

export const NUCLEO_CLIENT_SUPPORT: readonly NucleoClientSupport[] = Object.freeze([
  entry("nucleo-desktop", ["chela-desktop"], EVERY_APP),
  entry("nucleo-mobile", ["chela-mobile"], [...EVERY_APP, "native-attention-push"]),
  entry("nucleo-android", ["chela-android"], [...EVERY_APP, "native-attention-push"]),
]);

/** What hello-ok.server.clients carries: a fresh, plain copy per hello. */
export function resolveNucleoClientSupport(): NucleoClientSupport[] {
  return NUCLEO_CLIENT_SUPPORT.map((client) => ({
    ...client,
    previousIds: [...client.previousIds],
    capabilities: [...client.capabilities],
  }));
}
