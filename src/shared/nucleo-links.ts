// ★ The one owner of every link Núcleo shows people: its repository, releases, issue forms, its own
// site, and the Núcleo app. A resource Núcleo does not have (a website beyond its docs, Discord, X)
// has no constant here, so nothing can link to it.
//
// Núcleo's site (nucleo.azuretek.com, built from distro/docs/site, the Núcleo app's pages included) carries only
// what is ours: installing and running Núcleo, what it changes, its configuration, and the Núcleo app. For
// everything else Núcleo behaves as OpenClaw does, so nucleoDocsUrl sends any other page to the same
// page in OpenClaw's documentation. ui/src/lib/nucleo-links.test.ts holds NUCLEO_SITE_ROUTES equal to
// the site's navigation, and checks every docs link the Control UI makes against a real page.

/** `owner/name`, for the GitHub API and `gh`. */
export const NUCLEO_REPO_SLUG = "azuretek/nucleo";
export const NUCLEO_REPO_URL = `https://github.com/${NUCLEO_REPO_SLUG}`;
export const NUCLEO_RELEASES_URL = `${NUCLEO_REPO_URL}/releases`;
/** Núcleo's support is its issue forms: bug, docs bug and feature request. */
export const NUCLEO_SUPPORT_URL = `${NUCLEO_REPO_URL}/issues/new/choose`;
/** Only the template and a fixed title are sent to the public form. */
export const NUCLEO_SUGGEST_FEATURE_URL = `${NUCLEO_REPO_URL}/issues/new?template=feature_request.yml&title=%5BFeature%5D%3A%20Control%20UI%3A%20`;
/** The Núcleo app, the Núcleo client: its home, and its downloads. */
export const CLIENT_REPO_URL = "https://github.com/azuretek/nucleo-client";
export const CLIENT_RELEASES_URL = `${CLIENT_REPO_URL}/releases`;

/** Núcleo's own site. */
export const NUCLEO_SITE_ORIGIN = "https://nucleo.azuretek.com";
/** OpenClaw's documentation, for every page that is not Núcleo's own. */
export const UPSTREAM_DOCS_ORIGIN = "https://docs.openclaw.ai";

/** The pages Núcleo's site renders; held equal to distro/docs/site/docs.json by the links test. */
export const NUCLEO_SITE_ROUTES: ReadonlySet<string> = new Set([
  "",
  "install",
  "update",
  "manage",
  "design",
  "changes",
  "configuration",
  "releases",
  "help",
  "clients",
  "clients/install",
  "clients/pairing",
]);

/**
 * A documentation page by its path: Núcleo's site for a page it renders, and OpenClaw's
 * documentation for any other. `nucleoDocsUrl()` is Núcleo's home, `nucleoDocsUrl("update")` its
 * update page, and `nucleoDocsUrl("gateway/remote#tunnels")` OpenClaw's remote-access page.
 */
export function nucleoDocsUrl(page = ""): string {
  const hashAt = page.indexOf("#");
  const path = (hashAt === -1 ? page : page.slice(0, hashAt)).replace(/^\/+|\/+$/g, "");
  const hash = hashAt === -1 ? "" : page.slice(hashAt);
  const origin = NUCLEO_SITE_ROUTES.has(path) ? NUCLEO_SITE_ORIGIN : UPSTREAM_DOCS_ORIGIN;
  return path ? `${origin}/${path}${hash}` : `${origin}${hash ? `/${hash}` : ""}`;
}
