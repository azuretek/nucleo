import { homeStringsForLocale, escapeUiText } from "./home-strings.mjs";

export function docsQuickNav(slug, icon, locale = "en") {
  const [heading, overview, quickstart, installation, onboarding, configuration, documentation] = homeStringsForLocale(locale).navigation;
  // Núcleo's own quick links; the upstream ones named pages this site does not carry.
  const links = [[overview, "index", "book-open"], ["Install", "install", "download"], ["Update and roll back", "update", "refresh-cw"], ["Run it day to day", "manage", "terminal"], ["Núcleo app", "clients", "message-circle"], ["Get help", "help", "life-buoy"]];
  return `<nav class="docs-quick-nav" aria-label="${escapeUiText(heading)}"><h2>${escapeUiText(heading)}</h2>${links.map(([label, path, glyph]) => `<a class="nav-link${slug === path ? " active" : ""}" href="/${path}"${slug === path ? ' aria-current="page"' : ""}>${icon(glyph)}<span>${escapeUiText(label)}</span></a>`).join("")}</nav><p class="docs-nav-label">${escapeUiText(documentation)}</p>`;
}
