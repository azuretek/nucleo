// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronRunLogEntry, CronRunsResult } from "../../api/types.ts";
import { createHistoryRuns, HISTORY_RUNS_PAGE_SIZE } from "./history-runs.ts";

const now = Date.parse("2026-11-18T22:30:00Z");
const hour = 3_600_000;
const entry = (offset: number): CronRunLogEntry => ({
  jobId: "price-drops",
  ts: now - offset,
  action: "finished",
  runId: `cron:price-drops:${now - offset}`,
  status: "ok",
});
const page = (entries: CronRunLogEntry[], nextOffset: number | null, total = 500): CronRunsResult =>
  ({
    entries,
    total,
    offset: 0,
    limit: 50,
    hasMore: nextOffset !== null,
    nextOffset,
  }) as CronRunsResult;

function setup(responses: CronRunsResult[], firstScreenDrawn = false) {
  const request = vi.fn(async (_method: string, _params: Record<string, unknown>) => {
    const next = responses.shift();
    if (!next) {
      throw new Error("no page");
    }
    return next;
  });
  const client = { request } as unknown as GatewayBrowserClient;
  const queued: Array<() => Promise<void>> = [];
  const notify = vi.fn();
  const runs = createHistoryRuns({
    schedule: (task) =>
      new Promise<void>((resolve) => {
        queued.push(() => task().then(resolve));
      }),
    firstScreenDrawn: () => firstScreenDrawn,
    notify,
    now: () => now,
  });
  const drain = async () => {
    while (queued.length) {
      await queued.shift()!();
    }
  };
  return { client, request, runs, drain };
}

afterEach(() => {
  vi.useRealTimers();
});

it("reads one bounded newest-first page of the window only when its scheduled turn comes", async () => {
  const { client, request, runs, drain } = setup([page([entry(hour)], null, 1)]);
  const loaded = runs.load(client, { time: "7d", query: "bill", agentId: "main" });
  expect(request).not.toHaveBeenCalled();
  expect(runs.state).toMatchObject({ loading: true, complete: false, holding: false });
  await drain();
  await loaded;
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]).toEqual([
    "cron.runs",
    {
      view: "summary",
      scope: "all",
      agentId: "main",
      limit: HISTORY_RUNS_PAGE_SIZE,
      offset: 0,
      sinceMs: now - 7 * 24 * hour,
      query: "bill",
      sortDir: "desc",
    },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  ]);
  expect(runs.state).toMatchObject({ complete: true, loading: false, total: 1 });
});

it("holds the timeline for its first page only once the first screen is drawn", async () => {
  const drawn = setup([page([entry(hour)], null)], true);
  void drawn.runs.load(drawn.client, { time: "7d", query: "", agentId: null });
  expect(drawn.runs.state.holding).toBe(true);
  await drawn.drain();
  expect(drawn.runs.state.holding).toBe(false);
});

it("bounds the longest period to its days, and a complete first page reads no more", async () => {
  const { client, request, runs, drain } = setup([page([entry(hour)], null, 1)]);
  void runs.load(client, { time: "90d", query: "", agentId: null });
  await drain();
  expect(request.mock.calls[0]?.[1]).toMatchObject({ sinceMs: now - 90 * 24 * hour });
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("untilMs");
  expect(runs.state.complete).toBe(true);
  await runs.loadMore();
  expect(request).toHaveBeenCalledOnce();
});

it("pages older runs in on request, from the Gateway's next offset in the same window", async () => {
  const first = Array.from({ length: 50 }, (_, index) => entry((index + 1) * 60_000));
  // A run that finished after the first read moved up, so the next page repeats it.
  const second = [first.at(-1)!, entry(2 * hour)];
  const { client, request, runs, drain } = setup([page(first, 50, 51), page(second, null, 51)]);
  void runs.load(client, { time: "7d", query: "", agentId: null });
  await drain();
  expect(runs.state.complete).toBe(false);
  const more = runs.loadMore();
  expect(runs.state.loadingMore).toBe(true);
  await drain();
  await more;
  expect(request.mock.calls[1]?.[1]).toMatchObject({
    offset: 50,
    limit: HISTORY_RUNS_PAGE_SIZE,
    sinceMs: now - 7 * 24 * hour,
    // Runs that started after the first read cannot shift this page; the bound is the newest
    // run's own time, so a browser clock behind the Gateway's hides nothing.
    untilMs: first[0]!.ts + 1,
  });
  expect(runs.state.entries).toHaveLength(51);
  expect(runs.state).toMatchObject({ complete: true, total: 51 });
});

it("refreshes on a cron event once, paced, and keeps the window it has read", async () => {
  vi.useFakeTimers();
  const first = Array.from({ length: 50 }, (_, index) => entry((index + 1) * 60_000));
  const { client, request, runs, drain } = setup([
    page(first, 50),
    page([entry(2 * hour)], null),
    page([entry(1_000), ...first], 51),
  ]);
  void runs.load(client, { time: "7d", query: "", agentId: null });
  await drain();
  void runs.loadMore();
  await drain();
  runs.invalidate();
  runs.invalidate();
  await vi.advanceTimersByTimeAsync(6_000);
  await drain();
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2]?.[1]).toMatchObject({
    offset: 0,
    limit: 51,
    sinceMs: now - 7 * 24 * hour,
  });
  expect(request.mock.calls[2]?.[1]).not.toHaveProperty("untilMs");
  expect(runs.state.entries?.[0]?.ts).toBe(now - 1_000);
});

it("reads again only when the client or the query changes, and forgets runs when History closes", async () => {
  const { client, request, runs, drain } = setup([page([entry(hour)], null), page([], null)]);
  void runs.load(client, { time: "7d", query: "", agentId: null });
  await drain();
  await runs.load(client, { time: "7d", query: "", agentId: null });
  expect(request).toHaveBeenCalledOnce();
  void runs.load(client, { time: "30d", query: "", agentId: null });
  expect(runs.state.entries).toBeUndefined();
  await drain();
  expect(request).toHaveBeenCalledTimes(2);
  await runs.load(null, null);
  expect(runs.state).toMatchObject({ complete: false, loading: false });
  expect(runs.state.entries).toBeUndefined();
});

it("keeps the runs it has when a refresh fails, and reports the failure", async () => {
  const { client, runs, drain } = setup([page([entry(hour)], null)]);
  void runs.load(client, { time: "7d", query: "", agentId: null });
  await drain();
  void runs.retry();
  await drain();
  expect(runs.state.entries).toHaveLength(1);
  expect(runs.state.error).toBe("no page");
});
