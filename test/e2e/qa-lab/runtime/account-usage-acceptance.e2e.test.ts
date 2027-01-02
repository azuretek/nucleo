import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { isInternalRuntimeContextCarrierText } from "../../../../extensions/qa-lab/api.js";
import { buildDeviceAuthPayloadV3 } from "../../../../packages/gateway-client/src/device-auth.js";
import { rawDataToString } from "../../../../packages/gateway-client/src/websocket-data.js";
import type { ResponseFrame } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { isRetryableGatewayStartupUnavailableError } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { PROTOCOL_VERSION } from "../../../../packages/gateway-protocol/src/version.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../../../../src/infra/device-identity.js";
import { acquireTestPortBlock } from "../../../../src/test-utils/port-claims.js";
import { VERSION } from "../../../../src/version.js";
import {
  acquireGatewayTestWebSocket,
  closeGatewayTestWebSocket,
} from "../../../helpers/gateway-websocket.js";
import { writeOpenAiResponsesText } from "../../../helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../helpers/openclaw-test-instance.js";
import { createDeferred } from "../../../helpers/promise.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";

const MODEL = "openai/gpt-5.6-sol";
const ORIGIN = "https://control.example.test";
const WRITER_SCOPES = ["operator.read", "operator.write"];
// Dollars per million tokens, so each run has a known price.
const PRICE = { input: 2, output: 8 };
const SCRIPTED = {
  alice: { input_tokens: 120, output_tokens: 9 },
  bob: { input_tokens: 310, output_tokens: 23 },
} as const;
type Person = keyof typeof SCRIPTED;

type ProviderRequest = {
  input: Array<{ role?: string; content?: string | Array<{ text?: string }> }>;
};
type AccountTotal = {
  profileId: string | null;
  provider: string;
  runs: number;
  pricedRuns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicros: number | null;
};
type Totals = { input: number; output: number; costMicros: number; runs: number };

function userTexts(body: ProviderRequest): string[] {
  return body.input
    .filter((item) => item.role === "user")
    .map((item) =>
      typeof item.content === "string"
        ? item.content
        : (item.content ?? []).map((part) => part.text ?? "").join(""),
    )
    .filter((text) => !isInternalRuntimeContextCarrierText(text));
}

async function connectOperator(gateway: OpenClawTestInstance, email: string, signal: AbortSignal) {
  const identity = loadOrCreateDeviceIdentity({
    path: gateway.state.statePath("proof-identities", email, "client", "credentials.sqlite"),
  });
  const socket = new WebSocket(gateway.url, {
    headers: {
      origin: ORIGIN,
      "x-forwarded-user": email,
      "x-forwarded-proto": "https",
      "x-forwarded-for": "198.51.100.40",
    },
  });
  const challenge = createDeferred<string>();
  void challenge.promise.catch(() => {});
  const pending = new Map<string, ReturnType<typeof createDeferred<ResponseFrame>>>();
  const fail = (error: Error) => {
    challenge.reject(error);
    for (const result of pending.values()) {
      result.reject(error);
    }
    pending.clear();
  };
  const abort = () => fail(new Error("Account usage fixture canceled"));
  signal.addEventListener("abort", abort, { once: true });
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("Account usage Gateway connection closed")));
  socket.on("message", (data) => {
    const frame = JSON.parse(rawDataToString(data)) as
      | ResponseFrame
      | { type: "event"; event: string; payload?: { nonce?: string } };
    if (frame.type === "event" && frame.event === "connect.challenge" && frame.payload?.nonce) {
      challenge.resolve(frame.payload.nonce);
    } else if (frame.type === "res") {
      pending.get(frame.id)?.resolve(frame);
      pending.delete(frame.id);
    }
  });
  const request = async (method: string, params: unknown): Promise<ResponseFrame> => {
    signal.throwIfAborted();
    const id = randomUUID();
    const result = createDeferred<ResponseFrame>();
    pending.set(id, result);
    socket.send(JSON.stringify({ type: "req", id, method, params }));
    return result.promise;
  };
  const call = async (method: string, params: unknown): Promise<unknown> => {
    for (;;) {
      const result = await request(method, params);
      if (result.ok) {
        return result.payload;
      }
      const retryAfterMs = result.error?.retryAfterMs;
      if (
        !isRetryableGatewayStartupUnavailableError(result.error) ||
        typeof retryAfterMs !== "number"
      ) {
        throw new Error(`${method}: ${JSON.stringify(result.error)}`);
      }
      await delay(retryAfterMs, undefined, { signal });
    }
  };
  const close = async () => {
    signal.removeEventListener("abort", abort);
    await closeGatewayTestWebSocket(socket);
  };
  try {
    const noncePromise = challenge.promise;
    let scopes: string[] = [];
    const requested = email.startsWith("admin@") ? ["operator.admin"] : WRITER_SCOPES;
    await acquireGatewayTestWebSocket(socket, 30_000, async () => {
      const nonce = await noncePromise;
      const signedAt = Date.now();
      const client = {
        id: "openclaw-control-ui" as const,
        version: VERSION,
        platform: "web",
        mode: "webchat" as const,
      };
      const signature = buildDeviceAuthPayloadV3({
        deviceId: identity.deviceId,
        clientId: client.id,
        clientMode: client.mode,
        platform: client.platform,
        role: "operator",
        scopes: requested,
        token: null,
        nonce,
        signedAtMs: signedAt,
      });
      const hello = (await call("connect", {
        minProtocol: PROTOCOL_VERSION,
        maxProtocol: PROTOCOL_VERSION,
        client,
        role: "operator",
        scopes: requested,
        device: {
          id: identity.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
          signature: signDevicePayload(identity.privateKeyPem, signature),
          signedAt,
          nonce,
        },
      })) as { auth: { scopes: string[] } };
      scopes = hello.auth.scopes;
    });
    return { scopes, call, request, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function writeScriptedResponse(response: ServerResponse, person: Person): void {
  const usage = SCRIPTED[person];
  writeOpenAiResponsesText(response, {
    text: `Counted for ${person}.`,
    messageId: `msg_${randomUUID()}`,
    responseId: `resp_${randomUUID()}`,
    usage: { ...usage, total_tokens: usage.input_tokens + usage.output_tokens },
  });
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

describe("Per-person usage ledger acceptance", () => {
  it("matches each person's transcript usage exactly and survives a restart", async (context) => {
    const served: Record<Person, number> = { alice: 0, bob: 0 };
    const unmatched: string[] = [];
    let gateway: OpenClawTestInstance | undefined;
    let portClaim: Awaited<ReturnType<typeof acquireTestPortBlock>> | undefined;
    const clients: Awaited<ReturnType<typeof connectOperator>>[] = [];
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        const compressed = Buffer.concat(chunks);
        const bytes =
          request.headers["content-encoding"] === "zstd"
            ? zstdDecompressSync(compressed)
            : compressed;
        const body = JSON.parse(bytes.toString()) as ProviderRequest;
        const text = userTexts(body).at(-1) ?? "";
        const person = (["alice", "bob"] as const).find((name) => text.includes(`[${name}]`));
        if (!person) {
          unmatched.push(text.slice(0, 120));
          response.writeHead(400).end("unscripted request");
          return;
        }
        served[person] += 1;
        writeScriptedResponse(response, person);
      })().catch((error: unknown) => {
        response.writeHead(500).end(String(error));
      });
    });
    context.onTestFailed(() => console.error(gateway?.logs()));
    await runQaGatewayTestFixture(
      context,
      async ({ signal, verifyCleanup }) => {
        portClaim = await acquireTestPortBlock({ offsets: [0], signal });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(portClaim!.port, "127.0.0.1", resolve);
        });
        const baseUrl = `http://127.0.0.1:${portClaim.port}`;
        gateway = await createOpenClawTestInstance({
          name: "account-usage-acceptance",
          signal,
          verifyCleanup,
          env: {
            OPENCLAW_SKIP_PROVIDERS: undefined,
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_AGENT_HARNESS_FALLBACK: "none",
            OPENAI_API_KEY: undefined,
            CODEX_HOME: undefined,
          },
          config: {
            diagnostics: { enabled: true },
            gateway: {
              mode: "local",
              bind: "loopback",
              trustedProxies: ["127.0.0.1", "::1"],
              auth: {
                mode: "trusted-proxy",
                token: undefined,
                identityScopes: { "admin@example.test": ["operator.admin"] },
                trustedProxy: {
                  userHeader: "x-forwarded-user",
                  requiredHeaders: ["x-forwarded-proto"],
                  allowLoopback: true,
                  deviceAutoApprove: { enabled: true, scopes: WRITER_SCOPES },
                },
              },
              controlUi: { enabled: false, allowedOrigins: [ORIGIN] },
            },
            agents: {
              defaults: {
                model: { primary: MODEL, fallbacks: [] },
                models: {
                  [MODEL]: {
                    agentRuntime: { id: "openclaw" },
                    params: { transport: "sse", openaiWsWarmup: false },
                  },
                },
                utilityModel: "",
                workspace: "~/workspace",
                skipBootstrap: true,
                sandbox: { mode: "off" },
              },
            },
            tools: { deny: ["*"] },
            models: {
              mode: "replace",
              providers: {
                openai: {
                  baseUrl: `${baseUrl}/backend-api/codex`,
                  api: "openai-chatgpt-responses",
                  auth: "oauth",
                  request: { allowPrivateNetwork: true },
                  models: [
                    {
                      id: "gpt-5.6-sol",
                      name: "Scripted usage model",
                      reasoning: false,
                      input: ["text"],
                      cost: {
                        input: PRICE.input,
                        output: PRICE.output,
                        cacheRead: 0,
                        cacheWrite: 0,
                      },
                      contextWindow: 128_000,
                      maxTokens: 1024,
                    },
                  ],
                },
              },
            },
            plugins: {
              enabled: true,
              allow: ["openai"],
              slots: { memory: "none" },
              entries: { openai: { enabled: true } },
            },
          },
        });
        const expires = Date.UTC(2036, 0, 1);
        const access = [
          { alg: "none" },
          {
            "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-usage-account" },
            exp: Math.floor(expires / 1000),
          },
        ]
          .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
          .concat("synthetic")
          .join(".");
        await gateway.state.writeAuthProfiles({
          version: 1,
          profiles: {
            "openai:usage-proof": {
              type: "oauth",
              provider: "openai",
              access,
              refresh: "synthetic-refresh",
              expires,
              accountId: "synthetic-usage-account",
            },
          },
          order: { openai: ["openai:usage-proof"] },
        });
        await gateway.startGateway();
        const connect = async (email: string) => {
          const client = await connectOperator(gateway!, email, signal);
          clients.push(client);
          return client;
        };
        const closeAll = async () => {
          for (const client of clients.splice(0)) {
            await client.close();
          }
        };
        const admin = await connect("admin@example.test");
        const people = {
          alice: await connect("alice@example.test"),
          bob: await connect("bob@example.test"),
        };
        expect(admin.scopes).toContain("operator.admin");
        const profileIds = {} as Record<Person, string>;
        for (const person of ["alice", "bob"] as const) {
          const self = (await people[person].call("users.self", {})) as { profile: { id: string } };
          profileIds[person] = self.profile.id;
        }
        expect(profileIds.alice).not.toBe(profileIds.bob);

        // Alice: three runs over two sessions. Bob: two runs in one session.
        const plan: Array<[Person, string]> = [
          ["alice", `agent:main:usage-alice-1-${randomUUID()}`],
          ["bob", `agent:main:usage-bob-1-${randomUUID()}`],
          ["alice", ""],
          ["alice", `agent:main:usage-alice-2-${randomUUID()}`],
          ["bob", ""],
        ];
        const sessions: Record<Person, string[]> = { alice: [], bob: [] };
        for (const [person, fresh] of plan) {
          const sessionKey = fresh || sessions[person].at(-1)!;
          if (fresh) {
            sessions[person].push(fresh);
          }
          const started = (await people[person].call("chat.send", {
            sessionKey,
            message: `[${person}] Count this turn.`,
            deliver: false,
            idempotencyKey: randomUUID(),
          })) as { runId: string; status: string };
          expect(started.status).toBe("started");
          const done = (await admin.call("agent.wait", {
            runId: started.runId,
            timeoutMs: 30_000,
          })) as { status?: string };
          expect(done, `${person} run ${started.runId}`).toMatchObject({ status: "ok" });
        }
        expect(unmatched).toEqual([]);
        expect(served).toEqual({ alice: 3, bob: 2 });

        const today = utcDay(Date.now());
        const range = { startDate: today, endDate: today, mode: "utc" };
        const readAll = async (client: typeof admin) =>
          ((await client.call("usage.accounts", range)) as { accounts: AccountTotal[] }).accounts;
        const ledgerFor = (accounts: AccountTotal[], profileId: string | null): Totals => {
          const rows = accounts.filter((row) => row.profileId === profileId);
          return {
            runs: rows.reduce((sum, row) => sum + row.runs, 0),
            input: rows.reduce((sum, row) => sum + row.inputTokens, 0),
            output: rows.reduce((sum, row) => sum + row.outputTokens, 0),
            costMicros: rows.reduce((sum, row) => sum + (row.costMicros ?? 0), 0),
          };
        };
        // Recording is asynchronous after the run settles; wait for the ledger, bounded.
        let accounts: AccountTotal[] = [];
        await vi.waitFor(
          async () => {
            accounts = await readAll(admin);
            expect(ledgerFor(accounts, profileIds.alice).runs).toBe(3);
            expect(ledgerFor(accounts, profileIds.bob).runs).toBe(2);
          },
          { interval: 250, timeout: 20_000 },
        );

        const transcriptFor = async (person: Person): Promise<Totals & { raw: unknown[] }> => {
          const totals = { runs: 0, input: 0, output: 0, costMicros: 0, raw: [] as unknown[] };
          for (const key of sessions[person]) {
            const payload = (await admin.call("sessions.usage", { key, ...range })) as {
              sessions?: Array<{
                key?: string;
                usage?: { input?: number; output?: number; totalCost?: number } | null;
              }>;
            };
            totals.raw.push(payload);
            const usage = payload.sessions?.find((row) => row.key === key)?.usage;
            expect(usage, `sessions.usage row for ${key}`).toBeTruthy();
            totals.input += usage?.input ?? 0;
            totals.output += usage?.output ?? 0;
            totals.costMicros += Math.round((usage?.totalCost ?? 0) * 1_000_000);
          }
          return totals;
        };
        const scriptedFor = (person: Person): Totals => {
          const runs = served[person];
          const { input_tokens, output_tokens } = SCRIPTED[person];
          return {
            runs,
            input: runs * input_tokens,
            output: runs * output_tokens,
            costMicros: runs * (input_tokens * PRICE.input + output_tokens * PRICE.output),
          };
        };

        const evidence: Record<string, unknown> = { profileIds, served };
        for (const person of ["alice", "bob"] as const) {
          const ledger = ledgerFor(accounts, profileIds[person]);
          const transcript = await transcriptFor(person);
          const scripted = scriptedFor(person);
          evidence[person] = {
            ledger,
            transcript: {
              input: transcript.input,
              output: transcript.output,
              costMicros: transcript.costMicros,
              sessions: sessions[person].length,
            },
            scripted,
          };
          console.log(
            "[account-usage-acceptance]",
            JSON.stringify({ person, ledger, transcript: evidence[person], raw: transcript.raw }),
          );
          expect(ledger).toEqual(scripted);
          expect({
            input: ledger.input,
            output: ledger.output,
            costMicros: ledger.costMicros,
          }).toEqual({
            input: transcript.input,
            output: transcript.output,
            costMicros: transcript.costMicros,
          });
        }
        expect(ledgerFor(accounts, null).runs).toBe(0);

        // Each person reads only their own totals; the other person's are refused server-side.
        for (const [person, other] of [
          ["alice", "bob"],
          ["bob", "alice"],
        ] as const) {
          const own = await readAll(people[person]);
          expect(own.every((row) => row.profileId === profileIds[person])).toBe(true);
          expect(ledgerFor(own, profileIds[person])).toEqual(
            ledgerFor(accounts, profileIds[person]),
          );
          const refused = await people[person].request("usage.accounts", {
            ...range,
            profileId: profileIds[other],
          });
          expect(refused.ok).toBe(false);
          expect(refused.error?.code).toBe("FORBIDDEN");
          evidence[`${person}ReadsOther`] = refused.error?.code;
        }

        // The counts survive a Gateway restart.
        await closeAll();
        await gateway.stopGateway();
        await gateway.startGateway();
        const adminAfter = await connect("admin@example.test");
        const after = await readAll(adminAfter);
        for (const person of ["alice", "bob"] as const) {
          expect(ledgerFor(after, profileIds[person])).toEqual(
            ledgerFor(accounts, profileIds[person]),
          );
        }
        evidence.afterRestart = {
          alice: ledgerFor(after, profileIds.alice),
          bob: ledgerFor(after, profileIds.bob),
        };
        console.log("[account-usage-acceptance] EVIDENCE", JSON.stringify(evidence));
        await closeAll();
      },
      () => portClaim?.release(),
    );
  }, 180_000);
});
