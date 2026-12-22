import { isNativeEmbedHost } from "../../app/native-web-chrome.ts";
import { nucleoDocsUrl } from "../../lib/product-links.ts";

export type PluginsHubTab = "plugins" | "skills" | "skill-workshop" | "templates";

export const PLUGINS_HUB_PANEL_ID = "plugins-hub-panel";

/**
 * The Customize sidebar lists these pages; the native apps have no sidebar, so
 * there the pages keep their header tabs.
 */
export function pluginsHubTabsShown(): boolean {
  return isNativeEmbedHost();
}

/** A Customize page's content, labelled by its tab while the tabs show. */
export function pluginsHubPanel(tab: PluginsHubTab) {
  return pluginsHubTabsShown()
    ? {
        id: PLUGINS_HUB_PANEL_ID,
        role: "tabpanel" as const,
        "aria-labelledby": `plugins-tab-${tab}`,
      }
    : { id: PLUGINS_HUB_PANEL_ID };
}

export const PLUGINS_HUB_DOCS_URLS: Record<PluginsHubTab, string> = {
  plugins: nucleoDocsUrl("plugins/manage-plugins"),
  skills: nucleoDocsUrl("tools/skills"),
  "skill-workshop": nucleoDocsUrl("tools/skill-workshop"),
  templates: nucleoDocsUrl("concepts/agents-and-templates"),
};
