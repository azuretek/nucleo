import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { APP_ROUTE_IDS, pathForRoute, type RouteId } from "../app-route-paths.ts";
import {
  ROUTE_FIRST_SCREEN_CALLS,
  routeCallBudgetViolations,
  type RouteCallRecord,
} from "../app/route-first-screen-calls.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  type MockGatewayWindow,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Route call budgets" });
const sessionKey = "agent:main:cached-conversation";
const transcriptText = "The route census conversation.";
// Answers in the shape each screen reads, so every route can finish drawing.
const censusResponses = {
  "config.get": { config: {}, hash: "census-config", issues: [], raw: "{}", valid: true },
  "config.schema": { schema: { type: "object", properties: {} }, uiHints: {}, version: "census" },
  "channels.status": {
    ts: 1,
    channelOrder: [],
    channelLabels: {},
    channelMeta: [],
    channels: {},
    channelAccounts: {},
    channelDefaultAccountId: {},
  },
  "channels.pairing.list": {
    accounts: [],
    requests: [],
    commandOwnerConfigured: true,
    limits: { pendingPerAccount: 3, ttlMs: 3_600_000 },
  },
  "webSearch.status": {
    enabled: true,
    provider: null,
    agentId: "main",
    model: {
      provider: "openai",
      id: "census-model",
      runtime: "openclaw",
      runtimeLabel: "OpenClaw",
    },
    route: { kind: "managed", provider: "census-search", label: "Census search", testable: true },
    providers: [
      {
        id: "census-search",
        pluginId: "census",
        label: "Census search",
        hint: "Census search",
        configured: true,
        installed: true,
        available: true,
        requiresCredential: false,
        credentialSource: "none",
        configPath: [],
      },
    ],
  },
  "doctor.memory.status": {
    agentId: "main",
    provider: "none",
    embedding: { ok: false, checked: false },
  },
  "migrations.memory.plan": { agentId: "main", workspace: "/tmp/census-workspace", providers: [] },
  "plugins.catalog.browse": { items: [] },
  "plugins.catalog.categories": { categories: [] },
  "transcripts.list": { sessions: [], nextCursor: null },
};

type FirstScreenCall = RouteCallRecord & { sentAt?: number; responseBytes?: number };
type FirstScreenCensus = { routeId: string; drawnAt: number; calls: FirstScreenCall[] };

/**
 * Records the Gateway calls sent before the first screen is drawn. A screen is
 * drawn once the Gateway is connected, the router has committed, and the routed
 * view holds content with no loading placeholder; the chat route is drawn once
 * its transcript shows and its composer accepts input.
 */
function recordFirstScreen(): void {
  const census = window as typeof window & { routeFirstScreen?: FirstScreenCensus };
  type AppElement = HTMLElement & {
    runtime?: {
      context?: { gateway?: { snapshot: { phase: string } } };
      router: {
        getState: () => {
          status: string;
          matches: { routeId: string }[];
          pendingMatches: unknown[];
        };
      };
    };
  };
  const drawnRoute = (): string | null => {
    const app = document.querySelector<AppElement>("openclaw-app");
    const state = app?.runtime?.router.getState();
    if (
      !state ||
      state.status !== "success" ||
      state.pendingMatches.length > 0 ||
      app?.runtime?.context?.gateway?.snapshot.phase !== "connected"
    ) {
      return null;
    }
    const routeId = state.matches[0]?.routeId ?? null;
    if (routeId === "chat") {
      const textarea = document.querySelector<HTMLTextAreaElement>(
        ".agent-chat__composer-combobox textarea",
      );
      return document.querySelector(".chat-bubble") &&
        textarea &&
        !textarea.disabled &&
        !textarea.readOnly
        ? routeId
        : null;
    }
    const outlet = document.querySelector("openclaw-router-outlet");
    if (
      !outlet ||
      outlet.getElementsByTagName("*").length < 3 ||
      document.querySelector(".connect-splash") ||
      outlet.querySelector(".loading-skeleton, .skeleton, [aria-busy='true']")
    ) {
      return null;
    }
    return routeId;
  };
  const observer = new MutationObserver(() => check());
  const check = () => {
    if (census.routeFirstScreen) {
      return;
    }
    const routeId = drawnRoute();
    if (!routeId) {
      return;
    }
    const gateway = (window as MockGatewayWindow).openclawControlUiE2eGateway;
    census.routeFirstScreen = {
      routeId,
      drawnAt: performance.now(),
      calls: (gateway?.requests ?? []).map(({ method, params, sentAt, responseBytes }) =>
        method === "connect"
          ? { method, sentAt, responseBytes }
          : { method, params, sentAt, responseBytes },
      ),
    };
    observer.disconnect();
  };
  observer.observe(document, { childList: true, subtree: true, attributes: true });
  // Connection and router changes need not touch the DOM; check once per frame as well.
  const tick = () => {
    check();
    if (!census.routeFirstScreen) {
      requestAnimationFrame(tick);
    }
  };
  requestAnimationFrame(tick);
}

async function readFirstScreen(page: Page): Promise<FirstScreenCensus> {
  const handle = await page
    .waitForFunction(
      () => (window as typeof window & { routeFirstScreen?: FirstScreenCensus }).routeFirstScreen,
    )
    .catch(async (error: unknown) => {
      // Name what kept the screen from counting as drawn.
      const blockers = await page.evaluate(() =>
        [
          ...(document
            .querySelector("openclaw-router-outlet")
            ?.querySelectorAll(".loading-skeleton, .skeleton, [aria-busy='true']") ?? []),
        ]
          .slice(0, 4)
          .map((element) => element.outerHTML.slice(0, 200)),
      );
      throw new Error("first screen never drawn; placeholders: " + JSON.stringify(blockers), {
        cause: error,
      });
    });
  const census = (await handle.jsonValue()) as FirstScreenCensus;
  await handle.dispose();
  return census;
}

function routeUrl(routeId: RouteId): string {
  return routeId === "chat" || routeId === "dashboard"
    ? controlUiSessionUrl(suite.server.baseUrl, sessionKey, routeId)
    : new URL(pathForRoute(routeId).slice(1), suite.server.baseUrl).toString();
}

type CensusRow = {
  routeId: string;
  cold: { calls: number; bytes: number };
  warm: { calls: number; bytes: number };
};
const censusRows: CensusRow[] = [];

function summarize(census: FirstScreenCensus) {
  return {
    drawnRoute: census.routeId,
    drawnMs: Math.round(census.drawnAt),
    calls: census.calls.length,
    responseBytes: census.calls.reduce((sum, call) => sum + (call.responseBytes ?? 0), 0),
    methods: census.calls.map(({ method }) => method),
    recorded: census.calls.map(({ method, params, responseBytes }) => ({
      method,
      params,
      responseBytes,
    })),
  };
}

suite.define(() => {
  it.for(APP_ROUTE_IDS)(
    "%s draws its first screen with only its declared Gateway calls, cold and warm",
    async (routeId) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          await installMockGateway(page, {
            sessionKey,
            authMethod: "device-token",
            awaitInitialRoster: false,
            methodResponses: censusResponses,
            sessions: [
              { key: sessionKey, kind: "direct", label: "Census conversation", updatedAt: 1 },
            ],
            historyMessages: [
              {
                role: "assistant",
                content: [{ type: "text", text: transcriptText }],
                timestamp: 1,
              },
            ],
          });
          await page.addInitScript(recordFirstScreen);
          await page.goto(routeUrl(routeId), { waitUntil: "domcontentloaded" });
          const cold = await readFirstScreen(page);
          // Backgrounding flushes the persisted caches a warm load reads.
          await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
          await page.reload({ waitUntil: "domcontentloaded" });
          const warm = await readFirstScreen(page);
          const declared = ROUTE_FIRST_SCREEN_CALLS[routeId];
          const coldSummary = summarize(cold);
          const warmSummary = summarize(warm);
          censusRows.push({
            routeId,
            cold: { calls: coldSummary.calls, bytes: coldSummary.responseBytes },
            warm: { calls: warmSummary.calls, bytes: warmSummary.responseBytes },
          });
          await writeFile(
            path.join(suite.artifactDir, routeId + ".json"),
            JSON.stringify({ routeId, declared, cold: coldSummary, warm: warmSummary }, null, 2),
          );
          expect(
            {
              cold: routeCallBudgetViolations(declared, cold.calls),
              warm: routeCallBudgetViolations(declared, warm.calls),
            },
            routeId + " first screen made undeclared or repeated Gateway calls",
          ).toEqual({
            cold: { undeclared: [], duplicates: [] },
            warm: { undeclared: [], duplicates: [] },
          });
        },
      );
    },
  );

  // One compact annotation carries every route's numbers into a CI log, which caps
  // notices per step and cuts each one at 4 KB: [route, cold calls, cold bytes, warm calls, warm bytes].
  it("reports the census", async ({ annotate }) => {
    await annotate(
      JSON.stringify(
        censusRows.map(({ routeId, cold, warm }) => [
          routeId,
          cold.calls,
          cold.bytes,
          warm.calls,
          warm.bytes,
        ]),
      ),
      "route-census",
    );
  });
});
