import { z } from "zod";

export const ATTENTION_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const MAX_ATTENTION_DELIVERIES_PER_PERSON = 256;
export const MAX_ATTENTION_WITHDRAWALS_PER_PERSON = 1_000;
export const MAX_ATTENTION_TAGS = 16;
export const ATTENTION_WITHDRAWALS_PAGE = 500;
export const ATTENTION_WITHDRAWALS_CARRIED = 16;
export const ATTENTION_SWEEP_INTERVAL_MS = 60 * 60_000;

export const ATTENTION_TRANSPORTS = ["web", "local", "native"] as const;
export type AttentionTransport = (typeof ATTENTION_TRANSPORTS)[number];

const text = z.string().min(1).max(512);
const at = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const tags = z.array(text).max(MAX_ATTENTION_TAGS);

export const attentionHeadSchema = z.object({ nextCursor: at.min(1), sweptAt: at });
export const attentionPersonSchema = z.object({
  person: z.string().max(512),
  deliveries: z
    .array(
      z.object({
        device: text,
        transport: z.enum(ATTENTION_TRANSPORTS),
        thread: text,
        tags,
        at,
      }),
    )
    .max(MAX_ATTENTION_DELIVERIES_PER_PERSON),
  withdrawals: z
    .array(z.object({ cursor: at.min(1), device: text, thread: text, tags, at }))
    .max(MAX_ATTENTION_WITHDRAWALS_PER_PERSON),
});

export type AttentionHead = z.infer<typeof attentionHeadSchema>;
export type AttentionPerson = z.infer<typeof attentionPersonSchema>;
export type AttentionDelivery = AttentionPerson["deliveries"][number];
export type AttentionLoggedWithdrawal = AttentionPerson["withdrawals"][number];
export type AttentionWithdrawal = { thread: string; tags: string[]; at: number };

export type AttentionDeliveryInput = {
  person: string;
  device: string;
  transport: AttentionTransport;
  thread: string;
  tag: string;
};

export type AttentionWithdrawInput = {
  person: string;
  thread: string;
  viewerDevice: string | null;
  includeBrowsers: boolean;
  at: number;
};

export type AttentionWithdrawResult = {
  tags: string[];
  browsers: boolean;
  nativeDevices: string[];
  logged: number;
};

export type AttentionSinceInput = {
  person: string;
  device: string;
  cursor: number | null;
  now: number;
};

export type AttentionSinceResult = {
  withdrawals: AttentionWithdrawal[];
  cursor: number;
  complete: boolean;
};

export const emptyAttentionHead = (): AttentionHead => ({ nextCursor: 1, sweptAt: 0 });
export const emptyAttentionPerson = (person: string): AttentionPerson => ({
  person,
  deliveries: [],
  withdrawals: [],
});

export function pruneAttentionPerson(record: AttentionPerson, now: number): AttentionPerson {
  const since = now - ATTENTION_RETENTION_MS;
  return {
    person: record.person,
    deliveries: record.deliveries
      .filter((entry) => entry.at >= since)
      .slice(-MAX_ATTENTION_DELIVERIES_PER_PERSON),
    withdrawals: record.withdrawals
      .filter((entry) => entry.at >= since)
      .slice(-MAX_ATTENTION_WITHDRAWALS_PER_PERSON),
  };
}

export function recordAttentionDeliveries(
  record: AttentionPerson,
  deliveries: readonly Omit<AttentionDeliveryInput, "person">[],
  now: number,
): AttentionPerson {
  let next = record.deliveries;
  for (const delivery of deliveries) {
    const same = next.find(
      (entry) =>
        entry.device === delivery.device &&
        entry.transport === delivery.transport &&
        entry.thread === delivery.thread,
    );
    const merged = [...new Set([...(same?.tags ?? []), delivery.tag])].slice(-MAX_ATTENTION_TAGS);
    next = [
      ...next.filter((entry) => entry !== same),
      {
        device: delivery.device,
        transport: delivery.transport,
        thread: delivery.thread,
        tags: merged,
        at: now,
      },
    ];
  }
  return pruneAttentionPerson({ ...record, deliveries: next }, now);
}

export function withdrawAttentionThread(
  record: AttentionPerson,
  head: AttentionHead,
  input: Omit<AttentionWithdrawInput, "person">,
): { record: AttentionPerson; head: AttentionHead; result: AttentionWithdrawResult } {
  const taken = record.deliveries.filter(
    (entry) =>
      entry.thread === input.thread && (entry.transport === "native" || input.includeBrowsers),
  );
  const byDevice = new Map<string, Set<string>>();
  const nativeDevices = new Set<string>();
  for (const entry of taken) {
    if (entry.transport === "native") {
      nativeDevices.add(entry.device);
    } else if (entry.device === input.viewerDevice) {
      continue;
    }
    const deviceTags = byDevice.get(entry.device) ?? new Set<string>();
    for (const tag of entry.tags) {
      deviceTags.add(tag);
    }
    byDevice.set(entry.device, deviceTags);
  }
  let nextCursor = Math.max(
    head.nextCursor,
    ...record.withdrawals.map((entry) => entry.cursor + 1),
  );
  const logged: AttentionLoggedWithdrawal[] = [...byDevice].map(([device, deviceTags]) => ({
    cursor: nextCursor++,
    device,
    thread: input.thread,
    tags: [...deviceTags].slice(-MAX_ATTENTION_TAGS),
    at: input.at,
  }));
  return {
    record: pruneAttentionPerson(
      {
        person: record.person,
        deliveries: record.deliveries.filter((entry) => !taken.includes(entry)),
        withdrawals: [...record.withdrawals, ...logged],
      },
      input.at,
    ),
    head: { ...head, nextCursor },
    result: {
      tags: [...new Set(taken.flatMap((entry) => entry.tags))],
      browsers: taken.some((entry) => entry.transport !== "native"),
      nativeDevices: [...nativeDevices],
      logged: logged.length,
    },
  };
}

export function readAttentionWithdrawalsSince(
  record: AttentionPerson | undefined,
  head: AttentionHead,
  input: Omit<AttentionSinceInput, "person">,
): AttentionSinceResult {
  const last = head.nextCursor - 1;
  const from = input.cursor === null || input.cursor > last ? 0 : input.cursor;
  const since = input.now - ATTENTION_RETENTION_MS;
  const matching = (record?.withdrawals ?? []).filter(
    (entry) => entry.device === input.device && entry.cursor > from && entry.at >= since,
  );
  const page = matching.slice(0, ATTENTION_WITHDRAWALS_PAGE);
  const complete = matching.length <= ATTENTION_WITHDRAWALS_PAGE;
  return {
    withdrawals: page.map(({ thread, tags: entryTags, at: entryAt }) => ({
      thread,
      tags: entryTags,
      at: entryAt,
    })),
    cursor: complete ? Math.max(from, last) : (page.at(-1)?.cursor ?? from),
    complete,
  };
}

export function recentAttentionWithdrawals(
  record: AttentionPerson | undefined,
  device: string,
  now: number,
): AttentionWithdrawal[] {
  const since = now - ATTENTION_RETENTION_MS;
  return (record?.withdrawals ?? [])
    .filter((entry) => entry.device === device && entry.at >= since)
    .slice(-ATTENTION_WITHDRAWALS_CARRIED)
    .map(({ thread, tags: entryTags, at: entryAt }) => ({ thread, tags: entryTags, at: entryAt }));
}
