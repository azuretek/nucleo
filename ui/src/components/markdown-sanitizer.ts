import DOMPurify from "dompurify";
import { CONTROL_UI_ROOT_PUBLIC_ASSETS } from "../../../src/gateway/control-ui-root-assets.js";
import { routeIdFromPath } from "../app-route-paths.ts";
import { resolveControlUiPaths } from "../app/browser.ts";
import { nucleoDocsUrl } from "../lib/product-links.ts";

const allowedTags = [
  "a",
  "b",
  "blockquote",
  "br",
  "button",
  "code",
  "del",
  "details",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "input",
  "li",
  "ol",
  "openclaw-person-reference",
  "openclaw-markdown-math",
  "openclaw-template-artwork",
  "p",
  "pre",
  "s",
  "span",
  "strong",
  "summary",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
  "img",
];

const allowedAttrs = [
  "checked",
  "profile-id",
  "label",
  "class",
  "disabled",
  "href",
  "open",
  "rel",
  "target",
  "tabindex",
  "title",
  "start",
  "src",
  "alt",
  "data-code",
  "data-display",
  "data-code-encoding",
  "data-code-highlight",
  "data-file-kind",
  "data-file-line",
  "data-file-path",
  "data-file-document-relative",
  "data-link-favicon-host",
  "data-template-package",
  "aria-haspopup",
  "data-session-key",
  "data-session-href",
  "data-table-interactions",
  "type",
  "aria-expanded",
  "aria-label",
  "aria-pressed",
  "role",
];
const sanitizeOptions = {
  ALLOWED_TAGS: allowedTags,
  ALLOWED_ATTR: allowedAttrs,
  ADD_DATA_URI_TAGS: ["img"],
  CUSTOM_ELEMENT_HANDLING: {
    tagNameCheck: /^openclaw-markdown-math$/u,
    attributeNameCheck: /^(?:class|data-display)$/u,
  },
};
const progressSanitizeOptions = {
  ...sanitizeOptions,
  ALLOWED_TAGS: [...allowedTags, "progress"],
  ALLOWED_ATTR: [...allowedAttrs, "value", "max"],
};
const fragmentSanitizeOptions = { ...sanitizeOptions, RETURN_DOM_FRAGMENT: true };
const progressFragmentSanitizeOptions = { ...progressSanitizeOptions, RETURN_DOM_FRAGMENT: true };

const sanitizers = new Map<typeof sanitizeOptions, ReturnType<typeof DOMPurify>>();

// Root-relative docs links in chat are parsed against this base, then sent to Núcleo's docs.
const DOCS_ORIGIN = "https://docs.invalid";
// Published docs sections win over owner/name syntax in root-relative Markdown.
// Explicit absolute or mounted app URLs remain available for colliding owner names.
const DOCS_PLUGIN_SECTIONS = new Set([
  "architecture-internals",
  "codex-harness",
  "codex-harness-reference",
  "codex-harness-runtime",
  "google-meet",
  "hooks",
  "knowledge",
  "manifest",
  "reference",
  "sdk-agent-harness",
  "sdk-channel-plugins",
  "sdk-entrypoints",
  "sdk-migration",
  "sdk-overview",
  "sdk-provider-plugins",
  "sdk-runtime",
  "voice-call",
]);
const DOCS_ROOT_SEGMENTS = new Set([
  "agent-runtime-architecture",
  "announcements",
  "auth-credential-semantics",
  "automation",
  "brave-search",
  "channels",
  "ci",
  "clawhub",
  "cli",
  "concepts",
  "date-time",
  "debug",
  "diagnostics",
  "gateway",
  "help",
  "index",
  "install",
  "logging",
  "maturity-scorecard",
  "network",
  "nodes",
  "openclaw-agent-runtime",
  "perplexity",
  "plan",
  "platforms",
  "plugins",
  "prose",
  "providers",
  "refactor",
  "reference",
  "security",
  "specs",
  "start",
  "tools",
  "tts",
  "vps",
  "web",
]);
// Docs shortlinks and the page each redirects to (docs/docs.json), so a chat link lands on the page itself.
// Held equal to docs.json, with every destination present in docs/, by ui/src/lib/nucleo-links.test.ts.
export const DOCS_SHORTLINKS: ReadonlyMap<string, string> = new Map([
  ["/AGENTS.default", "/reference/AGENTS.default"],
  ["/RELEASING", "/reference/RELEASING"],
  ["/agent", "/concepts/agent"],
  ["/agent-loop", "/concepts/agent-loop"],
  ["/agent-send", "/tools/agent-send"],
  ["/agent-workspace", "/concepts/agent-workspace"],
  ["/android", "/platforms/android"],
  ["/anthropic", "/providers/anthropic"],
  ["/architecture", "/concepts/architecture"],
  ["/audio", "/nodes/audio"],
  ["/auth-monitoring", "/gateway/authentication"],
  ["/azure", "/install/azure"],
  ["/background-process", "/gateway/background-process"],
  ["/bash", "/tools/exec"],
  ["/bonjour", "/gateway/bonjour"],
  ["/browser", "/tools/browser"],
  ["/browser-linux-troubleshooting", "/tools/browser-linux-troubleshooting"],
  ["/bun", "/install/bun"],
  ["/camera", "/nodes/camera"],
  ["/clawd", "/start/openclaw"],
  ["/compaction", "/concepts/compaction"],
  ["/configuration", "/gateway/configuration"],
  ["/context", "/concepts/context"],
  ["/context-engine", "/concepts/context-engine"],
  ["/control-ui", "/web/control-ui"],
  ["/cron", "/automation/cron-jobs"],
  ["/cron-jobs", "/automation/cron-jobs"],
  ["/cron-vs-heartbeat", "/automation#automations-vs-heartbeat"],
  ["/dashboard", "/web/dashboard"],
  ["/device-models", "/reference/device-models"],
  ["/discord", "/channels/discord"],
  ["/discovery", "/gateway/discovery"],
  ["/docker", "/install/docker"],
  ["/doctor", "/gateway/doctor"],
  ["/duckduckgo-search", "/tools/duckduckgo-search"],
  ["/elevated", "/tools/elevated"],
  ["/exa-search", "/tools/exa-search"],
  ["/experiments/plans/cron-add-hardening", "/automation/cron-jobs"],
  ["/experiments/plans/group-policy-hardening", "/channels/groups"],
  ["/faq", "/help/faq"],
  ["/gateway-lock", "/gateway/gateway-lock"],
  ["/gcp", "/install/gcp"],
  ["/gemini-search", "/tools/gemini-search"],
  ["/getting-started", "/start/getting-started"],
  ["/glm", "/providers/zai"],
  ["/gmail-pubsub", "/automation/cron-jobs#gmail-pubsub-integration"],
  ["/grammy", "/channels/telegram"],
  ["/grok-search", "/tools/grok-search"],
  ["/group-messages", "/channels/group-messages"],
  ["/groups", "/channels/groups"],
  ["/health", "/gateway/health"],
  ["/heartbeat", "/gateway/heartbeat"],
  ["/hubs", "/start/hubs"],
  ["/images", "/nodes/images"],
  ["/imessage", "/channels/imessage"],
  ["/ios", "/platforms/ios"],
  ["/kimi-search", "/tools/kimi-search"],
  ["/line", "/channels/line"],
  ["/linux", "/platforms/linux"],
  ["/location", "/channels/location"],
  ["/location-command", "/nodes/location-command"],
  ["/lore", "/start/lore"],
  ["/mac/bun", "/platforms/mac/bundled-gateway"],
  ["/mac/canvas", "/platforms/mac/canvas"],
  ["/mac/child-process", "/platforms/mac/bundled-gateway"],
  ["/mac/dev-setup", "/platforms/mac/dev-setup"],
  ["/mac/health", "/platforms/mac/health"],
  ["/mac/icon", "/platforms/mac/icon"],
  ["/mac/logging", "/platforms/mac/logging"],
  ["/mac/menu-bar", "/platforms/mac/menu-bar"],
  ["/mac/peekaboo", "/platforms/mac/peekaboo"],
  ["/mac/permissions", "/platforms/mac/permissions"],
  ["/mac/release", "/reference/RELEASING"],
  ["/mac/remote", "/platforms/mac/remote"],
  ["/mac/signing", "/platforms/mac/signing"],
  ["/mac/skills", "/platforms/mac/skills"],
  ["/mac/voice-overlay", "/platforms/mac/voice-overlay"],
  ["/mac/voicewake", "/platforms/mac/voicewake"],
  ["/mac/webchat", "/platforms/mac/webchat"],
  ["/mac/xpc", "/platforms/mac/xpc"],
  ["/macos", "/platforms/macos"],
  ["/mattermost", "/channels/mattermost"],
  ["/mcp", "/cli/mcp"],
  ["/message", "/cli/message"],
  ["/messages", "/concepts/messages"],
  ["/minimax", "/providers/minimax"],
  ["/mistral", "/providers/mistral"],
  ["/model", "/concepts/models"],
  ["/model-failover", "/concepts/model-failover"],
  ["/models", "/concepts/models"],
  ["/moonshot", "/providers/moonshot"],
  ["/multi-agent", "/concepts/multi-agent"],
  ["/nix", "/install/nix"],
  ["/oauth", "/concepts/oauth"],
  ["/onboarding", "/start/onboarding"],
  ["/openai", "/providers/openai"],
  ["/opencode", "/providers/opencode"],
  ["/opencode-go", "/providers/opencode-go"],
  ["/openrouter", "/providers/openrouter"],
  ["/pairing", "/channels/pairing"],
  ["/pi", "/agent-runtime-architecture"],
  ["/pi-dev", "/openclaw-agent-runtime"],
  ["/plugin", "/tools/plugin"],
  ["/podman", "/install/podman"],
  ["/poll", "/cli/message"],
  ["/presence", "/concepts/presence"],
  ["/provider-routing", "/channels/channel-routing"],
  ["/qianfan", "/providers/qianfan"],
  ["/queue", "/concepts/queue"],
  ["/quickstart", "/start/getting-started"],
  ["/remote", "/gateway/remote"],
  ["/remote-gateway-readme", "/gateway/remote#macos-persistent-ssh-tunnel-via-launchagent"],
  ["/rpc", "/reference/rpc"],
  ["/sandbox", "/cli/sandbox"],
  ["/sandboxing", "/gateway/sandboxing"],
  ["/session", "/concepts/session"],
  ["/session-tool", "/concepts/session-tool"],
  ["/sessions", "/concepts/session"],
  ["/setup", "/start/setup"],
  ["/signal", "/channels/signal"],
  ["/skill-workshop", "/tools/skill-workshop"],
  ["/skills", "/tools/skills"],
  ["/skills-config", "/tools/skills-config"],
  ["/slack", "/channels/slack"],
  ["/slash-commands", "/tools/slash-commands"],
  ["/subagents", "/tools/subagents"],
  ["/tailscale", "/gateway/tailscale"],
  ["/talk", "/nodes/talk"],
  ["/telegram", "/channels/telegram"],
  ["/templates/AGENTS", "/reference/templates/AGENTS"],
  ["/templates/BOOT", "/reference/templates/BOOT"],
  ["/templates/BOOTSTRAP", "/reference/templates/BOOTSTRAP"],
  ["/templates/HEARTBEAT", "/reference/templates/HEARTBEAT"],
  ["/templates/IDENTITY", "/reference/templates/IDENTITY"],
  ["/templates/SOUL", "/reference/templates/SOUL"],
  ["/templates/TOOLS", "/reference/templates/TOOLS"],
  ["/templates/USER", "/reference/templates/USER"],
  ["/test", "/reference/test"],
  ["/thinking", "/tools/thinking"],
  ["/timezone", "/concepts/timezone"],
  ["/troubleshooting", "/help/troubleshooting"],
  ["/tui", "/web/tui"],
  ["/typebox", "/concepts/typebox"],
  ["/updating", "/install/updating"],
  ["/voicewake", "/nodes/voicewake"],
  ["/web-fetch", "/tools/web-fetch"],
  ["/webchat", "/web/webchat"],
  ["/webhook", "/automation/cron-jobs#webhooks"],
  ["/whatsapp", "/channels/whatsapp"],
  ["/windows", "/platforms/windows"],
  ["/wizard", "/start/wizard"],
  ["/xiaomi", "/providers/xiaomi"],
  ["/zai", "/providers/zai"],
]);
const APP_RESOURCE_ROOT_SEGMENTS = new Set([
  "__openclaw",
  "__openclaw__",
  "_next",
  "api",
  "assets",
  "avatar",
  "manifest.json",
  "media",
  "res",
  "socket.io",
  "static",
  "ws",
  ...CONTROL_UI_ROOT_PUBLIC_ASSETS,
]);
const APP_RESOURCE_PATH_PREFIXES = [
  ["plugins", "diffs"],
  ["plugins", "diffs-language-pack"],
];

export function isControlUiRoutePath(pathname: string): boolean {
  if (routeIdFromPath(pathname) !== null) {
    return true;
  }
  const basePath = currentControlUiBasePath();
  if (!basePath) {
    return false;
  }
  if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
    return false;
  }
  return routeIdFromPath(pathname, basePath) !== null;
}

function currentControlUiBasePath(): string {
  if (typeof window === "undefined") {
    return "";
  }
  return resolveControlUiPaths(window.location.pathname)[0];
}

function pathSegments(pathname: string): string[] {
  return pathname.split("/").filter(Boolean);
}

function stripCurrentControlUiBasePath(pathname: string): string[] {
  const segments = pathSegments(pathname);
  const baseSegments = pathSegments(currentControlUiBasePath());
  if (
    baseSegments.length === 0 ||
    baseSegments.some((segment, index) => segments[index] !== segment)
  ) {
    return segments;
  }
  return segments.slice(baseSegments.length);
}

function isControlUiResourcePath(segments: string[]): boolean {
  if (segments.includes("__openclaw__") || segments.includes("__openclaw")) {
    return true;
  }
  const segment = segments[0];
  if (!segment || APP_RESOURCE_ROOT_SEGMENTS.has(segment)) {
    return true;
  }
  return APP_RESOURCE_PATH_PREFIXES.some((prefix) =>
    prefix.every((prefixSegment, index) => segments[index] === prefixSegment),
  );
}

/** The docs page a root-relative path names, following a shortlink to its page. */
function docsPage(normalizedPath: string): string {
  return DOCS_SHORTLINKS.get(normalizedPath) ?? normalizedPath;
}

function isDocsRootPath(normalizedPath: string, segments: string[]): boolean {
  if (DOCS_SHORTLINKS.has(normalizedPath)) {
    return true;
  }
  const segment = segments[0];
  return segment ? DOCS_ROOT_SEGMENTS.has(segment) : false;
}

export function normalizeDocsRootHref(href: string): string {
  const trimmed = href.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return href;
  }
  try {
    const url = new URL(trimmed, DOCS_ORIGIN);
    if (url.origin !== DOCS_ORIGIN) {
      return href;
    }
    const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
    const segments = pathSegments(normalizedPath);
    if (segments[0] === "plugins" && DOCS_PLUGIN_SECTIONS.has(segments[1] ?? "")) {
      return nucleoDocsUrl(docsPage(normalizedPath) + url.hash);
    }
    if (isControlUiRoutePath(normalizedPath)) {
      return href;
    }
    const resourceSegments = stripCurrentControlUiBasePath(normalizedPath);
    if (isControlUiResourcePath(resourceSegments)) {
      return href;
    }
    return isDocsRootPath(normalizedPath, segments)
      ? nucleoDocsUrl(docsPage(normalizedPath) + url.hash)
      : href;
  } catch {
    return href;
  }
}

export function markdownSanitizer(
  decorate: (node: Element) => void,
  progressBars = false,
  returnFragment = false,
) {
  const options = returnFragment
    ? progressBars
      ? progressFragmentSanitizeOptions
      : fragmentSanitizeOptions
    : progressBars
      ? progressSanitizeOptions
      : sanitizeOptions;
  const cached = sanitizers.get(options);
  if (cached) {
    return cached;
  }
  // Persistent configs ignore per-call options; each policy and return shape
  // owns its instance so one caller cannot change another's sanitizer contract.
  const sanitizer = DOMPurify(window);
  sanitizer.setConfig(options);

  sanitizer.addHook("afterSanitizeAttributes", decorate);
  sanitizers.set(options, sanitizer);
  return sanitizer;
}
