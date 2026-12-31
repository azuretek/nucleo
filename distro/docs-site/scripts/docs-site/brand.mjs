// ★ Núcleo's identity and the only resources this site links to.
//
// The site renders Núcleo's own pages (distro/docs/site) and the Núcleo app's (azuretek/chela docs/site),
// assembled by assemble.mjs, and is served at nucleo.azuretek.com and on GitHub Pages. It carries only
// what is ours; for everything else Núcleo behaves as OpenClaw does, so a link to any docs page this
// site does not render goes to the same page in OpenClaw's documentation.

export const brand = {
  name: "Núcleo",
  origin: "https://nucleo.azuretek.com",
  repository: "azuretek/nucleo",
  repoUrl: "https://github.com/azuretek/nucleo",
  releasesUrl: "https://github.com/azuretek/nucleo/releases",
  supportUrl: "https://github.com/azuretek/nucleo/issues/new/choose",
  clientUrl: "https://nucleo.azuretek.com/chela",
  openclawDocs: "https://docs.openclaw.ai",
  plainHome: true,
};

// OpenClaw resources Núcleo does not point readers to: its marketing site, community and socials.
const UNLINKED = [
  /^(www\.)?openclaw\.(ai|org)$/u,
  /^community\.openclaw\.ai$/u,
  /^discord(app)?\.(gg|com)$/u,
];

function routeOf(pathname) {
  return pathname.replace(/\/+$/u, "").replace(/\.md$/u, "") || "/";
}

/**
 * Where a link in the page content goes, or null to unwrap it to its text.
 * builtRoutes is the set of routes this build renders; without it no root-relative link is rewritten.
 */
export function nucleoHref(href, builtRoutes) {
  if (href.startsWith("/") && !href.startsWith("//")) {
    if (!builtRoutes || href.startsWith("/assets/")) return href;
    const url = new URL(href, "https://local.invalid");
    return builtRoutes.has(routeOf(url.pathname)) ? href : brand.openclawDocs + href;
  }
  let url;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  if (!["http:", "https:"].includes(url.protocol)) return href;
  const host = url.hostname.toLowerCase();
  if (host === "docs.openclaw.ai") {
    const local = url.pathname + url.search + url.hash;
    return builtRoutes?.has(routeOf(url.pathname)) ? local : href;
  }
  if (host === "community.openclaw.ai") return brand.supportUrl;
  if (UNLINKED.some((re) => re.test(host))) return null;
  if (host === "x.com" || host === "twitter.com") {
    return url.pathname.split("/").filter(Boolean)[0]?.toLowerCase() === "openclaw" ? null : href;
  }
  return href;
}

/** Rewrite every anchor in rendered article HTML per nucleoHref. */
export function nucleoContentLinks(html, builtRoutes) {
  return html.replace(/<a\b([^>]*?)\bhref="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/g, (whole, before, href, after, text) => {
    const decoded = href.replace(/&amp;/g, "&");
    const next = nucleoHref(decoded, builtRoutes);
    if (next === null) return `<span>${text}</span>`;
    if (next === decoded) return whole;
    return `<a${before}href="${next.replace(/&/g, "&amp;")}"${after}>${text}</a>`;
  });
}
