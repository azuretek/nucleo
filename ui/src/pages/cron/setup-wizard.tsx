import { createMemo, createSignal, For, Show } from "solid-js";
import { pathForRoute } from "../../app-route-paths.ts";
import { Icon, type IconName } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsToggleRow,
} from "../../components/solid/settings-ui.tsx";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { hasCronFormErrors, validateCronForm } from "../../lib/cron/form.ts";
import { buildCronJobRequest } from "../../lib/cron/index.ts";
import { buildSetupAgentPrompt } from "../../lib/cron/setup-agent-prompt.ts";
import { parseSetupDraft } from "../../lib/cron/setup-draft.ts";
import {
  buildSetupForm,
  defaultSetupHearing,
  defaultSetupWhen,
  GUIDED_SETUP_PATTERNS,
  setupInstructionMessage,
  setupLabels,
  startSetupAnswers,
  type GuidedSetupPattern,
  type SetupAnswers,
  type SetupHearing,
} from "../../lib/cron/setup-patterns.ts";
import {
  isSetupWhenComplete,
  nextSetupRuns,
  SETUP_MAX_EVERY_HOURS,
  type SetupWhen,
} from "../../lib/cron/setup-schedule.ts";
import { trySetupAutomation, type SetupTrialOutcome } from "../../lib/cron/setup-try.ts";
import type { CronFormState } from "../../lib/cron/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import "../../styles/cron-setup.css";

registerEnglishCatalog(registerCronEnglish);

const STEPS = ["pattern", "describe", "when", "hear", "review"] as const;
type Step = (typeof STEPS)[number];

const PATTERN_ICONS: Record<GuidedSetupPattern | "scratch", IconName> = {
  brief: "inbox",
  watch: "eye",
  reminder: "clock",
  report: "activity",
  scratch: "wrench",
};

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const FAILURE_CHOICES = ["default", "off", 1, 2, 3, 5] as const;
const COOLDOWN_CHOICES = [0, 60, 360, 1_440] as const;

export type SetupWizardProps = {
  /** The page's search; a draft link in it opens the review step filled in. */
  draft?: string;
  /** Leaves the guide for the automations overview. */
  onClose: () => void;
  /** Opens the advanced editor, prefilled with the guide's choices when there are any. */
  onAdvanced: (form?: CronFormState) => void;
  /** Opens the automation the guide just created. */
  onCreated: (jobId: string) => void;
};

function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * The guided "Set up an automation" flow: pick a pattern, say what it should do, when, and how
 * you hear about it, try it once, then create it. Everything it sets is an ordinary editor field.
 */
export function SetupWizard(props: SetupWizardProps) {
  const app = useApplication();
  const timeZone = deviceTimeZone();
  // A draft link (the agent path's answer) opens the review step; nothing is saved until Create.
  const draft = parseSetupDraft(props.draft ?? "", new Date());
  const [step, setStep] = createSignal<Step>(draft ? "review" : "pattern");
  const [answers, setAnswers] = createSignal<SetupAnswers>(
    draft ?? startSetupAnswers("watch", new Date()),
  );
  const [chosen, setChosen] = createSignal(draft !== null);
  const [busy, setBusy] = createSignal<"try" | "create" | null>(null);
  const [trial, setTrial] = createSignal<SetupTrialOutcome | null>(null);
  const [sendTrialNotification, setSendTrialNotification] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const index = () => STEPS.indexOf(step());
  const patch = (next: Partial<SetupAnswers>) => {
    setAnswers((current) => ({ ...current, ...next }));
    setTrial(null);
  };
  const patchHearing = (next: Partial<SetupHearing>) =>
    patch({ hearing: { ...answers().hearing, ...next } });
  const patchWhen = (next: SetupWhen) => patch({ when: next });
  const form = createMemo(() => buildSetupForm(answers(), timeZone));
  const whenReady = () => {
    const when = answers().when;
    return (
      isSetupWhenComplete(when, timeZone) &&
      (when.kind !== "once" || nextSetupRuns(when, timeZone, new Date()).length > 0)
    );
  };
  const canAdvance = () => {
    switch (step()) {
      case "describe":
        return answers().instruction.trim().length > 0;
      case "when":
        return whenReady();
      default:
        return true;
    }
  };

  function choose(pattern: GuidedSetupPattern | "scratch") {
    if (pattern === "scratch") {
      props.onAdvanced();
      return;
    }
    const current = answers();
    setAnswers({
      ...current,
      pattern,
      when: defaultSetupWhen(pattern, new Date()),
      hearing: defaultSetupHearing(pattern),
    });
    setChosen(true);
    setTrial(null);
    setStep("describe");
  }

  function request(): Record<string, unknown> | null {
    const definition = form();
    const errors = validateCronForm(definition);
    if (hasCronFormErrors(errors)) {
      setError(t("cron.setup.review.invalid"));
      return null;
    }
    return {
      ...buildCronJobRequest({ cronEditingJob: null, cronCloningJob: null }, definition),
      labels: setupLabels(answers().pattern),
    };
  }

  async function tryIt() {
    const client = app.gateway.snapshot.client;
    const body = request();
    if (!client || !body) {
      return;
    }
    setBusy("try");
    setError(null);
    setTrial(null);
    try {
      setTrial(
        await trySetupAutomation(client, body, {
          title: answers().title || answers().instruction,
          sendNotification: sendTrialNotification(),
          notifyOnResult: answers().hearing.notify,
        }),
      );
    } catch (failure) {
      setError(formatUiError(failure));
    } finally {
      setBusy(null);
    }
  }

  async function create() {
    const client = app.gateway.snapshot.client;
    const body = request();
    if (!client || !body) {
      return;
    }
    setBusy("create");
    setError(null);
    try {
      const saved = await client.request<{ id?: string; job?: { id?: string } }>("cron.add", body);
      const id = saved.job?.id ?? saved.id;
      if (id) {
        props.onCreated(id);
      }
    } catch (failure) {
      setError(formatUiError(failure));
    } finally {
      setBusy(null);
    }
  }

  async function setUpWithAgent() {
    const [agents, openWithDraft] = await Promise.all([
      app.agents.state.agentsList ?? app.agents.ensureList(),
      import("../new-session/draft-navigation-handoff.ts").then(
        ({ openNewSessionWithDraft }) => openNewSessionWithDraft,
      ),
    ]);
    openWithDraft(
      app,
      agents?.defaultId ?? "",
      buildSetupAgentPrompt(
        answers(),
        timeZone,
        new URL(pathForRoute("cron", app.basePath), window.location.origin).href,
      ),
    );
  }

  return (
    <section class="cron-page cron-setup" data-panel-mode="setup" data-setup-step={step()}>
      <SettingsPage>
        <header class="cron-setup__header">
          <button
            type="button"
            class="btn btn--sm cron-setup__close"
            onClick={() => props.onClose()}
            aria-label={t("cron.setup.close")}
          >
            <Icon name="x" />
          </button>
          <div class="cron-setup__heading">
            <h1 class="page-title">{t("cron.setup.title")}</h1>
            <p class="cron-setup__progress" aria-live="polite">
              {t("cron.setup.progress", {
                current: String(index() + 1),
                total: String(STEPS.length),
                step: t(`cron.setup.steps.${step()}`),
              })}
            </p>
          </div>
        </header>
        <ol class="cron-setup__steps" aria-hidden="true">
          <For each={[...STEPS]}>
            {(name) => (
              <li
                class={[
                  "cron-setup__step",
                  {
                    "cron-setup__step--done": STEPS.indexOf(name) < index(),
                    "cron-setup__step--current": STEPS.indexOf(name) === index(),
                  },
                ]}
              />
            )}
          </For>
        </ol>

        <Show when={step() === "pattern"}>
          <SettingsSection
            title={t("cron.setup.pattern.title")}
            description={t("cron.setup.pattern.help")}
          >
            <div class="cron-setup__patterns" role="list">
              <For each={[...GUIDED_SETUP_PATTERNS, "scratch" as const]}>
                {(pattern) => (
                  <button
                    type="button"
                    role="listitem"
                    class={[
                      "cron-setup__pattern",
                      { "cron-setup__pattern--chosen": chosen() && answers().pattern === pattern },
                    ]}
                    data-setup-pattern={pattern}
                    onClick={() => choose(pattern)}
                  >
                    <span class="cron-setup__pattern-icon" aria-hidden="true">
                      <Icon name={PATTERN_ICONS[pattern]} />
                    </span>
                    <span class="cron-setup__pattern-text">
                      <span class="cron-setup__pattern-title">
                        {t(`cron.setup.patterns.${pattern}.title`)}
                      </span>
                      <span class="cron-setup__pattern-desc">
                        {t(`cron.setup.patterns.${pattern}.description`)}
                      </span>
                    </span>
                  </button>
                )}
              </For>
            </div>
          </SettingsSection>
        </Show>

        <Show when={step() === "describe"}>
          <DescribeStep
            answers={answers()}
            onTitle={(title) => patch({ title })}
            onInstruction={(instruction) => patch({ instruction })}
            onAgent={() => void setUpWithAgent()}
          />
        </Show>

        <Show when={step() === "when"}>
          <WhenStep answers={answers()} timeZone={timeZone} onChange={patchWhen} />
        </Show>

        <Show when={step() === "hear"}>
          <HearStep answers={answers()} onChange={patchHearing} />
        </Show>

        <Show when={step() === "review"}>
          <ReviewStep
            answers={answers()}
            fromLink={draft !== null}
            timeZone={timeZone}
            trial={trial()}
            busy={busy()}
            sendTrialNotification={sendTrialNotification()}
            onSendTrialNotification={setSendTrialNotification}
            onTry={() => void tryIt()}
            onAdvanced={() => props.onAdvanced(form())}
          />
        </Show>

        <Show when={error()}>
          {(message) => (
            <InlineAlert tone="danger" data-test-id="cron-setup-error">
              {message()}
            </InlineAlert>
          )}
        </Show>

        <Show when={index() > 0}>
          <nav class="cron-setup__nav" aria-label={t("cron.setup.navLabel")}>
            <button
              type="button"
              class="btn"
              data-test-id="cron-setup-back"
              onClick={() => setStep(STEPS[index() - 1]!)}
            >
              {t("cron.setup.back")}
            </button>
            <span class="cron-setup__nav-spacer" />
            <Show
              when={step() === "review"}
              fallback={
                <button
                  type="button"
                  class="btn primary"
                  data-test-id="cron-setup-next"
                  disabled={!canAdvance()}
                  onClick={() => setStep(STEPS[index() + 1]!)}
                >
                  {t("cron.setup.next")}
                </button>
              }
            >
              <button
                type="button"
                class="btn primary"
                data-test-id="cron-setup-create"
                disabled={busy() !== null}
                onClick={() => void create()}
              >
                {busy() === "create"
                  ? t("cron.setup.review.creating")
                  : t("cron.setup.review.create")}
              </button>
            </Show>
          </nav>
        </Show>
      </SettingsPage>
    </section>
  );
}

function DescribeStep(props: {
  answers: SetupAnswers;
  onTitle: (value: string) => void;
  onInstruction: (value: string) => void;
  onAgent: () => void;
}) {
  const pattern = () => props.answers.pattern;
  const examples = () => [1, 2, 3].map((n) => t(`cron.setup.patterns.${pattern()}.example${n}`));
  return (
    <SettingsSection
      title={t("cron.setup.describe.title")}
      description={t(`cron.setup.patterns.${pattern()}.guidance`)}
    >
      <div class="cron-setup__field">
        <label class="cron-setup__label" for="cron-setup-instruction">
          {t("cron.setup.describe.instruction")}
        </label>
        <textarea
          id="cron-setup-instruction"
          class="cron-setup__textarea"
          rows={5}
          value={props.answers.instruction}
          placeholder={t(`cron.setup.patterns.${pattern()}.example1`)}
          onInput={(event) => props.onInstruction(event.currentTarget.value)}
        />
      </div>
      <div class="cron-setup__examples">
        <span class="cron-setup__label">{t("cron.setup.describe.examples")}</span>
        <For each={examples()}>
          {(example) => (
            <button
              type="button"
              class="cron-setup__example"
              onClick={() => props.onInstruction(example)}
            >
              {example}
            </button>
          )}
        </For>
      </div>
      <div class="cron-setup__field">
        <label class="cron-setup__label" for="cron-setup-title">
          {t("cron.setup.describe.name")}
        </label>
        <input
          id="cron-setup-title"
          class="cron-setup__input"
          type="text"
          maxlength={80}
          value={props.answers.title}
          placeholder={t(`cron.setup.patterns.${pattern()}.titleExample`)}
          onInput={(event) => props.onTitle(event.currentTarget.value)}
        />
        <span class="cron-setup__hint">{t("cron.setup.describe.nameHelp")}</span>
      </div>
      <div class="cron-setup__agent">
        <p class="cron-setup__hint">{t("cron.setup.describe.agentHelp")}</p>
        <button
          type="button"
          class="btn"
          data-test-id="cron-setup-agent"
          onClick={() => props.onAgent()}
        >
          <Icon name="sparkles" /> {t("cron.setup.describe.agent")}
        </button>
      </div>
      <details class="cron-setup__advanced">
        <summary>{t("cron.setup.describe.commandTitle")}</summary>
        <p class="cron-setup__hint">{t("cron.setup.describe.commandHelp")}</p>
      </details>
    </SettingsSection>
  );
}

function TimeInput(props: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <span class="cron-setup__inline">
      <label class="cron-setup__label" for={props.id}>
        {props.label}
      </label>
      <input
        id={props.id}
        class="cron-setup__input cron-setup__input--time"
        type="time"
        value={props.value}
        onInput={(event) => props.onChange(event.currentTarget.value)}
      />
    </span>
  );
}

function WhenStep(props: {
  answers: SetupAnswers;
  timeZone: string;
  onChange: (when: SetupWhen) => void;
}) {
  const when = () => props.answers.when;
  const time = () => ("time" in when() ? (when() as { time: string }).time : "09:00");
  const kinds = ["daily", "weekdays", "weekly", "hours", "once"] as const;
  function switchKind(kind: SetupWhen["kind"]) {
    const current = when();
    if (kind === current.kind) {
      return;
    }
    const keep = time();
    switch (kind) {
      case "hours":
        props.onChange({ kind, every: 1 });
        return;
      case "weekly":
        props.onChange({ kind, day: 1, time: keep });
        return;
      case "once": {
        const fallback = defaultSetupWhen("reminder", new Date());
        props.onChange({ ...(fallback as Extract<SetupWhen, { kind: "once" }>), time: keep });
        return;
      }
      default:
        props.onChange({ kind, time: keep });
    }
  }
  const next = () => nextSetupRuns(when(), props.timeZone, new Date(), 1)[0];
  return (
    <SettingsSection title={t("cron.setup.when.title")} description={t("cron.setup.when.help")}>
      <div class="cron-setup__choices" role="radiogroup" aria-label={t("cron.setup.when.title")}>
        <For each={[...kinds]}>
          {(kind) => (
            <label
              class={["cron-setup__choice", { "cron-setup__choice--chosen": when().kind === kind }]}
            >
              <input
                type="radio"
                name="cron-setup-when"
                value={kind}
                checked={when().kind === kind}
                onChange={() => switchKind(kind)}
              />
              <span>{t(`cron.setup.when.kinds.${kind}`)}</span>
            </label>
          )}
        </For>
      </div>
      <div class="cron-setup__when-fields">
        <Show when={when().kind === "hours"}>
          <span class="cron-setup__inline">
            <label class="cron-setup__label" for="cron-setup-hours">
              {t("cron.setup.when.everyHours")}
            </label>
            <input
              id="cron-setup-hours"
              class="cron-setup__input cron-setup__input--number"
              type="number"
              min={1}
              max={SETUP_MAX_EVERY_HOURS}
              inputmode="numeric"
              value={String((when() as { every?: number }).every ?? 1)}
              onInput={(event) =>
                props.onChange({ kind: "hours", every: Number(event.currentTarget.value) })
              }
            />
            <span>{t("cron.setup.when.hoursUnit")}</span>
          </span>
        </Show>
        <Show when={when().kind === "weekly"}>
          <span class="cron-setup__inline">
            <label class="cron-setup__label" for="cron-setup-day">
              {t("cron.setup.when.day")}
            </label>
            <select
              id="cron-setup-day"
              class="cron-setup__input"
              value={String((when() as { day?: number }).day ?? 1)}
              onChange={(event) =>
                props.onChange({
                  kind: "weekly",
                  day: Number(event.currentTarget.value),
                  time: time(),
                })
              }
            >
              <For each={[0, 1, 2, 3, 4, 5, 6]}>
                {(day) => (
                  <option
                    value={String(day)}
                    selected={day === ((when() as { day?: number }).day ?? 1)}
                  >
                    {t(`cron.setup.when.days.${WEEKDAY_KEYS[day]}`)}
                  </option>
                )}
              </For>
            </select>
          </span>
        </Show>
        <Show when={when().kind === "once"}>
          <span class="cron-setup__inline">
            <label class="cron-setup__label" for="cron-setup-date">
              {t("cron.setup.when.date")}
            </label>
            <input
              id="cron-setup-date"
              class="cron-setup__input"
              type="date"
              value={(when() as { date?: string }).date ?? ""}
              onInput={(event) =>
                props.onChange({ kind: "once", date: event.currentTarget.value, time: time() })
              }
            />
          </span>
        </Show>
        <Show when={when().kind !== "hours"}>
          <TimeInput
            id="cron-setup-time"
            label={t("cron.setup.when.time")}
            value={time()}
            onChange={(value) =>
              props.onChange({ ...(when() as Exclude<SetupWhen, { kind: "hours" }>), time: value })
            }
          />
        </Show>
      </div>
      <SettingsRow
        title={t("cron.setup.when.timeZone")}
        description={t("cron.setup.when.timeZoneHelp")}
        control={<span class="cron-setup__value">{props.timeZone}</span>}
      />
      <p class="cron-setup__next" data-test-id="cron-setup-next-run">
        {next()
          ? t("cron.setup.when.nextRun", { value: formatWhen(next()!, props.timeZone) })
          : t("cron.setup.when.noNextRun")}
      </p>
    </SettingsSection>
  );
}

function formatWhen(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(date);
}

function HearStep(props: {
  answers: SetupAnswers;
  onChange: (next: Partial<SetupHearing>) => void;
}) {
  const hearing = () => props.answers.hearing;
  return (
    <SettingsSection title={t("cron.setup.hear.title")} description={t("cron.setup.hear.help")}>
      <SettingsToggleRow
        title={t("cron.setup.hear.notify")}
        description={t("cron.setup.hear.notifyHelp")}
        checked={hearing().notify}
        onChange={(notify) => props.onChange({ notify })}
      />
      <SettingsToggleRow
        title={t("cron.setup.hear.conversation")}
        description={t("cron.setup.hear.conversationHelp")}
        checked={hearing().conversation}
        onChange={(conversation) => props.onChange({ conversation })}
      />
      <SettingsToggleRow
        title={t("cron.setup.hear.items")}
        description={t("cron.setup.hear.itemsHelp")}
        checked={hearing().conversation && hearing().items}
        disabled={!hearing().conversation}
        onChange={(items) => props.onChange({ items })}
      />
      <SettingsToggleRow
        title={t("cron.setup.hear.quiet")}
        description={t("cron.setup.hear.quietHelp")}
        checked={hearing().quiet}
        onChange={(quiet) => props.onChange({ quiet })}
      />
      <SettingsRow
        title={t("cron.setup.hear.failures")}
        description={t("cron.setup.hear.failuresHelp")}
        stackedOnNarrow
        control={
          <select
            id="cron-setup-failures"
            class="cron-setup__input"
            aria-label={t("cron.setup.hear.failures")}
            value={String(hearing().failuresAfter)}
            onChange={(event) => {
              const value = event.currentTarget.value;
              props.onChange({
                failuresAfter: value === "default" || value === "off" ? value : Number(value),
              });
            }}
          >
            <For each={[...FAILURE_CHOICES]}>
              {(choice) => (
                <option
                  value={String(choice)}
                  selected={String(choice) === String(hearing().failuresAfter)}
                >
                  {typeof choice === "number"
                    ? t(
                        choice === 1
                          ? "cron.setup.hear.failuresOne"
                          : "cron.setup.hear.failuresMany",
                        {
                          count: String(choice),
                        },
                      )
                    : t(`cron.setup.hear.failures_${choice}`)}
                </option>
              )}
            </For>
          </select>
        }
      />
      <Show when={typeof hearing().failuresAfter === "number"}>
        <SettingsRow
          title={t("cron.setup.hear.cooldown")}
          description={t("cron.setup.hear.cooldownHelp")}
          stackedOnNarrow
          control={
            <select
              id="cron-setup-cooldown"
              class="cron-setup__input"
              aria-label={t("cron.setup.hear.cooldown")}
              value={String(hearing().failureCooldownMinutes)}
              onChange={(event) =>
                props.onChange({ failureCooldownMinutes: Number(event.currentTarget.value) })
              }
            >
              <For each={[...COOLDOWN_CHOICES]}>
                {(minutes) => (
                  <option
                    value={String(minutes)}
                    selected={minutes === hearing().failureCooldownMinutes}
                  >
                    {t(`cron.setup.hear.cooldown_${minutes}`)}
                  </option>
                )}
              </For>
            </select>
          }
        />
      </Show>
    </SettingsSection>
  );
}

function whenSummary(when: SetupWhen, timeZone: string): string {
  switch (when.kind) {
    case "hours":
      return t(
        when.every === 1 ? "cron.setup.summary.everyHour" : "cron.setup.summary.everyHours",
        {
          count: String(when.every),
        },
      );
    case "once":
      return t("cron.setup.summary.once", {
        value: formatWhen(new Date(nextSetupRuns(when, timeZone, new Date(0))[0] ?? 0), timeZone),
      });
    case "weekly":
      return t("cron.setup.summary.weekly", {
        day: t(`cron.setup.when.days.${WEEKDAY_KEYS[when.day] ?? "mon"}`),
        time: when.time,
      });
    default:
      return t(`cron.setup.summary.${when.kind}`, { time: when.time });
  }
}

function ReviewStep(props: {
  answers: SetupAnswers;
  fromLink: boolean;
  timeZone: string;
  trial: SetupTrialOutcome | null;
  busy: "try" | "create" | null;
  sendTrialNotification: boolean;
  onSendTrialNotification: (value: boolean) => void;
  onTry: () => void;
  onAdvanced: () => void;
}) {
  const hearing = () => props.answers.hearing;
  const yes = (value: boolean) => t(value ? "cron.setup.summary.on" : "cron.setup.summary.off");
  const failures = () => {
    const after = hearing().failuresAfter;
    return typeof after === "number"
      ? t(after === 1 ? "cron.setup.hear.failuresOne" : "cron.setup.hear.failuresMany", {
          count: String(after),
        })
      : t(`cron.setup.hear.failures_${after}`);
  };
  return (
    <>
      <Show when={props.fromLink}>
        <InlineAlert tone="warning" data-test-id="cron-setup-from-link">
          {t("cron.setup.review.fromLink")}
        </InlineAlert>
      </Show>
      <SettingsSection
        title={t("cron.setup.review.title")}
        description={t("cron.setup.review.help")}
      >
        <dl class="cron-setup__summary" data-test-id="cron-setup-summary">
          <dt>{t("cron.setup.summary.pattern")}</dt>
          <dd>{t(`cron.setup.patterns.${props.answers.pattern}.title`)}</dd>
          <Show when={props.answers.title.trim()}>
            <dt>{t("cron.setup.summary.name")}</dt>
            <dd>{props.answers.title.trim()}</dd>
          </Show>
          <dt>{t("cron.setup.summary.when")}</dt>
          <dd>
            {whenSummary(props.answers.when, props.timeZone)} · {props.timeZone}
          </dd>
          <dt>{t("cron.setup.hear.notify")}</dt>
          <dd>{yes(hearing().notify)}</dd>
          <dt>{t("cron.setup.hear.conversation")}</dt>
          <dd>{yes(hearing().conversation)}</dd>
          <dt>{t("cron.setup.hear.items")}</dt>
          <dd>{yes(hearing().conversation && hearing().items)}</dd>
          <dt>{t("cron.setup.hear.quiet")}</dt>
          <dd>{yes(hearing().quiet)}</dd>
          <dt>{t("cron.setup.hear.failures")}</dt>
          <dd>{failures()}</dd>
        </dl>
        <div class="cron-setup__field">
          <span class="cron-setup__label">{t("cron.setup.summary.runs")}</span>
          <pre class="cron-setup__instruction" data-test-id="cron-setup-instruction-preview">
            {setupInstructionMessage(props.answers)}
          </pre>
        </div>
        <button
          type="button"
          class="btn btn--sm cron-setup__link"
          onClick={() => props.onAdvanced()}
        >
          {t("cron.setup.review.advanced")}
        </button>
      </SettingsSection>
      <SettingsSection title={t("cron.setup.try.title")} description={t("cron.setup.try.help")}>
        <SettingsToggleRow
          title={t("cron.setup.try.sendNotification")}
          description={t("cron.setup.try.sendNotificationHelp")}
          checked={props.sendTrialNotification}
          onChange={(value) => props.onSendTrialNotification(value)}
        />
        <div class="cron-setup__try">
          <button
            type="button"
            class="btn"
            data-test-id="cron-setup-try"
            disabled={props.busy !== null}
            onClick={() => props.onTry()}
          >
            <Icon name="play" />{" "}
            {props.busy === "try" ? t("cron.setup.try.running") : t("cron.setup.try.run")}
          </button>
        </div>
        <Show when={props.trial}>
          {(trial) => <TrialResult trial={trial()} notify={hearing().notify} />}
        </Show>
      </SettingsSection>
    </>
  );
}

function TrialResult(props: { trial: SetupTrialOutcome; notify: boolean }) {
  return (
    <div class="cron-setup__trial" data-test-id="cron-setup-trial" data-status={props.trial.status}>
      <p class="cron-setup__trial-status">{t(`cron.setup.try.status.${props.trial.status}`)}</p>
      <Show when={props.trial.output}>
        <div class="cron-setup__field">
          {/* Untrusted: the run's own output, shown as plain text with its source named. */}
          <span class="cron-setup__label">{t("cron.setup.try.output")}</span>
          <pre class="cron-setup__output" data-test-id="cron-setup-trial-output">
            {props.trial.output}
          </pre>
        </div>
      </Show>
      <Show when={props.trial.error}>
        <p class="cron-setup__hint">{props.trial.error}</p>
      </Show>
      <div class="cron-setup__field">
        <span class="cron-setup__label">{t("cron.setup.try.notification")}</span>
        <Show
          when={props.trial.notification}
          fallback={
            <p class="cron-setup__hint" data-test-id="cron-setup-trial-no-notification">
              {props.trial.quiet
                ? t("cron.setup.try.quiet")
                : !props.notify
                  ? t("cron.setup.try.notifyOff")
                  : t("cron.setup.try.noNotification")}
            </p>
          }
        >
          {(notification) => (
            <div class="cron-setup__notification" data-test-id="cron-setup-trial-notification">
              <span class="cron-setup__notification-source">
                {t("cron.setup.try.notificationSource", { title: notification().title })}
              </span>
              <span class="cron-setup__notification-body">{notification().body}</span>
            </div>
          )}
        </Show>
      </div>
      <Show when={props.trial.leftBehind}>
        <InlineAlert tone="warning">
          {t("cron.setup.try.leftBehind", { name: props.trial.leftBehind ?? "" })}
        </InlineAlert>
      </Show>
    </div>
  );
}
