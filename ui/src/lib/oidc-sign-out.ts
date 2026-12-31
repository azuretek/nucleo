/**
 * Ends this browser's OpenID Connect session. The Gateway revokes the session and clears its
 * cookie first, so a reconnect cannot pair again on it; only then does the browser drop the
 * device token it paired, and reload into the login gate.
 */
export async function signOutOfOidcSession(params: {
  signOutPath: string;
  basePath: string;
  forgetDeviceToken: () => boolean;
  fetchImpl?: typeof fetch;
  navigate?: (href: string) => void;
}): Promise<boolean> {
  const response = await (params.fetchImpl ?? fetch)(params.signOutPath, {
    method: "POST",
    credentials: "same-origin",
    // The 303 to the base path is the success answer; following it would load the document.
    redirect: "manual",
  }).catch(() => null);
  if (!response || !(response.type === "opaqueredirect" || response.ok)) {
    return false;
  }
  params.forgetDeviceToken();
  (params.navigate ?? ((href) => window.location.assign(href)))(params.basePath + "/");
  return true;
}
