import { describe, expect, it } from "vitest";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  createSharedHistoryReads,
  SupersededHistoryReadError,
} from "./session-history-read-sharing.js";

function setup() {
  let version = 0;
  const shared = createSharedHistoryReads<{ page: number[] }>({
    currentVersion: () => version,
    copy: (value) => structuredClone(value),
  });
  const starts: Array<{
    started: () => void;
    signal: AbortSignal;
    result: ReturnType<typeof createDeferredCore<{ page: number[] }>>;
  }> = [];
  const start = (hooks: { started: () => void; signal: AbortSignal }) => {
    const result = createDeferredCore<{ page: number[] }>();
    starts.push({ ...hooks, result });
    return result.promise;
  };
  return { shared, starts, start, write: () => version++ };
}

describe("shared history reads", () => {
  it("runs one read for identical concurrent requests, queued or running", async () => {
    const { shared, starts, start } = setup();
    const first = shared.read("page", start);
    const queuedJoiner = shared.read("page", start);
    starts[0].started();
    const runningJoiner = shared.read("page", start);
    expect(starts).toHaveLength(1);
    starts[0].result.resolve({ page: [1, 2] });
    const pages = await Promise.all([first, queuedJoiner, runningJoiner]);
    expect(pages).toEqual([{ page: [1, 2] }, { page: [1, 2] }, { page: [1, 2] }]);
    // Each receiver owns its copy.
    expect(new Set(pages).size).toBe(3);
  });

  it("never lets a request issued after a transcript write join a read that began before it", async () => {
    const { shared, starts, start, write } = setup();
    const before = shared.read("page", start);
    starts[0].started();
    write();
    const after = shared.read("page", start);
    expect(starts).toHaveLength(2);
    starts[0].result.resolve({ page: [1] });
    starts[1].result.resolve({ page: [1, 2] });
    await expect(before).resolves.toEqual({ page: [1] });
    await expect(after).resolves.toEqual({ page: [1, 2] });
  });

  it("keeps one waiting read per connection and session", async () => {
    const { shared, starts, start } = setup();
    const owner = "conn-1:agent:main:a";
    const older = shared.read("page-0", start, { owner });
    const newer = shared.read("page-1", start, { owner });
    await expect(older).rejects.toBeInstanceOf(SupersededHistoryReadError);
    // Nobody waits for the older read any more, so it never runs.
    expect(starts[0].signal.aborted).toBe(true);
    expect(starts[1].signal.aborted).toBe(false);
    starts[1].result.resolve({ page: [2] });
    await expect(newer).resolves.toEqual({ page: [2] });
  });

  it("does not cancel a read another caller still waits for", async () => {
    const { shared, starts, start } = setup();
    const owner = "conn-1:agent:main:a";
    const older = shared.read("page-0", start, { owner });
    const other = shared.read("page-0", start, { owner: "conn-2:agent:main:a" });
    const newer = shared.read("page-1", start, { owner });
    await expect(older).rejects.toBeInstanceOf(SupersededHistoryReadError);
    expect(starts[0].signal.aborted).toBe(false);
    starts[0].result.resolve({ page: [0] });
    starts[1].result.resolve({ page: [1] });
    await expect(other).resolves.toEqual({ page: [0] });
    await expect(newer).resolves.toEqual({ page: [1] });
  });

  it("does not supersede a read that has already started", async () => {
    const { shared, starts, start } = setup();
    const owner = "conn-1:agent:main:a";
    const older = shared.read("page-0", start, { owner });
    starts[0].started();
    const newer = shared.read("page-1", start, { owner });
    starts[0].result.resolve({ page: [0] });
    starts[1].result.resolve({ page: [1] });
    await expect(older).resolves.toEqual({ page: [0] });
    await expect(newer).resolves.toEqual({ page: [1] });
  });
});
