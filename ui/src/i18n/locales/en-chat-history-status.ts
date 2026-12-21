import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Shown only by the chat view, while its history is slow to load or catching up.
const enChatHistoryStatus = {
  chat: {
    historySlow: {
      gatewayTitle: "The Gateway is busy: {reason}. It didn’t load this conversation.",
      gatewayAnsweredTitle: "The Gateway didn’t load this conversation.",
      networkTitle: "The connection to the Gateway is slow or was lost.",
      gatewayRetrying: "The Gateway is busy: {reason}. {progress}",
      networkRetrying: "The connection to the Gateway is slow. {progress}",
      retrying: "Retrying (attempt {attempt})…",
      retryingOf: "Retrying ({attempt} of {max})…",
      reasons: {
        starting: "starting up",
        restarting: "restarting",
        suspending: "suspending",
        agentStarting: "this agent is still starting",
        overloaded: "too much other work",
        noAnswer: "no answer in time",
      },
    },
    historySync: {
      catchingUp: "Catching up on new messages…",
      waitingForConnection: "Waiting for the connection to catch up…",
    },
  },
} satisfies TranslationMap;

export const registerChatHistoryStatusEnglish = Object.assign(
  () => mergeCatalog(en, enChatHistoryStatus),
  { catalog: enChatHistoryStatus },
);
