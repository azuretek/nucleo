import { expect, it } from "vitest";
import {
  CHROME_IDLE_GRACE_MS,
  CHROME_IDLE_START_MARK,
  CHROME_RELEASE_MARK,
} from "../app/connection-bootstrap.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat transcript first" });
const sessionKey = "agent:main:transcript-first";
const text = "The opened transcript draws before the chrome around it.";
const viewport = { width: 1280, height: 800 };
const realHeader = ".chat-pane__responsive-header";
/** The header's heavier controls, which follow the transcript on a first load. */
const headerControls = ".chat-header-session-menu__trigger, .chat-details-toggle";
const realComposer = ".agent-chat__composer-combobox textarea";
/**
 * From the hold's release to the sidebar's first paint: 70-108 ms at 1x on the test VM, about
 * 400 ms on CI hardware. Generous, because this measures the machine, not the hold.
 */
const SIDEBAR_MOUNT_BUDGET_MS = 2_000;
/** An idle callback grants at most 50 ms, so one callback can carry the count past the grace. */
const IDLE_CALLBACK_MAX_MS = 50;

function openedChat(page: Parameters<typeof installMockGateway>[0], heldMethods: string[]) {
  return installMockGateway(page, {
    sessionKey,
    sessions: [{ key: sessionKey, kind: "direct", sessionId: "transcript-first-session" }],
    historyMessages: [{ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }],
    heldMethods,
    awaitInitialRoster: false,
  });
}

const heldHistory = (page: Parameters<typeof installMockGateway>[0]) =>
  openedChat(page, ["sessions.messages.subscribe"]);

type Frame = { composer: boolean; header: boolean; mounted: boolean; geometry: string };

suite.define(() => {
  it("draws the transcript and header first, then the header controls without moving it, with the composer ready throughout", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      // History answers at once: the transcript is what draws, so the header waits for it.
      await openedChat(page, []);
      await page.addInitScript(
        ({ header, composer, controls }) => {
          const frames: unknown[] = [];
          Reflect.set(window, "__transcriptFirstFrames", frames);
          let afterChrome = 0;
          const sample = () => {
            const bubble = document.querySelector(".chat-bubble");
            if (bubble) {
              let scroller: HTMLElement | null = bubble.parentElement;
              while (scroller && scroller.scrollHeight <= scroller.clientHeight) {
                scroller = scroller.parentElement;
              }
              const footer = document.querySelector(".chat-footer")?.getBoundingClientRect();
              const headerElement = document.querySelector(header);
              const mounted = Boolean(document.querySelector(controls));
              frames.push({
                composer: Boolean(document.querySelector(composer)),
                header: Boolean(headerElement),
                mounted,
                geometry: JSON.stringify(
                  [
                    bubble.getBoundingClientRect().top,
                    scroller?.scrollTop ?? -1,
                    footer?.top ?? -1,
                    footer?.height ?? -1,
                  ].map(Math.round),
                ),
              });
              afterChrome += mounted ? 1 : 0;
            }
            if (afterChrome < 30) {
              requestAnimationFrame(sample);
            }
          };
          requestAnimationFrame(sample);
        },
        { header: realHeader, composer: realComposer, controls: headerControls },
      );
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
        waitUntil: "domcontentloaded",
      });
      await page.waitForFunction(() =>
        (Reflect.get(window, "__transcriptFirstFrames") as { mounted: boolean }[]).some(
          (frame, index, all) => frame.mounted && all.length - index >= 30,
        ),
      );
      const frames = (await page.evaluate(() =>
        Reflect.get(window, "__transcriptFirstFrames"),
      )) as Frame[];
      // The first frame with a bubble still holds the header's place, hidden from assistive technology.
      // The real header is in place from the first bubble frame, as session entry requires; its
      // heavier controls follow the transcript.
      expect(frames[0]).toMatchObject({ header: true, mounted: false });
      expect(frames.every((frame) => frame.header)).toBe(true);
      // The composer is never held: it is ready in every frame, before the header mounts.
      expect(frames.every((frame) => frame.composer)).toBe(true);
      // The bubble, the transcript scroll and the footer never move while the chrome mounts.
      expect(new Set(frames.map((frame) => frame.geometry)).size).toBe(1);
      expect(frames.at(-1)).toMatchObject({ header: true, mounted: true });
    });
  });

  it("keeps an IME composition in the ready composer intact while the transcript and chrome draw", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await heldHistory(page);
      const cdp = await page.context().newCDPSession(page);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
        waitUntil: "domcontentloaded",
      });
      // The composer is usable while the first history loads and the header is still held.
      const composer = page.locator(realComposer);
      await composer.waitFor({ state: "visible" });
      await expect.poll(() => composer.isEnabled()).toBe(true);
      await composer.click();
      await page.keyboard.type("Hello ");
      await cdp.send("Input.imeSetComposition", {
        text: "\u306b\u307b",
        selectionStart: 2,
        selectionEnd: 2,
      });
      await gateway.waitForRequest("sessions.messages.subscribe");
      await gateway.resolveDeferred("sessions.messages.subscribe");
      await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
      await page.locator(realHeader).waitFor({ state: "attached" });
      await page.locator("aside.sidebar").waitFor({ state: "attached" });
      // The transcript and the chrome drew around the composer without disturbing its composition.
      for (let frame = 0; frame < 20; frame += 1) {
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => resolve());
            }),
        );
      }
      expect(await composer.evaluate((element) => element === document.activeElement)).toBe(true);
      await cdp.send("Input.insertText", { text: "\u65e5\u672c" });
      await expect.poll(() => composer.inputValue()).toBe("Hello \u65e5\u672c");
      expect(await page.locator("#openclaw-boot-composer").count()).toBe(0);
      expect(await composer.evaluate((element) => element === document.activeElement)).toBe(true);
      await page.keyboard.type("!");
      expect(await composer.inputValue()).toBe("Hello \u65e5\u672c!");
    });
  });
  it("keeps a composition opened in the last loading frame in place until it commits", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [{ key: sessionKey, kind: "direct", sessionId: "transcript-first-session" }],
        historyMessages: [{ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }],
        heldMethods: ["connect"],
        awaitInitialRoster: false,
      });
      const cdp = await page.context().newCDPSession(page);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
        waitUntil: "domcontentloaded",
      });
      const boot = page.locator(".lazy-view-state--route #openclaw-boot-composer");
      await boot.waitFor({ state: "visible" });
      await boot.click();
      await page.keyboard.type("Hello ");
      await gateway.waitForRequest("connect");
      await page.evaluate(() => {
        const element = document.getElementById("openclaw-boot-composer")!;
        const moves: number[] = [];
        Reflect.set(window, "__composingMoves", moves);
        let parent = element.parentElement;
        const sample = () => {
          if (element.hasAttribute("data-composing") && element.parentElement !== parent) {
            moves.push(Math.round(performance.now()));
          }
          parent = element.parentElement;
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await cdp.send("Input.imeSetComposition", {
        text: "\u306b\u307b",
        selectionStart: 2,
        selectionEnd: 2,
      });
      await gateway.resolveDeferred("connect");
      for (let frame = 0; frame < 30; frame += 1) {
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => resolve());
            }),
        );
      }
      // The pane waits to mount: moving the boot composer now would end the composition.
      expect(await page.locator(realComposer).count()).toBe(0);
      expect(await boot.count()).toBe(1);
      await cdp.send("Input.insertText", { text: "\u65e5\u672c" });
      const composer = page.locator(realComposer);
      await expect.poll(() => composer.inputValue()).toBe("Hello \u65e5\u672c");
      expect(await page.evaluate(() => Reflect.get(window, "__composingMoves"))).toEqual([]);
      expect(await composer.evaluate((element) => element === document.activeElement)).toBe(true);
    });
  });
  it.each([
    ["connect", "connect"],
    ["history", "sessions.messages.subscribe"],
  ] as const)(
    "shows the chrome within the grace while %s waits on the network",
    async (wait, method) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        const gateway = await openedChat(page, [method]);
        await page.addInitScript(
          ({ header, composer }) => {
            const frames: {
              t: number;
              header: boolean;
              composer: boolean;
              pane: boolean;
              loading: boolean;
              sidebar: boolean;
              bubble: boolean;
            }[] = [];
            Reflect.set(window, "__networkWaitFrames", frames);
            const sample = (t: number) => {
              frames.push({
                t,
                header: Boolean(document.querySelector(header)),
                composer: Boolean(document.querySelector(composer)),
                pane: Boolean(document.querySelector("openclaw-chat-pane")),
                loading: Boolean(document.querySelector(".lazy-view-state--route")),
                sidebar: Boolean(document.querySelector("aside.sidebar")),
                bubble: Boolean(document.querySelector(".chat-bubble")),
              });
              if (frames.length < 3000) {
                requestAnimationFrame(sample);
              }
            };
            requestAnimationFrame(sample);
          },
          { header: realHeader, composer: realComposer },
        );
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
          waitUntil: "domcontentloaded",
        });
        await gateway.waitForRequest(method);
        await page.locator("aside.sidebar").waitFor({ state: "attached" });
        if (wait === "history") {
          await page.locator(realHeader).waitFor({ state: "attached" });
        }
        await page.waitForTimeout(CHROME_IDLE_GRACE_MS + 500);
        const { frames, start, release } = (await page.evaluate(
          ([idleMark, releaseMark]) => {
            const released = performance.getEntriesByName(releaseMark)[0] as
              | PerformanceMark
              | undefined;
            return {
              frames: Reflect.get(window, "__networkWaitFrames"),
              // The product marks the first idle time it counts toward the grace, and its release.
              start: performance.getEntriesByName(idleMark)[0]?.startTime,
              release: released && {
                t: released.startTime,
                ...(released.detail as { idleMs: number; historyInHand: boolean }),
              },
            };
          },
          [CHROME_IDLE_START_MARK, CHROME_RELEASE_MARK] as const,
        )) as {
          frames: {
            t: number;
            header: boolean;
            composer: boolean;
            pane: boolean;
            loading: boolean;
            sidebar: boolean;
            bubble: boolean;
          }[];
          start: number;
          release: { t: number; idleMs: number; historyInHand: boolean } | undefined;
        };
        expect(typeof start).toBe("number");
        // The hold releases on the grace of idle time while waiting on the network, with no
        // transcript data in hand. The grace counts idle time, not wall time, so the release is
        // checked against the product's own accounting: at most one idle callback past the grace.
        expect(release).toMatchObject({ historyInHand: false });
        expect(release!.t).toBeGreaterThanOrEqual(start);
        expect(release!.idleMs).toBeGreaterThanOrEqual(CHROME_IDLE_GRACE_MS);
        expect(release!.idleMs).toBeLessThanOrEqual(CHROME_IDLE_GRACE_MS + IDLE_CALLBACK_MAX_MS);
        // Then the released sidebar mounts. That cost depends on the machine: 70-108 ms at 1x on
        // the test VM and about 400 ms past the grace on CI, so its budget is generous.
        const sidebar = frames.find((frame) => frame.sidebar);
        expect(sidebar).toBeDefined();
        expect(sidebar!.t - release!.t).toBeLessThanOrEqual(SIDEBAR_MOUNT_BUDGET_MS);
        const ready = release!.t + SIDEBAR_MOUNT_BUDGET_MS;
        const after = frames.filter((frame) => frame.t >= ready);
        expect(after.some((frame) => frame.bubble)).toBe(false);
        if (wait === "connect") {
          // A cold route cannot resolve before hello: the loading frame stands in for the pane.
          expect(after.every((frame) => frame.loading && !frame.pane)).toBe(true);
        } else {
          // Whenever the pane is up, so is its real header.
          expect(after.filter((frame) => frame.composer).every((frame) => frame.header)).toBe(true);
        }
        await gateway.resolveDeferred(method);
        await page.locator(".chat-bubble", { hasText: text }).first().waitFor();
      });
    },
  );
});
