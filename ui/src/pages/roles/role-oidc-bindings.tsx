import { createSignal, For, Show } from "solid-js";
import type { UserOidcSubjectBinding } from "../../../../packages/gateway-protocol/src/schema/users.js";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsRow } from "../../components/solid/settings-ui.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { profileLabel, RolePerson } from "./role-person.tsx";
import type { RoleProfile, RolesState } from "./use-roles.ts";

type Outcome = { tone: "success" | "danger"; message: string };

function sameBinding(a: UserOidcSubjectBinding, b: UserOidcSubjectBinding): boolean {
  return a.issuer === b.issuer && a.subject === b.subject;
}

/**
 * A person with a role, and, where the Gateway signs people in through OpenID
 * Connect, the provider accounts bound to their profile. An administrator can
 * release one, as when a person's provider account was recreated with a new
 * subject and their sign-ins are refused. Bindings load when the row is opened.
 */
export function RolePersonRow(props: { roles: RolesState; profile: RoleProfile }) {
  const [open, setOpen] = createSignal(false);
  const [bindings, setBindings] = createSignal<readonly UserOidcSubjectBinding[] | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [confirming, setConfirming] = createSignal<UserOidcSubjectBinding | null>(null);
  const [releasing, setReleasing] = createSignal(false);
  const [outcome, setOutcome] = createSignal<Outcome | null>(null);
  const name = () => profileLabel(props.profile);

  const load = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await props.roles.listOidcSubjects(props.profile.id);
      if (next) {
        setBindings(next);
      }
    } catch (error) {
      setLoadError(formatUiError(error));
    } finally {
      setLoading(false);
    }
  };

  const toggle = () => {
    const next = !open();
    setOpen(next);
    setConfirming(null);
    setOutcome(null);
    if (next) {
      void load();
    }
  };

  const release = async (binding: UserOidcSubjectBinding) => {
    setReleasing(true);
    setOutcome(null);
    try {
      const result = await props.roles.releaseOidcSubject({
        profileId: props.profile.id,
        issuer: binding.issuer,
        subject: binding.subject,
      });
      if (!result) {
        return;
      }
      setConfirming(null);
      setOutcome(
        result.removed
          ? {
              tone: "success",
              message:
                result.revokedSessions === 1
                  ? t("rolesPage.oidc.releasedOne", { name: name() })
                  : t("rolesPage.oidc.released", {
                      name: name(),
                      count: String(result.revokedSessions),
                    }),
            }
          : { tone: "success", message: t("rolesPage.oidc.alreadyGone") },
      );
      await load();
    } catch (error) {
      // A subject bound to another profile is refused by the Gateway; nothing changed.
      setConfirming(null);
      setOutcome({
        tone: "danger",
        message: t("rolesPage.oidc.releaseFailed") + " " + formatUiError(error),
      });
    } finally {
      setReleasing(false);
    }
  };

  return (
    <div class="roles-person-row">
      <SettingsRow
        info
        title={<RolePerson profile={props.profile} />}
        control={
          <Show when={props.roles.oidcConfigured()}>
            <button
              type="button"
              class="btn btn--sm"
              aria-expanded={open() ? "true" : "false"}
              onClick={toggle}
            >
              {t("rolesPage.oidc.toggle")}
            </button>
          </Show>
        }
      />
      <Show when={open() && props.roles.oidcConfigured()}>
        <div
          class="roles-oidc"
          role="group"
          aria-label={t("rolesPage.oidc.heading", { name: name() })}
        >
          <Show when={outcome()}>
            {(current) => <InlineAlert tone={current().tone}>{current().message}</InlineAlert>}
          </Show>
          <Show when={loadError()}>
            {(error) => (
              <InlineAlert
                tone="danger"
                action={
                  <button type="button" class="btn btn--sm" onClick={() => void load()}>
                    {t("rolesPage.oidc.retry")}
                  </button>
                }
              >
                {t("rolesPage.oidc.loadFailed")} {error()}
              </InlineAlert>
            )}
          </Show>
          <Show
            when={bindings()}
            fallback={
              <Show when={loading()}>
                <p class="roles-hint">{t("rolesPage.oidc.loading")}</p>
              </Show>
            }
          >
            {(current) => (
              <Show
                when={current().length}
                fallback={<p class="roles-hint">{t("rolesPage.oidc.none")}</p>}
              >
                <For each={current()}>
                  {(binding) => (
                    <div class="roles-oidc__binding">
                      <SettingsRow
                        nested
                        info
                        title={<span class="roles-oidc__issuer">{binding.issuer}</span>}
                        description={t("rolesPage.oidc.bindingDescription", {
                          subject: binding.subject,
                          date: new Date(binding.boundAt).toLocaleString(),
                        })}
                        control={
                          <Show when={props.roles.canReleaseOidc()}>
                            <button
                              type="button"
                              class="btn btn--sm danger"
                              disabled={releasing() || Boolean(confirming())}
                              onClick={() => {
                                setOutcome(null);
                                setConfirming(binding);
                              }}
                            >
                              {t("rolesPage.oidc.release")}
                            </button>
                          </Show>
                        }
                      />
                      <Show
                        when={
                          props.roles.canReleaseOidc() &&
                          confirming() &&
                          sameBinding(confirming()!, binding)
                        }
                      >
                        <InlineAlert
                          tone="warning"
                          action={
                            <>
                              <button
                                type="button"
                                class="btn btn--sm"
                                disabled={releasing()}
                                onClick={() => setConfirming(null)}
                              >
                                {t("rolesPage.oidc.cancel")}
                              </button>
                              <button
                                type="button"
                                class="btn btn--sm danger"
                                disabled={releasing()}
                                aria-busy={releasing() ? "true" : undefined}
                                onClick={() => void release(binding)}
                              >
                                {releasing()
                                  ? t("rolesPage.oidc.releasing")
                                  : t("rolesPage.oidc.confirm")}
                              </button>
                            </>
                          }
                        >
                          {t("rolesPage.oidc.confirmMessage", { name: name() })}
                        </InlineAlert>
                      </Show>
                    </div>
                  )}
                </For>
              </Show>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}
