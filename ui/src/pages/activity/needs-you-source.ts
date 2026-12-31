import type { CronCompactJob } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { canUseQuestionPrompts } from "../../app/question-prompt-client.ts";
import {
  createQuestionPromptState,
  disposeQuestionPromptState,
  handleQuestionPromptEvent,
  listQuestionPrompts,
  refreshPendingQuestionsWithRetry,
  setQuestionPromptClient,
  type QuestionPromptState,
} from "../../app/question-prompt.ts";
import { isCronInventoryInvalidation } from "../../lib/cron/inventory-connection.ts";
import { readCompactCronInventory } from "../../lib/cron/inventory-source.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import {
  composeNeedsYou,
  needsYouSessionKeys,
  type NeedsYouItem,
  type NeedsYouSources,
} from "./needs-you.ts";

class NeedsYouSource {
  readonly #context: ApplicationContext;
  readonly #listeners = new Set<() => void>();
  #automations: readonly CronCompactJob[] = [];
  #automationsRead = false;
  #questions: QuestionPromptState | null = null;
  #questionsRead = false;
  #stop: (() => void) | null = null;

  constructor(context: ApplicationContext) {
    this.#context = context;
  }

  get items(): NeedsYouItem[] {
    return composeNeedsYou(this.#sources());
  }

  get count(): number {
    return this.items.length;
  }

  get settled(): boolean {
    const phase = this.#context.gateway.snapshot.phase;
    return phase === "connected"
      ? this.#automationsRead && this.#questionsRead
      : phase !== "connecting" && phase !== "reconnecting";
  }

  get automations(): readonly CronCompactJob[] {
    return this.#automations;
  }

  get waitingSessionKeys(): ReadonlySet<string> {
    return needsYouSessionKeys(this.#sources());
  }

  #sources(): NeedsYouSources {
    const context = this.#context;
    return {
      basePath: context.basePath,
      approvals: context.overlays.snapshot.approvalQueue,
      questions: this.#questions ? listQuestionPrompts(this.#questions) : [],
      automations: this.#automations,
      isAutomationResultRead: (jobId, atMs) =>
        context.sidebarAttention.isAutomationResultRead(jobId, atMs),
      outbox: context.sidebarAttention.entries.flatMap((entry) =>
        entry.type === "outbox" ? [entry] : [],
      ),
      sessions: context.sessions.state.result?.sessions ?? [],
      session: (sessionKey, agentId) =>
        sessionNavigationTarget({ context, face: "chat", sessionKey, agentId, exactKey: true }),
    };
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    if (!this.#stop) {
      this.#start();
    }
    return () => {
      if (this.#listeners.delete(listener) && this.#listeners.size === 0) {
        this.#stop?.();
      }
    };
  }

  #changed = () => {
    for (const listener of this.#listeners) {
      listener();
    }
  };

  #start() {
    const context = this.#context;
    const questions = createQuestionPromptState(this.#changed);
    this.#questions = questions;
    this.#questionsRead = true;
    let cronRead = 0;
    let cronScope: unknown;
    const readAutomations = (force = false) => {
      const snapshot = context.gateway.snapshot;
      const client = snapshot.phase === "connected" ? snapshot.client : null;
      if (!client || !canCallGatewayMethod(snapshot, "cron.list", "operator.read")) {
        cronScope = undefined;
        cronRead += 1;
        this.#automations = [];
        this.#automationsRead = true;
        return;
      }
      const agentId = context.agentSelection.state.scopeId ?? undefined;
      const scope = JSON.stringify([context.gateway.connectionRevision, agentId]);
      if (!force && scope === cronScope) {
        return;
      }
      cronScope = scope;
      const read = ++cronRead;
      this.#automationsRead = false;
      // The shell reads the same scoped inventory; this read joins it after the first screen.
      void context.connectionBootstrap.run(
        {},
        () =>
          readCompactCronInventory(client, { agentId })
            .then(
              (inventory) => {
                if (read === cronRead) {
                  this.#automations = inventory.jobs;
                }
              },
              () => undefined,
            )
            .finally(() => {
              if (read === cronRead) {
                this.#automationsRead = true;
                this.#changed();
              }
            }),
        { afterFirstScreen: true },
      );
    };
    const syncQuestions = () => {
      const snapshot = context.gateway.snapshot;
      const client =
        snapshot.phase === "connected" && canUseQuestionPrompts(snapshot) ? snapshot.client : null;
      if (questions.client === client) {
        return;
      }
      setQuestionPromptClient(questions, client);
      this.#questionsRead = !client;
      if (client) {
        void context.connectionBootstrap.run(
          {},
          async () => {
            await refreshPendingQuestionsWithRetry(questions, client);
            if (questions.client === client) {
              this.#questionsRead = true;
              this.#changed();
            }
          },
          // The rail counts Needs you on every route, so its reads wait for the first screen.
          { afterFirstScreen: true },
        );
      }
    };
    const syncGateway = () => {
      syncQuestions();
      readAutomations();
      this.#changed();
    };
    const stops = [
      context.gateway.subscribe(syncGateway),
      context.gateway.subscribeEvents((event) => {
        if (event.event.startsWith("question.")) {
          handleQuestionPromptEvent(questions, event);
        } else if (event.event === "cron" || isCronInventoryInvalidation(event)) {
          readAutomations(true);
        }
      }),
      context.agentSelection.subscribe(() => readAutomations()),
      context.overlays.subscribe(this.#changed),
      context.sessions.subscribe(this.#changed),
      context.sidebarAttention.subscribe(this.#changed),
    ];
    this.#stop = () => {
      this.#stop = null;
      for (const stop of stops) {
        stop();
      }
      cronRead += 1;
      disposeQuestionPromptState(questions);
      this.#questions = null;
      this.#questionsRead = false;
      this.#automations = [];
      this.#automationsRead = false;
    };
    syncGateway();
  }
}

const sources = new WeakMap<ApplicationContext, NeedsYouSource>();

export function needsYouSource(context: ApplicationContext): NeedsYouSource {
  let source = sources.get(context);
  if (!source) {
    source = new NeedsYouSource(context);
    sources.set(context, source);
  }
  return source;
}
