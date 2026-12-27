import { createSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import {
  captureOpenClawStateReadWorkerContext,
  captureOpenClawStateWorkerContext,
} from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import type {
  AttentionDeliveryInput,
  AttentionSinceInput,
  AttentionSinceResult,
  AttentionWithdrawal,
  AttentionWithdrawInput,
  AttentionWithdrawResult,
} from "./attention-withdraw-store.js";

const noted = new Set<string>();
let persisted: Promise<ReadonlySet<string>> | undefined;

function admit(context: OpenClawStateWorkerContext) {
  return () => ({
    admission: createSqliteWorkerOperationAdmission((_request, grant) => {
      context.admission.assertCurrent();
      grant();
    }),
    nativeLocations: [context.admission.databasePath],
  });
}

function read<Command extends Parameters<typeof executeExistingOpenClawStateRead>[1]>(
  command: Command,
) {
  const context = captureOpenClawStateReadWorkerContext();
  return executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    command,
    { context, current: true },
  );
}

export async function persistAttentionDeliveries(
  deliveries: AttentionDeliveryInput[],
  at = Date.now(),
): Promise<void> {
  if (deliveries.length === 0) {
    return;
  }
  for (const { thread } of deliveries) {
    noted.add(thread);
  }
  const context = captureOpenClawStateWorkerContext();
  await runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "attentionWithdraw.deliver", input: { deliveries, at } }),
    { createAdmission: admit(context) },
  );
}

export async function mayHoldAttentionThread(thread: string): Promise<boolean> {
  if (noted.has(thread)) {
    return true;
  }
  persisted ??= read({ type: "attentionWithdraw.threads", input: undefined }).then(
    (reply) => new Set(reply?.threads ?? []),
    (error: unknown) => {
      persisted = undefined;
      throw error;
    },
  );
  return (await persisted).has(thread);
}

export async function persistAttentionWithdrawal(
  input: AttentionWithdrawInput,
): Promise<AttentionWithdrawResult> {
  const context = captureOpenClawStateWorkerContext();
  return (
    (await runOpenClawStateWorkerOperation(
      context,
      (scope) => scope.execute({ type: "attentionWithdraw.withdraw", input }),
      { createAdmission: admit(context) },
    )) ?? { tags: [], browsers: false, nativeDevices: [], logged: 0 }
  );
}

export async function readPersistedWithdrawalsSince(
  input: AttentionSinceInput,
): Promise<AttentionSinceResult> {
  const reply = await read({ type: "attentionWithdraw.since", input });
  return reply?.result ?? { withdrawals: [], cursor: 0, complete: true };
}

export async function readRecentPersistedWithdrawals(
  targets: Array<{ person: string; device: string }>,
  now = Date.now(),
): Promise<AttentionWithdrawal[][]> {
  if (targets.length === 0) {
    return [];
  }
  const reply = await read({ type: "attentionWithdraw.recent", input: { targets, now } });
  return reply?.withdrawals ?? targets.map(() => []);
}

export function forgetAttentionWithdrawCacheForTest(): void {
  noted.clear();
  persisted = undefined;
}
