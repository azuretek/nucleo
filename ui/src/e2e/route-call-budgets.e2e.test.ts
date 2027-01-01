import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { APP_ROUTE_IDS, pathForRoute, type RouteId } from "../app-route-paths.ts";
import {
  ROUTE_FIRST_SCREEN_CALLS,
  ROUTE_KNOWN_REPEATED_CALLS,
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
const sessionKey = "agent:main:census-conversation";
const transcriptText = "The route census conversation.";

// Answers in the shape a screen reads where the default mock has none, so every route can draw.
// The default config.schema answer is empty, which no Gateway sends: a page that reads after it
// finds no schema and asks again, a duplicate the census would blame on the route.
const censusResponses = {
  "config.schema": {
    schema: { type: "object", properties: {} },
    uiHints: {},
    version: "census",
    generatedAt: "2026-01-01T00:00:00.000Z",
  },
  "plugins.catalog.browse": { items: [] },
  "plugins.catalog.categories": { categories: [] },
  "transcripts.list": { sessions: [], nextCursor: null },
};

/** The moment the routed outlet first looked drawn, ignoring the connect splash, and the calls sent by then. */
type OutletDrawn = { at: number; calls: number };
type FirstScreenCensus = {
  routeId: string;
  drawnAt: number;
  calls: RouteCallRecord[];
  // The app's own hold looks only inside the outlet, while the census also waits for the connect
  // splash to leave the document. When a warm load fails, this names whether the extra calls landed in
  // that gap (#260).
  outletDrawn: OutletDrawn | null;
};

/**
 * Records the Gateway calls sent before the first screen is drawn. A screen is
 * drawn once the automation contract reports a connected Gateway and a committed
 * route, and the routed view holds content with no loading placeholder; a chat
 * route is drawn once its transcript shows.
 *
 * The automation contract loads lazily on its first read, and until it answers
 * the census cannot see that a screen is drawn, while the app's own hold can
 * already release the shell's background reads (#260). So the mock Gateway
 * holds its connect answer until the contract is installed: nothing the first
 * screen waits on happens before the census can observe it.
 */
function recordFirstScreen(): void {
  const census = window as typeof window & { routeFirstScreen?: FirstScreenCensus };
  const placeholder =
    ".skeleton, .loading-skeleton, .lazy-view-state--loading, [aria-busy='true'], .connect-splash";
  let outletDrawn: OutletDrawn | null = null;
  const drawnRoute = (): string | null => {
    const snapshot = window.openclawControlUi?.snapshot();
    // The router state is read synchronously; routeReady settles a task later and would
    // count calls sent after the screen was drawn.
    if (
      !snapshot ||
      snapshot.gatewayPhase !== "connected" ||
      !snapshot.route ||
      snapshot.route.status === "idle" ||
      snapshot.route.status === "loading" ||
      snapshot.route.pendingMatches.length > 0
    ) {
      return null;
    }
    const routeId = snapshot.route?.matches[0]?.routeId ?? null;
    const outlet = document.querySelector("openclaw-router-outlet");
    if (routeId === "chat" || routeId === "dashboard") {
      return outlet?.textContent?.includes("The route census conversation.") ? routeId : null;
    }
    if (
      !outlet ||
      outlet.getElementsByTagName("*").length < 3 ||
      outlet.querySelector(placeholder)
    ) {
      return null;
    }
    outletDrawn ??= {
      at: performance.now(),
      calls: (window as MockGatewayWindow).openclawControlUiE2eGateway?.requests.length ?? 0,
    };
    if (document.querySelector(".connect-splash")) {
      return null;
    }
    return routeId;
  };
  let observing = false;
  const check = () => {
    if (census.routeFirstScreen) {
      return;
    }
    // Reading the contract starts its load; answer connect once it can observe the connection.
    if (!observing && window.openclawControlUi) {
      observing = true;
      (window as MockGatewayWindow).openclawControlUiE2eGateway?.setMethodDelay("connect", null);
    }
    const routeId = drawnRoute();
    if (!routeId) {
      return;
    }
    const gateway = (window as MockGatewayWindow).openclawControlUiE2eGateway;
    census.routeFirstScreen = {
      routeId,
      drawnAt: performance.now(),
      // Every connect signs a fresh nonce; its parameters are not a repeat signal.
      calls: (gateway?.requests ?? []).map(({ method, params }) =>
        method === "connect" ? { method } : { method, params },
      ),
      outletDrawn,
    };
  };
  // The drawing commit is a DOM change: observe it before anything the release
  // of held background work can send in the same frame.
  const observer = new MutationObserver(() => {
    check();
    if (census.routeFirstScreen) {
      observer.disconnect();
    }
  });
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
      const blockers = await page.evaluate(() => ({
        snapshot: window.openclawControlUi?.snapshot() ?? null,
        placeholders: [
          ...(document
            .querySelector("openclaw-router-outlet")
            ?.querySelectorAll(
              ".skeleton, .loading-skeleton, .lazy-view-state--loading, [aria-busy='true']",
            ) ?? []),
        ]
          .slice(0, 4)
          .map((element) => element.outerHTML.slice(0, 200)),
        methods: ((window as MockGatewayWindow).openclawControlUiE2eGateway?.requests ?? []).map(
          ({ method }) => method,
        ),
      }));
      throw new Error("first screen never drawn: " + JSON.stringify(blockers), { cause: error });
    });
  const census = (await handle.jsonValue()) as FirstScreenCensus;
  await handle.dispose();
  return census;
}

/** Names the calls sent after the outlet looked drawn but while the connect splash was still up. */
function splashGap(load: string, census: FirstScreenCensus): string {
  const outlet = census.outletDrawn;
  if (!outlet || outlet.calls >= census.calls.length) {
    return "";
  }
  const late = census.calls.slice(outlet.calls).map(({ method }) => method);
  return (
    "; " +
    load +
    ": " +
    late.join(", ") +
    " sent after the outlet drew (" +
    Math.round(outlet.at) +
    " ms) while the connect splash stayed up until " +
    Math.round(census.drawnAt) +
    " ms"
  );
}

function routeUrl(routeId: RouteId): string {
  return routeId === "chat" || routeId === "dashboard"
    ? controlUiSessionUrl(suite.server.baseUrl, sessionKey, routeId)
    : new URL(pathForRoute(routeId).slice(1), suite.server.baseUrl).toString();
}

function summarize(census: FirstScreenCensus) {
  return {
    drawnRoute: census.routeId,
    drawnMs: Math.round(census.drawnAt),
    calls: census.calls.length,
    methods: census.calls.map(({ method }) => method),
    recorded: census.calls,
    outletDrawnMs: census.outletDrawn ? Math.round(census.outletDrawn.at) : null,
    callsWhenOutletDrawn: census.outletDrawn?.calls ?? null,
  };
}

// Screens the mock Gateway cannot draw: a template detail needs a template id, and the MCP
// settings screen waits on server state the mock does not model. Their table rows stand
// unmeasured, and the first-screen hold bounds them with its deadline.
const UNMEASURED_ROUTES = new Set<RouteId>(["templates", "mcp"]);
const CENSUS_ROUTE_IDS = APP_ROUTE_IDS.filter((routeId) => !UNMEASURED_ROUTES.has(routeId));

const censusRows: Array<[string, number, number]> = [];

const CENSUS_PAGE = { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" } as const;

/** Loads a route cold, then warm from the caches the cold load persisted, recording each first screen. */
async function loadRoute(page: Page, routeId: RouteId) {
  await installMockGateway(page, {
    sessionKey,
    awaitInitialRoster: false,
    // Answered once the census can observe the connection (recordFirstScreen).
    methodDelays: { connect: "forever" },
    methodResponses: censusResponses,
    sessions: [{ key: sessionKey, kind: "direct", label: "Census conversation", updatedAt: 1 }],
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
  return { cold, warm };
}

function budgetViolations(routeId: RouteId, cold: FirstScreenCensus, warm: FirstScreenCensus) {
  const declared = ROUTE_FIRST_SCREEN_CALLS[routeId];
  const knownRepeats = ROUTE_KNOWN_REPEATED_CALLS[routeId];
  return {
    cold: routeCallBudgetViolations(declared, cold.calls, knownRepeats),
    warm: routeCallBudgetViolations(declared, warm.calls, knownRepeats),
  };
}

const NO_VIOLATIONS = {
  cold: { undeclared: [], duplicates: [] },
  warm: { undeclared: [], duplicates: [] },
};

/** The most Gateway calls a chat route may send before its transcript is drawn, cold or warm. */
const CHAT_FIRST_SCREEN_CALL_BOUND = 10;

/** How late the slow-contract case delivers the automation contract's chunk. */
const LATE_CONTRACT_MS = 500;

suite.define(() => {
  it.for(CENSUS_ROUTE_IDS)(
    "%s draws its first screen with only its declared Gateway calls, cold and warm",
    async (routeId) => {
      await suite.withPage(CENSUS_PAGE, async ({ page }) => {
        const { cold, warm } = await loadRoute(page, routeId);
        censusRows.push([routeId, cold.calls.length, warm.calls.length]);
        const declared = ROUTE_FIRST_SCREEN_CALLS[routeId];
        await writeFile(
          path.join(suite.artifactDir, routeId + ".json"),
          JSON.stringify(
            { routeId, declared, cold: summarize(cold), warm: summarize(warm) },
            null,
            2,
          ),
        );
        expect(
          budgetViolations(routeId, cold, warm),
          routeId +
            " first screen made undeclared or repeated Gateway calls" +
            splashGap("cold", cold) +
            splashGap("warm", warm),
        ).toEqual(NO_VIOLATIONS);
        if (routeId === "chat") {
          for (const [load, census] of [
            ["cold", cold],
            ["warm", warm],
          ] as const) {
            expect(
              census.calls.length,
              "chat " + load + " first screen sent " + JSON.stringify(summarize(census)),
            ).toBeLessThanOrEqual(CHAT_FIRST_SCREEN_CALL_BOUND);
          }
        }
      });
    },
  );

  // The automation contract arrives as its own chunk, and a busy host can deliver it after a
  // warm screen has drawn from cache. The census must still count that screen before the
  // shell's held background reads go out, however late the contract lands (#260).
  it("counts a first screen drawn before the automation contract loads", async () => {
    await suite.withPage(CENSUS_PAGE, async ({ page }) => {
      let delayed = 0;
      await page.route(/\/control-ui-readiness-solid-[^/]*\.js$/, async (route) => {
        delayed += 1;
        await delay(LATE_CONTRACT_MS);
        await route.continue();
      });
      const { cold, warm } = await loadRoute(page, "sessions");
      // Routing bypasses the HTTP cache, so the warm load fetched the contract late too.
      expect(delayed).toBeGreaterThanOrEqual(2);
      expect(budgetViolations("sessions", cold, warm)).toEqual(NO_VIOLATIONS);
    });
  });

  // One compact row per route carries the numbers into a CI log: [route, cold calls, warm calls].
  it("reports the census", async ({ annotate }) => {
    await annotate(JSON.stringify(censusRows), "route-census");
  });
});
