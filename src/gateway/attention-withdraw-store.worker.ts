import { createHash } from "node:crypto";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import type { DB as StateDatabase } from "../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import type {
  WorkerOperationContext,
  WorkerOperationHandlers,
} from "../state/worker-operation-registry.js";
import {
  ATTENTION_SWEEP_INTERVAL_MS,
  attentionHeadSchema,
  attentionPersonSchema,
  emptyAttentionHead,
  emptyAttentionPerson,
  pruneAttentionPerson,
  readAttentionWithdrawalsSince,
  recentAttentionWithdrawals,
  recordAttentionDeliveries,
  withdrawAttentionThread,
  type AttentionDeliveryInput,
  type AttentionHead,
  type AttentionPerson,
  type AttentionSinceInput,
  type AttentionWithdrawal,
  type AttentionWithdrawInput,
  type AttentionWithdrawResult,
} from "./attention-withdraw-store.js";

type MachineState = Pick<StateDatabase, "config_machine_state">;

const HEAD_KEY = "notifications.attention.head";
const PERSON_PREFIX = "notifications.attention.person.";
const PERSON_END = "notifications.attention.person/";

const personKey = (person: string) =>
  PERSON_PREFIX + createHash("sha256").update(person).digest("hex").slice(0, 32);

function readRows(database: EngineConnection, keys: readonly string[]) {
  const db = getNodeSqliteKysely<MachineState>(database);
  return new Map(
    executeSqliteQuerySync(
      database,
      db
        .selectFrom("config_machine_state")
        .select(["state_key", "value_json"])
        .where("state_key", "in", sqliteStringSet(keys)),
    ).rows.map((row) => [row.state_key, row.value_json]),
  );
}

function parsePerson(person: string, value: string | undefined): AttentionPerson | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = attentionPersonSchema.parse(JSON.parse(value));
  if (record.person !== person) {
    throw new Error("Attention record belongs to another person");
  }
  return record;
}

function parseHead(value: string | undefined): AttentionHead {
  return value === undefined ? emptyAttentionHead() : attentionHeadSchema.parse(JSON.parse(value));
}

function writeValue(database: EngineConnection, stateKey: string, value: unknown, now: number) {
  const valueJson = JSON.stringify(value);
  executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<MachineState>(database)
      .insertInto("config_machine_state")
      .values({ state_key: stateKey, value_json: valueJson, updated_at_ms: now })
      .onConflict((conflict) =>
        conflict.column("state_key").doUpdateSet({ value_json: valueJson, updated_at_ms: now }),
      ),
  );
}

function writePerson(database: EngineConnection, record: AttentionPerson, now: number) {
  const stateKey = personKey(record.person);
  if (record.deliveries.length === 0 && record.withdrawals.length === 0) {
    executeSqliteQuerySync(
      database,
      getNodeSqliteKysely<MachineState>(database)
        .deleteFrom("config_machine_state")
        .where("state_key", "=", stateKey),
    );
    return;
  }
  writeValue(database, stateKey, record, now);
}

function sweep(database: EngineConnection, head: AttentionHead, now: number): AttentionHead {
  if (now - head.sweptAt < ATTENTION_SWEEP_INTERVAL_MS) {
    return head;
  }
  const rows = executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<MachineState>(database)
      .selectFrom("config_machine_state")
      .select(["state_key", "value_json"])
      .where("state_key", ">=", PERSON_PREFIX)
      .where("state_key", "<", PERSON_END),
  ).rows;
  for (const row of rows) {
    const record = attentionPersonSchema.parse(JSON.parse(row.value_json));
    const pruned = pruneAttentionPerson(record, now);
    if (
      pruned.deliveries.length !== record.deliveries.length ||
      pruned.withdrawals.length !== record.withdrawals.length
    ) {
      writePerson(database, pruned, now);
    }
  }
  return { ...head, sweptAt: now };
}

function mutate<T>(
  label: string,
  { open, stateOptions }: WorkerOperationContext,
  apply: (database: EngineConnection) => T,
): T {
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
      const result = apply(db);
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
      return result;
    },
    { database: open(), ...stateOptions() },
    { operationLabel: label },
  );
}

export const attentionWithdrawReadOperations = {
  "attentionWithdraw.since": (input: AttentionSinceInput, database) => {
    const key = personKey(input.person);
    const rows = readRows(database, [HEAD_KEY, key]);
    return {
      type: "attentionWithdraw.since" as const,
      result: readAttentionWithdrawalsSince(
        parsePerson(input.person, rows.get(key)),
        parseHead(rows.get(HEAD_KEY)),
        input,
      ),
    };
  },
  "attentionWithdraw.recent": (
    input: { targets: Array<{ person: string; device: string }>; now: number },
    database,
  ) => {
    const people = [...new Set(input.targets.map((target) => target.person))];
    const rows = readRows(database, people.map(personKey));
    const records = new Map(
      people.map((person) => [person, parsePerson(person, rows.get(personKey(person)))]),
    );
    return {
      type: "attentionWithdraw.recent" as const,
      withdrawals: input.targets.map((target): AttentionWithdrawal[] =>
        recentAttentionWithdrawals(records.get(target.person), target.device, input.now),
      ),
    };
  },
  "attentionWithdraw.threads": (_input: undefined, database) => ({
    type: "attentionWithdraw.threads" as const,
    threads: [
      ...new Set(
        executeSqliteQuerySync(
          database,
          getNodeSqliteKysely<MachineState>(database)
            .selectFrom("config_machine_state")
            .select("value_json")
            .where("state_key", ">=", PERSON_PREFIX)
            .where("state_key", "<", PERSON_END),
        ).rows.flatMap((row) =>
          attentionPersonSchema
            .parse(JSON.parse(row.value_json))
            .deliveries.map((entry) => entry.thread),
        ),
      ),
    ],
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;

export const attentionWithdrawWorkerOperations = {
  "attentionWithdraw.deliver": (
    input: { deliveries: AttentionDeliveryInput[]; at: number },
    context: WorkerOperationContext,
  ): number =>
    mutate("attention-withdraw.deliver", context, (database) => {
      const people = [...new Set(input.deliveries.map((entry) => entry.person))];
      const rows = readRows(database, [HEAD_KEY, ...people.map(personKey)]);
      for (const person of people) {
        const record =
          parsePerson(person, rows.get(personKey(person))) ?? emptyAttentionPerson(person);
        writePerson(
          database,
          recordAttentionDeliveries(
            record,
            input.deliveries.filter((entry) => entry.person === person),
            input.at,
          ),
          input.at,
        );
      }
      const head = parseHead(rows.get(HEAD_KEY));
      const swept = sweep(database, head, input.at);
      if (swept !== head) {
        writeValue(database, HEAD_KEY, swept, input.at);
      }
      return input.deliveries.length;
    }),
  "attentionWithdraw.withdraw": (
    input: AttentionWithdrawInput,
    context: WorkerOperationContext,
  ): AttentionWithdrawResult =>
    mutate("attention-withdraw.withdraw", context, (database) => {
      const key = personKey(input.person);
      const rows = readRows(database, [HEAD_KEY, key]);
      const record = parsePerson(input.person, rows.get(key));
      const head = parseHead(rows.get(HEAD_KEY));
      if (!record) {
        return { tags: [], browsers: false, nativeDevices: [], logged: 0 };
      }
      const next = withdrawAttentionThread(record, head, input);
      if (next.result.tags.length === 0 && next.result.logged === 0) {
        return next.result;
      }
      writePerson(database, next.record, input.at);
      writeValue(database, HEAD_KEY, sweep(database, next.head, input.at), input.at);
      return next.result;
    }),
} satisfies WorkerOperationHandlers;
