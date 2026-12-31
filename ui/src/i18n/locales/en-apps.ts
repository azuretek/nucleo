import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enApps = {
  appsPage: {
    missingApp:
      "This app isn’t available in this chat. If a local plugin needs an account, sign in on its page in Settings and open the link in a new chat.",
    sectionMobile: "On your phone",
    havePhone: "Already have the app?",
    pairDevice: "Pair your device",
    sectionDesktop: "On your desktop",
    sectionBrowser: "In your browser",
    sectionCommunity: "Community",
    ctaDownload: "Download the Núcleo app",
    ctaGetApp: "Get the Núcleo app",
    ctaSetupGuide: "Setup guide",
    ctaChromeWebStore: "Chrome Web Store",
    ctaOpenPlugins: "Open plugins",
    ctaBrowseClawHub: "Browse ClawHub",
    linkDocs: "Docs",
    linkSupport: "Support",
    cards: {
      ios: {
        title: "iPhone",
        desc: "The Núcleo app for iPhone: chat, talk and approve actions from your phone.",
      },
      macos: {
        title: "macOS",
        desc: "The Núcleo app for Mac: your Núcleo chats, approvals and notifications on the desktop.",
      },
      windows: {
        title: "Windows",
        desc: "The Núcleo app for Windows: your Núcleo chats, approvals and notifications on the desktop.",
      },
      linux: {
        title: "Linux",
        desc: "The Núcleo app for Linux, as an AppImage.",
      },
      chrome: {
        title: "Chrome extension",
        desc: "Let Núcleo drive your existing Chrome: tabs, pages, and forms.",
      },
      plugins: {
        title: "Plugins and ClawHub",
        desc: "Extend Núcleo with channels, tools, and skills from the community.",
      },
    },
  },
} satisfies TranslationMap;

export const registerAppsEnglish = Object.assign(
  () => {
    Object.assign(en, enApps);
  },
  { catalog: enApps },
);
