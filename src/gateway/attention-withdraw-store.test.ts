import { describe, expect, it } from "vitest";
import {
  ATTENTION_RETENTION_MS,
  ATTENTION_WITHDRAWALS_PAGE,
  MAX_ATTENTION_DELIVERIES_PER_PERSON,
  MAX_ATTENTION_WITHDRAWALS_PER_PERSON,
  emptyAttentionHead,
  emptyAttentionPerson,
  pruneAttentionPerson,
  readAttentionWithdrawalsSince,
  recordAttentionDeliveries,
  withdrawAttentionThread,
  type AttentionPerson,
} from "./attention-withdraw-store.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60_000;

function withdrawals(count: number, device = "laptop", at = NOW): AttentionPerson["withdrawals"] {
  return Array.from({ length: count }, (_, index) => ({
    cursor: index + 1,
    device,
    thread: `agent:main:s${index}`,
    tags: [`t${index}`],
    at,
  }));
}

describe("attention delivery and withdrawal retention", () => {
  it("forgets deliveries and withdrawals older than seven days", () => {
    const record: AttentionPerson = {
      person: "ana",
      deliveries: [
        { device: "laptop", transport: "web", thread: "old", tags: ["a"], at: NOW - 8 * DAY },
        { device: "laptop", transport: "web", thread: "new", tags: ["b"], at: NOW - DAY },
      ],
      withdrawals: [
        {
          cursor: 1,
          device: "laptop",
          thread: "old",
          tags: ["a"],
          at: NOW - ATTENTION_RETENTION_MS - 1,
        },
        {
          cursor: 2,
          device: "laptop",
          thread: "new",
          tags: ["b"],
          at: NOW - ATTENTION_RETENTION_MS,
        },
      ],
    };
    const pruned = pruneAttentionPerson(record, NOW);
    expect(pruned.deliveries.map(({ thread }) => thread)).toEqual(["new"]);
    expect(pruned.withdrawals.map(({ cursor }) => cursor)).toEqual([2]);
  });

  it("keeps each person's newest records within their caps", () => {
    let record = emptyAttentionPerson("ana");
    for (let index = 0; index < MAX_ATTENTION_DELIVERIES_PER_PERSON + 10; index += 1) {
      record = recordAttentionDeliveries(
        record,
        [{ device: "laptop", transport: "web", thread: `t${index}`, tag: "x" }],
        NOW + index,
      );
    }
    expect(record.deliveries).toHaveLength(MAX_ATTENTION_DELIVERIES_PER_PERSON);
    expect(record.deliveries[0]?.thread).toBe("t10");
    const capped = pruneAttentionPerson(
      { ...record, withdrawals: withdrawals(MAX_ATTENTION_WITHDRAWALS_PER_PERSON + 5) },
      NOW,
    );
    expect(capped.withdrawals).toHaveLength(MAX_ATTENTION_WITHDRAWALS_PER_PERSON);
    expect(capped.withdrawals[0]?.cursor).toBe(6);
  });

  it("merges a thread's tags on one device and transport", () => {
    const record = recordAttentionDeliveries(
      emptyAttentionPerson("ana"),
      [
        { device: "laptop", transport: "web", thread: "s", tag: "a" },
        { device: "laptop", transport: "web", thread: "s", tag: "b" },
        { device: "laptop", transport: "local", thread: "s", tag: "c" },
      ],
      NOW,
    );
    expect(record.deliveries.map(({ transport, tags }) => [transport, tags])).toEqual([
      ["web", ["a", "b"]],
      ["local", ["c"]],
    ]);
  });
});

describe("the withdrawal log cursor", () => {
  it("never reuses a cursor, even after pruning removed the newest rows", () => {
    const delivered = recordAttentionDeliveries(
      emptyAttentionPerson("ana"),
      [{ device: "laptop", transport: "web", thread: "s", tag: "a" }],
      NOW,
    );
    const first = withdrawAttentionThread(delivered, emptyAttentionHead(), {
      thread: "s",
      viewerDevice: "desk",
      includeBrowsers: true,
      at: NOW,
    });
    expect(first.record.withdrawals.map(({ cursor }) => cursor)).toEqual([1]);
    const aged = pruneAttentionPerson(first.record, NOW + 8 * DAY);
    expect(aged.withdrawals).toEqual([]);
    const again = withdrawAttentionThread(
      recordAttentionDeliveries(
        aged,
        [{ device: "laptop", transport: "web", thread: "s", tag: "b" }],
        NOW + 8 * DAY,
      ),
      first.head,
      { thread: "s", viewerDevice: "desk", includeBrowsers: true, at: NOW + 8 * DAY },
    );
    expect(again.record.withdrawals.map(({ cursor }) => cursor)).toEqual([2]);
  });

  it("pages at most 500 at a time and says when more remain", () => {
    const record = {
      ...emptyAttentionPerson("ana"),
      withdrawals: withdrawals(ATTENTION_WITHDRAWALS_PAGE + 3),
    };
    const head = { nextCursor: ATTENTION_WITHDRAWALS_PAGE + 4, sweptAt: 0 };
    const first = readAttentionWithdrawalsSince(record, head, {
      device: "laptop",
      cursor: null,
      now: NOW,
    });
    expect(first.withdrawals).toHaveLength(ATTENTION_WITHDRAWALS_PAGE);
    expect(first).toMatchObject({ complete: false, cursor: ATTENTION_WITHDRAWALS_PAGE });
    const rest = readAttentionWithdrawalsSince(record, head, {
      device: "laptop",
      cursor: first.cursor,
      now: NOW,
    });
    expect(rest).toMatchObject({ complete: true, cursor: ATTENTION_WITHDRAWALS_PAGE + 3 });
    expect(rest.withdrawals).toHaveLength(3);
  });

  it("answers only the asking device, and skips what aged out", () => {
    const record = {
      ...emptyAttentionPerson("ana"),
      withdrawals: [
        ...withdrawals(1, "laptop", NOW - 8 * DAY),
        { cursor: 2, device: "phone", thread: "s", tags: [], at: NOW },
        { cursor: 3, device: "laptop", thread: "s", tags: [], at: NOW },
      ],
    };
    const head = { nextCursor: 4, sweptAt: 0 };
    expect(
      readAttentionWithdrawalsSince(record, head, { device: "laptop", cursor: null, now: NOW }),
    ).toEqual({ withdrawals: [{ thread: "s", tags: [], at: NOW }], cursor: 3, complete: true });
  });
});
