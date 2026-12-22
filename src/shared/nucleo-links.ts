// ★ The one owner of every link Núcleo shows people: its repository, releases, issue forms, docs and
// the Chela client's downloads. Links go to Núcleo, never to OpenClaw; a resource Núcleo does not have
// (a website, Discord, X) has no constant here, so nothing can link to it.
//
// The docs are the fork's own `docs/` folder, read on GitHub. A docs page path is the same path the
// published OpenClaw docs used (`gateway/remote`, `channels`), so `docsUrl` maps it onto the file:
// `<page>.md`, or `<page>/index.md` for a section that is a folder. ui/src/lib/nucleo-links.test.ts
// proves every page and anchor the Control UI links to exists in `docs/`.

/** `owner/name`, for the GitHub API and `gh`. */
export const NUCLEO_REPO_SLUG = "azuretek/nucleo";
export const NUCLEO_REPO_URL = `https://github.com/${NUCLEO_REPO_SLUG}`;
export const NUCLEO_RELEASES_URL = `${NUCLEO_REPO_URL}/releases`;
/** Núcleo's support is its issue forms: bug, docs bug and feature request. */
export const NUCLEO_SUPPORT_URL = `${NUCLEO_REPO_URL}/issues/new/choose`;
/** Only the template and a fixed title are sent to the public form. */
export const NUCLEO_SUGGEST_FEATURE_URL = `${NUCLEO_REPO_URL}/issues/new?template=feature_request.yml&title=%5BFeature%5D%3A%20Control%20UI%3A%20`;
/** Chela, the Núcleo client: its home, and its downloads. */
export const CHELA_REPO_URL = "https://github.com/azuretek/chela";
export const CHELA_RELEASES_URL = `${CHELA_REPO_URL}/releases`;

const NUCLEO_DOCS_BASE = `${NUCLEO_REPO_URL}/blob/main/docs`;

/** Sections that are folders with an `index.md`; held equal to `docs/` by the links test. */
export const NUCLEO_DOCS_INDEX_PAGES: ReadonlySet<string> = new Set([
  "automation",
  "channels",
  "cli",
  "gateway",
  "gateway/security",
  "help",
  "install",
  "nodes",
  "platforms",
  "providers",
  "releases",
  "tools",
  "web",
]);

/**
 * A Núcleo docs page on GitHub, from the page path the docs use: `docsUrl("gateway/remote")`,
 * `docsUrl("web/control-ui#insecure-http")`, or `docsUrl()` for the docs home.
 */
export function nucleoDocsUrl(page = ""): string {
  const hashAt = page.indexOf("#");
  const path = (hashAt === -1 ? page : page.slice(0, hashAt)).replace(/^\/+|\/+$/g, "");
  const hash = hashAt === -1 ? "" : page.slice(hashAt);
  const file = !path
    ? "index.md"
    : NUCLEO_DOCS_INDEX_PAGES.has(path)
      ? `${path}/index.md`
      : `${path}.md`;
  return `${NUCLEO_DOCS_BASE}/${file}${hash}`;
}
