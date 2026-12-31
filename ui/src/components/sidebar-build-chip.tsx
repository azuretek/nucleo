import { action, createMemo, createSignal, Show } from "solid-js";
import { pathForRoute } from "../app-route-paths.ts";
import { CONTROL_UI_BUILD_INFO } from "../build-info.ts";
import { copyToClipboard } from "../lib/clipboard.ts";
import { formatDateTimeMs } from "../lib/format.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import {
  clientLabel,
  clientName,
  gatewayIdentity,
  nucleoLabel,
  productLabel,
  readClientIdentity,
  shortCommit,
  UPSTREAM_NAME,
  webAppIdentity,
} from "../lib/product-identity.ts";
import "./tooltip.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import {
  formatNonReleaseGitIdentity,
  formatSidebarBuildSubtitle,
} from "./sidebar-build-chip-format.ts";
import { Icon } from "./solid/icon.tsx";
import type { MenuItemBindings } from "./solid/menu.tsx";

const BUILT_AT_FORMAT: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
};

export function SidebarBuildChip(props: {
  basePath: string;
  gatewayVersion: string | null;
  onNavigate?: (routeId: "about") => void;
  variant: "identity" | "settings";
  menuAttributes?: MenuItemBindings;
  copyButtonRef?: (element: HTMLButtonElement) => void;
}) {
  // The gateway is read from the live connection's hello, so an update shows on the next reconnect.
  const application = useOptionalApplication();
  const gatewayProjection = application
    ? createMemo(() => projectGateway(application.gateway))
    : null;
  const gateway = createMemo(() =>
    gatewayIdentity(
      gatewayProjection?.().read().snapshot.hello?.server ??
        (props.gatewayVersion ? { version: props.gatewayVersion } : null),
    ),
  );
  const client = readClientIdentity();
  const webApp = webAppIdentity(CONTROL_UI_BUILD_INFO);
  // The product first; a build that is not a release keeps its source after it.
  const text = createMemo(
    () =>
      [
        productLabel({ client, gateway: gateway(), webApp }),
        props.variant === "settings"
          ? formatNonReleaseGitIdentity(CONTROL_UI_BUILD_INFO)
          : formatSidebarBuildSubtitle(CONTROL_UI_BUILD_INFO),
      ]
        .filter((part): part is string => Boolean(part))
        .join(" · ") || null,
  );
  function renderSidebarServerDetails() {
    const copyButtonRef = props.copyButtonRef;
    const builtAtMs = webApp.builtAt ? Date.parse(webApp.builtAt) : Number.NaN;
    const builtAt = Number.isFinite(builtAtMs)
      ? `${formatDateTimeMs(builtAtMs, BUILT_AT_FORMAT)} UTC`
      : null;
    const unavailable = t("aboutPage.unavailable");
    const live = gateway();
    const upstream = live.openclawVersion ?? webApp.openclawVersion;
    return (
      <div class="sidebar-hover-card__server-details">
        <div class="sidebar-hover-card__summary">{text() ?? unavailable}</div>
        <dl class="sidebar-hover-card__metadata">
          {client ? (
            <div class="sidebar-hover-card__metadata-row">
              <dt>{clientName(client)}</dt>
              <dd class="sidebar-hover-card__metadata-value--mono">
                {[clientLabel(client), client.commit].filter(Boolean).join(" ")}
              </dd>
            </div>
          ) : null}
          <div class="sidebar-hover-card__metadata-row">
            <dt>{t("aboutPage.artifactTitle")}</dt>
            <dd class="sidebar-hover-card__metadata-value--mono sidebar-build-hover-card__commit">
              <span>
                {[nucleoLabel(webApp), shortCommit(webApp.commit, 12)].filter(Boolean).join(" ") ||
                  unavailable}
              </span>
              {webApp.commit ? (
                <BuildCommitCopy commit={webApp.commit} buttonRef={copyButtonRef} />
              ) : null}
            </dd>
          </div>
          <div class="sidebar-hover-card__metadata-row">
            <dt>{t("aboutPage.built")}</dt>
            <dd>{builtAt ?? unavailable}</dd>
          </div>
          <div class="sidebar-hover-card__metadata-row">
            <dt>{t("aboutPage.gatewayTitle")}</dt>
            <dd>
              {live.openclawVersion ? (
                <>
                  <span class="sidebar-build-hover-card__gateway-state" aria-hidden="true" />
                  <span class="sr-only">{t("common.connected")}</span>
                </>
              ) : null}
              {[nucleoLabel(live), shortCommit(live.commit, 12)].filter(Boolean).join(" ") ||
                unavailable}
            </dd>
          </div>
          <div class="sidebar-hover-card__metadata-row">
            <dt>{UPSTREAM_NAME}</dt>
            <dd>{upstream ?? unavailable}</dd>
          </div>
        </dl>
      </div>
    );
  }

  return (
    <openclaw-sidebar-build-chip style={{ display: "contents" }}>
      <Show when={text()}>
        {(label) => (
          <openclaw-tooltip class="sidebar-hover-tooltip" prop:delay={600} prop:closeDelay={300}>
            <a
              {...props.menuAttributes}
              class="sidebar-footer-build"
              href={pathForRoute("about", props.basePath)}
              role={props.variant === "identity" ? "menuitem" : undefined}
              aria-label={t("aboutPage.artifactDetails")}
              onClick={(event) => {
                const onClick = props.menuAttributes?.onClick;
                if (onClick) {
                  onClick(event);
                  return;
                }
                handleNavigationClick(event, () => props.onNavigate?.("about"));
              }}
            >
              <span class="sidebar-footer-build__text">
                {props.variant === "settings"
                  ? Array.from(new Intl.Segmenter().segment(label()), ({ segment }) =>
                      segment.length === 1 && segment.charCodeAt(0) < 128 ? (
                        segment
                      ) : (
                        <span class="sidebar-footer-build__symbol" data-symbol={segment}>
                          <span>{segment}</span>
                        </span>
                      ),
                    )
                  : label()}
              </span>
            </a>
            <div slot="content" class="sidebar-hover-card sidebar-build-hover-card">
              {renderSidebarServerDetails()}
            </div>
          </openclaw-tooltip>
        )}
      </Show>
    </openclaw-sidebar-build-chip>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-sidebar-build-chip": HTMLAttributes<HTMLElement>;
    }
  }
}

const COPY_FEEDBACK_MS = 1_500;

function BuildCommitCopy(props: {
  commit: string;
  buttonRef?: (element: HTMLButtonElement) => void;
}) {
  const [copied, setCopied] = createSignal<boolean | undefined>(undefined);
  const reset = createTimeout(() => setCopied(undefined), COPY_FEEDBACK_MS);
  const copy = action(async function* (button: HTMLButtonElement) {
    const result = await copyToClipboard(props.commit, () => button.isConnected);
    yield;
    if (!button.isConnected) {
      return;
    }
    setCopied(result);
    reset.schedule();
  });
  return (
    <button
      ref={(element) => props.buttonRef?.(element)}
      type="button"
      class="sidebar-build-hover-card__copy"
      data-copied={copied() === undefined ? undefined : copied() ? "1" : "0"}
      aria-label={
        copied() === undefined
          ? t("aboutPage.copyCommit")
          : t(copied() ? "aboutPage.copiedCommit" : "common.copyFailed")
      }
      onClick={(event) => void copy(event.currentTarget)}
    >
      <span class="sidebar-build-hover-card__copy-idle" aria-hidden="true">
        <Icon name="copy" />
      </span>
      <span class="sidebar-build-hover-card__copy-done" aria-hidden="true">
        <Icon name="check" />
      </span>
    </button>
  );
}
