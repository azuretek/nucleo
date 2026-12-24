// ★ Núcleo's identity and the only resources this site links to.
//
// This site is a fork of the OpenClaw docs site, rebuilt from Núcleo's own docs/ and served at
// docs.azuretek.com. Every link a reader sees goes to Núcleo: its repository, releases, issue forms
// and these docs. A resource Núcleo does not have (a marketing site, Discord, social accounts) has no
// entry here, and nucleoContentLinks removes such links from the docs content at build time, so the
// source docs stay exactly as upstream wrote them.

export const brand = {
  name: "Núcleo",
  origin: "https://docs.azuretek.com",
  repository: "azuretek/nucleo",
  repoUrl: "https://github.com/azuretek/nucleo",
  releasesUrl: "https://github.com/azuretek/nucleo/releases",
  supportUrl: "https://github.com/azuretek/nucleo/issues/new/choose",
  clientUrl: "https://github.com/azuretek/chela",
};

// Hosts whose links point at OpenClaw resources Núcleo has no counterpart for. A link to one is
// unwrapped to its text. Running services the docs describe (ClawHub, the hosted relays) are not here.
const UNLINKED_HOSTS = new Set([
  "openclaw.ai",
  "www.openclaw.ai",
  "openclaw.org",
  "www.openclaw.org",
  "community.openclaw.ai",
  "discord.gg",
  "discord.com",
  "discordapp.com",
  "x.com",
  "twitter.com",
  "www.reddit.com",
  "reddit.com",
  "www.youtube.com",
  "www.tiktok.com",
  "www.linkedin.com",
  "www.instagram.com",
]);

/** Where a link in the docs content goes on this site, or null to unwrap it to its text. */
export function nucleoHref(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  if (!["http:", "https:"].includes(url.protocol)) return href;
  const host = url.hostname.toLowerCase();
  if (host === "docs.openclaw.ai" || host === "documentation.openclaw.ai") {
    return `${url.pathname}${url.search}${url.hash}` || "/";
  }
  if (host === "community.openclaw.ai") return brand.supportUrl;
  if (host === "github.com") {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0]?.toLowerCase() !== "openclaw") return href;
    if (parts[1]?.toLowerCase() !== "openclaw") return null;
    const rest = parts.slice(2);
    if (rest.length === 0) return brand.repoUrl;
    if (rest[0] === "releases" && rest.length === 1) return brand.releasesUrl;
    if (rest[0] === "issues" && (rest.length === 1 || rest[1] === "new")) return brand.supportUrl;
    return null;
  }
  if (UNLINKED_HOSTS.has(host)) {
    if (host === "x.com" || host === "twitter.com") {
      return url.pathname.split("/").filter(Boolean)[0]?.toLowerCase() === "openclaw" ? null : href;
    }
    if (host.endsWith("reddit.com")) return /^\/r\/openclaw\b/i.test(url.pathname) ? null : href;
    if (host.startsWith("discord")) return null;
    if (host.endsWith("youtube.com") || host.endsWith("tiktok.com") || host.endsWith("linkedin.com") || host.endsWith("instagram.com")) {
      return /openclaw|open_claw/i.test(url.pathname) ? null : href;
    }
    return null;
  }
  return href;
}

/** Rewrite every anchor in rendered article HTML per nucleoHref. */
export function nucleoContentLinks(html) {
  return html.replace(/<a\b([^>]*?)\bhref="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/g, (whole, before, href, after, text) => {
    const decoded = href.replace(/&amp;/g, "&");
    const next = nucleoHref(decoded);
    if (next === null) return `<span>${text}</span>`;
    if (next === decoded) return whole;
    return `<a${before}href="${next.replace(/&/g, "&amp;")}"${after}>${text}</a>`;
  });
}
