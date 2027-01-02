import type { Transferable, WorkerOptions } from "node:worker_threads";
import type { RetainedOperation, RetainedOutcome } from "./retained-operation.js";
import type { RetainedNativeWorker, WorkerLifecycle } from "./worker-lifecycle.js";
import type { WorkerComputePermit } from "./worker-task-capacity.js";
import type { WorkerTaskObservation } from "./worker-task-host.js";
import type { WorkerNativeSectionState } from "./worker-task-native-sections.js";

export type WorkerTaskPoolOptions<Output> = {
  workerUrl: URL;
  /** Names the pool in task logs and errors; defaults to the worker file name. */
  name?: string;
  workerOptions?: Omit<WorkerOptions, "eval">;
  /** Shallow per-Worker overrides; resources stay owned until confirmed Worker exit. */
  prepareWorker?: () => {
    options: Omit<WorkerOptions, "eval">;
    temporaryDirectory?: string;
    /** Runs after temporary-directory cleanup; terminal close joins completion. */
    releaseResources?: () => Promise<void>;
  };
  maxWorkers?: number;
  /** Share CPU admission with other stateless compute pools in this isolate. */
  sharedCompute?: boolean;
  /** Include queued, preparing, and running tasks until execution has settled. */
  maxPendingTasks?: number;
  maxPendingBytes?: number;
  idleTimeoutMs?: number;
  /** Surplus idle timeout; one recently recreated burst can stay warm for three times this value. */
  burstIdleTimeoutMs?: number;
  restartOnError?: boolean;
  validateResult?: (value: Output) => void;
  /** Reports failed stops synchronously; returned rejections never delay retirement. */
  onRetirementFailure?: (error: unknown) => void | Promise<void>;
  /** Publish released native resources synchronously before rotation resumes queued inputs. */
  onRotationComplete?: () => void;
};

export type WorkerTaskPoolOwnerOptions = {
  retainedTransport?: true;
  /** Internal interactive owners retain their newest idle worker until explicit retirement. */
  retainOneIdleWorker?: true;
  decodeResourceError?: (error: unknown) => Error;
};

export type WorkerTaskResponse = {
  input: unknown;
  /** Move owned binary replies instead of copying large inventories back to the worker. */
  transferList?: readonly Transferable[];
  /** Remaining owner budget, plus its existing watchdog grace. */
  timeoutMs: number;
  /** Release input ownership only after worker consumption or confirmed termination. */
  onConsumed?: () => void;
};

type WorkerTaskRequestContext = {
  /** Task lifetime: closes on completion/checkpoint as well as cancellation. */
  signal: AbortSignal;
  /** Queue pressure requests a checkpoint; it does not cancel underlying host work. */
  yieldSignal: AbortSignal;
};

export type WorkerTaskInput<Input> = Input | (() => Input | Promise<Input>);

export type WorkerTaskOptions<Input> = {
  /** Known retained input bytes, including inputs captured by a factory. No serialization pass. */
  inputBytes?: number;
  /**
   * Queueing, preparation, execution, and host callbacks consume this deadline, unless
   * queueTimeoutMs is also supplied: then it starts when the task starts.
   */
  timeoutMs?: number;
  /**
   * Start budget: a task that cannot start within it fails at once as a retryable
   * `overloaded` error naming its pool and queue time, instead of waiting out timeoutMs.
   */
  queueTimeoutMs?: number;
  /** Only callbacks with their own deadline may replace the pool clock during host waits. */
  hostTimeout?: "owner";
  signal?: AbortSignal;
  /**
   * Class 0: access checks and other point reads. The pending caps never refuse it, it runs
   * before queued bulk work on one reserved worker, and its input carries every fact it needs:
   * it cannot call back into the host.
   */
  pointRead?: true;
  transferList?: (input: Input) => readonly Transferable[];
  onRequest?: (value: unknown, context: WorkerTaskRequestContext) => Promise<WorkerTaskResponse>;
  /** Task-scoped observations; these do not settle work or renew its deadline. */
  onNotification?: (value: unknown) => void;
  onInputConsumed?: () => void;
  /** Native task receipt before its result; async input preparation and host effects are not joined. */
  onExecutionSettled?: (settlement: {
    /** True only after this task's worker termination has been joined. */
    retired: boolean;
  }) => void;
};

/** Internal codecs may answer a worker while their caller cannot run Promise reactions. */
export type OwnedWorkerTaskOptions<Input> = Omit<WorkerTaskOptions<Input>, "onRequest"> & {
  /** Retained owners may exclude queueing behind owner-controlled work from their budget. */
  timeoutFrom?: "dispatch";
  /** Host diagnostics classify this operation before publishing bounded labels. */
  diagnosticOperation?: string;
  /** Optional shared sequence word; wakeups are hints, never task receipts. */
  progressSignal?: Int32Array<SharedArrayBuffer>;
} & (
    | { onRequest?: WorkerTaskOptions<Input>["onRequest"]; onRequestSync?: never }
    | {
        onRequest?: never;
        onRequestSync?: (value: unknown, context: WorkerTaskRequestContext) => WorkerTaskResponse;
      }
  );

/** Internal custody: a result alone does not release its slot or notify execution settlement. */
export type OwnedWorkerTask<Output> = {
  result: Promise<Output>;
  /** Joins cleanup and its execution receipt; failure can also begin cleanup automatically. */
  close(options?: { retire?: true }): Promise<void>;
};

export type RetainedWorkerTask<Output> = RetainedOperation<Output> & {
  release(options?: { retire?: true }): RetainedOperation<void>;
};

export type Task<Input, Output> = Omit<PromiseWithResolvers<Output>, "resolve"> & {
  resolve(value: Output): void;
  read(): RetainedOutcome<Output>;
  id: number;
  runInContext: <T>(operation: () => T) => T;
  /** Allocated when a host request exposes the task's lifetime signal. */
  controller?: AbortController;
  exchange?: {
    id: number;
    name: string;
    pressure: AbortController;
    onConsumed?: () => void;
    sent: boolean;
  };
  inputConsumed: boolean;
  executionNotified: boolean;
  exchangeSequence: number;
  input?: WorkerTaskInput<Input>;
  options: OwnedWorkerTaskOptions<Input>;
  timer?: NodeJS.Timeout;
  /** Armed only while a task with a start budget waits for a worker. */
  queueTimer?: NodeJS.Timeout;
  deadline?: number;
  abort: () => void;
  done: boolean;
  slot?: Slot<Input, Output>;
  admitted: boolean;
  /** Present only while the input factory is pending. */
  preparation?: PromiseWithResolvers<void>;
  owner?: {
    closed: boolean;
    retire: boolean;
    closing?: RetainedOperation<void>;
    complete?: () => void;
    onCloseError?: (error: unknown) => void;
  };
  inputBytes: number;
  computePermit?: WorkerComputePermit;
  enqueuedAt: number;
  observation?: WorkerTaskObservation;
  diagnosticLabel?: string;
  startedAt?: number;
  preparedAt?: number;
  transferMs: number;
  hostWaitMs: number;
  hostWaitStartedAt?: number;
  memoryWaitStartedAt?: number;
  warmWaitStartedAt?: number;
};
export type Slot<Input, Output> = {
  nativeSections: WorkerNativeSectionState;
  worker?: WorkerLifecycle;
  native?: RetainedNativeWorker;
  /** Undefined until a host-declared task-protocol Worker begins construction. */
  ready?: boolean;
  creating?: boolean;
  served?: true;
  releaseResources?: () => Promise<void>;
  task?: Task<Input, Output>;
  idleTimer?: NodeJS.Timeout;
  idleSince?: number;
  retiring?: RetainedOperation<void>;
  /** The retirement owner has joined this exact slot's native termination barrier. */
  retired?: true;
  retirementFailed?: boolean;
  completions?: Array<() => void>;
};

export type WorkerTaskPoolDispatch = {
  close(error: Error): Promise<void>;
  getSnapshot(): {
    maxWorkers: number;
    workers: number;
    workersCreated: number;
    activeTasks: number;
    pendingTasks: number;
  };
};
