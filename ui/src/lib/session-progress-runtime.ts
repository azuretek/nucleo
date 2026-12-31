export type SessionProgressCardRuntime = {
  known?: boolean;
  connected?: boolean;
  hasActiveSubagentRun?: boolean;
  lastRunError?: string;
  childError?: string;
  waitingOn?: string;
  backgroundProcesses?: number;
  awaitingBackgroundProcess?: boolean;
  children?: {
    running: number;
    queued: number;
    waiting: number;
    failed: number;
    stopped?: number;
  };
};
