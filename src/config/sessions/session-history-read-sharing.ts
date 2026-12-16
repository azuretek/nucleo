import { createDeferredCore } from "../../shared/deferred.js";

/** A caller whose read was replaced by a newer read for the same connection and session. */
export class SupersededHistoryReadError extends Error {
  constructor() {
    super("a newer history read for this session replaced this one");
    this.name = "SupersededHistoryReadError";
  }
}

type SharedRead<T> = {
  promise: Promise<T>;
  readers: number;
  /** Transcript version when the read began; unset while it waits for a worker. */
  startedVersion?: number;
  controller: AbortController;
};

type Reader<T> = { read: SharedRead<T>; group?: string; detach: (error: Error) => void };

export type SharedReadStart<T> = (hooks: {
  /** Cancels the read only while no caller is left waiting for it. */
  signal: AbortSignal;
  /** Call when the snapshot begins; later callers then join only if nothing was written since. */
  started: () => void;
}) => Promise<T>;

export type SharedReadParams = {
  /** One connection and session: it keeps at most one read waiting to start. */
  owner?: string;
  /** Reads issued by one request never supersede each other. */
  group?: string;
  signal?: AbortSignal;
};

/**
 * Identical concurrent reads share one read. A caller joins a queued read, or a running read
 * when no transcript write has happened since it began, so a joiner never misses its own write.
 * Each owner (one connection and session) keeps at most one read waiting to start: a newer
 * request replaces the older one, and a replaced read nobody else waits for never runs.
 */
export function createSharedHistoryReads<T>(options: {
  currentVersion: () => number;
  /** Copies a shared result for every receiver but the last, which keeps the original. */
  copy: (value: T) => T;
  /** Lets a shared failure carry its own copy, as the result does. */
  copyError?: (error: unknown, othersRemaining: boolean) => unknown;
}) {
  const reads = new Map<string, SharedRead<T>>();
  const latestByOwner = new Map<string, Reader<T>>();

  function receive(read: SharedRead<T>, params: SharedReadParams): Promise<T> {
    const { owner, group, signal } = params;
    read.readers++;
    const result = createDeferredCore<T>();
    let settled = false;
    const reader: Reader<T> = {
      read,
      group,
      detach: (error) => {
        if (settled) {
          return;
        }
        settled = true;
        read.readers--;
        if (read.readers === 0 && read.startedVersion === undefined) {
          // Nobody waits for a read that never started: let the worker skip it.
          read.controller.abort(error);
        }
        result.reject(error);
      },
    };
    if (owner !== undefined) {
      const previous = latestByOwner.get(owner);
      // Reads issued by one request never supersede each other; only a newer request does.
      if (
        previous &&
        previous.read !== read &&
        (previous.group === undefined || previous.group !== group) &&
        previous.read.startedVersion === undefined
      ) {
        previous.detach(new SupersededHistoryReadError());
      }
      latestByOwner.set(owner, reader);
    }
    const onAbort = () =>
      reader.detach(
        signal?.reason instanceof Error ? signal.reason : new Error("history read aborted"),
      );
    signal?.addEventListener("abort", onAbort, { once: true });
    const release = () => {
      signal?.removeEventListener("abort", onAbort);
      if (owner !== undefined && latestByOwner.get(owner) === reader) {
        latestByOwner.delete(owner);
      }
    };
    read.promise.then(
      (value) => {
        release();
        if (settled) {
          return;
        }
        settled = true;
        read.readers--;
        result.resolve(read.readers === 0 ? value : options.copy(value));
      },
      (error: unknown) => {
        release();
        if (settled) {
          return;
        }
        settled = true;
        read.readers--;
        result.reject(options.copyError ? options.copyError(error, read.readers > 0) : error);
      },
    );
    return result.promise;
  }

  return {
    read(key: string, start: SharedReadStart<T>, params: SharedReadParams = {}): Promise<T> {
      params.signal?.throwIfAborted();
      const existing = reads.get(key);
      if (
        existing &&
        !existing.controller.signal.aborted &&
        (existing.startedVersion === undefined ||
          existing.startedVersion === options.currentVersion())
      ) {
        return receive(existing, params);
      }
      const pending = createDeferredCore<T>();
      const read: SharedRead<T> = {
        promise: pending.promise,
        readers: 0,
        controller: new AbortController(),
      };
      // Readers attach their own handlers; the shared promise itself is never left unobserved.
      void pending.promise.catch(() => undefined);
      reads.set(key, read);
      const forget = () => {
        if (reads.get(key) === read) {
          reads.delete(key);
        }
      };
      const received = receive(read, params);
      // An async wrapper calls start synchronously and turns a synchronous throw into a rejection.
      const operation = (async () =>
        start({
          signal: read.controller.signal,
          started: () => {
            read.startedVersion ??= options.currentVersion();
          },
        }))();
      void operation.then(
        (value) => {
          forget();
          pending.resolve(value);
        },
        (error: unknown) => {
          forget();
          pending.reject(error);
        },
      );
      return received;
    },
    /** Reads waiting or running, for tests and diagnostics. */
    size: () => reads.size,
  };
}
