import {
  emptyAttentionHead,
  emptyAttentionPerson,
  readAttentionWithdrawalsSince,
  recentAttentionWithdrawals,
  recordAttentionDeliveries,
  withdrawAttentionThread,
  type AttentionDeliveryInput,
  type AttentionHead,
  type AttentionPerson,
  type AttentionSinceInput,
  type AttentionWithdrawInput,
} from "./attention-withdraw-store.js";

export function createMemoryAttentionWithdrawState() {
  const people = new Map<string, AttentionPerson>();
  let head: AttentionHead = emptyAttentionHead();
  const pending = new Set<Promise<unknown>>();
  const track = <T>(work: () => T): Promise<T> => {
    const promise = Promise.resolve().then(work);
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
    return promise;
  };
  return {
    people,
    async settled() {
      for (let round = 0; round < 20; round += 1) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
        await Promise.all(pending);
      }
    },
    reset() {
      people.clear();
      head = emptyAttentionHead();
    },
    module: {
      persistAttentionDeliveries: (deliveries: AttentionDeliveryInput[], at = Date.now()) =>
        track(() => {
          for (const person of new Set(deliveries.map((entry) => entry.person))) {
            people.set(
              person,
              recordAttentionDeliveries(
                people.get(person) ?? emptyAttentionPerson(person),
                deliveries.filter((entry) => entry.person === person),
                at,
              ),
            );
          }
        }),
      mayHoldAttentionThread: (thread: string) =>
        track(() =>
          [...people.values()].some((record) =>
            record.deliveries.some((entry) => entry.thread === thread),
          ),
        ),
      persistAttentionWithdrawal: (input: AttentionWithdrawInput) =>
        track(() => {
          const record = people.get(input.person);
          if (!record) {
            return { tags: [], browsers: false, nativeDevices: [], logged: 0 };
          }
          const next = withdrawAttentionThread(record, head, input);
          people.set(input.person, next.record);
          head = next.head;
          return next.result;
        }),
      readPersistedWithdrawalsSince: (input: AttentionSinceInput) =>
        track(() => readAttentionWithdrawalsSince(people.get(input.person), head, input)),
      readRecentPersistedWithdrawals: (
        targets: Array<{ person: string; device: string }>,
        now = Date.now(),
      ) =>
        track(() =>
          targets.map((target) =>
            recentAttentionWithdrawals(people.get(target.person), target.device, now),
          ),
        ),
      forgetAttentionWithdrawCacheForTest: () => {},
    },
  };
}
