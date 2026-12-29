import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import { channelReadyPatch } from "openclaw/plugin-sdk/gateway-runtime";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { danger, waitForAbortSignal, warn, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { waitForTransportReady } from "openclaw/plugin-sdk/transport-ready-runtime";
import type { ResolvedCuateAccount } from "./account.js";
import { createCuateClient, CuateRequestError } from "./client.js";
import { openCuateCursorStore } from "./cursor.js";
import { CUATE_HOOK_PATH, registerCuateHookAccount } from "./route.js";
import { createCuateInbound, type CuateCursorStore, type CuateIngressRaw } from "./source.js";

export const CUATE_CATCH_UP_INTERVAL_MS = 5 * 60_000;

export async function runCuateMonitor(params: {
  accountId: string;
  cuate: ResolvedCuateAccount;
  ingress: {
    receive: (raw: unknown, opts?: { catchup?: boolean }) => Promise<void>;
    start: () => void;
    stop: () => Promise<void>;
  };
  scheduler: PluginServiceSchedulerV1;
  runtime: RuntimeEnv;
  abortSignal?: AbortSignal;
  statusSink?: (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;
  cursor?: CuateCursorStore;
}): Promise<void> {
  const { runtime } = params;
  const client = createCuateClient({ url: params.cuate.url, token: params.cuate.token });
  await waitForTransportReady({
    label: "cuate",
    timeoutMs: 30_000,
    logAfterMs: 10_000,
    logIntervalMs: 10_000,
    pollIntervalMs: 1_000,
    abortSignal: params.abortSignal,
    runtime,
    check: async () => {
      try {
        await client.info();
        return { ok: true };
      } catch (error) {
        if (error instanceof CuateRequestError && (error.status === 401 || error.status === 403)) {
          throw error;
        }
        return { ok: false, error: String(error) };
      }
    },
  });
  if (params.abortSignal?.aborted) {
    return;
  }
  const inbound = createCuateInbound({
    accountId: params.accountId,
    client,
    admit: (raw: CuateIngressRaw, opts) => params.ingress.receive(raw, opts),
    cursor: params.cursor ?? openCuateCursorStore(params.accountId, params.cuate.url),
    log: { warn: (message) => runtime.log?.(warn(message)) },
  });
  const unregister = registerCuateHookAccount(
    {
      accountId: params.accountId,
      secrets: params.cuate.secrets,
      keys: params.cuate.keys,
      deliver: inbound.deliver,
    },
    (message) => runtime.log?.(message),
  );
  params.ingress.start();
  params.statusSink?.(channelReadyPatch());
  runtime.log?.(`imessage: account ${params.accountId} receives Cuate hooks at ${CUATE_HOOK_PATH}`);
  const scope = params.scheduler.scope();
  if (params.cuate.catchUp) {
    scope.schedule({
      id: "cuate-catch-up",
      delayMs: 0,
      everyMs: CUATE_CATCH_UP_INTERVAL_MS,
      run: () =>
        inbound.catchUp().then(
          (summary) => {
            if (summary.admitted > 0) {
              runtime.log?.(
                `imessage cuate: caught up ${summary.admitted} events for account ${params.accountId}`,
              );
            }
          },
          (error: unknown) => {
            runtime.error?.(
              danger(
                `imessage cuate: catch-up failed for account ${params.accountId}: ${String(error)}`,
              ),
            );
          },
        ),
    });
  }
  try {
    await waitForAbortSignal(params.abortSignal);
  } finally {
    scope.beginClose();
    unregister();
    await scope.stop();
    await params.ingress.stop();
  }
}
